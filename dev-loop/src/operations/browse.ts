import { isDeepStrictEqual as same } from 'node:util'
import type { Pool, PoolClient } from 'pg'
import { EvidenceError, verified } from '../adapters/files.js'
import type { Browse, BrowseInput, HistoryRow } from '../contracts/browse.js'
import { authorize } from '../rules/access.js'
import { sameViewer, type ReadOptions, type Visibility } from '../rules/read.js'
import { checkTarget, type Observation, type Resolve } from '../rules/sources.js'
import { page } from './browse-page.js'
import { atomic, checkRestore, Fault } from './common.js'
import { prHistory } from './pr-history.js'
import { research, attachment } from './research.js'
import { revision } from './revisions.js'
import { status } from './service.js'

const unavailable = () => new Fault(503, 'unavailable')

async function pulls(db: PoolClient, input: BrowseInput, view: Visibility) {
  if (input.op !== 'history' || input.query.kind === 'research' || input.query.run_kind === 'research') return []
  const { rows } = await db.query<{ pr: number, next_seq: number }>(
    'SELECT pr,next_seq FROM pulls WHERE repo_id=$1 AND ($2::integer IS NULL OR pr=$2) ORDER BY pr',
    [input.repo_id, input.query.pr])
  return rows.filter(row => view.pr(row.pr))
}

// A PR's receipt counter alone cannot detect another PR changing a shared Issue.
// Re-read the synchronization basis, effective roles and pending versions too.
async function boundaries(db: PoolClient, input: BrowseInput, view: Visibility, observed: Map<number, Observation>) {
  const scope = await pulls(db, input, view)
  const revisions = new Map<number, Awaited<ReturnType<typeof revision>>>()
  for (const { pr } of scope) {
    const source = observed.get(pr)
    if (source) revisions.set(pr, await revision(db, { ...input, pr, op: 'status' }, source.access))
  }
  return { scope, revisions, runs: await research(db, input, view) }
}

function permitted(facts: Awaited<ReturnType<typeof prHistory>>, view: Visibility,
                   scope: 'full' | ReadonlySet<string>) {
  // A correction can refer back to a decision on a different Issue. Check
  // that reference even when the current item itself is readable.
  const hidden = new Set(facts.filter(r => r.issues?.some(i => !view.issue(i))).map(r => r.receipt_id))
  const readable = (id: string) => !hidden.has(id) && (scope === 'full' || scope.has(id))
  const result: HistoryRow[] = []
  for (const { sources, ...row } of facts) {
    if (row.issues?.some(i => !view.issue(i)) || (scope !== 'full' && !scope.has(row.receipt_id))) continue
    if (sources.every(readable)) result.push(row)
  }
  return result
}

export function reader(pool: Pool, resolve: Resolve, options: ReadOptions, available = () => true): Browse {
  return async input => {
    const { repo_id, token, signal } = input
    const view = await options.resolve(token, repo_id)
    const observed = new Map<number, Observation>()
    const current = () => available() && !signal?.aborted && view.stillCurrent() &&
      [...observed.values()].every(s => s.stillCurrent())
    function check() {
      authorize(view.identity, repo_id, false)
      if (!current()) throw unavailable()
    }
    async function snapshot<T>(read: (db: PoolClient) => Promise<T>) {
      check()
      const result = await atomic(pool, async db => {
        await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
        await checkRestore(db, view.identity)
        return read(db)
      })
      check()
      return result
    }

    if (input.op === 'file') {
      const lookup = (db: PoolClient) => attachment(db, input, view)
      const file = await snapshot(lookup)
      // No open transaction while verifying potentially large or damaged files.
      const content = await verified(options.root, file, input.query.run_id, signal).catch(error => {
        if (error instanceof EvidenceError) return error
        throw error
      })
      if (!same(file, await snapshot(lookup))) throw unavailable()
      if (content instanceof EvidenceError) throw new Fault(422, content.code)
      const stillCurrent = () => current() && Date.now() < Math.min(view.identity.expires, Number(file.expires))
      if (!stillCurrent()) throw unavailable()
      return { ...content, stillCurrent }
    }

    // Resolve remote observations before acquiring a read snapshot. A scoped
    // reader can see direct facts but cannot infer status from a partial PR.
    const selected = await snapshot(db => pulls(db, input, view))
    for (const { pr } of selected) {
      if (view.pr(pr) !== 'full') continue
      const source = await resolve(token, repo_id, pr)
      const { access } = source
      sameViewer(view, access.identity)
      if (access.pr !== pr || access.snapshot.base.repo_id !== repo_id) throw new Fault(403, 'forbidden')
      checkTarget(access)
      const active = access.owner.expires > Date.now()
      observed.set(pr, { access, stillCurrent: () => source.stillCurrent() && active === (access.owner.expires > Date.now()) })
    }
    const inspect = (db: PoolClient) => boundaries(db, input, view, observed)
    const { result, before } = await snapshot(async db => {
      const before = await inspect(db)
      if (!same(selected, before.scope)) throw unavailable()
      const rows = [...before.runs]
      for (const { pr } of before.scope) {
        const source = observed.get(pr)
        const basis = before.revisions.get(pr)
        const now = source && basis?.basis
          ? await status(db, { repo_id, pr, token, op: 'status' }, source.access, basis)
          : undefined
        const scope = view.pr(pr)!
        const facts = await prHistory(db, repo_id, pr, now)
        for (const row of permitted(facts, view, scope)) rows.push(row)
      }
      const approved = rows.map(row => {
        const reason = view.excerpt?.(row)
        return reason && !row.reason ? { ...row, reason } : row
      })
      const { rows: [{ as_of }] } = await db.query('SELECT transaction_timestamp() AS as_of')
      return { result: page(repo_id, input.query, approved, as_of.toISOString()), before }
    })
    if (!same(before, await snapshot(inspect))) throw unavailable()
    return result
  }
}
