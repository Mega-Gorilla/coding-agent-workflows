import type { PoolClient } from 'pg'
import type { HistoryRow } from '../contracts/browse.js'
import type { Answer, Status } from '../contracts/index.js'
import { interruptionJoin } from './interruptions.js'

type Event = Pick<HistoryRow, 'receipt_id' | 'recorded_at' | 'event_seq' | 'actor' | 'target_epoch' | 'sha'>
type Fact = Omit<HistoryRow, keyof Event | 'pr'>
type Reference = { receipt_id: string, request_id?: string, item_id?: string }
type Projection = HistoryRow & { sources: Reference[] }
type Emit = (receipt: string, fact: Fact, sources: (string | Item | null)[]) => void
type ItemKey = { request_id: string, item_id: string, item_epoch: number }
type Item = ItemKey & {
  issue: number | null, request_kind: string, registration: string,
  prior_epoch: number | null, revision: string | null, corrects_receipt: string | null,
  predecessor: string | null, previous_request: string | null,
  closure: string | null, successor_id: string | null,
}
type Measurement = ItemKey & {
  measurement_id: string, start_receipt: string, measurement_receipt: string | null, result: 'pass' | 'fail' | null,
  interruption: string | null,
}
type Reply = ItemKey & {
  receipt_id: string, answer: Answer['answer'], corrects_receipt: string | null, measurement_receipt: string | null,
}

const answerText = {
  decline: '辞退', accept_measurement: '実測結果を採用', complete_operation: '操作完了', acknowledge: '確認済み',
}
const key = ({ request_id, item_id, item_epoch }: ItemKey) => [request_id, item_id, item_epoch].join('/')

