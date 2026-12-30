import { isDeepStrictEqual as same } from 'node:util'
import type { Pool, PoolClient } from 'pg'
import { EvidenceError, verified } from '../adapters/files.js'
import type { Browse, BrowseInput, HistoryRow } from '../contracts/browse.js'
import { authorize } from '../rules/access.js'
import { sameViewer, type ReadOptions, type Visibility } from '../rules/read.js'
import { checkTarget, type Access, type Observation, type Resolve } from '../rules/sources.js'
import { page } from './browse-page.js'
import { atomic, checkRestore, Fault } from './common.js'
import { checkRevision, syncRevisions } from './decisions.js'
import { prHistory } from './pr-history.js'
import { research, attachment } from './research.js'
import { revision } from './revisions.js'
import { Attempt } from './time.js'
import { readLease } from './assignments.js'
import { checkAccepted, status, verifyReads } from './service.js'

const unavailable = () => new Fault(503, 'unavailable')

async function pulls(db: PoolClient, input: BrowseInput, view: Visibility) {
  if (input.op !== 'history' || input.query.kind === 'research' || input.query.run_kind === 'research') return []
  const { issue, pr } = input.query
  if (issue && !view.issue(issue)) return []
  // The original link survives role changes and unlinking. The version on
  // each fact (not this candidate set) decides the final Issue match.
  const { rows } = await db.query<{ pr: number, next_seq: number }>(
    `SELECT pr,next_seq FROM pulls p WHERE repo_id=$1 AND ($2::integer IS NULL OR pr=$2)
      AND ($3::integer IS NULL OR EXISTS (SELECT FROM issue_pr l
        WHERE (l.repo_id,l.pr,l.issue)=(p.repo_id,p.pr,$3))) ORDER BY pr`,
    [input.repo_id, pr, issue])
  return rows.filter(row => view.pr(row.pr))
}

// A PR's receipt counter alone cannot detect another PR changing a shared Issue.
// Re-read the synchronization basis, effective roles and pending versions too.
async function boundaries(db: PoolClient, input: BrowseInput, view: Visibility, observed: Map<number, Observation>) {
  const scope = await pulls(db, input, view)
  const revisions = new Map<number, Awaited<ReturnType<typeof revision>>>()
  for (const { pr } of scope) {
    const source = observed.get(pr)
    if (source && view.pr(pr) === 'full')
      revisions.set(pr, await revision(db, { ...input, pr, op: 'status' }, source.access))
  }
  return { scope, revisions, ...await research(db, input, view) }
}

type Facts = Awaited<ReturnType<typeof prHistory>>

const itemKey = (receipt: string, request: string, item: string) => [receipt, request, item].join('/')

async function unavailableSources(db: PoolClient, access: Access, ids: string[]) {
  // Apply the same source checks as a receipt lookup, including old answers
  // no longer needed by status. Details stay inside the verifier.
  const { rows } = await db.query<Parameters<typeof checkAccepted>[2]>(`
    SELECT operation,receipt_id,target_epoch,
      CASE WHEN operation IN ('answer','request','sync') THEN details ELSE '{}'::jsonb END AS details
    FROM receipts WHERE repo_id=$1 AND pr=$2 AND receipt_id=ANY($3::text[]) AND status=201
      AND operation NOT IN ('start','result')`, [access.identity.repo_id, access.pr, ids])
  const lost = new Set<string>()
  const lostItems = new Set<string>()
  for (const r of rows) {
    try {
      if (r.operation !== 'sync') await checkAccepted(db, access, r)
      else for (const v of await syncRevisions(db, access, r)) {
        try { checkRevision(access, v) }
        catch (error) {
          if (!(error instanceof Fault) || error.status !== 503) throw error
          lostItems.add(itemKey(r.receipt_id, v.request_id, v.item_id))
        }
      }
    } catch (error) {
      if (!(error instanceof Fault) || error.status !== 503) throw error
      lost.add(r.receipt_id)
    }
  }
  return { lost, lostItems }
}

