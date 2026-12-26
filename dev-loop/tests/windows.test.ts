import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, fork } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import type { ClientConfig } from 'pg'
import { migrate } from '../src/adapters/migrations.js'
import { cluster } from './postgres.js'
import type { Decision, Snapshot, UserDecision } from '../src/rules/sources.js'
import { Fixtures, repo, current, answer, request, one, two, token } from './fixtures.js'
import { examplePlan, assignment, completion, apply } from './plan-fixtures.js'

const env = { SystemRoot: process.env.SystemRoot, TEMP: process.env.DL_TMP, TMP: process.env.DL_TMP }
async function launch(db: ClientConfig, target: Snapshot, decisions: [string, UserDecision][] = []) {
  const child = fork(new URL('./server.js', import.meta.url), [], { env, execArgv: [], serialization: 'advanced' })
  const ended = once(child, 'exit')
  async function send(message: object): Promise<string> {
    const response = once(child, 'message')
    child.send(message)
    const [value] = await Promise.race([response, ended])
    assert.equal(typeof value, 'string', 'API process terminated during setup')
    return value
  }
  const url = await send({ db, target, decisions })
  return {
    send,
    async close() {
      if (child.connected) child.send({ stop: true })
      assert.deepEqual(await ended, [0, null])
    },
    async cli(op: string, body?: object, extra: string[] = [], ok = true, credential = token) {
      const cmd = fileURLToPath(new URL('../src/cli/index.js', import.meta.url))
      return new Promise<Record<string, any>>((resolve, reject) => {
        const proc = execFile(process.execPath, [cmd, '--repo', repo, '--pr', '42', '--op', op, ...extra],
          { timeout: 15000, windowsHide: true, env: { ...env, DL_URL: url, DL_TOKEN: credential } },
          (error, stdout, stderr) => {
            try {
              for (const secret of [credential, token, String(db.password), String(db.user)]) {
                assert.ok(!(stdout + stderr).includes(secret))
              }
              assert.equal(error?.code ?? 0, ok ? 0 : 1, op + ': ' + stdout)
              const data = JSON.parse(stdout)
              if (body && ok) assert.equal(JSON.parse(stderr).command_id, data.command_id)
              resolve(data)
            } catch (e) { reject(e) }
          })
        proc.stdin!.end(body ? JSON.stringify(body) : '')
      })
    },
  }
}

