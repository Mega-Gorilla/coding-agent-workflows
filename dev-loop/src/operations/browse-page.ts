import type { BrowsePage, HistoryQuery, HistoryRow } from '../contracts/browse.js'
import { digest, Fault } from './common.js'

function matches(row: HistoryRow, q: HistoryQuery) {
  return (!q.issue || row.issue === q.issue || row.issues?.includes(q.issue)) &&
    (!q.from || row.recorded_at >= q.from) && (!q.to || row.recorded_at < q.to) &&
    (!q.actor || q.actor === row.actor) && (!q.kind || q.kind === row.kind) &&
    (!q.run_kind || (q.run_kind === row.run_kind && q.run_id === row.run_id)) &&
    (!q.answer || q.answer === row.answer) && (!q.state || q.state === row.state) &&
    (!q.q || row.summary.includes(q.q) || row.reason?.includes(q.q) || row.excerpt?.includes(q.q))
}

// Keep timestamp precision. One sync receipt may revise equal item names on
// different requests. Use the start ID to identify a research run throughout.
function key(row: HistoryRow) {
  return JSON.stringify([row.recorded_at, row.pr ? 'pr' : 'issue', row.pr ?? row.issue,
    row.event_seq, row.kind === 'research' ? row.start_receipt : row.receipt_id,
    row.kind, row.request_id, row.item_id, row.item_epoch])
}

export function page(repo: string, query: HistoryQuery, visible: HistoryRow[], as_of: string): BrowsePage {
  const { limit = 20, after, ...filter } = query
  const rows = visible.filter(row => matches(row, query)).map(row => ({ row, key: key(row) }))
  rows.sort((a, b) => {
    if (a.row.recorded_at !== b.row.recorded_at) return a.row.recorded_at > b.row.recorded_at ? -1 : 1
    return Number(!!a.row.pr) - Number(!!b.row.pr) ||
      (a.row.pr ?? a.row.issue!) - (b.row.pr ?? b.row.issue!) ||
      a.row.event_seq - b.row.event_seq || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  })
  // A cursor only locates a previously visible row; it never grants access.
  const binding = digest({ v: 1, repo, filter, limit })
  const stamp = after || rows.length > limit ? digest(rows) : ''
  const cursor = (k: string) => Buffer.from(JSON.stringify([binding, stamp, k])).toString('base64url')
  let start = 0
  if (after) {
    const invalid = new Fault(400, 'invalid_input')
    let parsed: unknown
    try { parsed = JSON.parse(Buffer.from(after, 'base64url').toString()) } catch { throw invalid }
    if (!Array.isArray(parsed) || parsed.length !== 3 || parsed[0] !== binding ||
        typeof parsed[1] !== 'string' || !/^[a-f0-9]{64}$/.test(parsed[1]) ||
        typeof parsed[2] !== 'string' || !parsed[2]) throw invalid
    if (parsed[1] !== stamp) throw new Fault(409, 'restart_search')
    start = rows.findIndex(r => r.key === parsed[2]) + 1
    if (!start || cursor(rows[start - 1].key) !== after) throw invalid
  }
  const items = rows.slice(start, start + limit).map(r => r.row)
  const next = start + limit < rows.length ? cursor(rows[start + limit - 1].key) : null
  return { items, next, total: rows.length, as_of }
}
