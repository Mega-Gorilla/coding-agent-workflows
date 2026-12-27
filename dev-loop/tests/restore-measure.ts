import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Pool } from 'pg'
import { digest } from '../src/adapters/files.js'
import { migrate } from '../src/adapters/migrations.js'
import { listen } from '../src/api/server.js'
import { digestHeader, formatHeader, type BrowsePage, type HistoryRow } from '../src/contracts/browse.js'
import type { Receipt, Status } from '../src/contracts/index.js'
import { History } from '../src/operations/history.js'
import { current, Fixtures, item, one, repo, request, token } from './fixtures.js'
import { cluster, type Cluster } from './postgres.js'
import { roundTrip } from './restore-files.js'

const warm = 5, trials = 25
const cases = [
  { name: 'A', runs: 30, steps: 0 },
  { name: 'B', runs: 300, steps: 0 },
  { name: 'C', runs: 30, steps: 13_000 },
]
type Load = typeof cases[number]

function latency(samples: number[]) {
  assert.equal(samples.length, trials)
  const sorted = samples.toSorted((a, b) => a - b)
  return { median: Number(sorted[12].toFixed(3)), p95: Number(sorted[23].toFixed(3)) }
}

// Reproduce 2C on one PR. Only result registration, including commit, is timed here.
async function seed(pool: Pool, root: string, url: string, f: Fixtures, { runs, steps }: Load) {
  async function post(path: string, body: object) {
    const res = await fetch(url + '/pulls/42/' + path, { method: 'POST', redirect: 'error',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ ...current, command_id: randomUUID(), ...body }) })
    const receipt = await res.json() as Receipt
    assert.equal(res.status, 201, path)
    return receipt
  }
  const h = new History(pool, root, function* () { for (let i = 0; i < steps; i++) yield i })
  const scope = { repo_id: repo, issue: 7 }, dev = f.state.identity
  await pool.query('INSERT INTO repositories VALUES ($1)', [repo])
  await pool.query("INSERT INTO issues VALUES ($1,7,'v1')", [repo])
  await pool.query('INSERT INTO pulls(repo_id,pr) VALUES ($1,42)', [repo])
  await h.record(dev, scope, randomUUID(), { op: 'link', pr_repo_id: repo, pr: 42, role: 'requirement' })
  await post('targets/sync', { target_epoch: 0 })
  const registration = await post('requests', request([{ ...one, issue: 7 }]))
  const { request_id } = registration
  assert.ok(request_id)
  const decline = { ...item, request_id, kind: 'test', answer: 'decline', reason_code: 'user_declined' } as const
  const decision_ref = f.register({ repo_id: repo, pr: 42, target_epoch: 1, ...decline })
  const answer = await post('answers', { ...decline, decision_ref })

  const times: number[] = [], ids: string[] = []
  const artifact = Buffer.alloc(1024, 65)
  for (let i = 0; i < runs; i++) {
    const { run_id } = await h.record(dev, scope, randomUUID(), { op: 'start', condition_version: 'v1' })
    assert.ok(run_id)
    const actor = i % 2 ? { ...dev, actor: 'helper' } : dev
    const command = randomUUID(), input = { op: 'result', run_id, outcome: i % 3 ? 'absent' : 'found', artifact } as const
    const start = performance.now()
    const result = await h.record(actor, scope, command, input)
    if (i >= runs - trials) times.push(performance.now() - start)
    assert.equal(result.log_error, null)
    ids.push(result.receipt_id)
  }
  const { rows } = await pool.query<{
    run_id: string, receipt_id: string, file_id: string, at: string, log: string, artifact: string
  }>(`
    SELECT w.run_id,w.receipt_id,l.file_id,l.sha256 AS log,a.sha256 AS artifact,
      to_char(w.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
    FROM work_receipts w JOIN evidence_files l USING (repo_id,issue,run_id,receipt_id)
    JOIN evidence_files a USING (repo_id,issue,run_id,receipt_id)
    WHERE w.operation='result' AND l.kind='log' AND a.kind='artifact' ORDER BY w.event_seq`)
  assert.deepEqual(rows.map(r => r.receipt_id), ids)
  let expected = Buffer.alloc(0)
  for (const [i, row] of rows.entries()) {
    const { run_id } = row
    expected = Buffer.from(Array.from({ length: steps }, (_, step) =>
      JSON.stringify({ event: 'progress', run_id, step }) + '\n').join('') +
      JSON.stringify({ event: 'finished', run_id, outcome: i % 3 ? 'absent' : 'found' }) + '\n')
    assert.equal(row.artifact, digest(artifact))
    assert.equal(row.log, digest(expected))
  }
  assert.equal(expected.length, steps ? 1_054_978 : 88)
  const { run_id, receipt_id, file_id, at: to } = rows.at(-1)!
  const filter = { issue: '7', kind: 'research', actor: 'dev', state: 'found', from: rows[runs / 5].at, to }
  const filtered = ids.filter((_, i) => i >= runs / 5 && i < runs - 1 && i % 6 === 0)
  assert.equal(filtered.length, runs === 30 ? 4 : 40)
  const paths = {
    status: '/pulls/42/status', history: '/history', filter: '/history?' + new URLSearchParams(filter),
    japanese: '/history?' + new URLSearchParams({ q: '辞退' }),
    file: '/files/' + file_id + '?' + new URLSearchParams({ issue: '7', run_id, receipt_id }),
  }
  return { paths, expected, hash: digest(expected), registrationMs: latency(times), ids: {
    history: [...ids.toReversed(), answer.receipt_id, registration.receipt_id],
    filter: filtered.toReversed(), japanese: [answer.receipt_id],
  } }
}

