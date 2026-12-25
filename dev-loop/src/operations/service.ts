import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Pool, PoolClient } from 'pg'
import type { Input, Receipt, Result, Service, Status } from '../contracts/index.js'
import { authorize } from '../rules/access.js'
import { checkOwner, checkTarget, currentOwner, requireSource, type Access, type Observation, type Resolve, type Snapshot } from '../rules/sources.js'
import { atomic, checkRestore, CommitUnknown, Fault } from './common.js'
import { prepare } from './records.js'

type Stored = Omit<Receipt, 'duplicate' | 'outcome' | 'recorded_at'> & {
  recorded_at: Date, status: number, fingerprint: string, details: Partial<Receipt>
}

function view(row: Stored, duplicate: boolean): Receipt {
  const { receipt_id, command_id, actor, operation, event_seq, target_epoch } = row
  return {
    receipt_id, command_id, actor, operation, event_seq, target_epoch, duplicate,
    recorded_at: row.recorded_at.toISOString(),
    outcome: row.status === 201 ? 'accepted' : 'rejected', ...row.details,
  }
}

function fingerprint(input: Input, access: Access) {
  const { repo_id, pr, op, id, body } = input
  const { actor, session, device } = access.identity
  const ordered = JSON.stringify({ repo_id, pr, op, id, body, actor, session, device },
    (_, v) => v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
  return createHash('sha256').update(ordered).digest('hex')
}

async function previous(db: PoolClient, input: Input, access: Access): Promise<Result | undefined> {
  const { repo_id, pr, body } = input
  const { rows: [row] } = await db.query<Stored>(`
    SELECT * FROM receipts WHERE repo_id=$1 AND pr=$2
      AND (command_id=$3 OR receipt_id=$4)`,
    [repo_id, pr, body?.command_id ?? input.command, body ? null : input.id])
  if (!row) return
  if (body && row.fingerprint !== fingerprint(input, access)) throw new Fault(409, 'conflict')
  if (row.operation === 'answer' && row.status === 201) requireSource(access, row.target_epoch, row.details)
  return { status: 200, data: view(row, Boolean(body)) }
}

async function revision(db: PoolClient, input: Input, snapshot: Snapshot) {
  const scope = [input.repo_id, input.pr]
  const { rows: [target] } = await db.query(`
    SELECT target_epoch, snapshot FROM targets WHERE repo_id=$1 AND pr=$2
    ORDER BY target_epoch DESC LIMIT 1`, scope)
  const { rows } = await db.query(`
    SELECT issue, condition_version FROM issue_pr JOIN issues USING(repo_id,issue)
    WHERE repo_id=$1 AND pr=$2 AND role='requirement'`, scope)
  const required = Object.fromEntries(rows.map(r => [r.issue, r.condition_version]))
  const mismatch = !isDeepStrictEqual(required, snapshot.requirements)
  if ((!target && mismatch) || rows.some(row => !snapshot.requirements[row.issue])) {
    throw new Fault(503, 'unavailable')
  }
  // Once an intervening change is recorded, 2A cannot adjudicate a return
  // to the original SHA. Leave it blocked for the revision logic in 2B.
  const held = target && (await db.query(`
    SELECT 1 FROM receipts WHERE repo_id=$1 AND pr=$2
      AND details->>'error'='target_changed' LIMIT 1`, scope)).rowCount
  return { epoch: Number(target?.target_epoch ?? 0),
    changed: Boolean(target && (held || mismatch || !isDeepStrictEqual(target.snapshot, snapshot))) }
}

async function status(db: PoolClient, input: Input, access: Access,
                      epoch: number, changed: boolean): Promise<Status> {
  if (!epoch) throw new Fault(404, 'not_found')
  const { repo_id, pr } = input
  const { identity, owner, snapshot, checked_at } = access
  const { rows } = await db.query(`
    SELECT i.request_id, i.item_id, i.item_epoch, i.required, a.receipt_id, a.decision_ref,
      a.measurement_receipt, m.start_receipt, m.request_id AS origin_request, m.sha
    FROM requests q JOIN items i USING(repo_id, pr, request_id)
      LEFT JOIN answers a USING(repo_id, pr, request_id, item_id, item_epoch)
      LEFT JOIN results r USING(repo_id, pr, measurement_receipt)
      LEFT JOIN measurements m USING(repo_id, pr, measurement_id)
    WHERE q.repo_id=$1 AND q.pr=$2 AND q.target_epoch=$3 ORDER BY i.request_id, i.item_id`,
    [repo_id, pr, epoch])
  const answers: Status['answers'] = []
  const blockers: Status['blockers'] = []
  if (changed) blockers.push({ code: 'target_changed', source: 'target', until: 'recheck_target' })
  for (const { required, ...item } of rows) {
    if (item.receipt_id && !changed) {
      requireSource(access, epoch, item)
      answers.push(item)
    } else if (required) blockers.push({ code: 'unanswered',
      source: item.request_id + '/' + item.item_id, until: 'explicit_answer' })
  }
  const canWrite = !changed && currentOwner(access) && identity.write && identity.role === 'implementer'
  const writes = ['request', 'start', 'result', 'answer']
  return { repo_id, pr, target_epoch: epoch, head: snapshot.head, base: snapshot.base,
    merge_base: snapshot.merge_base, checked_at, generation: owner.generation, owner: owner.actor,
    answers, blockers, allowed: ['inspect', ...canWrite ? writes : []],
    blocked: ['review', 'post', 'merge', ...canWrite ? [] : writes] }
}

class ObservationChanged extends Error {}

async function execute(db: PoolClient, input: Input, observed: Observation, lookupOnly: boolean): Promise<Result> {
  const { access } = observed
  const { body, repo_id, pr, op } = input
  const { identity, snapshot } = access
  const scope = [repo_id, pr]
  const read = !body || lookupOnly
  if (read) await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
  let seq: number | undefined
  if (!read) {
    // A command can precede the first successful sync. Its rejection also
    // needs a stable PR-scoped receipt, without inventing a target version.
    const lock = async () => (await db.query(
      'SELECT next_seq FROM pulls WHERE repo_id=$1 AND pr=$2 FOR UPDATE', scope)).rows[0]?.next_seq
    seq = await lock()
    if (seq === undefined) {
      await db.query('INSERT INTO repositories VALUES ($1) ON CONFLICT DO NOTHING', [repo_id])
      await db.query('INSERT INTO pulls (repo_id,pr) VALUES ($1,$2) ON CONFLICT DO NOTHING', scope)
      seq = await lock()
    }
  }
  // Check again after waiting for the parent row. No external calls in the transaction.
  if (!observed.stillCurrent()) throw new ObservationChanged()
  authorize(identity, repo_id, false)
  await checkRestore(db, identity)
  if (op !== 'status') {
    const old = await previous(db, input, access)
    if (old) return old
    if (lookupOnly) throw new Fault(503, 'unavailable')
    if (op === 'receipt') throw new Fault(404, 'not_found')
  }
  const { epoch, changed } = await revision(db, input, snapshot)
  if (!body) return { status: 200, data: await status(db, input, access, epoch, changed) }
  authorize(identity, repo_id, true)
  checkOwner(access, body)
  const id = randomUUID()
  let code = 201
  let details: Partial<Receipt>
  let save: (() => Promise<void>) | undefined
  try {
    if (changed) throw new Fault(409, 'target_changed')
    if (body.target_epoch !== epoch || (!epoch && op !== 'sync')) throw new Fault(409, 'stale_source')
    const change = await prepare(db, input, access, epoch, id)
    details = change.details
    save = change.save
  } catch (error) {
    if (!(error instanceof Fault) || ![409, 422].includes(error.status)) throw error
    code = error.status
    details = { error: error.code }
  }
  const { rows: [row] } = await db.query<Stored>(`
    INSERT INTO receipts (repo_id, pr, receipt_id, command_id, event_seq, actor, operation,
      fingerprint, target_epoch, status, details)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [...scope, id, body.command_id, seq, identity.actor, op, fingerprint(input, access),
     code === 201 ? epoch || 1 : epoch, code, details])
  await save?.()
  await db.query('UPDATE pulls SET next_seq=next_seq+1 WHERE repo_id=$1 AND pr=$2', scope)
  return { status: code, data: view(row, false) }
}

export function service(pool: Pool, resolve: Resolve): Service {
  return async input => {
    async function attempt(lookupOnly: boolean, refresh = true): Promise<Result> {
      const { repo_id, pr, token } = input
      const observed = await resolve(token, repo_id, pr)
      const { access } = observed
      authorize(access.identity, repo_id, false)
      checkTarget(access)
      if (access.pr !== pr || access.snapshot.base.repo_id !== repo_id) throw new Fault(403, 'forbidden')
      try {
        return await atomic(pool, async db => {
          const result = await execute(db, input, observed, lookupOnly)
          if (!observed.stillCurrent()) throw new ObservationChanged()
          // The insert itself may have waited after the first ownership check.
          // Replays (200) only read a previous receipt, even after a handoff.
          const write = result.status === 200 ? undefined : input.body
          authorize(access.identity, repo_id, Boolean(write))
          if (write) checkOwner(access, write)
          return result
        })
      } catch (error) {
        if (refresh && error instanceof ObservationChanged) return attempt(lookupOnly, false)
        throw error
      }
    }
    try {
      return await attempt(false).catch(error => {
        if (input.body && error instanceof CommitUnknown) return attempt(true)
        throw error
      })
    } catch (error) {
      if (error instanceof Fault) return { status: error.status, data: { error: error.code } }
      return { status: 503, data: { error: 'unavailable' } }
    }
  }
}
