// To regenerate legacy-007.json, run this file with DL_OLD_DIST pointing at
// fdf983a's compiled dev-loop/dist, DL_PG_BIN at PostgreSQL 17 and DL_TMP
// at an isolated scratch directory. All writes use the old service and a
// disposable cluster. Save the simulated grants, never the bearer tokens.
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Pool } from 'pg'

const load = name => import(pathToFileURL(join(process.env.DL_OLD_DIST, name + '.js')))
const { cluster } = await load('tests/postgres')
const { migrate, verifiedSql } = await load('src/adapters/migrations')
const { service } = await load('src/operations/service')
const { Fixtures, answer, current, decision, item, one, repo, request, token, two } = await load('tests/fixtures')
const { apply, assignment, completion, examplePlan } = await load('tests/plan-fixtures')
const { round } = await load('tests/review-fixtures')
const { report } = await load('tests/report-fixtures')
assert.equal((await verifiedSql()).length, 7)

const pg = await cluster()
const pool = new Pool({ ...pg.app, max: 1 })
try {
  await migrate(pg.migrator)
  // Deliberately collide with the generation of the first real 008 claim.
  current.generation = 1
  const f = new Fixtures()
  const send = service(pool, f.resolve)
  const calls = []
  for (const pr of [3, 4, 7]) {
    f.state.snapshot.head.ref = 'refs/heads/legacy-' + pr
    const status = async () => (await send({ repo_id: repo, pr, token, op: 'status' })).data
    async function post(op, body, id, who = token, code = 201) {
      const { status, data } = await send({ repo_id: repo, pr, token: who, op, body, id })
      assert.equal(status, code, op + ' ' + JSON.stringify(data))
      const { expires, ...principal } = f.launchers.get(who) ?? {}
      calls.push({ pr, op, id, body, accepted: data, principal: who === token ? undefined : principal })
      return data
    }
    if (pr === 7) await post('request', { ...current, command_id: 'early', ...request() }, undefined, token, 409)
    const sync = await post('sync', { ...current, command_id: 'sync', target_epoch: 0 })
    const { request_id } = await post('request', { ...current, command_id: 'request', ...request(pr === 4 ? [one, two] : [one]) })
    const start = await post('start', { ...current, command_id: 'start', request_id, ...item })
    const result = await post('result', { ...current, command_id: 'result', result: 'pass' }, start.measurement_id)
    const decline = { ...item, request_id, kind: 'test', answer: 'decline', reason_code: 'user_declined',
      repo_id: repo, pr, target_epoch: 1 }
    const intent = pr === 3 ? decline : decision(pr, request_id, result.receipt_id)
    await post('answer', { command_id: 'answer', ...answer(intent, f.register(intent)) })
    if (pr === 4) {
      const other = { ...decline, item_id: two.item_id, proposal_ref: 'change' }
      await post('answer', { command_id: 'decline', ...answer(other, f.register(other)) })
    }
    if (pr !== 7) continue
    const plan = async (command_id, input, who) =>
      (await post('plan', { command_id, ...input }, undefined, who)).receipt_id
    const input = examplePlan(f, pr, sync.receipt_id)
    const id = await plan('register', input)
    const task = assignment(f, pr, id)
    const reviewed = completion(f, task.assignment_ref, await plan('review', task))
    const approval = await plan('approve', reviewed.body, reviewed.credential)
    const trail = f.plans.trails.get(input.plan_ref)
    trail.push({ ...trail[0], evidence_revision: 'S2' })
    await plan('apply', apply(f, pr, id, approval, sync.receipt_id, trail))
    for (const kind of ['code', 'code', 'consistency']) {
      const run = round(f, await status(), kind)
      const id = (await post('review_start', run.start)).receipt_id
      const r = run.bind(id)
      await post('review_launch', r.launch, id, r.launcher)
      if (kind === 'code' && !run.start.expected_review)
        Object.assign(f.reviews.records.get(r.result.result_ref),
          { verdict: 'changes_requested', findings: [{ finding_id: 'F1', reason: 'scope' }] })
      run.verify((await post('review_result', r.result, id, r.reviewer)).receipt_id)
    }
    await post('report', report(f, await status()))
    assert.equal((await status()).report.usable, true)
  }
  const tables = {}
  for (const table of ['repositories', 'pulls', 'receipts', 'targets', 'requests', 'items',
    'measurements', 'results', 'answers', 'plans', 'plan_requests', 'plan_results', 'plan_applications',
    'reviews', 'review_inputs', 'review_launches', 'review_terminals', 'review_findings', 'reports', 'report_inputs']) {
    tables[table] = (await pool.query('SELECT to_json(t) AS row FROM ' + table + ' t ORDER BY ' +
      (table === 'receipts' ? 'pr,event_seq' : 't'))).rows.map(r => r.row)
  }
  const sources = { decisions: [...f.decisions], planProofs: [...f.plans.records], trails: [...f.plans.trails],
    reviewProofs: [...f.reviews.records].filter(([, v]) => v.type !== 'ended'), replies: [...f.reviews.replies],
    posts: [...f.reviews.posts], bundles: [...f.reports.records] }
  const rows = (key, items) => '  "' + key + '": [\n    ' + items.map(v => JSON.stringify(v)).join(',\n    ') + '\n  ]'
  const base = 'fdf983aded115b0ff1807f7e95405018ec20370b'
  const json = ['  "base": "' + base + '"', rows('calls', calls),
    ...Object.entries({ ...tables, ...sources }).map(([key, list]) => rows(key, list))]
  await writeFile(new URL('legacy-007.json', import.meta.url), '{\n' + json.join(',\n') + '\n}\n')
} finally {
  await pool.end()
  await pg.close()
}