async function storage(pool: Pool, root: string, runs: number) {
  const { rows: [sizes] } = await pool.query(`
    SELECT pg_database_size(current_database())::int AS database, sum(pg_indexes_size(oid))::int AS indexes,
      (SELECT sum(stored_bytes)::int FROM evidence_files) AS external,
      (SELECT count(*) FROM receipts)::int + (SELECT count(*) FROM work_receipts)::int AS receipts
    FROM pg_class WHERE relkind='r' AND relnamespace='public'::regnamespace`)
  assert.equal(sizes.receipts, runs * 2 + 4)
  const files = await readdir(root)
  assert.equal(files.length, runs * 2)
  let bytes = 0
  for (const name of files) {
    const file = await lstat(join(root, name))
    assert.ok(file.isFile())
    bytes += file.size
  }
  assert.equal(bytes, sizes.external)
  return sizes
}

type Input = Awaited<ReturnType<typeof seed>>

async function observe(pg: Cluster, root: string, f: Fixtures, load: Load, restored?: { input: Input, restoreId: string }) {
  await using cleanup = new AsyncDisposableStack()
  const pool = new Pool({ ...pg.app, max: 4 })
  cleanup.defer(() => pool.end())
  let fileReads = 0
  const api = await listen(pg.app, f.resolve, {
    resolve: f.readOptions(root).resolve, get root() { fileReads++; return root },
  })
  cleanup.defer(api.stop)
  const url = api.address + '/v1/repos/' + repo
  const input = restored?.input ?? await seed(pool, root, url, f, load)
  const { ids, paths } = input
  const credential = randomUUID()
  f.launchers.set(credential, { ...f.state.identity, role: 'viewer', actor: 'reader', session: randomUUID(),
    write: false, restore_id: restored?.restoreId ?? current.restore_id })
  cleanup.defer(() => { f.launchers.delete(credential) })
  const headers = { authorization: 'Bearer ' + credential }
  const samples: Record<keyof typeof paths, number[]> = { status: [], history: [], filter: [], japanese: [], file: [] }
  const seen: { status?: Status, history: HistoryRow[], filter: HistoryRow[], japanese: HistoryRow[] } =
    { history: [], filter: [], japanese: [] }

  async function get(name: keyof typeof paths, round?: number, after?: string) {
    const query = after ? (paths[name].includes('?') ? '&' : '?') + 'after=' + after : ''
    const endpoint = url + paths[name] + query
    const prior = fileReads
    const start = performance.now()
    const reply = await fetch(endpoint, { headers, redirect: 'error' })
    const bytes = Buffer.from(await reply.arrayBuffer())
    if (round !== undefined && round >= warm) samples[name].push(performance.now() - start)
    assert.equal(reply.status, 200, name)
    assert.equal(fileReads - prior, name === 'file' ? 1 : 0)
    if (name === 'file') {
      assert.equal(reply.headers.get(formatHeader), 'jsonl')
      assert.equal(reply.headers.get(digestHeader), input.hash)
      assert.equal(Number(reply.headers.get('content-length')), bytes.length)
      assert.ok(bytes.equals(input.expected))
    } else if (name === 'status') {
      const body: Status = JSON.parse(bytes.toString())
      assert.equal(body.pr, 42)
      assert.deepEqual(body.allowed, ['inspect'])
      assert.equal(body.declines[0].receipt_id, ids.japanese[0])
      seen.status = body
    } else {
      const page: BrowsePage = JSON.parse(bytes.toString())
      const offset = after ? seen[name].length : 0
      assert.equal(page.total, ids[name].length)
      assert.deepEqual(page.items.map(row => row.receipt_id), ids[name].slice(offset, offset + 20))
      assert.equal(Boolean(page.next), offset + 20 < page.total)
      if (name === 'japanese') assert.equal(page.items[0].state, 'declined')
      if (round === undefined) {
        seen[name].push(...page.items)
        if (page.next) await get(name, round, page.next)
      }
    }
  }
  const order = Object.keys(paths) as (keyof typeof paths)[]
  for (let round = 0; round < warm + trials; round++)
    for (let i = 0; i < order.length; i++) await get(order[(round + i) % order.length], round)
  const latencyMs = Object.fromEntries(order.map(name => [name, latency(samples[name])]))
  // Keep the complete comparison outside the rotating first-page measurements.
  for (const name of ['history', 'filter', 'japanese'] as const) await get(name)
  const sizes = await storage(pool, root, load.runs)
  return { input, seen, sizes, latencyMs }
}

