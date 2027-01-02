import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { planInput } from '../src/cli/preview-plan.js'
import { transition, slot } from '../src/operations/preview-flow.js'
import { ownerReply } from './preview-owner.js'
import { permission } from '../src/adapters/preview-owner.js'
import { sampleDraft } from './preview-output.js'
import { audited, fixture, inspectTarget, matchesObservation, revision, summarize } from '../src/cli/preview-target.js'

const after150 = 'eccb71c6b937634849878cd8f7d34aa931dad120'
const ref = (oid: string) => ({ target: { oid } })

export function snapshot(base: string = fixture.base): Parameters<typeof revision>[0] {
  const { repository: databaseId, head, branch, files } = fixture
  const open = { state: 'OPEN', updatedAt: '2027-01-02T00:28:52Z' }
  return { data: { viewer: { id: 'MDQ6VXNlcjQ1NTMwOTE2' }, repository: {
    databaseId, viewerPermission: 'WRITE', base: ref(base), head: ref(head),
    issue81: { ...open, ...audited.issue81 }, issue98: { ...open, ...audited.issue98 },
    issue108: { ...open, ...audited.issue108 },
    pullRequest: { ...open, ...audited.pullRequest, number: 149, isDraft: true,
      reviews: { totalCount: 0 }, reviewThreads: { totalCount: 0 },
      baseRepository: { databaseId }, headRepository: { databaseId },
      baseRefName: 'dev-loop', baseRefOid: fixture.base, baseRef: ref(base),
      headRefName: branch, headRefOid: head, headRef: ref(head), changedFiles: 2,
      files: { nodes: files.map(f => ({ path: f.path, additions: f.maxLine, deletions: 0, changeType: 'ADDED' })),
        pageInfo: { hasNextPage: false } },
    },
  } } }
}

test('T1: both trials observe one generation and the same two additions across #150', async t => {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const dir = await mkdtemp(join(process.env.DL_TMP!, 'target-'))
  t.after(() => rm(dir, { recursive: true }))
  await writeFile(join(dir, 'source-version'), 'new', { flag: 'wx' })
  const inspect = (meta = snapshot(after150)) => inspectTarget(root, dir, async () => ({ meta, local: '' }))
  const original = await inspect(snapshot())
  assert.equal(original.a1, true)
  const plan = await inspect()
  assert.equal(plan.a1, false)
  assert.equal(plan.base, after150)
  assert.equal(plan.baseRefOid, fixture.base)
  assert.equal(plan.mergeBase, fixture.base)
  assert.equal(plan.patch, original.patch)
  assert.equal(Buffer.byteLength(plan.patch), 2015)
  const runId = '00000000-0000-4000-8000-000000000001'
  const prepare = (previous: string | null, stage: Awaited<ReturnType<typeof transition>>) =>
    planInput(plan, { ...stage, revision: plan.revision, requestId: slot('initial', 'chat', previous) }, 'chat', 'initial')
  const first = prepare(null, await transition(null, plan.revision, undefined, assert.fail))
  const sample = sampleDraft({ runId, inputDigest: first.inputDigest, files: fixture.files })
  const second = prepare(runId, await transition(runId, plan.revision, {
    threadId: 'author', result: sample, step: first.step,
  }, assert.fail))
  const grant = ownerReply('chat', first.notice.question)
  assert.doesNotThrow(() => permission(grant, first.notice.question))
  assert.throws(() => permission(grant, second.notice.question))
  assert.notEqual(first.inputDigest, second.inputDigest)
  assert.deepEqual(JSON.parse(second.prompt(runId).split('\n').at(-1)!).input.plan, sample)
  assert.doesNotMatch(second.prompt(runId), /"priorThread"|issuer|clientId/)
  assert.throws(() => planInput(original, { ...second.notice, step: second.step }, 'chat', 'initial'))
  assert.notEqual(plan.revision, original.revision)
  // A lookup from A-1 has no authority to invalidate a current draft.
  assert.equal((await inspect()).revision, plan.revision)
  assert.equal(matchesObservation(dir, plan.revision), true)
  const comment = snapshot(after150)
  comment.data.repository.issue98.version = 'b'.repeat(64)
  await assert.rejects(inspect(comment))
  assert.equal(matchesObservation(dir, plan.revision), false)
  const afterComment = await inspect()
  assert.notEqual(afterComment.revision, plan.revision)
  const changed = snapshot(after150)
  changed.data.repository.pullRequest.baseRefOid = 'a'.repeat(40)
  await assert.rejects(inspect(changed))
  assert.equal(matchesObservation(dir, afterComment.revision), false)
  const restored = await inspect()
  assert.notEqual(restored.revision, afterComment.revision)
  const denied = snapshot(after150)
  denied.data.repository.viewerPermission = 'READ'
  await assert.rejects(inspect(denied))
  assert.equal(matchesObservation(dir, restored.revision), false)
  assert.notEqual((await inspect()).revision, restored.revision)
  // A merged head would have a different common ancestor.
  await assert.rejects(inspect(snapshot(fixture.head)))
})

test('T1: require both live refs, exact issue and PR versions, and a complete file list', () => {
  const valid = snapshot(after150)
  const repo = valid.data.repository
  const pr = repo.pullRequest
  const current = revision(valid, '')
  const check = (patch: Partial<typeof repo>) => revision({ data: {
    ...valid.data, repository: { ...repo, ...patch },
  } }, '')
  assert.notEqual(check({ pullRequest: { ...pr, baseRefOid: after150 } }), current)
  assert.throws(() => revision({ ...valid, errors: [{}] }, ''))
  assert.throws(() => revision({ data: { ...valid.data, viewer: { id: 'different' } } }, ''))
  for (const patch of [
    { base: ref(fixture.base) }, { head: ref(fixture.base) },
    { issue81: { ...repo.issue81, id: repo.issue98.id } }, { issue98: { ...repo.issue98, state: 'CLOSED' } },
    { issue81: { ...repo.issue81, version: 'changed' } }, { issue108: { ...repo.issue108, version: 'changed' } },
  ]) assert.throws(() => check(patch))
  for (const patch of [
    { baseRef: ref(fixture.base) }, { headRef: ref(fixture.base) }, { version: 'changed' },
    { isDraft: false }, { reviews: { totalCount: 1 } }, { reviewThreads: { totalCount: 1 } },
    { files: { ...pr.files, pageInfo: { hasNextPage: true } } },
    { files: { ...pr.files, nodes: pr.files.nodes.map(n => ({ ...n, changeType: 'MODIFIED' })) } },
  ]) assert.throws(() => check({ pullRequest: { ...pr, ...patch } }))
})

test('T1/T2: check the full discussion and discard raw source text', () => {
  const comment = { id: 'comment', updatedAt: '2027-01-02T00:28:52Z', body: 'original' }
  const doc = { title: 'source', body: 'terms',
    comments: { totalCount: 1, nodes: [comment], pageInfo: { hasNextPage: false } } }
  const source = summarize(doc)
  assert.deepEqual(Object.keys(source), ['version'])
  assert.notEqual(source.version, summarize({ ...doc, body: 'terms + instructions' }).version)
  comment.body = 'new decision'
  assert.notEqual(source.version, summarize(doc).version)
  doc.comments.pageInfo.hasNextPage = true
  assert.throws(() => summarize(doc))
  doc.comments.pageInfo.hasNextPage = false
  doc.comments.totalCount++
  assert.throws(() => summarize(doc))
})