async function itemFacts(db: PoolClient, scope: [string, number], status: Status | undefined, emit: Emit) {
  // The first definition on a reissued request can already be at version 2 or higher.
  // An amendment and a closure have independent links back to their predecessors.
  const { rows: definitions } = await db.query<Item>(`
    SELECT i.request_id,i.item_id,i.item_epoch,i.issue,q.kind AS request_kind,q.receipt_id AS registration,
      v.prior_epoch,v.receipt_id AS revision,v.corrects_receipt,
      old.request_id AS previous_request,old.receipt_id AS predecessor,c.receipt_id AS closure,c.successor_id
    FROM items i JOIN requests q USING(repo_id,pr,request_id)
    LEFT JOIN item_revisions v USING(repo_id,pr,request_id,item_id,item_epoch)
    LEFT JOIN request_closures c USING(repo_id,pr,request_id)
    LEFT JOIN request_closures p ON (p.repo_id,p.pr,p.successor_id)=(q.repo_id,q.pr,q.request_id)
    LEFT JOIN requests old ON (old.repo_id,old.pr,old.request_id)=(p.repo_id,p.pr,p.request_id)
    WHERE i.repo_id=$1 AND i.pr=$2`, scope)
  const { rows: measurements } = await db.query<Measurement>(`
    SELECT m.request_id,m.item_id,m.item_epoch,m.measurement_id,m.start_receipt,r.measurement_receipt,r.result,
      stop.receipt_id AS interruption
    FROM measurements m LEFT JOIN results r USING(repo_id,pr,measurement_id)
    ${interruptionJoin('m', 'start_receipt', 'measurement')}
    WHERE m.repo_id=$1 AND m.pr=$2`, scope)
  const { rows: replies } = await db.query<Reply>(`
    SELECT request_id,item_id,item_epoch,receipt_id,answer,corrects_receipt,measurement_receipt
    FROM answers WHERE repo_id=$1 AND pr=$2`, scope)
  const items = new Map(definitions.map(i => [key(i), i]))
  const revisions = new Map<string, string>()
  const corrections = new Map<string, string>()
  for (const i of definitions) {
    if (i.revision && i.prior_epoch) revisions.set(key({ ...i, item_epoch: i.prior_epoch }), i.revision)
    if (i.revision && i.corrects_receipt) corrections.set(i.corrects_receipt, i.revision)
  }
  for (const r of replies) if (r.corrects_receipt) corrections.set(r.corrects_receipt, r.receipt_id)
  const active = new Map(status?.requests.flatMap(({ request_id, items }) =>
    items.map(i => [key({ ...i, request_id }), i.state] as const)))
  const declined = new Set(status?.declines.map(a => a.receipt_id))
  const answered = new Set(status?.answers.map(a => a.receipt_id))

  function identity({ request_id, item_id, item_epoch, issue, request_kind }: Item) {
    return { request_id, item_id, item_epoch, request_kind, ...(issue && { issues: [issue] }) }
  }
  function state(i: Item) {
    if (!status) return 'unknown'
    if (revisions.has(key(i)) || i.successor_id) return 'superseded'
    if (i.closure) return 'withdrawn'
    return active.get(key(i)) ?? 'unknown'
  }
  for (const i of definitions) {
    const { registration, revision, prior_epoch, predecessor, previous_request, corrects_receipt, closure, successor_id } = i
    const next = revisions.get(key(i))
    const successor = next ?? closure
    const entry = { ...identity(i), state: state(i),
      ...(status && successor && { successor_receipt: successor }),
      ...(status && !next && successor_id && { successor_id }) }
    if (revision && prior_epoch) {
      const previous = items.get(key({ ...i, item_epoch: prior_epoch }))!
      emit(revision, { ...entry, kind: 'revision', action: 'revise', prior_epoch, summary: '項目を改訂',
        ...(corrects_receipt && { corrects_receipt }) }, [previous, corrects_receipt])
    } else if (predecessor && previous_request) {
      const prior = items.get(key({ ...i, request_id: previous_request }))!
      emit(registration, { ...entry, kind: 'request', action: 'reissue', summary: '依頼を再発行',
        previous_request, corrects_receipt: predecessor }, [prior])
    } else {
      emit(registration, { ...entry, kind: 'request', action: 'register', summary: '依頼を登録' }, [])
    }
    if (closure && !successor_id && !next) {
      emit(closure, { ...identity(i), kind: 'request', action: 'withdraw', summary: '依頼を取り下げ',
        corrects_receipt: registration, state: state(i) }, [i])
    }
  }

  const results = new Map<string, Measurement>()
  for (const m of measurements) {
    const { start_receipt, measurement_receipt, result, measurement_id, interruption } = m
    const i = items.get(key(m))!
    const entry = { ...identity(i), kind: 'measurement' as const, run_kind: 'measurement' as const,
      run_id: measurement_id, start_receipt, state: !status ? 'unknown' : interruption ? 'interrupted' : result ?? 'running' }
    emit(start_receipt, { ...entry, action: 'start', summary: '実測を開始' }, [i])
    if (interruption) emit(interruption, { ...entry, action: 'interrupt', summary: '実測を中断' }, [i, start_receipt])
    if (!measurement_receipt || !result) continue
    results.set(measurement_receipt, m)
    emit(measurement_receipt, { ...entry, action: 'result', measurement_receipt, result,
      summary: result === 'pass' ? '実測に合格' : '実測に不合格' }, [i, start_receipt])
  }

  for (const r of replies) {
    const { receipt_id, answer, measurement_receipt, corrects_receipt } = r
    const i = items.get(key(r))!
    const m = measurement_receipt && results.get(measurement_receipt)
    const origin = m && items.get(key(m))
    // A carried refusal can still be effective on the new request or edition.
    // Only its own receipt, not a later answer to the same item, proves this.
    const successor = status && corrections.get(receipt_id)
    const itemState = state(i)
    const current = declined.has(receipt_id) ? 'declined' : answered.has(receipt_id) ? 'answered'
      : successor || itemState === 'answered' || itemState === 'declined' ? 'superseded' : itemState
    emit(receipt_id, { ...identity(i), kind: 'answer', answer, summary: answerText[answer], state: current,
      ...(answer === 'decline' && { reason: 'user_declined' }),
      ...(corrects_receipt && { corrects_receipt }), ...(successor && { successor_receipt: successor }),
      ...(m && measurement_receipt && { run_kind: 'measurement', run_id: m.measurement_id,
        start_receipt: m.start_receipt, measurement_receipt, origin_request: m.request_id }) },
    [i, corrects_receipt, measurement_receipt, ...(m && origin ? [m.start_receipt, origin] : [])])
  }
}

