import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter, on, once } from 'node:events'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer, request as forward } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Client, Pool, type ClientConfig } from 'pg'
import { childClock, serveClock } from '../src/adapters/clock-ipc.js'
import { migrate } from '../src/adapters/migrations.js'
import { Attempt, bindClock } from '../src/operations/time.js'
import { History } from '../src/operations/history.js'
import { cluster, setTime, testClock, testPool } from './postgres.js'
import { blockWriters } from './block-writers.js'
import type { assignment as acquire } from '../src/operations/assignments.js'
import type { Status } from '../src/contracts/index.js'
import type { Identity } from '../src/rules/access.js'
import type { Decision, UserDecision } from '../src/rules/sources.js'
import { Fixtures, repo, current, initial, age, answer, request, one, two, syncToken, token } from './fixtures.js'
import { examplePlan, assignment, completion, apply } from './plan-fixtures.js'
import { round } from './review-fixtures.js'
import { report } from './report-fixtures.js'

const env = { SystemRoot: process.env.SystemRoot, TEMP: process.env.DL_TMP, TMP: process.env.DL_TMP }

function evidence({ plans, launchers, reviews, reports, claims }: Fixtures) {
  return { plans, launchers, reviews, reports, claims }
}

// Drop the reply after the real API has committed, then pass the CLI's lookup through.
async function dropReply(url: string) {
  const responses: string[] = []
  const proxy = createServer((req, res) => {
    const upstream = forward(url + req.url, { method: req.method, headers: req.headers }, reply => {
      responses.push(req.method + ' ' + reply.statusCode)
      if (req.method === 'POST') {
        reply.resume()
        res.destroy()
      } else {
        res.writeHead(reply.statusCode!, reply.headers)
        reply.pipe(res)
      }
    })
    upstream.on('error', () => res.destroy())
    req.pipe(upstream)
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  const address = proxy.address()
  assert.ok(address && typeof address === 'object')
  return { url: 'http://127.0.0.1:' + address.port, responses,
    close: () => new Promise<void>(resolve => proxy.close(() => resolve())) }
}

async function launch(db: ClientConfig, upstream: Fixtures, decisions: [string, UserDecision][] = [], root?: string) {
  const clock = await testClock(db)
  const child = fork(new URL('./server.js', import.meta.url), [], { env, execArgv: [], serialization: 'advanced' })
  serveClock(child, clock)
  const ended = once(child, 'exit')
  async function send(message: object): Promise<string> {
    const id = randomUUID()
    const replies = on(child, 'message', { close: ['exit'], signal: AbortSignal.timeout(15000) })
    child.send({ channel: 'fixture', id, payload: message })
    for await (const [reply] of replies) {
      if (reply?.channel !== 'fixture' || reply.id !== id) continue
      assert.equal(typeof reply.value, 'string')
      return reply.value
    }
    throw new Error('API process terminated during setup')
  }
  let url: string
  try {
    url = await send({ db, target: upstream.targets.get(42), decisions, root })
    await send(evidence(upstream))
  } catch (error) {
    if (child.connected) child.disconnect()
    await ended
    throw error
  }
  const cmd = fileURLToPath(new URL('../src/cli/index.js', import.meta.url))
  return {
    send, url, pid: child.pid!,
    async claim(generation = 0) {
      const pool = testPool(db)
      try { await upstream.claim(pool, 42, generation) } finally { await pool.end() }
      await send(evidence(upstream))
    },
    async close() {
      if (child.connected) child.send({ channel: 'fixture', payload: { stop: true } })
      assert.deepEqual(await ended, [0, null])
    },
    async file(issue: number, run_id: string, receipt: string, file: string) {
      const args = [cmd, '--repo', repo, '--pr', '42', '--op', 'file', '--issue', String(issue),
        '--run-id', run_id, '--receipt', receipt, '--file', file]
      const { stdout, stderr } = await promisify(execFile)(process.execPath, args, {
        timeout: 15000, windowsHide: true, encoding: 'buffer', env: { ...env, DL_URL: url, DL_TOKEN: token },
      })
      assert.equal(stderr.length, 0)
      return stdout
    },
    async cli(op: string, body?: object, extra: string[] = [], ok = true, credential = upstream.token(42),
              expectedLaunch?: 'simulated' | 'observed' | 'lost') {
      const proxy = expectedLaunch === 'lost' ? await dropReply(url) : undefined
      return new Promise<Record<string, any>>((resolve, reject) => {
        const proc = execFile(process.execPath, [cmd, '--repo', repo, '--pr', '42', '--op', op, ...extra],
          { timeout: 15000, windowsHide: true, env: { ...env, DL_URL: proxy?.url ?? url, DL_TOKEN: credential } },
          (error, stdout, stderr) => {
            try {
              for (const secret of [credential, token, String(db.password), String(db.user)]) {
                assert.ok(!(stdout + stderr).includes(secret))
              }
              assert.equal(error?.code ?? 0, ok ? 0 : 1, op + ': ' + stdout)
              const data = JSON.parse(stdout)
              if (proxy) assert.deepEqual(proxy.responses, ['POST 201', 'GET 200'])
              if (expectedLaunch) {
                assert.deepEqual(stderr.trim().split('\n').map(line => JSON.parse(line)), [
                  { command_id: data.command_id }, ...(proxy ? [{ lookup: data.command_id }] : []),
                  { review_launch: proxy ? 'observed' : expectedLaunch },
                ])
              } else if (body && ok) assert.equal(JSON.parse(stderr).command_id, data.command_id)
              else assert.equal(stderr.includes('review_launch'), false)
              resolve(data)
            } catch (e) { reject(e) }
          })
        proc.stdin!.end(body ? JSON.stringify(body) : '')
      }).finally(() => proxy?.close())
    },
  }
}

async function attachResearch(db: ClientConfig, root: string, who: Identity) {
  const scope = { repo_id: repo, issue: 7 }
  const steps = Array.from({ length: 1000 }, (_, i) => i)
  const artifact = Buffer.from([0, 10, 255, 13, 128])
  const pool = testPool(db)
  const history = new History(pool, root, () => steps)
  try {
    await pool.query("INSERT INTO issues VALUES ($1,7,'v1')", [repo])
    const link = { op: 'link', pr_repo_id: repo, pr: 42, role: 'reference' } as const
    await history.record(who, scope, randomUUID(), link)
    const { run_id } = await history.record(who, scope, randomUUID(), { op: 'start', condition_version: 'v1' })
    assert.ok(run_id)
    const done = await history.record(who, scope, randomUUID(), { op: 'result', run_id, outcome: 'found', artifact })
    await history.record(who, scope, randomUUID(), { op: 'attach', run_id, pr: 42 })
    const expected = steps.map(step => JSON.stringify({ event: 'progress', run_id, step }) + '\n').join('') +
      JSON.stringify({ event: 'finished', run_id, outcome: 'found' }) + '\n'
    return { run_id, receipt_id: done.receipt_id, artifact, jsonl: Buffer.from(expected) }
  } finally { await pool.end() }
}

test('Clock IPC correlates concurrent calls and discards late, invalid or revoked replies', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sent: object[] = []
  const parent = Object.assign(new EventEmitter(), {
    connected: true, send(message: object) { sent.push(message); return true },
  })
  const clock = childClock(parent)
  const epoch = randomUUID()
  await assert.rejects(clock.start())
  parent.emit('message', { channel: 'clock', op: 'state', epoch })
  assert.equal(await clock.start(), epoch)

  const first = clock.sample(epoch), second = clock.sample(epoch)
  parent.emit('message', { ...sent[0], channel: 'fixture', at: '42' })
  parent.emit('message', { ...sent[1], at: '9007199254740994' })
  parent.emit('message', { ...sent[1], at: '1' })
  parent.emit('message', { ...sent[0], at: '9007199254740993' })
  assert.deepEqual(await Promise.all([first, second]), [9007199254740993n, 9007199254740994n])
  for (const invalid of [{ epoch: randomUUID() }, { at: 1 }, { at: '1.5' }, { at: '9223372036854775808' }]) {
    const sample = clock.sample(epoch)
    parent.emit('message', { ...sent.at(-1), at: '2', ...invalid })
    await assert.rejects(sample)
  }
  const slow = clock.sample(epoch), late = { ...sent.at(-1), at: '3' }
  t.mock.timers.tick(6000)
  await assert.rejects(slow)
  const pending = clock.sample(epoch)
  parent.emit('message', late)
  parent.emit('message', { channel: 'clock', op: 'state' })
  const held = clock.start(), resumed = randomUUID()
  parent.emit('message', { channel: 'clock', op: 'state', epoch: resumed })
  parent.emit('message', { ...sent.at(-1), at: '4' })
  await assert.rejects(pending)
  await assert.rejects(held)
  assert.equal(clock.current(epoch), false)
  assert.equal(await clock.start(), resumed)
  await assert.rejects(clock.sample(epoch))
  // A timely reply cannot be used after a slow final authority check.
  const pool = bindClock(new Pool(), clock)
  const attempt = await Attempt.begin(pool)
  const response = attempt.finalSample()
  parent.emit('message', { ...sent.at(-1), at: '4' })
  const stamp = await response
  attempt.check()
  const elapsed = t.mock.method(process.hrtime, 'bigint', () => stamp.start + 5_000_000_000n)
  try { assert.throws(() => attempt.check(), { status: 503 }) }
  finally { elapsed.mock.restore(); await pool.end() }

  const reconnect = clock.sample(resumed)
  parent.connected = false
  parent.emit('disconnect')
  await assert.rejects(reconnect)
  await assert.rejects(clock.start())
})

test('Two API processes compete for claims and replay both outcomes after restart', async t => {
  const pg = await cluster()
  const admin = new Pool({ ...pg.admin, max: 2, idleTimeoutMillis: 0 })
  const children: Awaited<ReturnType<typeof launch>>[] = []
  async function stop() {
    const exits = await Promise.allSettled(children.splice(0).map(child => child.close()))
    for (const exit of exits) if (exit.status === 'rejected') throw exit.reason
  }
  t.after(async () => {
    try { await stop() } finally { try { await admin.end() } finally { await pg.close() } }
  })
  await migrate(pg.migrator)
  const origin = 2_000_000_000_123_456n
  setTime(pg.app, origin)
  const upstream = new Fixtures()
  await upstream.resolve(token, repo, 42)
  async function start() {
    for (let i = 0; i < 2; i++) children.push(await launch(pg.app, upstream))
    assert.notEqual(children[0].pid, children[1].pid)
  }
  await start()
  const blocked = blockWriters(t, admin, children.map(c => 'leases-' + c.pid))
  const sessions = [randomUUID(), randomUUID()]
  type Result = Awaited<ReturnType<typeof acquire>>
  const replays: (() => Promise<void>)[] = []
  function applicant(index: number, pr: number, branch: string, fork = '3') {
    const session = sessions[index], claim = randomUUID()
    const target = { ...upstream.state.snapshot, source_revision: randomUUID(),
      head: { repo_id: fork, ref: 'refs/heads/' + branch, sha: pr.toString(16).padStart(40, '0') },
      base: { ...upstream.state.snapshot.base, ref: 'refs/heads/base-' + pr } }
    const select = () => children[index].send({ select: pr, target, session })
    async function run() {
      const reply = JSON.parse(await children[index].send({ claim, pr }))
      assert.equal(reply.pid, children[index].pid)
      assert.equal(reply.session, session)
      assert.deepEqual(reply.snapshot, target)
      return reply as { result: Result, credential?: string }
    }
    async function post(path: string, body: object, credential: string) {
      const response = await fetch(children[index].url + '/v1/repos/' + repo + '/pulls/' + pr + '/' + path, {
        method: 'POST', body: JSON.stringify({ ...body, command_id: randomUUID() }),
        headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' },
        signal: AbortSignal.timeout(10000),
      })
      return { status: response.status, data: await response.json() }
    }
    return { pr, session, target, select, run, post, claim }
  }
  type Applicant = ReturnType<typeof applicant>
  async function check(group: Applicant[], refusal?: string) {
    const synced = new Set<number>()
    for (const a of group) {
      await a.select()
      if (!synced.has(a.pr)) {
        assert.equal((await a.post('targets/sync', initial, syncToken)).status, 201)
        synced.add(a.pr)
      }
      const { rows } = await admin.query(`
        SELECT p.generation::int, p.next_seq, t.snapshot, t.target_epoch::int,
          EXISTS (SELECT FROM assignments WHERE pr=$1 OR (head_repo_id=$2 AND head_ref=$3)) AS taken
        FROM pulls p JOIN targets t USING(repo_id,pr) WHERE pr=$1`,
        [a.pr, a.target.head.repo_id, a.target.head.ref])
      assert.deepEqual(rows, [{ generation: 0, next_seq: 2, snapshot: a.target, target_epoch: 1, taken: false }])
    }
    const same = group.length === 2 && synced.size === 1
    const responses = group.length === 1 ? [await group[0].run()]
      : await blocked(group.map(a => a.run), same ? group[0].pr : undefined)
    assert.deepEqual(responses.map(r => r.result.status).sort(), refusal ? [201, 409] : group.map(() => 201))
    for (const [i, a] of group.entries()) {
      const { result, credential } = responses[i]
      assert.ok(result.receipt_id && !result.duplicate)
      const won = result.status === 201
      if (won) assert.ok(credential && result.generation === 1 && !result.error)
      else assert.ok(!credential && result.error === refusal)
      const holder = same ? responses.findIndex(r => r.result.status === 201) : won ? i : -1
      const { rows } = await admin.query(`
        SELECT p.generation::int, p.next_seq, r.receipt_id, r.status::int, a.session, a.claim_receipt
        FROM pulls p JOIN receipts r USING(repo_id,pr)
        LEFT JOIN assignments a ON a.pr=p.pr AND a.released_at IS NULL
        WHERE p.pr=$1 AND r.command_id=$2 AND r.operation='claim'`, [a.pr, a.claim])
      assert.deepEqual(rows, [{ generation: holder < 0 ? 0 : 1, next_seq: same ? 4 : 3,
        receipt_id: result.receipt_id, status: result.status, session: group[holder]?.session ?? null,
        claim_receipt: responses[holder]?.result.receipt_id ?? null }])
      replays.push(async () => {
        await a.select()
        const retried = await a.run()
        assert.equal(retried.credential, undefined)
        assert.deepEqual(retried.result, { ...result, status: 200, duplicate: true })
      })
    }
    // Exercise the losing session first. A rejected operation must not create a request.
    for (const [i, a] of group.entries()) if (!responses[i].credential) {
      assert.deepEqual(await a.post('requests', { ...current, ...request() }, token),
        { status: 409, data: { error: 'stale_owner' } })
      assert.equal((await admin.query('SELECT FROM requests WHERE pr=$1', [a.pr])).rowCount, 0)
    }
    for (const [i, a] of group.entries()) {
      const credential = responses[i].credential
      if (!credential) continue
      assert.equal((await a.post('requests', { ...current, ...request() }, credential)).status, 201)
      assert.equal((await admin.query('SELECT FROM requests WHERE pr=$1', [a.pr])).rowCount, 1)
    }
  }

  await check([applicant(0, 1, 'solo-a')])
  await check([applicant(1, 2, 'solo-b')])
  const same = applicant(0, 3, 'shared')
  const rival = applicant(1, 3, 'shared')
  rival.target.source_revision = same.target.source_revision
  await check([same, rival], 'stale_owner')
  await check([applicant(0, 4, 'cross'), applicant(1, 5, 'cross')], 'conflict')
  await check([applicant(0, 6, 'fork'), applicant(1, 7, 'fork', '4')])
  await check([applicant(0, 8, 'Feature'), applicant(1, 9, 'feature')])

  const saved = async () => (await admin.query(`
    SELECT to_jsonb(p) AS pull,
      (SELECT jsonb_agg(a ORDER BY generation) FROM assignments a WHERE a.pr=p.pr) AS leases,
      (SELECT jsonb_agg(r ORDER BY event_seq) FROM receipts r WHERE r.pr=p.pr) AS receipts,
      (SELECT count(*) FROM requests q WHERE q.pr=p.pr) AS requests
    FROM pulls p ORDER BY p.pr`)).rows
  const before = await saved()
  await stop()
  setTime(pg.app, origin + 1_000_000n)
  await start()
  for (const replay of replays) await replay()
  assert.deepEqual(await saved(), before)
})

test('Clock rollback after API A reads expiry blocks API B heartbeat and update', async t => {
  const pg = await cluster()
  const running: Awaited<ReturnType<typeof launch>>[] = []
  t.after(async () => {
    try { await Promise.all(running.map(api => api.close())) } finally { await pg.close() }
  })
  await migrate(pg.migrator)
  const origin = 2_000_000_000_123_456n
  const at = (us: bigint) => setTime(pg.app, origin + us)
  at(0n)
  const clock = await testClock(pg.app)
  const upstream = new Fixtures()
  await upstream.resolve(token, repo, 42)
  const a = await launch(pg.app, upstream)
  running.push(a)
  async function call(url: string, path: string, body?: object, credential = upstream.token(42)) {
    const response = await fetch(url + '/v1/repos/' + repo + '/pulls/42/' + path, {
      method: body ? 'POST' : 'GET', body: body && JSON.stringify({ ...body, command_id: randomUUID() }),
      headers: { authorization: 'Bearer ' + credential, ...body && { 'content-type': 'application/json' } },
      signal: AbortSignal.timeout(10000),
    })
    return { status: response.status, data: await response.json() }
  }
  assert.equal((await call(a.url, 'targets/sync', initial, syncToken)).status, 201)
  await pg.withAdmin(db => db.query('UPDATE pulls SET generation=6 WHERE repo_id=$1 AND pr=42', [repo]))
  await a.claim(6)
  const b = await launch(pg.app, upstream)
  running.push(b)
  const heartbeat = async () => JSON.parse(await b.send({ heartbeat: randomUUID() }))
  const update = () => call(b.url, 'requests', { ...current, generation: 7, ...request() })
  const saved = () => pg.withAdmin(async db => (await db.query(`
    SELECT to_jsonb(p) AS pull, (SELECT jsonb_agg(a) FROM assignments a) AS leases,
      (SELECT jsonb_agg(r ORDER BY event_seq) FROM receipts r) AS receipts,
      (SELECT count(*) FROM requests) AS requests FROM pulls p`)).rows)
  const before = await saved()
  at(90_000_000n)
  assert.partialDeepStrictEqual(await call(b.url, 'status'), { status: 200, data: { generation: 7, owner: 'dev' } })
  at(299_999_999n)
  // The real IPC round trip takes longer than the remaining microsecond.
  assert.deepEqual(await heartbeat(), { status: 503, error: 'unavailable' })
  at(300_000_000n)
  assert.partialDeepStrictEqual(await call(a.url, 'status'), { status: 200, data: { generation: 8, owner: null } })
  assert.deepEqual(await saved(), before)

  at(299_000_000n)
  assert.deepEqual(await heartbeat(), { status: 503, error: 'unavailable' })
  assert.deepEqual(await update(), { status: 503, data: { error: 'unavailable' } })
  assert.equal(await clock.resume(), false)
  at(300_000_000n)
  assert.equal((await call(a.url, 'status')).status, 503)
  assert.deepEqual(await saved(), before)
  assert.equal(await clock.resume(), true)
  assert.partialDeepStrictEqual(await heartbeat(), { status: 409, error: 'stale_owner' })
  assert.deepEqual(await update(), { status: 409, data: { error: 'stale_owner' } })
  const [after] = await saved()
  assert.deepEqual(after.leases, before[0].leases)
  assert.equal(after.requests, '0')
  assert.deepEqual(after.receipts.slice(before[0].receipts.length).map((r: { status: number }) => r.status), [409])
})

test('W/H6: separate CLI and API, reuse, decline, research and plan approval survive a cold API restart', async t => {
  const pg = await cluster()
  let running: Awaited<ReturnType<typeof launch>> | undefined
  t.after(async () => {
    try { await running?.close() } finally { await pg.close() }
  })
  await migrate(pg.migrator)
  const root = await mkdtemp(join(await realpath(process.env.DL_TMP!), 'windows-'))
  t.after(async () => {
    assert.equal(await realpath(root), root)
    await rm(root, { recursive: true, maxRetries: 3 })
  })
  const upstream = new Fixtures()
  const { access } = await upstream.resolve(token, repo, 42)
  const server = running = await launch(pg.app, upstream, [], root)
  const { cli } = server
  const sync = await cli('sync', initial, [], true, syncToken)
  await server.claim()
  assert.ok(Number.isFinite(Date.parse(sync.checked_at)))
  const target = { ...current, target_epoch: sync.target_epoch }
  for (const wrong of [{ generation: String(current.generation) }, { unknown: 1 }]) {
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
  const { run_id, receipt_id, artifact, jsonl } = await attachResearch(pg.app, root, access.identity)
  const search = ['--kind', 'answer', '--state', 'declined', '--q', '辞退']
  const matches = await cli('history', undefined, search)
  assert.partialDeepStrictEqual(matches, { total: 1, items: [{ receipt_id: declined.receipt_id }] })
  await server.close()
  running = undefined
  running = await launch(pg.app, upstream, decisions, root)
  assert.deepEqual((await running.cli('history', undefined, search)).items, matches.items)
  const found = await running.cli('history', undefined, ['--issue', '7', '--run-kind', 'research', '--run-id', run_id])
  assert.equal(found.total, 1)
  assert.partialDeepStrictEqual(found.items[0], { issue: 7, pr: 42, run_id, receipt_id, state: 'found' })
  const [binary, log] = found.items[0].file_ids
  assert.deepEqual(await running.file(7, run_id, receipt_id, binary), artifact)
  assert.deepEqual(await running.file(7, run_id, receipt_id, log), jsonl)

  // Block the real API's snapshot while the test adapter withdraws access.
  const lock = new Client(pg.admin)
  await lock.connect()
  try {
    await lock.query('BEGIN; LOCK TABLE work_receipts IN ACCESS EXCLUSIVE MODE')
    const pending = fetch(running.url + '/v1/repos/' + repo + '/history?kind=research', {
      headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(10000),
    })
    try {
      await t.waitFor(async () => {
        const waiting = await lock.query("SELECT FROM pg_locks WHERE relation='work_receipts'::regclass AND NOT granted")
        assert.ok(waiting.rowCount)
      }, { timeout: 5000 })
      await running.send({ readable: false })
    } finally { await lock.query('ROLLBACK') }
    const denied = await pending
    assert.equal(denied.status, 503)
    assert.deepEqual(await denied.json(), { error: 'unavailable' })
    await running.send({ readable: true })
  } finally { await lock.end() }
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
  running = await launch(pg.app, upstream, decisions)
  const latest = await running.cli('status')
  assert.equal(latest.basis_receipt, revised.receipt_id)
  assert.deepEqual(latest.declines, before.declines)
  assert.equal(latest.answers.length, 1)
  assert.equal(latest.answers[0].start_receipt, start.receipt_id)
  assert.partialDeepStrictEqual(latest.requests[1].items[0],
    { item_id: 'V1', state: 'unanswered', item_epoch: 2, revision_receipt: revised.receipt_id })
  assert.deepEqual(await running.cli('sync', { ...change, command_id: revised.command_id }), { ...revised, duplicate: true })

  // Supply the trusted evidence over test IPC only, after the API assigns each ID.
  const sources = evidence(upstream)
  const planServer = running
  async function submitPlan(body: object, credential = upstream.token(42)) {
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
  running = await launch(pg.app, upstream, decisions)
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

  // A cold restart after expiry and A -> B -> A preserves the decline
  // without reviving either write access or the old measurement answers.
  await running.close()
  running = undefined
  const admin = new Pool(pg.admin)
  try { await age(admin, 42, 300) } finally { await admin.end() }
  upstream.state.snapshot.head.sha = 'e'.repeat(40)
  await upstream.resolve(token, repo, 42)
  upstream.state.snapshot.head.sha = access.snapshot.head.sha
  await upstream.resolve(token, repo, 42)
  running = await launch(pg.app, upstream, decisions)
  const held = await running.cli('status')
  assert.partialDeepStrictEqual(held, { owner: null, generation: resumed.generation + 1 })
  assert.deepEqual(held.allowed, ['inspect'])
  assert.deepEqual(held.declines, before.declines)
  assert.equal(held.answers.length, 0)
  assert.equal(held.blockers[0].code, 'target_changed')
  assert.partialDeepStrictEqual(held.plan, { state: 'held', reason: 'target_changed' })
  const denied = await fetch(running.url + '/v1/repos/' + repo + '/pulls/42/requests', {
    method: 'POST', headers: { authorization: 'Bearer ' + upstream.token(42), 'content-type': 'application/json' },
    body: JSON.stringify({ ...target, ...request(), command_id: randomUUID() }), signal: AbortSignal.timeout(10000),
  })
  assert.equal(denied.status, 409)
  assert.deepEqual(await denied.json(), { error: 'stale_owner' })
})

test('W: a lost launch response never triggers execution, and verified reviews survive a cold restart', async t => {
  const pg = await cluster()
  let running: Awaited<ReturnType<typeof launch>> | undefined
  t.after(async () => {
    try { await running?.close() } finally { await pg.close() }
  })
  await migrate(pg.migrator)
  const upstream = new Fixtures()
  await upstream.resolve(token, repo, 42)
  const sources = evidence(upstream)
  async function restart() {
    await running?.close()
    running = undefined
    running = await launch(pg.app, upstream)
    return running
  }
  let api = await restart()
  const sync = await api.cli('sync', initial, [], true, syncToken)
  await api.claim()
  async function plan(body: object, credential = upstream.token(42)) {
    await api.send(sources)
    return api.cli('plan', body, [], true, credential)
  }
  const { plan_id } = await plan(examplePlan(upstream, 42, sync.receipt_id))
  const assigned = assignment(upstream, 42, plan_id)
  const { review_request_id } = await plan(assigned)
  const approval = completion(upstream, assigned.assignment_ref, review_request_id)
  await plan(approval.body, approval.credential)

  async function begin(kind: 'code' | 'consistency') {
    const review = round(upstream, await api.cli('status') as Status, kind)
    await api.send(sources)
    const started = await api.cli('review_start', review.start)
    const bound = review.bind(started.receipt_id)
    await api.send(sources)
    return { ...bound, review, id: ['--id', started.receipt_id] }
  }
  const first = await begin('code')
  // The caller supplied the command ID. Recovery reports a receipt but exits with failure.
  const grant = await api.cli('review_launch', first.launch, first.id, false, first.launcher, 'lost')
  assert.equal(grant.outcome, 'accepted')
  const retry = { ...first.launch, command_id: randomUUID() }
  const refused = await api.cli('review_launch', retry, first.id, false, first.launcher, 'observed')
  assert.equal(refused.outcome, 'rejected')
  api = await restart()
  for (const [body, receipt, ok] of [[first.launch, grant, true], [retry, refused, false]] as const) {
    for (const query of [['--id', receipt.receipt_id], ['--command', receipt.command_id]]) {
      assert.deepEqual(await api.cli('receipt', undefined, query, ok, first.launcher), receipt)
    }
    const replay = await api.cli('review_launch', body, first.id, ok, first.launcher, 'observed')
    assert.deepEqual(replay, { ...receipt, duplicate: true })
  }
  const pending = (await api.cli('status')).reviews.code
  assert.equal(pending.launch_receipt, grant.receipt_id)
  assert.equal(pending.terminal_receipt, undefined)
  await api.cli('review_interrupt', first.ended, first.id, true, first.launcher)

  for (const kind of ['code', 'consistency'] as const) {
    const next = await begin(kind)
    const direct = await api.cli('review_launch', next.launch, next.id, true, next.launcher, 'simulated')
    assert.notEqual(direct.execution_id, grant.execution_id)
    const verdict = await api.cli('review_result', next.result, next.id, true, next.reviewer)
    assert.equal(verdict.verdict, 'approved')
    assert.equal((await api.cli('status')).reviews[kind].usable, false)
    next.review.verify(verdict.receipt_id)
    await api.send(sources)
    assert.equal((await api.cli('status')).reviews[kind].usable, true)
  }
  const before = (await api.cli('status')).reviews
  assert.equal(before.consistency.code_review_id, before.code.review_id)
  assert.notEqual(before.code.review_id, grant.review_id)
  const body = report(upstream, await api.cli('status') as Status)
  await api.send(sources)
  const saved = await api.cli('report', body)
  const bundle = upstream.reports.records.get(body.report_ref)!
  upstream.reports.records.delete(body.report_ref)
  api = await restart()
  assert.equal((await api.cli('status')).report.state, 'held')
  upstream.reports.records.set(body.report_ref, bundle)
  await api.send(sources)
  assert.deepEqual(await api.cli('report', body), { ...saved, duplicate: true })
  assert.partialDeepStrictEqual((await api.cli('status')).report, { state: 'valid', report_id: saved.receipt_id })
  assert.deepEqual((await api.cli('status')).reviews, before)
  assert.partialDeepStrictEqual(await api.cli('receipt', undefined, ['--id', grant.receipt_id]), {
    receipt_id: grant.receipt_id, command_id: grant.command_id, operation: 'review_launch', outcome: 'accepted',
  })
  const original = upstream.reviews.posts.get(body.code_review_id)!
  upstream.reviews.posts.set(body.code_review_id, { state: 'removed' })
  upstream.observeReports(42)
  await api.send(sources)
  assert.equal((await api.cli('status')).report.state, 'stale')
  upstream.reviews.posts.set(body.code_review_id, original)
  upstream.observeReports(42)
  api = await restart()
  assert.equal((await api.cli('status')).report.state, 'stale')
})
