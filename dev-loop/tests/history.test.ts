import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { gunzipSync } from 'node:zlib'
import { Client, Pool } from 'pg'
import { migrate } from '../src/adapters/migrations.js'
import { History } from '../src/operations/history.js'
import type { Identity } from '../src/rules/access.js'
import { cluster } from './postgres.js'

// The two repository IDs would collide if coerced to JavaScript numbers.
const a = '9007199254740992'
const b = '9007199254740993'
const scope = { repo_id: a, issue: 98 }
const actor = (repo_id: string): Identity => ({
  repo_id, actor: 'researcher', role: 'implementer', write: true, restore_id: 'initial',
  device: 'pc', session: 'test', expires: Date.now() + 120_000
})
const edge = (repo_id: string, issue: number, pr: number, role: 'reference' | 'requirement') =>
  ({ repo_id, issue, pr, role, source: 'explicit' })

test('L: explicit issue links and pre-PR research survive retries and attachment', async t => {
  const pg = await cluster()
  const pool = new Pool(pg.app)
  const seed = new Client(pg.admin)
  t.after(async () => {
    try { await Promise.all([pool.end(), seed.end()]) } finally { await pg.close() }
  })
  await migrate(pg.migrator)
  const root = await mkdtemp(join(await realpath(process.env.DL_TMP!), 'evidence-'))
  t.after(async () => {
    assert.equal(await realpath(root), root)
    await rm(root, { recursive: true, maxRetries: 3 })
  })
  await seed.connect()
  await seed.query('INSERT INTO repositories VALUES ($1),($2)', [a, b])
  await seed.query(`INSERT INTO issues VALUES
    ($1,98,'v1'),($1,81,'v1'),($1,108,'v1'),($2,98,'v1')`, [a, b])

  const history = new History(pool, root)
  const who = actor(a)
  const start = { op: 'start', condition_version: 'v1' } as const
  const command = randomUUID()
  const first = await history.record(who, scope, command, start)
  assert.ok(first.run_id && first.work_id)
  assert.equal(first.event_seq, 1)

  await t.test('session expiry during receipt SQL rolls back writes and denies reads and replays', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const session = { ...who }
    for (const [mode, action] of [
      ['SHARE', () => history.record(session, scope, randomUUID(), start)],
      ['ACCESS EXCLUSIVE', () => history.receipt(session, scope, first.receipt_id)],
      ['ACCESS EXCLUSIVE', () => history.receipt(session, scope, randomUUID())],
      ['ACCESS EXCLUSIVE', () => history.record(session, scope, command, start)]
    ] as const) {
      session.expires = Date.now() + 5000
      await seed.query(`BEGIN; LOCK TABLE work_receipts IN ${mode} MODE`)
      const denied = assert.rejects(action(), { code: 'unauthorized' })
      try {
        await t.waitFor(async () => {
          assert.ok((await seed.query(`SELECT FROM pg_locks
            WHERE relation='work_receipts'::regclass AND NOT granted`)).rowCount)
        })
        t.mock.timers.tick(5000)
      } finally {
        await seed.query('ROLLBACK')
        await denied
      }
    }
    assert.equal((await pool.query('SELECT 1 FROM work_items')).rowCount, 1)
    assert.equal((await pool.query('SELECT 1 FROM work_runs')).rowCount, 1)
    assert.equal((await pool.query('SELECT 1 FROM work_receipts')).rowCount, 1)
  })

  assert.deepEqual(await history.record(who, scope, command, start), first)
  const result = {
    op: 'result', run_id: first.run_id, outcome: 'found', artifact: Buffer.from('fixture')
  } as const
  const finish = randomUUID()
  const submit = () => history.record(who, scope, finish, result)
  const [done, retry] = await Promise.all([submit(), submit()])
  assert.equal(done.event_seq, 2)
  assert.equal(done.run_id, first.run_id)
  assert.deepEqual(retry, done)
  assert.deepEqual(await history.receipt(who, scope, done.receipt_id), done)
  assert.equal((await pool.query('SELECT 1 FROM work_receipts')).rowCount, 2)
  assert.equal((await pool.query('SELECT pr FROM pulls')).rowCount, 0)
  await assert.rejects(history.record(who, scope, finish, { ...result, artifact: Buffer.from('changed') }),
    { code: 'command_conflict' })
  await assert.rejects(history.record(who, scope, randomUUID(), result), { code: 'already_completed' })
  await assert.rejects(history.record({ ...who, expires: 0 }, scope, finish, result), { code: 'unauthorized' })
  await assert.rejects(history.runs(actor(b), a, { issue: 98 }), { code: 'forbidden' })
  await assert.rejects(history.receipt(actor(b), { repo_id: b, issue: 98 }, done.receipt_id),
    { code: 'missing_source' })

  await seed.query('INSERT INTO pulls (repo_id, pr) VALUES ($1,113),($1,114),($1,115),($2,114)', [a, b])
  const edges = [
    edge(a, 98, 113, 'requirement'), edge(a, 98, 114, 'requirement'),
    edge(a, 81, 114, 'reference'), edge(b, 98, 114, 'requirement')
  ]
  await t.test('both directions, role filters, scoped commands and unlinked records', async () => {
    for (const [i, link] of edges.entries()) {
      const { repo_id, issue, pr, role } = link
      const receipt = await history.record(actor(repo_id), { repo_id, issue },
        i < 2 ? randomUUID() : command, { op: 'link', pr_repo_id: repo_id, pr, role })
      if (i >= 2) assert.equal(receipt.event_seq, 1)
    }
    const duplicate = { op: 'link', pr_repo_id: a, pr: 114, role: 'reference' } as const
    await assert.rejects(history.record(who, scope, randomUUID(), duplicate), { code: 'already_linked' })
    await assert.rejects(history.record(who, scope, randomUUID(), { ...duplicate, pr_repo_id: b }),
      { code: 'wrong_target' })
    assert.deepEqual(await history.links(who, a, { issue: 98 }), [edges[0], edges[1]])
    assert.deepEqual(await history.links(who, a, { pr: 114 }), [edges[2], edges[1]])
    assert.deepEqual(await history.links(who, a, { pr: 114 }, 'requirement'), [edges[1]])
    assert.deepEqual(await history.links(who, a, { issue: 81 }, 'reference'), [edges[2]])
    assert.deepEqual(await history.links(who, a, { issue: 108 }), [])
    assert.deepEqual(await history.links(who, a, { pr: 115 }), [])
    assert.deepEqual(await history.links(actor(b), b, { issue: 98 }), [edges[3]])
    assert.deepEqual(await history.links(actor(b), b, { pr: 114 }), [edges[3]])
  })

  const { rows: files } = await pool.query('SELECT * FROM evidence_files ORDER BY kind')
  const [artifact, log] = files
  assert.deepEqual(files.map(f => [f.kind, f.format, f.required]), [
    ['artifact', 'binary', true], ['log', 'jsonl.gz', false]
  ])
  for (const file of files) {
    assert.equal(file.run_id, first.run_id)
    assert.equal(file.receipt_id, done.receipt_id)
    const bytes = await readFile(join(root, file.storage_key))
    assert.equal(bytes.length, file.stored_bytes)
    const content = file.required ? bytes : gunzipSync(bytes)
    assert.equal(createHash('sha256').update(content).digest('hex'), file.sha256)
    if (file.required) assert.deepEqual(content, result.artifact)
    else assert.equal(content.toString(),
      JSON.stringify({ event: 'finished', run_id: first.run_id, outcome: 'found' }) + '\n')
  }

  const attach = (pr: number, run_id = result.run_id, id = randomUUID()) =>
    history.record(who, scope, id, { op: 'attach', pr, run_id })
  const expected = [{
    issue: 98, work_id: first.work_id, condition_version: 'v1', run_id: first.run_id,
    start_receipt: first.receipt_id, result_receipt: done.receipt_id, outcome: 'found',
    log_error: null, file_ids: [artifact.file_id, log.file_id]
  }]
  assert.deepEqual(await history.runs(who, a, { issue: 98 }), expected)
  assert.deepEqual(await history.runs(who, a, { pr: 114 }), [])
  await assert.rejects(attach(115), { code: 'wrong_target' })
  await attach(114)
  assert.deepEqual(await submit(), done)
  assert.deepEqual(await history.receipt(who, scope, done.receipt_id), done)
  assert.deepEqual(await history.runs(who, a, { pr: 114 }), expected)
  assert.deepEqual(await history.runs(who, a, { issue: 98 }), expected)
  assert.deepEqual(await history.runs(actor(b), b, { pr: 114 }), [])
  assert.equal((await pool.query('SELECT 1 FROM work_items')).rowCount, 1)
  assert.equal((await pool.query('SELECT 1 FROM work_runs')).rowCount, 1)
  assert.equal((await pool.query('SELECT 1 FROM evidence_files')).rowCount, 2)
  assert.deepEqual((await readdir(root)).sort(), [artifact.storage_key, log.storage_key].sort())

  await t.test('expiry during attachment rejects only that command, including retries', async t => {
    const id = randomUUID()
    const retry = () => attach(113, result.run_id, id)
    await seed.query('BEGIN; LOCK TABLE work_receipts IN SHARE MODE')
    const denied = assert.rejects(retry(), { status: 409, code: 'evidence_unavailable' })
    try {
      await t.waitFor(async () => {
        assert.ok((await seed.query(`SELECT FROM pg_locks WHERE relation='work_receipts'::regclass
          AND mode='RowExclusiveLock' AND NOT granted`)).rowCount)
      })
      await seed.query('UPDATE evidence_files SET expires_at=clock_timestamp() WHERE required')
    } finally {
      // Publish the expiry and release the blocked INSERT together.
      await seed.query('COMMIT')
      await denied
    }
    await seed.query('UPDATE evidence_files SET expires_at=$1 WHERE required', [artifact.expires_at])
    await assert.rejects(retry(), { code: 'evidence_unavailable' })
    assert.deepEqual(await history.runs(who, a, { pr: 113 }), [])
    assert.deepEqual(await history.runs(who, a, { pr: 114 }), expected)
  })

  await t.test('a dependent operation verifies the artifact again, independent of the log', async () => {
    const path = join(root, artifact.storage_key)
    await writeFile(path, Buffer.from('altered'))
    await assert.rejects(attach(113), { code: 'evidence_unavailable' })
    await unlink(path)
    await assert.rejects(attach(113), { code: 'evidence_unavailable' })
    assert.deepEqual(await history.runs(who, a, { pr: 113 }), [])
    await writeFile(path, result.artifact, { flag: 'wx' })
    // Simulate expiry on the disposable fixture without changing the PC clock.
    await seed.query('UPDATE evidence_files SET expires_at=clock_timestamp() WHERE required')
    await assert.rejects(attach(113), { code: 'evidence_unavailable' })
    await seed.query('UPDATE evidence_files SET expires_at=$1 WHERE required', [artifact.expires_at])
    await unlink(join(root, log.storage_key))
    await attach(113)
    assert.deepEqual(await submit(), done)
    assert.deepEqual(await history.runs(who, a, { pr: 113 }), expected)
    assert.deepEqual(await readdir(root), [artifact.storage_key])
  })

  const work_id = first.work_id
  await t.test('only the first PR follows reruns until each run is explicitly shared', async () => {
    const rerun = await history.record(who, scope, randomUUID(), { ...start, work_id })
    assert.equal(rerun.work_id, work_id)
    assert.ok(rerun.run_id && rerun.run_id !== first.run_id)
    assert.deepEqual(await history.runs(who, a, { pr: 113 }), expected)
    await history.record(who, scope, randomUUID(), { ...result, run_id: rerun.run_id })
    const both = await history.runs(who, a, { issue: 98 })
    assert.deepEqual(both.map(row => row.run_id), [first.run_id, rerun.run_id])
    assert.deepEqual(await history.runs(who, a, { pr: 114 }), both)
    assert.deepEqual(await history.runs(who, a, { pr: 113 }), expected)
    await assert.rejects(attach(114, rerun.run_id), { code: 'already_attached' })

    const before = await readdir(root)
    const id = randomUUID()
    const shared = await attach(113, rerun.run_id, id)
    assert.deepEqual(await attach(113, rerun.run_id, id), shared)
    await assert.rejects(attach(113, rerun.run_id), { code: 'already_attached' })
    assert.deepEqual(await history.runs(who, a, { pr: 113 }), both)
    assert.deepEqual((await readdir(root)).sort(), before.sort())
    assert.equal((await pool.query('SELECT 1 FROM work_runs')).rowCount, 2)
    assert.equal((await pool.query('SELECT 1 FROM work_items')).rowCount, 1)
    assert.equal((await pool.query('SELECT 1 FROM evidence_files')).rowCount, 4)
  })
})
