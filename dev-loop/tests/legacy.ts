import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Client } from 'pg'
import { updates, type Body, type Op, type Receipt } from '../src/contracts/index.js'
import type { Identity } from '../src/rules/access.js'
import { Fixtures, token } from './fixtures.js'
import capture from './legacy-007.json' with { type: 'json' }

export const legacyDetails = ({ kind, answer, ...stored }: Partial<Receipt>) => stored
type Call = { pr: number, op: Op, id?: string, body: Body, accepted: Receipt, principal?: Omit<Identity, 'expires'> }

// Use only the fixed 007 service capture. Rehydrate the independent simulated
// sources in memory, never by reading the database being tested.
export async function legacy(db: Client, prefix: number, pending = false) {
  assert.equal(capture.base, 'fdf983aded115b0ff1807f7e95405018ec20370b')
  const pr = prefix === 3 || prefix === 4 ? prefix : 7
  const fixture = new Fixtures()
  const { snapshot } = capture.targets.find(t => t.pr === pr)!
  const { source_revision, ...view } = snapshot
  fixture.state.snapshot = structuredClone(view)
  fixture.targets.set(pr, structuredClone(snapshot))
  function restore<K, V>(map: Map<K, V>, entries: unknown[]) {
    for (const [k, v] of structuredClone(entries) as [K, V][]) map.set(k, v)
  }
  restore(fixture.decisions, capture.decisions)
  if (prefix >= 5) {
    restore(fixture.plans.records, capture.planProofs)
    restore(fixture.plans.trails, capture.trails)
  }
  if (prefix >= 6) {
    restore(fixture.reviews.records, capture.reviewProofs)
    restore(fixture.reviews.posts, capture.posts)
    restore(fixture.reviews.replies, capture.replies)
  }
  if (prefix === 7 && !pending) {
    restore(fixture.reports.records, capture.bundles)
    for (const bundle of fixture.reports.records.values()) fixture.reports.checks.set(pr, bundle.checks)
  }

  // The same 007 PR supplies the earlier schema prefixes. Stop before
  // plan/review/report operations absent from each prefix. For the unfinished
  // run stop at the final launch, before the consistency verdict arrived.
  const calls = (capture.calls as Call[]).filter(c => c.pr === pr)
  const last = pending ? 'review_launch' : prefix < 5 ? 'answer' :
    prefix === 5 ? 'plan' : prefix === 6 ? 'review_result' : 'report'
  const end = calls.findLast(c => c.op === last)!.accepted.event_seq
  const records = calls.slice(0, end).map(({ op, id, body, accepted, principal }) => {
    const path = updates.find(update => update.op === op)!.path.replace(':id', id ?? '')
    const credential = principal ? randomUUID() : token
    if (principal) fixture.launchers.set(credential, { ...fixture.state.identity, ...principal })
    return { op, path, body, accepted, credential }
  })
  const planTables = prefix >= 5 ? ['plans', 'plan_requests', 'plan_results', 'plan_applications'] as const : []
  const reviewTables = prefix >= 6
    ? ['reviews', 'review_inputs', 'review_launches', 'review_terminals', 'review_findings'] as const : []
  const reportTables = prefix === 7 && !pending ? ['reports', 'report_inputs'] as const : []
  for (const name of ['repositories', 'pulls', 'receipts', 'targets', 'requests', 'items', 'measurements',
                      'results', 'answers', ...planTables, ...reviewTables, ...reportTables] as const) {
    // Extract writable columns only, including the old answer shapes in 002–003.
    const { rows: [{ columns }] } = await db.query(`
      SELECT string_agg(quote_ident(column_name), ',' ORDER BY ordinal_position) AS columns
      FROM information_schema.columns
      WHERE table_schema='public' AND table_name=$1 AND is_generated='NEVER'`, [name])
    let rows: object[] = capture[name].filter(row => !('pr' in row) || row.pr === pr)
    if (name === 'pulls') rows = rows.map(row => ({ ...row, next_seq: end + 1 }))
    if (name === 'receipts') rows = capture.receipts.filter(r => r.pr === pr && r.event_seq <= end).map(row => {
      const details = row.details as Partial<Receipt>
      if (prefix < 4 && row.operation === 'sync')
        return { ...row, details: { sha: details.sha, checked_at: details.checked_at } }
      return prefix === 2 ? { ...row, details: legacyDetails(details) } : row
    })
    if (pending && name === 'review_terminals')
      rows = capture.review_terminals.filter(r => r.pr === pr && r.receipt_id !== calls[end].accepted.receipt_id)
    await db.query(`INSERT INTO ${name} (${columns}) SELECT ${columns} FROM json_populate_recordset(NULL::${name},$1)`,
      [JSON.stringify(rows)])
  }
  return { fixture, pr, records, planTables, reviewTables, reportTables }
}
