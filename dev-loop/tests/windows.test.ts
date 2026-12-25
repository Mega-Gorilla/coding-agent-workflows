import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, fork } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import type { ClientConfig } from 'pg'
import { migrate } from '../src/adapters/migrations.js'
import { cluster } from './postgres.js'
import type { Decision, Snapshot } from '../src/rules/sources.js'
import { Fixtures, repo, current, answer, request, one, two, token } from './fixtures.js'

const env = { SystemRoot: process.env.SystemRoot, TEMP: process.env.DL_TMP, TMP: process.env.DL_TMP }
async function launch(db: ClientConfig, target: Snapshot, decisions: [string, Decision][] = []) {
  const child = fork(new URL('./server.js', import.meta.url), [], { env, execArgv: [] })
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
    async cli(op: string, body?: object, extra: string[] = [], ok = true) {
      const cmd = fileURLToPath(new URL('../src/cli/index.js', import.meta.url))
      return new Promise<Record<string, any>>((resolve, reject) => {
        const proc = execFile(process.execPath, [cmd, '--repo', repo, '--pr', '42', '--op', op, ...extra],
          { timeout: 15000, windowsHide: true, env: { ...env, DL_URL: url, DL_TOKEN: token } },
          (error, stdout, stderr) => {
            try {
              for (const secret of [token, String(db.password), String(db.user)]) {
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

test('W: separate CLI and API, explicit reuse survives a cold API restart', async t => {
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
  const decisions: [string, Decision][] = []
  const accept = async (dest: typeof a) => {
    assert.equal(dest.items[0].item_id, 'V1')
    const choice: Decision = { repo_id: repo, pr: 42, request_id: dest.request_id, ...dest.items[0],
      kind: 'test', answer: 'accept_measurement', target_epoch: dest.target_epoch, measurement_receipt: m.receipt_id }
    const ref = await server.send({ decision: choice })
    decisions.push([ref, choice])
    return cli('answer', answer(choice, ref))
  }
  await accept(a)
  const b = await cli('request', { ...target, ...request([one, two]) })
  const pending = await cli('status')
  assert.equal(pending.answers.length, 1)
  assert.equal(pending.blockers.length, 2)
  const last = await accept(b)
  const before = await cli('status')
  assert.equal(before.answers.length, 2)
  assert.deepEqual(before.blockers, [{ code: 'unanswered', source: b.request_id + '/V2', until: 'explicit_answer' }])
  await server.close()
  running = undefined
  running = await launch(pg.app, access.snapshot, decisions)
  const after = await running.cli('status')
  assert.deepEqual({ ...after, checked_at: before.checked_at }, before)
  assert.ok(after.allowed.includes('answer') && after.blocked.includes('merge'))
  assert.deepEqual(await running.cli('receipt', undefined, ['--id', sync.receipt_id]), sync)
  for (const row of after.answers) {
    assert.equal(row.measurement_receipt, m.receipt_id)
    assert.equal(row.start_receipt, start.receipt_id)
    assert.equal(row.origin_request, a.request_id)
  }
  assert.deepEqual(await running.cli('receipt', undefined, ['--command', last.command_id]), last)
  assert.deepEqual(await running.cli('receipt', undefined, ['--id', start.receipt_id]), start)

  // A source that witnessed A -> B -> A must not resurrect the answers
  // when a fresh API process sees the same SHA again.
  await running.close()
  running = undefined
  upstream.state.snapshot.head.sha = 'e'.repeat(40)
  await upstream.resolve(token, repo, 42)
  upstream.state.snapshot.head.sha = access.snapshot.head.sha
  const restored = await upstream.resolve(token, repo, 42)
  running = await launch(pg.app, restored.access.snapshot, decisions)
  const held = await running.cli('status')
  assert.equal(held.answers.length, 0)
  assert.equal(held.blockers[0].code, 'target_changed')
})