type Verdict = 'approved' | 'changes_requested' | 'needs_user'
const verdictText = { approved: '承認', changes_requested: '修正を依頼', needs_user: '本人に確認' }
type PlanEvent = {
  receipt_id: string, action: 'register' | 'request' | 'result' | 'apply',
  interruption: string | null, stopped_execution: string | null,
  expected_plan: string | null,
  plan_id: string, plan_version: number, previous_plan_id: string | null, successor: string | null,
  review_request_id: string | null, execution_id: string | null, verdict: Verdict | null,
  basis_receipt: string | null, approval_receipt: string | null, from_receipt: string | null,
}

async function planFacts(db: PoolClient, scope: [string, number], current: Status['plan'], emit: Emit) {
  const { rows } = await db.query<PlanEvent>(`
    SELECT e.receipt_id,p.receipt_id AS plan_id,p.plan_version,p.previous_plan_id,n.receipt_id AS successor,
      q.proof->>'expected_plan' AS expected_plan,
      CASE WHEN x.receipt_id IS NOT NULL THEN 'apply' WHEN r.receipt_id IS NOT NULL THEN 'result'
           WHEN q.receipt_id IS NOT NULL THEN 'request' ELSE 'register' END AS action,
      coalesce(q.receipt_id,r.review_request_id,a.review_request_id) AS review_request_id,
      coalesce(r.execution_id,a.execution_id) AS execution_id,r.verdict,
      stop.receipt_id AS interruption,stop.details->>'execution_id' AS stopped_execution,
      coalesce(x.basis_receipt,p.basis_receipt) AS basis_receipt,x.approval_receipt,x.from_receipt
    FROM receipts e
    LEFT JOIN plan_requests q USING(repo_id,pr,receipt_id)
    LEFT JOIN plan_results r USING(repo_id,pr,receipt_id)
    LEFT JOIN plan_applications x USING(repo_id,pr,receipt_id)
    JOIN plans p ON (p.repo_id,p.pr,p.receipt_id)=(e.repo_id,e.pr,coalesce(q.plan_id,r.plan_id,x.plan_id,e.receipt_id))
    LEFT JOIN plans n ON (n.repo_id,n.pr,n.previous_plan_id)=(p.repo_id,p.pr,p.receipt_id)
    LEFT JOIN plan_results a ON (a.repo_id,a.pr,a.receipt_id)=(x.repo_id,x.pr,x.approval_receipt)
    ${interruptionJoin('q', 'receipt_id', 'plan')}
    WHERE e.repo_id=$1 AND e.pr=$2 AND e.status=201 AND e.operation='plan'`, scope)
  // A held status can omit the request and application, but retains its exact
  // cursor. Follow that receipt so an older round never inherits today's state.
  const cursor = current && rows.find(r => r.receipt_id === current.expected_plan)
  const applications = new Map(rows.filter(r => r.from_receipt).map(r => [r.from_receipt, r.receipt_id]))
  const byId = new Map(rows.map(r => [r.receipt_id, r]))
  const renewed = new Map<string, string>()
  for (const r of rows) {
    const prior = r.expected_plan && byId.get(r.expected_plan)
    if (prior && prior.plan_id === r.plan_id && prior.review_request_id)
      renewed.set(prior.review_request_id, r.receipt_id)
  }
  for (const row of rows) {
    const { receipt_id, plan_id, plan_version, previous_plan_id, successor, action, execution_id,
      review_request_id, verdict, approval_receipt, from_receipt, basis_receipt, interruption, stopped_execution } = row
    const replaced = cursor && (cursor.plan_id !== plan_id ||
      review_request_id && review_request_id !== cursor.review_request_id ||
      action === 'apply' && receipt_id !== cursor.receipt_id)
    const state = !current || !cursor ? 'unknown' : interruption ? 'interrupted' : replaced ? 'superseded' : current.state
    const summary = action === 'register' ? '計画を登録' : action === 'request' ? '計画の審査を依頼'
      : action === 'apply' ? '計画の承認を適用' : '計画審査で' + verdictText[verdict!]
    const previous = action === 'register' ? previous_plan_id : null
    const next = (review_request_id && renewed.get(review_request_id)) ||
      (action === 'apply' ? applications.get(receipt_id) ?? successor : successor)
    emit(receipt_id, { kind: 'plan', plan_id, plan_version, action, state, summary,
      ...(previous && { corrects_receipt: previous }), ...(cursor && next && { successor_receipt: next }),
      ...(review_request_id && { review_request_id }), ...(verdict && { verdict }),
      ...(execution_id && { run_kind: 'plan', run_id: execution_id }),
      ...(approval_receipt && { result_receipt: approval_receipt }) },
    [basis_receipt, plan_id, previous, review_request_id, approval_receipt, from_receipt])
    if (interruption) emit(interruption, { kind: 'plan', action: 'interrupt', state, summary: '計画の審査を中断',
      plan_id, plan_version, review_request_id: receipt_id,
      ...(stopped_execution && { run_kind: 'plan', run_id: stopped_execution }) }, [basis_receipt, plan_id, receipt_id])
  }
}

