import type { PoolClient } from 'pg'
import type { Evidence } from '../adapters/files.js'
import type { BrowseInput, HistoryRow } from '../contracts/browse.js'
import type { Visibility } from '../rules/read.js'
import { Fault } from './common.js'
import { sharedWith } from './history.js'

// Both operations start from the same explicit run relation. An Issue link
// alone is never sufficient for looking up research from a particular PR.
const runs = `
  FROM work_receipts s JOIN work_items w USING (repo_id,issue,work_id)
  LEFT JOIN work_receipts r ON r.repo_id=s.repo_id AND r.run_id=s.run_id AND r.operation='result'
  LEFT JOIN evidence_files f ON (f.repo_id,f.issue,f.run_id,f.receipt_id)=(r.repo_id,r.issue,r.run_id,r.receipt_id)
  WHERE s.repo_id=$1 AND s.operation='start' AND s.reason IS NULL
    AND ($2::integer IS NULL OR s.issue=$2)
    AND ($3::integer IS NULL OR ${sharedWith('$3')})
    AND ($4::uuid IS NULL OR s.run_id=$4)`

type Research = {
  issue: number, run_id: string, condition_version: string, start_receipt: string,
  result_receipt: string | null, actor: string, recorded_at: string, event_seq: number,
  outcome: 'found' | 'absent' | null, files: { id: string, expires: number }[], log_failed: boolean
}

function visible(view: Visibility, row: Pick<Research, 'issue' | 'run_id' | 'start_receipt' | 'result_receipt'>, pr?: number) {
  const allowed = (id: string) => view.research(row.issue, row.run_id, id) &&
    (!pr || view.research(row.issue, row.run_id, id, pr))
  return view.issue(row.issue) && allowed(row.start_receipt) && (!row.result_receipt || allowed(row.result_receipt))
}

export async function research(db: PoolClient, input: BrowseInput, view: Visibility) {
  let expires = Infinity
  if (input.op !== 'history') return { runs: [], expires }
  const { issue, pr, run_kind, run_id, kind } = input.query
  if ((kind && kind !== 'research') || (run_kind && run_kind !== 'research') ||
      (pr && !view.pr(pr)) || (issue && !view.issue(issue))) return { runs: [], expires }
  const { rows } = await db.query<Research>(`
    SELECT s.issue,s.run_id,w.condition_version,s.receipt_id AS start_receipt,r.receipt_id AS result_receipt,
      coalesce(r.actor,s.actor) AS actor,coalesce(r.event_seq,s.event_seq) AS event_seq,r.outcome,
      r.log_error IS NOT NULL AS log_failed,
      to_char(coalesce(r.recorded_at,s.recorded_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_at,
      coalesce(jsonb_agg(jsonb_build_object('id',f.file_id,'expires',extract(epoch FROM f.expires_at)*1000)
        ORDER BY f.kind) FILTER (WHERE f.expires_at>statement_timestamp()),'[]') AS files
    ${runs}
    GROUP BY s.repo_id,s.issue,s.receipt_id,w.condition_version,r.repo_id,r.issue,r.receipt_id
    ORDER BY s.issue,s.event_seq`, [input.repo_id, issue, pr, run_id])
  const visibleRuns = rows.filter(r => visible(view, r, pr)).map<HistoryRow>(r => {
    const { issue, run_id, condition_version, start_receipt, result_receipt, actor, recorded_at, event_seq, outcome } = r
    const file_ids = r.files.filter(f => view.file(f.id)).map(f => {
      expires = Math.min(expires, f.expires)
      return f.id
    })
    return {
      issue, ...(pr && { pr }), run_id, condition_version, start_receipt, actor, recorded_at, event_seq,
      kind: 'research', run_kind: 'research', state: outcome ?? 'running', receipt_id: result_receipt ?? start_receipt,
      ...(r.log_failed && { reason: '任意ログの保存に失敗' }),
      ...(result_receipt && { result_receipt }), ...(file_ids.length && { file_ids }),
      summary: outcome === 'found' ? '調査で該当あり' : outcome === 'absent' ? '調査で該当なし' : '調査中',
    }
  })
  return { runs: visibleRuns, expires }
}

type FileInput = Extract<BrowseInput, { op: 'file' }>
type FileRow = Evidence & Pick<Research, 'issue' | 'run_id' | 'start_receipt' | 'result_receipt'> &
  { expires: string, live: boolean }

export async function attachment(db: PoolClient, input: FileInput, view: Visibility) {
  const { issue, pr, run_id, receipt_id } = input.query
  const hidden = new Fault(404, 'not_found')
  if ((pr && !view.pr(pr)) || !view.issue(issue) || !view.file(input.file_id)) throw hidden
  const { rows: [row] } = await db.query<FileRow>(`
    SELECT s.issue,s.run_id,s.receipt_id AS start_receipt,r.receipt_id AS result_receipt,
      f.file_id,f.storage_key,f.kind,f.format,f.stored_bytes,f.sha256,
      (extract(epoch FROM f.expires_at)*1000)::text AS expires, f.expires_at>clock_timestamp() AS live
    ${runs} AND r.receipt_id=$5 AND f.file_id=$6`,
    [input.repo_id, issue, pr, run_id, receipt_id, input.file_id])
  if (!row || !visible(view, row, pr)) throw hidden
  if (!row.live) throw new Fault(409, 'file_expired')
  return row
}