test('W: separate CLI and API, explicit reuse, decline and plan approval survive a cold API restart', async t => {
  const pg = await cluster()
  let running: Awaited<ReturnType<typeof launch>> | undefined
  t.after(async () => {
    try { await running?.close() } finally { await pg.close() }
  })
  await migrate(pg.migrator)
  const upstream = new Fixtures()
  const { access } = await upstream.resolve(token, repo, 42)
  const server = running = await launch(pg.app, access.snapshot)
  const { cli } = server
  const sync = await cli('sync', { ...current, target_epoch: 0 })
  assert.ok(Number.isFinite(Date.parse(sync.checked_at)))
  const target = { ...current, target_epoch: sync.target_epoch }
  for (const wrong of [{ generation: '7' }, { unknown: 1 }]) {
    const result = await cli('request', { ...current, ...request(), ...wrong }, [], false)
    assert.equal(result.error, 'invalid_input')
  }
  const a = await cli('request', { ...target, ...request() })
  const start = await cli('start', { ...target, request_id: a.request_id, ...a.items[0] })
  assert.equal(start.sha, sync.sha)
  assert.equal(start.target_epoch, sync.target_epoch)
  assert.equal(start.version, one.version)
  const m = await cli('result', { ...target, result: 'pass' }, ['--id', start.measurement_id])
  const decisions: [string, UserDecision][] = []
  const submit = async (choice: Decision) => {
    const ref = await server.send({ decision: choice })
    decisions.push([ref, choice])
    const receipt = await cli('answer', answer(choice, ref))
    assert.equal(receipt.decision_ref, ref)
    return receipt
  }
  const accept = (dest: typeof a) => {
    assert.equal(dest.items[0].item_id, 'V1')
    return submit({ repo_id: repo, pr: 42, request_id: dest.request_id, target_epoch: dest.target_epoch,
      item_id: 'V1', item_epoch: dest.items[0].item_epoch, kind: 'test',
      answer: 'accept_measurement', measurement_receipt: m.receipt_id })
  }
  await accept(a)
  const b = await cli('request', { ...target, ...request([one, two]) })
  const pending = await cli('status')
  assert.equal(pending.answers.length, 1)
  assert.equal(pending.blockers.length, 2)
  const accepted = await accept(b)
  const unanswered = await cli('status')
  assert.equal(unanswered.answers.length, 2)
  assert.deepEqual(unanswered.declines, [])
  assert.deepEqual(unanswered.blockers, [{ code: 'unanswered', source: b.request_id + '/V2', until: 'explicit_answer' }])
  assert.equal(b.items[1].item_id, 'V2')
  const decline = { request_id: b.request_id, item_id: 'V2', item_epoch: b.items[1].item_epoch,
    kind: 'test', answer: 'decline', reason_code: 'user_declined' } as const
  const declined = await submit({ repo_id: repo, pr: 42, target_epoch: b.target_epoch, ...decline })
  assert.partialDeepStrictEqual(declined, decline)
  const before = await cli('status')
  assert.deepEqual(before.answers, unanswered.answers)
  assert.deepEqual(before.declines, [{ ...decline, origin_request: b.request_id,
    receipt_id: declined.receipt_id, decision_ref: declined.decision_ref }])
  assert.deepEqual(before.blockers, [
    { code: 'declined', source: b.request_id + '/V2', until: 'explicit_answer_or_withdraw' },
  ])
  await server.close()
  running = undefined
  running = await launch(pg.app, access.snapshot, decisions)
  const after = await running.cli('status')
  assert.deepEqual({ ...after, checked_at: before.checked_at }, before)
  assert.ok(after.allowed.includes('answer') && after.blocked.includes('merge'))
  assert.deepEqual(await running.cli('receipt', undefined, ['--id', sync.receipt_id]), sync)
  for (const row of after.answers) {
    assert.equal(row.kind, 'test')
    assert.equal(row.answer, 'accept_measurement')
    assert.equal(row.measurement_receipt, m.receipt_id)
    assert.equal(row.start_receipt, start.receipt_id)
    assert.equal(row.origin_request, a.request_id)
  }
  assert.deepEqual(await running.cli('receipt', undefined, ['--command', accepted.command_id]), accepted)
  assert.deepEqual(await running.cli('receipt', undefined, ['--id', declined.receipt_id]), declined)
  assert.deepEqual(await running.cli('receipt', undefined, ['--id', start.receipt_id]), start)

  const revision = { request_id: b.request_id, ...b.items[0], expected_seq: declined.event_seq,
    proposal_ref: 'windows', definition: one.definition, version: one.version, conditions: 'new' }
  const choice = { repo_id: repo, pr: 42, target_epoch: 1, action: 'revise', ...revision } as const
  const decision_ref = await running.send({ decision: choice })
  decisions.push([decision_ref, choice])
  const change_ref = await running.send({ status: after, item: { ...revision, decision_ref } })
  const change = { ...target, basis_receipt: after.basis_receipt, change_ref }
  const revised = await running.cli('sync', change)
  await running.close()
  running = undefined
  running = await launch(pg.app, access.snapshot, decisions)
  const latest = await running.cli('status')
  assert.equal(latest.basis_receipt, revised.receipt_id)
  assert.deepEqual(latest.declines, before.declines)
  assert.equal(latest.answers.length, 1)
  assert.equal(latest.answers[0].start_receipt, start.receipt_id)
  assert.partialDeepStrictEqual(latest.requests[1].items[0],
    { item_id: 'V1', state: 'unanswered', item_epoch: 2, revision_receipt: revised.receipt_id })
  assert.deepEqual(await running.cli('sync', { ...change, command_id: revised.command_id }), { ...revised, duplicate: true })

  // Supply the trusted evidence over test IPC only, after the API assigns each ID.
  const sources = { plans: upstream.plans, launchers: upstream.launchers }
  const planServer = running
  async function submitPlan(body: object, credential = token) {
    await planServer.send(sources)
    return planServer.cli('plan', body, [], true, credential)
  }
  const registration = examplePlan(upstream, 42, latest.basis_receipt)
  const { plan_id } = await submitPlan(registration)
  const reviewer = 'independent-codex'
  const assigned = assignment(upstream, 42, plan_id, plan_id, { reviewer })
  const { review_request_id } = await submitPlan(assigned)
  const { credential, body } = completion(upstream, assigned.assignment_ref, review_request_id)
  const approval = await submitPlan(body, credential)
  assert.partialDeepStrictEqual(approval, { actor: 'launcher', reviewer, verdict: 'approved', evidence_revision: 'S1' })
  const trail = upstream.plans.trails.get(registration.plan_ref)!
  trail.push({ ...trail[0], evidence_revision: 'S2', sources: [{ source: 'docs', version: '2' }] })
  const applied = await submitPlan(apply(upstream, 42, plan_id, approval.receipt_id, latest.basis_receipt, trail))
  await running.close()
  running = undefined
  running = await launch(pg.app, access.snapshot, decisions)
  await running.send(sources)
  const resumed = await running.cli('status')
  assert.deepEqual(resumed.requests, latest.requests)
  assert.partialDeepStrictEqual(resumed.plan, {
    plan_id, review_request_id, reviewer, state: 'approved', target_epoch: latest.target_epoch,
    approval_receipt: approval.receipt_id, evidence_revision: 'S2',
    applied_receipt: applied.receipt_id, expected_plan: applied.receipt_id,
  })
  assert.deepEqual(await running.cli('receipt', undefined, ['--id', approval.receipt_id]), approval)
  assert.deepEqual(await running.cli('receipt', undefined, ['--id', applied.receipt_id]), applied)
  assert.deepEqual(await running.cli('receipt', undefined, ['--command', approval.command_id], true, credential), approval)
  assert.deepEqual(await running.cli('status', undefined, [], false, credential), { error: 'forbidden' })
  assert.deepEqual(await running.cli('receipt', undefined, ['--id', applied.receipt_id], false, credential),
    { error: 'forbidden' })

  // A source that witnessed A -> B -> A must not resurrect the answers
  // when a fresh API process sees the same SHA again.
  await running.close()
  running = undefined
  upstream.state.snapshot.head.sha = 'e'.repeat(40)
  await upstream.resolve(token, repo, 42)
  upstream.state.snapshot.head.sha = access.snapshot.head.sha
  const restored = await upstream.resolve(token, repo, 42)
  running = await launch(pg.app, restored.access.snapshot, decisions)
  await running.send(sources)
  const held = await running.cli('status')
  assert.equal(held.answers.length, 0)
  assert.equal(held.blockers[0].code, 'target_changed')
  assert.partialDeepStrictEqual(held.plan, { state: 'held', reason: 'target_changed' })
})
