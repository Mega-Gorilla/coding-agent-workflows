import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Pool } from 'pg'
import { digest } from '../src/adapters/files.js'
import { makeApi } from '../src/api/index.js'
import type { BrowsePage } from '../src/contracts/browse.js'
import { reader } from '../src/operations/browse.js'
import { History } from '../src/operations/history.js'
import { service } from '../src/operations/service.js'
import { guarded } from '../src/rules/read.js'
import { Fixtures, repo, token } from './fixtures.js'
import { testPool, type Cluster } from './postgres.js'
import { evidence } from './restore-files.js'
import { corrected as pr } from './restore-service.js'

const issue = 781

export async function collect(pg: Cluster, root: string, version: 7 | 8) {
  const scope = { repo_id: repo, issue }
  const pool = new Pool(pg.app)
  try {
    const Records: typeof History = version === 7
      ? (await import(pathToFileURL(join(process.env.DL_OLD_DIST!, 'src/operations/history.js')).href)).History
      : History
    const h = new Records(pool, root)
    const who = new Fixtures().state.identity
    const start = { op: 'start', condition_version: 'v1' } as const
    if (version === 7) {
      await pg.withAdmin(db => db.query("INSERT INTO issues VALUES ($1,$2,'v1')", [repo, issue]))
      await h.record(who, scope, randomUUID(), { op: 'link', role: 'reference', pr, pr_repo_id: repo })
    }
    const run_id = (await h.record(who, scope, randomUUID(), start)).run_id!
    const result = await h.record(who, scope, randomUUID(), {
      op: 'result', run_id, artifact: Buffer.from(run_id), outcome: 'found',
    })
    await h.record(who, scope, randomUUID(), { op: 'attach', pr, run_id })
    const pair = (await evidence(pg)).filter(e => e.run_id === run_id)
    assert.equal(pair.length, 2)
    const log = pair.find(e => !e.required)!
    const artifact = pair.find(e => e.required)!
    assert.equal(artifact.sha256, digest(run_id))
    assert.equal(log.sha256, digest(JSON.stringify({ event: 'finished', run_id, outcome: 'found' }) + '\n'))
    assert.equal(log.receipt_id, result.receipt_id)
    return { artifact, log, run_id }
  } finally { await pool.end() }
}

type Run = Awaited<ReturnType<typeof collect>>

export async function examine(pg: Cluster, root: string, runs: Run[], id: string, files: Set<string>, held: boolean) {
  const pool = testPool(pg.app)
  const f = new Fixtures()
  Object.assign(f.state.identity, { role: 'viewer', write: false, restore_id: id, expires: Date.UTC(2099, 0) })
  const view = await f.readOptions(root).resolve(token, repo)
  let accesses = 0
  const read = { get root() { accesses++; return root }, resolve: async (credential: string, repoId: string) => {
    const { identity, stillCurrent } = await f.readOptions(root).resolve(credential, repoId)
    return { ...view, identity, stillCurrent }
  } }
  view.issue = n => n === issue
  view.pr = n => n === pr ? new Set<string>() : undefined
  view.research = (_, run) => runs.some(r => r.run_id === run)
  view.file = file => files.has(file)
  const api = await makeApi(service(pool, guarded(f.resolve, read)), reader(pool, f.resolve, read))
  const get = async (path: string, code = 200) => {
    const res = await api.inject({ url: '/v1/repos/' + repo + '/' + path, headers: { authorization: 'Bearer ' + token } })
    assert.equal(res.statusCode, code, path + ' returned ' + res.statusCode)
    if (code !== 200) assert.deepEqual(res.json(), { error: code === 409 ? 'stale_owner' : 'unavailable' })
    return res
  }
  const path = (e: Run['log']) => 'files/' + e.file_id + '?issue=' + issue +
    '&run_id=' + e.run_id + '&receipt_id=' + e.receipt_id
  const history = 'history?kind=research&issue=' + issue
  const ok = runs.at(-1)!
  try {
    for (const url of [history, path(ok.log)]) {
      f.state.identity.restore_id = 'initial'
      await get(url, held ? 503 : 409)
      f.state.identity.restore_id = id
      if (held) await get(url, 503)
    }
    if (held) return
    const search = async (extra = '') => (await get(history + extra)).json<BrowsePage>()
    const before = accesses
    const page = await search('&pr=' + pr)
    assert.equal(page.total, runs.length)
    let after = ''
    for (const run of [...runs].reverse()) {
      const part = await search('&limit=1' + after)
      assert.equal(part.total, runs.length)
      assert.equal(part.items.length, 1)
      assert.partialDeepStrictEqual(part.items[0], {
        run_id: run.run_id, receipt_id: run.log.receipt_id, state: 'found', condition_version: 'v1',
      })
      assert.deepEqual(part.items[0].file_ids ?? [], [run.artifact, run.log].map(e => e.file_id).filter(x => files.has(x)))
      after = part.next ? '&after=' + part.next : ''
      assert.equal(!!after, run !== runs[0])
    }
    assert.equal(accesses, before)
    for (const run of runs) {
      const matched = await search('&run_kind=research&run_id=' + run.run_id)
      assert.equal(matched.total, 1)
      for (const entry of [run.log, run.artifact]) {
        assert.ok(files.has(entry.file_id))
        assert.equal(digest((await get(path(entry))).rawPayload), entry.sha256)
      }
    }
  } finally { await api.close(); await pool.end() }
}