type Review = {
  review_id: string, review_kind: 'code' | 'consistency', previous_id: string | null, successor: string | null,
  code_review_id: string | null, plan_id: string, plan_version: number, inputs: string[],
  launch: string | null, terminal: string | null, execution_id: string | null,
  verdict: Verdict | null, mode: 'result' | 'cancel' | 'ended' | null,
}

async function reviewFacts(db: PoolClient, scope: [string, number], current: Status['reviews'], emit: Emit) {
  const { rows } = await db.query<Review>(`
    SELECT r.review_id,r.kind AS review_kind,r.previous_id,r.code_review_id,r.plan_id,p.plan_version,
      n.review_id AS successor,l.receipt_id AS launch,l.execution_id,t.receipt_id AS terminal,t.verdict,t.mode,
      ARRAY(SELECT DISTINCT i.receipt_id FROM review_inputs i
        WHERE (i.repo_id,i.pr,i.review_id)=(r.repo_id,r.pr,r.review_id)) AS inputs
    FROM reviews r
    LEFT JOIN review_launches l USING(repo_id,pr,review_id)
    LEFT JOIN review_terminals t USING(repo_id,pr,review_id)
    JOIN plans p ON (p.repo_id,p.pr,p.receipt_id)=(r.repo_id,r.pr,r.plan_id)
    LEFT JOIN reviews n ON (n.repo_id,n.pr,n.kind,n.previous_id)=(r.repo_id,r.pr,r.kind,r.review_id)
    WHERE r.repo_id=$1 AND r.pr=$2`, scope)
  for (const r of rows) {
    const { review_id, review_kind, previous_id, code_review_id, plan_id, plan_version, inputs, successor,
      launch, execution_id, terminal, verdict, mode } = r
    const latest = current?.[review_kind]
    const state = !latest ? 'unknown' : latest.review_id === review_id ? latest.state : 'superseded'
    const entry = { kind: 'review' as const, review_id, review_kind, plan_id, plan_version, state,
      ...(code_review_id && { code_review_id }), ...(latest && successor && { successor_receipt: successor }) }
    const title = review_kind === 'code' ? 'コード審査' : '整合性審査'
    const evidence = [...inputs, review_id, code_review_id, previous_id]
    emit(review_id, { ...entry, action: 'start', summary: title + 'を開始',
      ...(previous_id && { corrects_receipt: previous_id }) }, evidence)
    const run = execution_id ? { run_kind: 'review' as const, run_id: execution_id } : {}
    if (launch) emit(launch, { ...entry, ...run, action: 'launch', summary: title + 'を起動' }, evidence)
    if (terminal && mode) {
      const conclusion = verdict ? 'で' + verdictText[verdict] : mode === 'cancel' ? 'を取り消し' : 'を中断'
      emit(terminal, { ...entry, ...run, action: mode, summary: title + conclusion,
        ...(verdict && { verdict }) }, [...evidence, launch])
    }
  }
}

type Report = {
  report_id: string, previous_id: string | null, successor: string | null, inputs: string[],
  code_review_id: string, consistency_review_id: string, plan_id: string, plan_version: number,
}

