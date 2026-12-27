import { effectiveLinks } from './revisions.js'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { digest, intact, stage } from '../adapters/files.js'
import { authorize, type Identity } from '../rules/access.js'
import { atomic, checkRestore, CommitUnknown, Fault } from './common.js'

type Issue = { repo_id: string, issue: number }
type Role = 'requirement' | 'reference'
type Filter = { issue: number } | { pr: number }
type Action =
  | { op: 'link', pr_repo_id: string, pr: number, role: Role }
  | { op: 'start', condition_version: string, work_id?: string }
  | { op: 'result', run_id: string, outcome: 'found' | 'absent', artifact: Buffer }
  | { op: 'attach', pr: number, run_id: string }

type Receipt = {
  receipt_id: string, event_seq: number, reason: string | null,
  work_id: string | null, run_id: string | null, pr: number | null,
  outcome: string | null, log_error: string | null
}
type Change = Partial<Pick<Receipt, 'reason' | 'work_id' | 'run_id' | 'pr' | 'outcome'>> & { owns_work?: boolean }
const projection = 'receipt_id, event_seq, reason, work_id, run_id, pr, outcome, log_error'

// s is a start receipt. A shared run does not confer access to a later retry.
export const sharedWith = (pr: string) => `EXISTS (SELECT 1 FROM work_receipts a
  WHERE (a.repo_id,a.issue,a.work_id)=(s.repo_id,s.issue,s.work_id)
    AND a.operation='attach' AND a.pr=${pr} AND (a.owns_work OR a.run_id=s.run_id))`

export class History {
  constructor(private pool: Pool, private root: string,
              private events?: (run: string) => Iterable<number>) {}

  private async read<T>(who: Identity, repo: string, query: (db: PoolClient) => Promise<T>) {
    authorize(who, repo, false)
    const result = await atomic(this.pool, async db => {
      await checkRestore(db, who)
      authorize(who, repo, false)
      return query(db)
    })
    authorize(who, repo, false)
    return result
  }

  links(who: Identity, repo: string, by: Filter, role?: Role) {
    return this.read(who, repo, async db => (await db.query(`
      SELECT repo_id, issue, pr, role, source FROM ${effectiveLinks}
      WHERE repo_id=$1 AND ${'issue' in by ? 'issue' : 'pr'}=$2 AND ($3::text IS NULL OR role=$3)
      ORDER BY issue, pr`, [repo, 'issue' in by ? by.issue : by.pr, role])).rows)
  }

  runs(who: Identity, repo: string, by: Filter) {
    // Only the owning PR sees every run. Other PRs need a reference to this run.
    return this.read(who, repo, async db => (await db.query(`
      SELECT s.issue, s.work_id, w.condition_version, s.run_id, s.receipt_id AS start_receipt,
        r.receipt_id AS result_receipt, r.outcome, r.log_error,
        ARRAY(SELECT f.file_id FROM evidence_files f
              WHERE f.repo_id=s.repo_id AND f.run_id=s.run_id ORDER BY f.kind) AS file_ids
      FROM work_receipts s JOIN work_items w USING (repo_id, issue, work_id)
      LEFT JOIN work_receipts r ON r.repo_id=s.repo_id AND r.run_id=s.run_id AND r.operation='result'
      WHERE s.repo_id=$1 AND s.operation='start' AND
        ${'issue' in by ? 's.issue=$2' : sharedWith('$2')}
      ORDER BY s.issue, s.event_seq`, [repo, 'issue' in by ? by.issue : by.pr])).rows)
  }

  async receipt(who: Identity, scope: Issue, id: string) {
    const row = await this.read(who, scope.repo_id, async db => (await db.query<Receipt>(
      `SELECT ${projection} FROM work_receipts WHERE repo_id=$1 AND issue=$2 AND receipt_id=$3`,
      [scope.repo_id, scope.issue, id])).rows[0])
    if (!row) throw new Fault(422, 'missing_source')
    return row
  }