async function run(load: Load) {
  await using cleanup = new AsyncDisposableStack()
  async function fresh() {
    const pg = await cluster()
    cleanup.defer(pg.close)
    const root = await mkdtemp(join(pg.root, 'measure-'))
    cleanup.defer(async () => {
      assert.equal(await realpath(root), root)
      await rm(root, { recursive: true, maxRetries: 5 })
    })
    return { pg, root }
  }
  const f = new Fixtures()
  f.state.snapshot.requirements = { 7: 'v1' }
  const { pg: source, root: files } = await fresh()
  await migrate(source.migrator)
  const before = await observe(source, files, f, load)
  const maxRSSKiB = process.resourceUsage().maxRSS
  const { pg: target, root: newFiles } = await fresh()
  const { restoreId, timings, fileCount, archiveBytes } = await roundTrip(source, files, target, newFiles)
  assert.notEqual(restoreId, current.restore_id)
  assert.equal(fileCount, 2 * load.runs)
  const after = await observe(target, newFiles, f, load, { input: before.input, restoreId })
  assert.equal(after.sizes.external, before.sizes.external)
  assert.ok(isDeepStrictEqual(after.seen, before.seen), 'D7 restored status or history differs')
  const { history, filter, japanese } = after.seen
  const allowed = new Set(before.input.ids.history)
  const matchedRows = history.filter(row => allowed.has(row.receipt_id)).length
  return { ...load, warm, trials, logBytes: before.input.expected.length, maxRSSKiB,
    registrationMs: before.input.registrationMs, beforeMs: before.latencyMs, afterMs: after.latencyMs,
    source: before.sizes, restored: after.sizes, archiveBytes, attempts: 1, timings, fileCount,
    historyRows: history.length, filterRows: filter.length, japaneseRows: japanese.length,
    matchedRows, unexpectedRows: history.length - matchedRows, excludedFiles: 2 * load.runs - fileCount }
}

// Keep the Node process warm. Each run still owns its databases, files and pools.
export async function measure() {
  for (const load of cases) console.log('D7', JSON.stringify(await run(load)))
}
