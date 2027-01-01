import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { listenPreview } from '../src/api/preview.js'
import { codexReview } from '../src/adapters/codex-review.js'
import { migrate } from '../src/adapters/migrations.js'
import { reviewSettings } from '../src/adapters/preview-model.js'
import { acceptTrial } from '../src/adapters/preview-owner.js'
import { fixture, matchesObservation, material, revision, readMaterial, observedVersion } from '../src/cli/preview-target.js'
import { describe, previewSource, runPreview } from '../src/cli/preview.js'
import { cluster } from './postgres.js'
import { previewDb } from './preview-db.js'
import { mockReviewServer } from './preview-wire.js'

// Run manually with the two fixture commits fetched. No gh, login or model in this exercise.
test('P1/P3: pin #149, confirm through a mock chat and replay only by lookup', async t => {
  const input = await readMaterial(fileURLToPath(new URL('../../../', import.meta.url)))
  const { files, head, base, repository, branch } = fixture
  const data = JSON.parse(input.prompt(randomUUID()).split('\n').at(-1)!)
  assert.throws(() => material(head, data.patch))
  assert.throws(() => material(base, data.patch.slice(0, -1)))
  const issue = { id: 'fixture', state: 'OPEN', updatedAt: '2027-01-01T00:00:00Z' }
  const repo = { databaseId: repository }
  const pr = { ...issue, number: 149, isDraft: true, baseRefName: 'dev-loop', headRefName: branch,
    baseRepository: repo, headRepository: repo, headRefOid: head, baseRefOid: base, body: data.spec.join('\n'),
    changedFiles: 2, comments: { totalCount: 0 }, files: { nodes: files.map(f =>
      ({ path: f.path, additions: f.maxLine, deletions: 0, changeType: 'ADDED' })), pageInfo: { hasNextPage: false } } }
  const meta = { data: { viewer: { id: 'owner' }, repository: { ...repo, issue81: issue, issue98: issue,
    viewerPermission: 'WRITE', pullRequest: pr } } }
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
  const reply = (answer: string) => '<send_user_message_question_reply>\n' + JSON.stringify([{
    questionItemId: JSON.stringify(['request_user_input_async','call_test',0]), question, answer,
  }]) + '\n</send_user_message_question_reply>'
  const owner = { chat, turn: randomUUID(), client: randomUUID(), text: reply(acceptTrial) }
  const source = previewSource(input, chat, 'initial', async () => revision(meta, ''), async () => owner,
    v => v === initial)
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
      owner.text = reply('declined')
      await assert.rejects(runPreview(api, request, input, simulate), { status: 403 })
      owner.text = reply(acceptTrial)
      assert.equal((await runPreview(api, request, input, simulate)).state, 'completed')
    } finally { await api.stop() }
    const again = await listenPreview(pg.preview, source)
    try {
      assert.equal((await runPreview(again, request, input, simulate)).state, 'completed')
      await assert.rejects(runPreview(again, randomUUID(), input, simulate), { status: 409 })
      meta.data.repository.viewerPermission = 'READ'
      assert.equal((await again.lookup(request)).result, undefined)
      meta.data.repository.viewerPermission = 'WRITE'
      assert.equal((await again.lookup(request)).state, 'stale')
      assert.equal(calls, 1)
    } finally { await again.stop() }

    let recheck = false, sends = 0
    const permit = (revision: string) => ({ ...owner, client: randomUUID(), text: reply(acceptTrial)
      .replace('call_test', 'call_' + randomUUID()).replace(question, describe(input, revision, 'initial', chat).question) })
    let bound = permit(changed)
    const concurrent = previewSource(input, chat, 'initial', inspect, async () => {
      if (recheck) {
        recheck = false
        meta.data.repository.viewerPermission = 'READ'
        await assert.rejects(inspect())
        meta.data.repository.viewerPermission = 'WRITE'
      }
      return bound
    }, v => matchesObservation(dir, v))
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
    } finally { await race.stop() }
  } finally { await pg.close() }
})