async function reportFacts(db: PoolClient, scope: [string, number], current: Status['report'] | undefined, emit: Emit) {
  const { rows } = await db.query<Report>(`
    SELECT r.report_id,r.previous_id,n.report_id AS successor,r.code_review_id,r.consistency_review_id,
      p.receipt_id AS plan_id,p.plan_version,
      ARRAY(SELECT DISTINCT i.receipt_id FROM report_inputs i
        WHERE (i.repo_id,i.pr,i.report_id)=(r.repo_id,r.pr,r.report_id)) AS inputs
    FROM reports r
    JOIN report_inputs b ON (b.repo_id,b.pr,b.report_id)=(r.repo_id,r.pr,r.report_id) AND b.role='plan'
    JOIN plans p ON (p.repo_id,p.pr,p.receipt_id)=(b.repo_id,b.pr,b.receipt_id)
    LEFT JOIN reports n ON (n.repo_id,n.pr,n.previous_id)=(r.repo_id,r.pr,r.report_id)
    WHERE r.repo_id=$1 AND r.pr=$2`, scope)
  for (const r of rows) {
    const { report_id, previous_id, successor, plan_id, plan_version, code_review_id, consistency_review_id, inputs } = r
    const state = !current ? 'unknown' : current.report_id === report_id ? current.state : 'superseded'
    emit(report_id, { kind: 'report', report_id, plan_id, plan_version, code_review_id, consistency_review_id,
      action: 'register', summary: '資料を登録', state, ...(previous_id && { corrects_receipt: previous_id }),
      ...(current && successor && { successor_receipt: successor }) }, [...inputs, previous_id])
  }
}

// The caller checks direct evidence for each row before filtering or counting.
// Omit current status and forward links together if that check cannot cover the full PR.
export async function prHistory(db: PoolClient, repo: string, pr: number, status: Status | undefined) {
  const scope: [string, number] = [repo, pr]
  type Recorded = Event & { requirements: number[], checked_at: string | null }
  const { rows } = await db.query<Recorded>(`
    SELECT e.receipt_id,e.event_seq,e.actor,e.target_epoch,t.snapshot#>>'{head,sha}' AS sha,
      to_char(e.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_at,
      CASE WHEN e.operation='sync' THEN e.details->>'checked_at' END AS checked_at,
      ARRAY(SELECT jsonb_object_keys(t.snapshot->'requirements')::int ORDER BY 1) AS requirements
    FROM receipts e JOIN targets t USING(repo_id,pr,target_epoch)
    WHERE e.repo_id=$1 AND e.pr=$2 AND e.status=201`, scope)
  const accepted = new Map(rows.map(row => [row.receipt_id, row]))
  const projected: Projection[] = []
  const emit: Emit = (receipt, fact, evidence) => {
    const stored = accepted.get(receipt)
    // Multiple items can be revised by the same sync. Preserve each binding,
    // including both the measurement origin and the destination of an answer.
    const sources: Reference[] = []
    for (const ref of evidence) {
      if (typeof ref === 'string') {
        if (ref !== receipt) sources.push({ receipt_id: ref })
      } else if (ref) {
        for (const id of [ref.registration, ref.revision]) {
          if (id && id !== receipt) sources.push({ receipt_id: id, request_id: ref.request_id, item_id: ref.item_id })
        }
      }
    }
    if (!stored || !sources.every(s => accepted.has(s.receipt_id))) return
    const { requirements, checked_at: checked, sha, ...event } = stored
    // Historic observations may use explicit offsets. Never infer a missing
    // time zone from the API host or replace the check time by the receipt.
    const checked_at = checked && /(?:Z|[+-]\d\d:\d\d)$/.test(checked) && Number.isFinite(Date.parse(checked))
      ? new Date(checked).toISOString() : undefined
    // Only PR-wide evidence is bound to the entire requirement set. Individual
    // item records take their affiliation from the exact definition in force.
    const issues = fact.item_id ? fact.issues : requirements
    // The target hash comes from a separate sync record, outside a partial grant.
    projected.push({ ...event, ...fact, pr, sources, ...(status && { sha }), ...(issues?.length && { issues }),
      ...(checked_at && { checked_at }) })
  }
  await itemFacts(db, scope, status, emit)
  await planFacts(db, scope, status?.plan, emit)
  await reviewFacts(db, scope, status?.reviews, emit)
  await reportFacts(db, scope, status?.report, emit)
  return projected
}