  async record(who: Identity, scope: Issue, command: string, action: Action): Promise<Receipt> {
    const { repo_id: repo, issue } = scope
    authorize(who, repo, false)
    if (action.op === 'result') action = { ...action, artifact: Buffer.from(action.artifact) }
    const normalized = action.op === 'result' ? { ...action, artifact: digest(action.artifact) } : action
    const hash = digest(JSON.stringify(normalized, Object.keys(normalized).sort()))
    const replay = async (db: PoolClient) => {
      const { rows: [prior] } = await db.query<Receipt & { matches: boolean }>(`
        SELECT ${projection}, actor=$4 AND restore_id=$5 AND input_hash=$6 AS matches
        FROM work_receipts WHERE repo_id=$1 AND issue=$2 AND command_id=$3`,
        [repo, issue, command, who.actor, who.restore_id, hash])
      authorize(who, repo, false)
      if (!prior) return
      const { matches, ...receipt } = prior
      if (!matches) throw new Fault(409, 'command_conflict')
      return receipt
    }

    // Avoid touching storage on retransmission. The locked recheck handles races.
    let pending: Awaited<ReturnType<typeof stage>> | undefined
    if (action.op === 'result') {
      const prior = await this.read(who, repo, replay)
      if (prior) return accepted(prior)
      authorize(who, repo, true)
      try {
        const { run_id } = action
        const events = this.events
        pending = await stage(this.root, run_id, action.outcome, action.artifact,
          events && { [Symbol.iterator]: () => events(run_id)[Symbol.iterator]() })
      } catch {
        throw new Fault(503, 'evidence_unavailable')
      }
    }
    const id = randomUUID()
    let keep = false
    let saved: Receipt | undefined
    try {
      try {
        saved = await atomic(this.pool, async db => {
          const pr = 'pr' in action ? action.pr : null
          if (pr !== null) {
            await db.query('SELECT pr FROM pulls WHERE repo_id=$1 AND pr=$2 FOR UPDATE', [repo, pr])
          }
          const { rows: [item] } = await db.query(
            'SELECT condition_version FROM issues WHERE repo_id=$1 AND issue=$2 FOR UPDATE', [repo, issue])
          await checkRestore(db, who)
          authorize(who, repo, false)
          if (!item) throw new Fault(422, 'missing_issue')
          const prior = await replay(db)
          if (prior) return prior
          authorize(who, repo, true)
          const change = await this.apply(db, scope, item.condition_version, action)
          const insert = async (entry: Change) => (await db.query<Receipt>(`
            INSERT INTO work_receipts (repo_id, issue, receipt_id, command_id, actor, restore_id,
              input_hash, operation, reason, work_id, run_id, pr, outcome, log_error, owns_work, event_seq)
            SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,coalesce(max(event_seq),0)+1
            FROM work_receipts WHERE repo_id=$1 AND issue=$2 RETURNING ${projection}`,
            [repo, issue, id, command, who.actor, who.restore_id, hash, action.op, entry.reason,
              entry.work_id, entry.run_id, entry.pr, entry.outcome, entry.reason ? null : pending?.logError,
              entry.owns_work ?? false])).rows[0]
          const attachment = action.op === 'attach' && !change.reason ? action : undefined
          if (attachment) await db.query('SAVEPOINT attachment')
          let receipt = await insert(change)
          if (pending && !change.reason) {
            for (const file of pending.files) {
              await db.query(`
                INSERT INTO evidence_files (repo_id, issue, run_id, receipt_id, file_id, storage_key,
                  kind, format, stored_bytes, sha256, required) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
                [repo, issue, receipt.run_id, id, file.file_id, file.storage_key,
                  file.kind, file.format, file.stored_bytes, file.sha256, file.kind === 'artifact'])
            }
          }
          // Check after any INSERT wait. Preserve the refusal, never the tentative link.
          if (attachment && !await this.liveArtifact(db, repo, attachment.run_id)) {
            await db.query('ROLLBACK TO SAVEPOINT attachment')
            receipt = await insert({ reason: 'evidence_unavailable' })
          }
          // The receipt and evidence inserts can block past the session deadline.
          authorize(who, repo, true)
          return receipt
        })
      } catch (error) {
        if (!(error instanceof CommitUnknown)) throw error
        // On an unresolved commit leave private files alone. Only a DB reference
        // can make them usable. Never delete evidence that may have committed.
        keep = true
        saved = await this.read(who, repo, replay)
        if (!saved) throw new Fault(503, 'commit_unknown')
      }
      keep = saved.receipt_id === id && !saved.reason
    } finally {
      if (!keep) await pending?.discard()
    }
    // Expiry after COMMIT must not discard evidence for a committed receipt.
    authorize(who, repo, false)
    return accepted(saved)
  }

  private async apply(db: PoolClient, scope: Issue, version: string, action: Action): Promise<Change> {
    const { repo_id: repo, issue } = scope
    if (action.op === 'link') {
      const key = [repo, action.pr]
      if (action.pr_repo_id !== repo ||
          !(await db.query('SELECT 1 FROM pulls WHERE repo_id=$1 AND pr=$2', key)).rowCount) {
        return { reason: 'wrong_target' }
      }
      if (action.role === 'requirement' &&
          (await db.query('SELECT 1 FROM targets WHERE repo_id=$1 AND pr=$2', key)).rowCount) {
        return { reason: 'target_frozen' }
      }
      const linked = await db.query(`INSERT INTO issue_pr (repo_id, issue, pr, role, source)
        VALUES ($1,$2,$3,$4,'explicit') ON CONFLICT DO NOTHING`, [repo, issue, action.pr, action.role])
      return linked.rowCount ? { pr: action.pr } : { reason: 'already_linked' }
    }

    if (action.op === 'start') {
      if (action.condition_version !== version) return { reason: 'stale_condition' }
      const work_id = action.work_id ?? randomUUID()
      const run_id = randomUUID()
      const work = [repo, issue, work_id, version]
      if (action.work_id === undefined) {
        await db.query('INSERT INTO work_items VALUES ($1,$2,$3,$4)', work)
      } else if (!(await db.query(`SELECT 1 FROM work_items WHERE repo_id=$1 AND issue=$2
                  AND work_id=$3 AND condition_version=$4`, work)).rowCount) {
        return { reason: 'wrong_work' }
      }
      await db.query(`INSERT INTO work_runs VALUES ($1,$2,$3,$4,'research')`, [repo, issue, work_id, run_id])
      return { work_id, run_id }
    }

    const { run_id } = action
    const { rows: [run] } = await db.query(`
      SELECT w.work_id, w.condition_version, r.receipt_id FROM work_runs s
      JOIN work_items w USING (repo_id, issue, work_id)
      LEFT JOIN work_receipts r ON r.repo_id=s.repo_id AND r.run_id=s.run_id AND r.operation='result'
      WHERE s.repo_id=$1 AND s.issue=$2 AND s.run_id=$3`, [repo, issue, run_id])
    if (!run || run.condition_version !== version) return { reason: 'wrong_run' }
    const work_id = run.work_id
    if (action.op === 'result') {
      if (run.receipt_id) return { reason: 'already_completed' }
      return { work_id, run_id, outcome: action.outcome }
    }

    const { pr } = action
    if (!run.receipt_id || !(await db.query(
      `SELECT 1 FROM ${effectiveLinks} WHERE repo_id=$1 AND issue=$2 AND pr=$3`, [repo, issue, pr])).rowCount) {
      return { reason: 'wrong_target' }
    }
    // The issue lock serializes attachments even when the PRs differ.
    const { rows: [attachments] } = await db.query(`
      SELECT count(*)=0 AS first, bool_or(pr=$4 AND (owns_work OR run_id=$5)) AS duplicate
      FROM work_receipts WHERE repo_id=$1 AND issue=$2 AND work_id=$3 AND operation='attach'`,
      [repo, issue, work_id, pr, run_id])
    if (attachments.duplicate) return { reason: 'already_attached' }
    return { work_id, run_id, pr, owns_work: attachments.first }
  }

  private async liveArtifact(db: PoolClient, repo: string, run: string) {
    const { rows: [file] } = await db.query(`SELECT file_id, storage_key, format, stored_bytes, sha256
      FROM evidence_files WHERE repo_id=$1 AND run_id=$2 AND required AND expires_at>clock_timestamp()`,
      [repo, run])
    if (!file || !await intact(this.root, file)) return false
    // File I/O can also cross the deadline. Use the database clock throughout.
    return (await db.query(`SELECT 1 FROM evidence_files
      WHERE repo_id=$1 AND file_id=$2 AND required AND expires_at>clock_timestamp()`,
      [repo, file.file_id])).rowCount === 1
  }
}

function accepted(receipt: Receipt) {
  if (receipt.reason) throw new Fault(409, receipt.reason)
  return receipt
}
