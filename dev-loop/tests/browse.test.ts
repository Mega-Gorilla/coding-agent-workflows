import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, realpath, rm, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { Pool } from 'pg'
import { migrate } from '../src/adapters/migrations.js'
import { makeApi } from '../src/api/index.js'
import type { BrowsePage } from '../src/contracts/browse.js'
import { reader } from '../src/operations/browse.js'
import { History } from '../src/operations/history.js'
import { service } from '../src/operations/service.js'
import { guarded } from '../src/rules/read.js'
import { Fixtures, repo, token } from './fixtures.js'
import { cluster, testClock, testPool } from './postgres.js'

test('H1/H3–H5: trace an Issue run through sharing, paging, revocation and missing files', async t => {
  const pg = await cluster()
  const pool = testPool(pg.app), admin = new Pool(pg.admin)
  const root = await mkdtemp(join(await realpath(process.env.DL_TMP!), 'reads-'))
  const f = new Fixtures()
  const base = f.readOptions(root)
  const grant = await base.resolve(token, repo)
  const options = { root, resolve: async () => grant }
  const api = await makeApi(service(pool, guarded(f.resolve, options)), reader(pool, f.resolve, options))
  t.after(async () => {
    try { await api.close(); await pool.end(); await admin.end() } finally { await pg.close() }
    assert.equal(await realpath(root), root)
    await rm(root, { recursive: true, maxRetries: 3 })
  })
  await migrate(pg.migrator)
  const other = '9007199254740992'
  await admin.query('INSERT INTO repositories VALUES ($1),($2)', [repo, other])
  await admin.query("INSERT INTO issues VALUES ($1,7,'v1'),($2,7,'v1')", [repo, other])
  const get = async (path: string, code = 200) => {
    const response = await api.inject({ url: '/v1/repos/' + repo + '/' + path, headers: { authorization: 'Bearer ' + token } })
    assert.equal(response.statusCode, code, path + ' ' + response.body.slice(0, 120))
    assert.equal(response.headers['cache-control'], 'no-store')
    return response
  }
  const search = async (params = '') => (await get('history?kind=research' + params)).json<BrowsePage>()
  const h = new History(pool, root, () => [1, 2, 3])
  const scope = { repo_id: repo, issue: 7 }, actor = grant.identity
  const start = { op: 'start', condition_version: 'v1' } as const
  await h.record({ ...actor, repo_id: other }, { ...scope, repo_id: other }, randomUUID(), start)
  const first = await h.record(actor, scope, randomUUID(), start)
  const run = first.run_id!
  const clock = await testClock(pg.app)
  clock.hold()
  assert.equal((await search('&issue=7')).total, 1)
  assert.equal((await search('&pr=42')).total, 0)
  assert.ok(await clock.resume())
  const artifact = Buffer.from([0, 255, 2])
  const done = { op: 'result', run_id: run, outcome: 'found', artifact } as const
  const cmd = randomUUID(), finisher = { ...actor, actor: 'second' }
  const result = await h.record(finisher, scope, cmd, done)
  assert.deepEqual(await h.record(finisher, scope, cmd, done), result)
  const retry = await h.record(actor, scope, randomUUID(), { ...start, work_id: first.work_id! })
  await admin.query('INSERT INTO pulls (repo_id, pr) VALUES ($1,42),($1,43),($1,44)', [repo])
  for (const pr of [42, 43, 44]) {
    await h.record(actor, scope, randomUUID(), { op: 'link', role: 'reference', pr, pr_repo_id: repo })
  }
  const share = (pr: number) => h.record(actor, scope, randomUUID(), { op: 'attach', pr, run_id: run })
  await share(42)
  await share(43)
  assert.equal((await search('&pr=42&issue=7')).total, 2)
  assert.equal((await search('&pr=43')).total, 1)
  assert.equal((await search('&pr=44')).total, 0)
  assert.equal((await search('&pr=43&run_kind=research&run_id=' + retry.run_id)).total, 0)
  assert.equal((await search('&pr=42&run_kind=research&run_id=' + run)).total, 1)

  const instant = '2026-12-26T23:59:59.999997Z'
  await admin.query('UPDATE work_receipts SET recorded_at=$1 WHERE receipt_id=$2', [instant, result.receipt_id])
  await admin.query("UPDATE work_receipts SET recorded_at='2026-12-26T23:59:59.999998Z' WHERE receipt_id=$1",
    [retry.receipt_id])
  const range = '&from=' + instant + '&to=2026-12-26T23:59:59.999998Z'
  assert.equal((await search(range + '&actor=dev')).total, 0)
  const selected = await search(range + '&actor=second')
  assert.equal(selected.total, 1)
  const row = selected.items[0]
  assert.partialDeepStrictEqual(row, { receipt_id: result.receipt_id, start_receipt: first.receipt_id,
    recorded_at: instant, state: 'found', run_id: run })
  const page = await search('&limit=1')
  assert.equal(page.items[0].run_id, retry.run_id)
  assert.ok(page.next)
  assert.deepEqual((await search('&limit=1&after=' + page.next)).items, [row])
  await get('history?kind=research&limit=1&pr=42&after=' + page.next, 400)

  grant.excerpt = r => r.receipt_id === result.receipt_id ? '辞退と二重投稿 10%_記録' : undefined
  assert.equal((await search('&q=二重投稿')).total, 1)
  assert.equal((await search('&q=%25_')).total, 1)
  grant.research = (_, __, id) => id !== result.receipt_id
  assert.equal((await search('&q=二重投稿')).total, 0)
  assert.equal((await search()).total, 1)
  await get('history?kind=research&limit=1&after=' + page.next, 409)
  const [binary, log] = row.file_ids!
  const file = (id: string) => 'files/' + id + '?issue=7&run_id=' + run + '&receipt_id=' + result.receipt_id
  await get(file(log), 404)
  grant.research = (_, __, ___, pr) => pr !== 43
  assert.equal((await search('&pr=43')).total, 0)
  await get(file(log) + '&pr=43', 404)
  grant.research = () => true
  grant.file = () => false
  assert.ok((await search()).items.every(i => !i.file_ids))
  await get(file(log), 404)
  grant.file = () => true
  await get(file(log) + '&pr=44', 404)
  await get(file(log).replace(result.receipt_id, first.receipt_id), 404)
  await get(file(randomUUID()), 404)
  assert.deepEqual((await get(file(binary) + '&pr=43')).rawPayload, artifact)
  const body = (await get(file(log))).body.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(body.length, 4)
  assert.deepEqual(body.at(-1), { event: 'finished', run_id: run, outcome: 'found' })
  // The query sees live files, but by response time their retention has ended.
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  const expiry = grant.identity.expires
  const check = grant.stillCurrent
  try {
    grant.identity.expires = now + 3_600_000
    grant.stillCurrent = () => true
    await admin.query("UPDATE evidence_files SET expires_at=clock_timestamp()+interval '10 min' WHERE file_id=$1", [log])
    grant.file = () => { t.mock.timers.setTime(now + 1_200_000); return true }
    await get('history?kind=research', 503)
  } finally {
    grant.file = () => true
    grant.stillCurrent = check
    grant.identity.expires = expiry
    t.mock.timers.reset()
  }
  const remove = async (id: string) => {
    const { rows: [ref] } = await admin.query('SELECT storage_key FROM evidence_files WHERE file_id=$1', [id])
    await unlink(join(root, ref.storage_key))
  }
  const facts = await search()
  await remove(log)
  await get(file(log), 422)
  assert.deepEqual((await search()).items, facts.items)
  await remove(binary)
  await get(file(binary), 422)
  await assert.rejects(share(44), { code: 'evidence_unavailable' })
  assert.deepEqual((await search()).items, facts.items)
  await admin.query("UPDATE evidence_files SET expires_at=now() WHERE file_id=$1", [log])
  await get(file(log), 409)
  // Lose access during the lookup, before returning the expiry diagnosis.
  grant.research = () => { f.readable = false; return true }
  await get(file(log), 503)
  f.readable = true
  grant.research = () => true
  grant.file = () => false
  await get(file(log), 404)
  assert.deepEqual(await readdir(root), [])
  // A failed optional writer leaves a searchable conclusion without log bytes.
  const broken = new History(pool, root, () => [-1])
  const failed = await broken.record(actor, scope, randomUUID(), { ...done, run_id: retry.run_id! })
  assert.equal(failed.log_error, 'log_write_failed')
  const found = await search('&q=保存に失敗')
  assert.equal(found.total, 1)
  assert.equal(found.items[0].state, 'found')
  await admin.query('UPDATE deployment SET hold=true')
  await get('history', 503)
  await get(file(binary), 503)
})