async function permitted(db: PoolClient, facts: Facts, view: Visibility, access: Access) {
  const scope = view.pr(access.pr)
  if (!scope) return []
  const visible = (id: string) => scope === 'full' || scope.has(id)
  const allowed = (r: HistoryRow) => visible(r.receipt_id) && !r.issues?.some(i => !view.issue(i))
  const ids = [...new Set(facts.filter(allowed).flatMap(r => [r.receipt_id, ...r.sources.map(s => s.receipt_id)]).filter(visible))]
  if (!ids.length) return []
  const { lost, lostItems } = await unavailableSources(db, access, ids)
  const readable = (r: HistoryRow) => allowed(r) && !lost.has(r.receipt_id) &&
    !(r.request_id && r.item_id && lostItems.has(itemKey(r.receipt_id, r.request_id, r.item_id)))
  // One registration or sync may cover multiple requests and Issues. A
  // reference to one item does not require visibility of its siblings.
  const candidates = facts.filter(readable)
  const hidden = new Set(facts.filter(r => !readable(r)).map(r => r.receipt_id))
  const items = new Set(candidates.flatMap(r => r.request_id && r.item_id
    ? [itemKey(r.receipt_id, r.request_id, r.item_id)] : []))
  const kept = candidates.filter(row => row.sources.every(({ receipt_id: id, request_id, item_id }) =>
    request_id && item_id ? items.has(itemKey(id, request_id, item_id))
      : visible(id) && !lost.has(id) && !hidden.has(id)))
  const shown = new Set(kept.map(r => r.request_id && r.item_id
    ? itemKey(r.receipt_id, r.request_id, r.item_id) : r.receipt_id))
  // Starts and launches can be readable even when the termination proof is lost.
  const startOf = (r: HistoryRow) => r.start_receipt ?? r.review_request_id ?? r.review_id
  const interrupted = new Set(kept.filter(r =>
    r.action === 'interrupt' || r.action === 'ended' || r.action === 'cancel').map(startOf))
  // A correction after reissue can belong to a different request. Follow
  // its explicit link to the answer, not the original request's item key.
  const corrections = new Set(kept.filter(r => r.corrects_receipt).map(r => r.receipt_id + '/' + r.corrects_receipt))
  function showsSuccessor(row: HistoryRow, next: string) {
    if (row.kind === 'answer') return corrections.has(next + '/' + row.receipt_id)
    return shown.has(row.request_id && row.item_id ? itemKey(next, row.successor_id ?? row.request_id, row.item_id) : next)
  }
  return kept.map(({ sources, ...row }) => {
    if (row.state === 'interrupted' && !interrupted.has(startOf(row))) row.state = 'unknown'
    if (row.successor_receipt && !showsSuccessor(row, row.successor_receipt)) {
      delete row.successor_receipt
      delete row.successor_id
      row.state = 'unknown'
    }
    return row
  })
}

export function reader(pool: Pool, resolve: Resolve, options: ReadOptions, available = () => true): Browse {
  return async input => {
    const { repo_id, token, signal } = input
    const ticket = input.op === 'file' ? undefined : await Attempt.begin(pool)
    const view = await options.resolve(token, repo_id)
    let time = input.op === 'history' && input.query.kind !== 'research' && input.query.run_kind !== 'research' &&
      input.query.pr && view.pr(input.query.pr) === 'full' ? ticket : undefined
    const observed = new Map<number, Observation>()
    const current = () => available() && !signal?.aborted && view.stillCurrent() &&
      [...observed.values()].every(s => s.stillCurrent())
    function check() {
      authorize(view.identity, repo_id, false)
      if (!current()) throw unavailable()
    }
    async function snapshot<T>(read: (db: PoolClient) => Promise<T>) {
      check()
      try {
        return await atomic(pool, async db => {
          await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
          await time?.enter(db)
          await checkRestore(db, view.identity)
          return read(db)
        })
      } catch (error) {
        // Even a diagnostic such as file_expired can identify a record.
        check()
        if (error instanceof Fault && error.status < 500) {
          await atomic(pool, db => checkRestore(db, view.identity))
          if (time) throw time.diagnostic(error)
        }
        throw error
      } finally { check() }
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

    // Resolve direct evidence before taking the snapshot. Only a full PR
    // grant can also infer current status from the complete history.
    const selected = await snapshot(db => pulls(db, input, view))
    for (const { pr } of selected) {
      const source = await resolve(token, repo_id, pr)
      const { access } = source
      sameViewer(view, access.identity)
      if (access.pr !== pr || access.snapshot.base.repo_id !== repo_id) throw new Fault(403, 'forbidden')
      if (view.pr(pr) === 'full') {
        checkTarget(access)
        time = ticket
      }
      observed.set(pr, { access: { ...access, lease: undefined }, stillCurrent: () => source.stillCurrent() })
    }
    const inspect = (db: PoolClient) => boundaries(db, input, view, observed)
    const { result, before } = await snapshot(async db => {
      const before = await inspect(db)
      if (!same(selected, before.scope)) throw unavailable()
      const rows = [...before.runs]
      const stamp = await time?.sample()
      for (const { pr } of before.scope) {
        const source = observed.get(pr)!
        const basis = before.revisions.get(pr)
        if (basis) {
          if (!stamp) throw unavailable()
          source.access.lease = await readLease(db, source.access, stamp)
        }
        const now = basis?.basis
          ? await status(db, { repo_id, pr, token, op: 'status' }, source.access, basis)
          : undefined
        const facts = await prHistory(db, repo_id, pr, now)
        for (const row of await permitted(db, facts, view, source.access)) rows.push(row)
      }
      const approved = rows.map(row => {
        const excerpt = view.excerpt?.(row)
        return excerpt ? { ...row, excerpt } : row
      })
      const { rows: [{ as_of }] } = await db.query('SELECT transaction_timestamp() AS as_of')
      return { result: page(repo_id, input.query, approved, as_of.toISOString()), before }
    })
    if (!same(before, await snapshot(inspect)) || Date.now() >= before.expires) throw unavailable()
    if (time) await verifyReads(pool, [...observed.values()].map(s => s.access).filter(a => a.lease), time)
    check()
    time?.check()
    if (Date.now() >= before.expires) throw unavailable()
    return result
  }
}
