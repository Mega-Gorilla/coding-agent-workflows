import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { link, mkdir, mkdtemp, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Gunzip, Gzip, gzipSync } from 'node:zlib'
import { digest, intact, stage, verified } from '../src/adapters/files.js'
import { fileLimits } from '../src/contracts/browse.js'

const artifact = Buffer.from([0, 255, 13, 10, 0, 128])
const run_id = randomUUID()
const finished = JSON.stringify({ event: 'finished', run_id, outcome: 'found' }) + '\n'
const unavailable = { code: 'evidence_unavailable', message: 'evidence_unavailable' }
const limited = { code: 'evidence_limit' }

async function directory(t: TestContext) {
  const root = await mkdtemp(join(await realpath(process.env.DL_TMP!), 'files-'))
  t.after(async () => {
    assert.equal(await realpath(root), root)
    await rm(root, { recursive: true, maxRetries: 3 })
  })
  return root
}

test('H5: legacy and streamed logs return the exact verified bytes, independent of later path changes', async t => {
  const root = await directory(t)
  for (const steps of [undefined, Array.from({ length: 8_000 }, (_, i) => i)]) {
    const saved = await stage(root, run_id, 'found', artifact, steps)
    assert.equal(saved.logError, null)
    const [binary, log] = saved.files
    const text = (steps ?? []).map(step => JSON.stringify({ event: 'progress', run_id, step }) + '\n').join('') +
      finished
    assert.ok(await intact(root, log))
    assert.deepEqual(await verified(root, binary, run_id),
      { format: 'binary', bytes: artifact, sha256: digest(artifact) })
    const download = await verified(root, log, run_id)
    await writeFile(join(root, log.storage_key), 'changed')
    assert.deepEqual(download, { format: 'jsonl', bytes: Buffer.from(text), sha256: digest(text) })
    assert.equal(await intact(root, log), false)
    await saved.discard()
    assert.deepEqual(await readdir(root), [])
  }
})

test('H5: reject aliases, links, wrong metadata and missing or substituted files', async t => {
  const root = await directory(t)
  const { files: [binary, log] } = await stage(root, run_id, 'found', artifact)
  for (const file of [
    { ...binary, storage_key: './' + binary.storage_key },
    { ...binary, storage_key: '../' + binary.storage_key },
    { ...binary, stored_bytes: artifact.length + 1 },
    { ...binary, sha256: log.sha256 },
    { ...log, format: 'binary' as const, kind: 'log' as const },
  ]) await assert.rejects(verified(root, file, run_id), unavailable)
  await assert.rejects(verified(root, log, randomUUID()), unavailable)
  const path = join(root, binary.storage_key)
  const alias = join(root, randomUUID())
  await link(path, alias)
  await assert.rejects(verified(root, binary, run_id), unavailable)
  assert.equal(await intact(root, binary), false)
  await unlink(alias)
  await writeFile(path, Buffer.alloc(artifact.length))
  await assert.rejects(verified(root, binary, run_id), unavailable)
  await unlink(path)
  await assert.rejects(verified(root, binary, run_id), unavailable)
  await mkdir(path)
  await assert.rejects(verified(root, binary, run_id), unavailable)
})

test('H5: check the entire gzip stream and every line even when size and digest match', async t => {
  const root = await directory(t)
  const { files: [, log] } = await stage(root, run_id, 'found', artifact)
  const path = join(root, log.storage_key)
  const replace = async (text: string, bytes = gzipSync(text)) => {
    await writeFile(path, bytes)
    return verified(root, { ...log, stored_bytes: bytes.length, sha256: digest(text) }, run_id)
  }
  const valid = gzipSync(finished)
  await assert.rejects(replace(finished, valid.subarray(0, -1)), unavailable)
  await assert.rejects(replace(finished, Buffer.concat([valid, Buffer.alloc(8)])), unavailable)
  const step = JSON.stringify({ event: 'progress', run_id, step: 1 }) + '\n'
  for (const text of [
    '', 'not-json\n', step, finished.trim(), finished + step, finished + finished,
    step.replace(run_id, randomUUID()) + finished, step + '\n' + finished,
    finished.replace('{', '{"extra":1,'), finished.replace('{', '{"event":"finished",')
  ]) await assert.rejects(replace(text), unavailable)
  await assert.rejects(replace('x'.repeat(fileLimits.line + 1) + '\n'), limited)
})

test('H5: enforce storage and expansion budgets before accepting or returning bytes', async t => {
  const root = await directory(t)
  const steps = Array.from({ length: 1000 }, (_, i) => i)
  const saved = await stage(root, run_id, 'found', artifact, steps)
  const [, log] = saved.files
  await assert.rejects(verified(root, { ...log, stored_bytes: fileLimits.stored + 1 }, run_id), limited)
  t.mock.property(fileLimits, 'expanded', 1024)
  await assert.rejects(verified(root, log, run_id), limited)
  await saved.discard()
  const partial = await stage(root, run_id, 'found', artifact, steps)
  assert.equal(partial.logError, 'log_write_failed')
  assert.deepEqual(await readdir(root), [partial.files[0].storage_key])
  await partial.discard()
  t.mock.property(fileLimits, 'stored', artifact.length)
  await assert.rejects(stage(root, run_id, 'found', Buffer.alloc(artifact.length + 1)), limited)
  const exact = await stage(root, run_id, 'found', artifact)
  assert.equal(exact.logError, 'log_write_failed')
  assert.ok(await intact(root, exact.files[0]))
  await exact.discard()
  assert.deepEqual(await readdir(root), [])
})

test('H5: invalid synthetic input or a gzip failure preserves only the required artifact', async t => {
  const root = await directory(t)
  async function artifactOnly(steps: number[]) {
    const saved = await stage(root, run_id, 'absent', artifact, steps)
    assert.equal(saved.logError, 'log_write_failed')
    assert.deepEqual(await readdir(root), [saved.files[0].storage_key])
    assert.ok(await intact(root, saved.files[0]))
    await saved.discard()
  }
  await artifactOnly([NaN])
  t.mock.method(Gzip.prototype, '_transform',
    (_: Buffer, __: BufferEncoding, next: (error: Error) => void) => next(new Error('compression failed')))
  await artifactOnly([0, 1])
  assert.deepEqual(await readdir(root), [])
})

test('H5: interrupted writes discard partial evidence and interrupted reads leave the originals', async t => {
  const root = await directory(t)
  const writer = new AbortController()
  function* interrupted() {
    for (let i = 0; i < 1000; i++) yield i
    writer.abort()
  }
  await assert.rejects(stage(root, run_id, 'found', artifact, interrupted(), writer.signal), { name: 'AbortError' })
  assert.deepEqual(await readdir(root), [])
  const saved = await stage(root, run_id, 'absent', artifact, Array.from({ length: 1000 }, (_, i) => i))
  const reader = new AbortController()
  const push = Gunzip.prototype.push
  t.mock.method(Gunzip.prototype, 'push', function(this: Gunzip, chunk: Buffer) {
    const more = push.call(this, chunk)
    reader.abort()
    return more
  }, { times: 1 })
  await assert.rejects(verified(root, saved.files[1], run_id, reader.signal), { name: 'AbortError' })
  assert.ok(await intact(root, saved.files[1]))
  await saved.discard()
  assert.deepEqual(await readdir(root), [])
})
