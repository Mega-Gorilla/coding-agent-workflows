import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { listenPreview } from '../src/api/preview.js'
import { codexReview } from '../src/adapters/codex-review.js'
import { migrate } from '../src/adapters/migrations.js'
import { review, reviewSettings } from '../src/adapters/preview-model.js'
import { ownerReply } from './preview-owner.js'
import { fixture, inspectTarget, matchesObservation, material, revision, readMaterial, observedVersion } from '../src/cli/preview-target.js'
import { describe, previewSource, readStation, runPreview, singleTarget } from '../src/cli/preview.js'
import { allRows, cluster } from './postgres.js'
import { previewDb } from './preview-db.js'
import { previewFlow } from './preview-flow.js'
import { snapshot } from './preview-target.js'
import { mockReviewServer } from './preview-wire.js'

// Run manually with the two fixture commits fetched. No gh, login or model in this exercise.
test('P1/P3: pin #149, confirm through a mock chat and replay only by lookup', async t => {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const input = await readMaterial(root)
  const { files, head, base } = fixture
  const data = JSON.parse(input.prompt(randomUUID()).split('\n').at(-1)!)
  assert.throws(() => material(head, data.patch))
  assert.throws(() => material(base, data.patch.slice(0, -1)))
  const meta = snapshot(), pr = meta.data.repository.pullRequest
  const initial = revision(meta, '')
  const dir = await mkdtemp(join(process.env.DL_TMP!, 'preview-source-'))
  t.after(() => rm(dir, { recursive: true }))
  const inspect = () => observedVersion(dir, async () => revision(meta, ''))
  await assert.rejects(inspect())
  await writeFile(join(dir, 'source-version'), 'new', { flag: 'wx' })
  assert.equal(await inspect(), initial)
  meta.data.repository.viewerPermission = 'READ'
  await assert.rejects(inspect())
  meta.data.repository.viewerPermission = 'WRITE'
  const changed = await inspect()
  assert.notEqual(changed, initial)
  assert.equal(await inspect(), changed)
  for (const patch of [{ baseRefOid: head }, { headRefOid: base }, { headRepository: { databaseId: 1 } },
    { changedFiles: 1 }, { files: { ...pr.files, nodes: pr.files.nodes.slice(1) } }]) {
    assert.throws(() => revision({ data: { ...meta.data, repository: {
      ...meta.data.repository, pullRequest: { ...pr, ...patch } } } }, ''))
  }
  assert.throws(() => revision(meta, head + '\0checkout\n'))
  assert.throws(() => revision(meta, base + '\0\n'))
  const chat = randomUUID(), request = randomUUID()
  const { question } = describe(input, initial, 'initial', chat)
  const changedText = { ...input, prompt: (id: string) => input.prompt(id).replace('独立', '別個') }
  assert.notEqual(describe(changedText, initial, 'initial', chat).question, question)
  const file = join(dir, 'station.json')
  const station = JSON.stringify({ chat, port: 5432, password: 'x'.repeat(32), restoreId: 'initial', exe: 'mock' })
  await writeFile(file, station)
  const { stillCurrent } = readStation(dir, chat)
  let owner = ownerReply(chat, question, 'declined')
  const source = previewSource(input, chat, 'initial', async () => revision(meta, ''), async () => owner,
    v => v === initial, stillCurrent)
  let calls = 0
  const simulate: Parameters<typeof runPreview>[3] = async job => {
    const options = { ...job, ...reviewSettings, codexHome: 'home', cwd: 'empty', signal: AbortSignal.timeout(12_000) }
    const io = mockReviewServer(options, prompt => {
      calls++
      assert.equal(prompt, input.prompt(job.runId))
      return { runId: job.runId, inputDigest: input.inputDigest, findings: [], unchecked: ['Not executed'],
        files: files.map(f => ({ path: f.path, status: 'checked', reason: 'Synthetic' })) }
    })
    return { state: 'completed', ...await codexReview(io, options) }
  }
  const pg = await cluster()
  try {
    await migrate(pg.migrator)
    await previewDb(pg)
    const api = await listenPreview(pg.preview, source)
    try {
      await assert.rejects(runPreview(api, request, input, simulate), { status: 403 })
      owner = ownerReply(chat, question)
      assert.equal((await runPreview(api, randomUUID(), changedText, simulate)).reason, 'not_sent')
      assert.equal(calls, 0)
      owner = ownerReply(chat, question)
      const failed = await runPreview(api, randomUUID(), input, job =>
        review({ exe: '', home: dir, cwd: dir, temp: dir }, job))
      assert.equal(failed.reason, 'not_sent')
      assert.equal((await api.show(failed.runId)).state, 'stopped')
      owner = ownerReply(chat, question)
      const result = await runPreview(api, request, input, simulate)
      assert.equal(result.state, 'completed')
      assert.equal(result.request?.bodyDigest, createHash('sha256').update(input.prompt(result.runId)).digest('hex'))
    } finally { await api.stop() }
    const again = await listenPreview(pg.preview, source)
    try {
      assert.equal((await runPreview(again, request, input, simulate)).state, 'completed')
      await assert.rejects(runPreview(again, randomUUID(), input, simulate), { status: 409 })
      const original = owner
      owner = { ...original, turn: randomUUID(), client: randomUUID() }
      await assert.rejects(runPreview(again, randomUUID(), input, simulate), { status: 409 })
      owner = original
      meta.data.repository.viewerPermission = 'READ'
      assert.equal((await again.lookup(request)).result, undefined)
      meta.data.repository.viewerPermission = 'WRITE'
      assert.equal((await again.lookup(request)).state, 'stale')
      assert.equal(calls, 1)
    } finally { await again.stop() }

    let recheck = false, sends = 0
    const permit = (revision: string) => ownerReply(chat, describe(input, revision, 'initial', chat).question)
    let bound = permit(changed)
    const concurrent = previewSource(input, chat, 'initial', inspect, async () => {
      if (recheck) {
        recheck = false
        meta.data.repository.viewerPermission = 'READ'
        await assert.rejects(inspect())
        meta.data.repository.viewerPermission = 'WRITE'
      }
      return bound
    }, v => matchesObservation(dir, v), stillCurrent)
    const race = await listenPreview(pg.preview, concurrent)
    try {
      for (const failure of ['concurrent', 'unavailable']) {
        const id = randomUUID()
        const result = await runPreview(race, id, input, async job => {
          recheck = failure === 'concurrent'
          if (!recheck) meta.data.repository.viewerPermission = 'READ'
          try { await job.beforeTurn() } catch {
            return { state: 'stopped', reason: 'not_sent' }
          } finally { meta.data.repository.viewerPermission = 'WRITE' }
          sends++
          throw new Error('Unverified turn')
        })
        assert.equal(result.state, 'stopped')
        assert.equal((await race.lookup(id)).reason, 'not_sent')
        bound = permit(await inspect())
      }
      assert.equal(sends, 0)
      assert.equal((await runPreview(race, randomUUID(), input, simulate)).state, 'completed')
      assert.equal(calls, 2)
      for (const revoke of ['station', 'connect']) {
        bound = permit(await inspect())
        const id = randomUUID()
        await assert.rejects(runPreview(race, id, input, async job => {
          if (revoke === 'station') await writeFile(file, station.replace('5432', '5433'))
          else await pg.withAdmin(db => db.query('REVOKE CONNECT ON DATABASE postgres FROM dl_preview'))
          try { await job.beforeTurn() } finally {
            if (revoke === 'station') await writeFile(file, station)
            else await pg.withAdmin(db => db.query('GRANT CONNECT ON DATABASE postgres TO dl_preview'))
          }
          sends++
          throw new Error('Unexpected send')
        }), { status: 503 })
        const pending = await race.lookup(id)
        assert.equal(pending.state, 'pending')
        if (revoke === 'station') {
          const issue = meta.data.repository.issue98, saved = issue.version
          let unavailable = false
          const observe = () => inspectTarget(root, dir, async () => {
            if (unavailable) throw new Error('offline')
            return { meta, local: '' }
          })
          // The issue changes either before the CLI starts or between the CLI and API checks.
          for (const alreadyChanged of [true, false]) {
            issue.version = alreadyChanged ? '0'.repeat(64) : saved
            const target = await singleTarget('lookup', observe)
            assert.equal(!target.input, alreadyChanged)
            issue.version = '0'.repeat(64)
            const lookup = await listenPreview(pg.preview, previewSource(target.input, chat, 'initial',
              target.current, async () => bound, v => matchesObservation(dir, v), stillCurrent))
            try {
              const before = await pg.withAdmin(allRows)
              meta.data.repository.viewerPermission = 'READ'
              await assert.rejects(singleTarget('show', observe), { status: 403 })
              await assert.rejects(lookup.lookup(id), { status: 403 })
              meta.data.repository.viewerPermission = 'WRITE'
              unavailable = true
              await assert.rejects(lookup.show(pending.runId), { status: 403 })
              unavailable = false
              assert.deepEqual(await pg.withAdmin(allRows), before)
              const receipt = { runId: pending.runId, requestId: id, state: 'pending', reason: 'completion_unconfirmed' }
              assert.deepEqual(await lookup.lookup(id), receipt)
              assert.deepEqual(await lookup.show(pending.runId), receipt)
              await assert.rejects(lookup.start(id), { status: 403 })
            } finally { await lookup.stop() }
          }
          await assert.rejects(singleTarget('run', observe))
          issue.version = saved
        }
        await race.finish(pending.runId, { state: 'stopped', reason: 'not_sent' })
      }
      assert.equal(sends, 0)
    } finally { await race.stop() }
    await previewFlow(pg, t, data.patch)
  } finally { await pg.close() }
})
