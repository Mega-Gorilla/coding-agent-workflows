import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Pool } from 'pg'
import { digest, verified } from '../src/adapters/files.js'
import { makeApi } from '../src/api/index.js'
import type { BrowsePage } from '../src/contracts/browse.js'
import { reader } from '../src/operations/browse.js'
import { History } from '../src/operations/history.js'
import { service } from '../src/operations/service.js'
import { guarded } from '../src/rules/read.js'
import { Fixtures, repo, token } from './fixtures.js'
import type { Cluster } from './postgres.js'
import { allowed, evidence, type Current } from './restore-files.js'

const issue = 781, pr = 782
export const laterIssue = 783
const other = '9007199254740992'

export async function collect(pg: Cluster, root: string, first = false, number = issue) {
  const scope = { repo_id: repo, issue: number }
  const target = number === issue ? pr : pr + 2
  const pool = new Pool(pg.app)
  try {
    const Records: typeof History = first
      ? (await import(pathToFileURL(join(process.env.DL_OLD_DIST!, 'src/operations/history.js')).href)).History
      : History
    const h = new Records(pool, root)
    const who = new Fixtures().state.identity
    const start = { op: 'start', condition_version: 'v1' } as const
    if (first) {
      await pg.withAdmin(async db => {
        await db.query('INSERT INTO repositories VALUES ($1) ON CONFLICT DO NOTHING', [other])
        await db.query("INSERT INTO issues VALUES ($1,$2,'v1'),($3,$2,'v1')", [repo, number, other])
        await db.query('INSERT INTO pulls (repo_id,pr) VALUES ($1,$2)', [repo, target])
      })
      await h.record({ ...who, repo_id: other }, { ...scope, repo_id: other }, randomUUID(), start)
      await h.record(who, scope, randomUUID(), { op: 'link', role: 'reference', pr: target, pr_repo_id: repo })
    }
    const run_id = (await h.record(who, scope, randomUUID(), start)).run_id!
    const result = await h.record(who, scope, randomUUID(), {
      op: 'result', run_id, artifact: Buffer.from(run_id), outcome: 'found',
    })
    await h.record(who, scope, randomUUID(), { op: 'attach', pr: target, run_id })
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

export async function changes(pg: Cluster, root: string, deleted: Run, expired: Run, revoked: Run) {
  const at = expired.log.expires
  const observation: Current = { deleted: [deleted.log.file_id], revoked: [revoked.run_id], pending: 0, at, end: '' }
  assert.equal(allowed(expired.log, { ...observation, at: at - 1 }), 'readable')
  for (const instant of [at, at + 1]) assert.equal(allowed(expired.log, { ...observation, at: instant }), 'expired')
  await unlink(join(root, deleted.log.storage_key))
  await collect(pg, root, false, laterIssue)
  return observation
}

export async function examine(t: TestContext, pg: Cluster, root: string, runs: Run[],
                              id: string, files: Set<string>, revoked: string[], held: boolean) {
  const pool = new Pool(pg.app)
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
  view.research = (_, run) => !revoked.includes(run)
  view.file = file => files.has(file)
  view.excerpt = row => revoked.includes(row.run_id!) ? '非公開' : '調査済み'
  const api = await makeApi(service(pool, guarded(f.resolve, read)), reader(pool, f.resolve, read))
  const get = async (path: string, code = 200) => {
    const res = await api.inject({ url: '/v1/repos/' + repo + '/' + path, headers: { authorization: 'Bearer ' + token } })
    assert.equal(res.statusCode, code, path + ' returned ' + res.statusCode)
    if (code !== 200) assert.deepEqual(res.json(), { error: code === 404 ? 'not_found' :
      code === 409 ? 'stale_owner' : 'unavailable' })
    return res
  }
  const path = (e: Run['log']) => 'files/' + e.file_id + '?issue=' + issue +
    '&run_id=' + e.run_id + '&receipt_id=' + e.receipt_id
  const history = 'history?kind=research&issue=' + issue
  const visible = runs.filter(r => !revoked.includes(r.run_id))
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
    const hidden = await get('history?kind=research&issue=' + laterIssue)
    assert.equal(hidden.json<BrowsePage>().total, 0)
    for (const id of revoked) assert.ok(!JSON.stringify(page).includes(id))
    assert.equal(page.total, visible.length)
    assert.equal((await search('&q=非公開')).total, 0)
    assert.equal((await search('&q=調査済み')).total, visible.length)
    let after = ''
    for (const run of [...visible].reverse()) {
      const part = await search('&limit=1' + after)
      assert.equal(part.total, visible.length)
      assert.equal(part.items.length, 1)
      assert.partialDeepStrictEqual(part.items[0], {
        run_id: run.run_id, receipt_id: run.log.receipt_id, state: 'found', condition_version: 'v1',
      })
      assert.deepEqual(part.items[0].file_ids ?? [], [run.artifact, run.log].map(e => e.file_id).filter(x => files.has(x)))
      after = part.next ? '&after=' + part.next : ''
      assert.equal(!!after, run !== visible[0])
    }
    assert.equal(accesses, before)
    for (const run of runs) {
      const matched = await search('&run_kind=research&run_id=' + run.run_id)
      assert.equal(matched.total, +visible.includes(run))
      for (const entry of [run.log, run.artifact]) {
        if (!files.has(entry.file_id)) await get(path(entry), 404)
        else assert.equal(digest((await get(path(entry))).rawPayload), entry.sha256)
      }
    }
    // Expire the file during verification, while the credential stays valid.
    const now = Date.now()
    t.mock.timers.enable({ apis: ['Date'], now })
    try {
      view.file = file => { t.mock.timers.setTime(Math.ceil(ok.log.expires) + 1); return files.has(file) }
      await get(path(ok.log), 503)
    } finally { t.mock.timers.reset() }
    view.file = file => { f.readable = false; return files.has(file) }
    await get(path(ok.artifact), 503)
    return page.items
  } finally { await api.close(); await pool.end() }
}

// Mutate a disposable twin only. Never grant the viewer access to this writer.
export async function proofLoss(pg: Cluster, root: string, restoreId: string, optional: Run, required: Run) {
  const pool = new Pool(pg.app)
  try {
    const h = new History(pool, root)
    const actor = { ...new Fixtures().state.identity, restore_id: restoreId }
    const via = 799, scope = { repo_id: repo, issue }
    await pg.withAdmin(db => db.query('INSERT INTO pulls (repo_id,pr) VALUES ($1,$2)', [repo, via]))
    await h.record(actor, scope, randomUUID(), { op: 'link', role: 'reference', pr: via, pr_repo_id: repo })
    const attach = (run_id: string) =>
      h.record(actor, scope, randomUUID(), { op: 'attach', pr: via, run_id })
    const prior = await h.receipt(actor, scope, required.log.receipt_id)
    assert.equal(prior.outcome, 'found')
    const key = join(root, required.artifact.storage_key)
    await writeFile(key, Buffer.alloc(required.artifact.stored_bytes))
    await assert.rejects(attach(required.run_id), { code: 'evidence_unavailable' })
    await unlink(key)
    await assert.rejects(attach(required.run_id), { code: 'evidence_unavailable' })
    await writeFile(key, required.run_id, { flag: 'wx' })
    await pg.withAdmin(db => db.query('UPDATE evidence_files SET expires_at=clock_timestamp() WHERE file_id=$1',
      [required.artifact.file_id]))
    await assert.rejects(attach(required.run_id), { code: 'evidence_unavailable' })
    assert.deepEqual(await h.receipt(actor, scope, required.log.receipt_id), prior)
    // Missing, corrupt and failed optional logs must preserve the source and next action.
    const results = [await h.receipt(actor, scope, optional.log.receipt_id)]
    for (const failed of [false, true]) {
      const writer = failed ? new History(pool, root, () => [-1]) : h
      const { run_id } = await writer.record(actor, scope, randomUUID(), { op: 'start', condition_version: 'v1' })
      assert.ok(run_id)
      const result = await writer.record(actor, scope, randomUUID(), {
        op: 'result', run_id, outcome: 'found', artifact: Buffer.from(run_id),
      })
      assert.equal(result.log_error, failed ? 'log_write_failed' : null)
      if (!failed) {
        const log = (await evidence(pg)).find(e => e.run_id === run_id && e.kind === 'log')!
        await writeFile(join(root, log.storage_key), Buffer.alloc(log.stored_bytes))
        await assert.rejects(verified(root, log, run_id), { code: 'evidence_unavailable' })
      }
      results.push(result)
    }
    for (const result of results) {
      assert.equal(result.outcome, 'found')
      assert.equal((await attach(result.run_id!)).pr, via)
      assert.deepEqual(await h.receipt(actor, scope, result.receipt_id), result)
    }
    assert.deepEqual((await h.runs(actor, repo, { pr: via })).map(r => r.result_receipt),
      results.map(r => r.receipt_id))
  } finally { await pool.end() }
}
