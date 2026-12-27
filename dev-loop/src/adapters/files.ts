import { createHash, randomUUID, type Hash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath, unlink } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'
import { Value } from 'typebox/value'
import { fileLimits, Uuid, type Download } from '../contracts/browse.js'

export const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')

export type Evidence = {
  file_id: string
  storage_key: string
  kind: 'artifact' | 'log'
  format: 'binary' | 'jsonl.gz'
  stored_bytes: number
  sha256: string
}
type Stored = Omit<Evidence, 'file_id' | 'kind'>
type Outcome = 'found' | 'absent'

export class EvidenceError extends Error {
  constructor(readonly code: 'evidence_limit' | 'evidence_unavailable' = 'evidence_unavailable') {
    super(code)
  }
}

function checkSize(bytes: number, max: number) {
  if (bytes > max) throw new EvidenceError('evidence_limit')
}

// Count before forwarding to the compressor, decompressor or filesystem.
function meter(max: number, hash?: Hash) {
  let size = 0
  const stream = new Transform({
    transform(chunk: Buffer, _, next) {
      size += chunk.length
      if (size > max) return next(new EvidenceError('evidence_limit'))
      hash?.update(chunk)
      next(null, chunk)
    }
  })
  return { stream, get size() { return size } }
}

// Only these two synthetic records can cross the file boundary.
function progress(run_id: string, step: number) {
  if (!Number.isSafeInteger(step) || step < 0) throw new EvidenceError()
  return JSON.stringify({ event: 'progress', run_id, step })
}

function finished(run_id: string, outcome: Outcome) {
  if (outcome !== 'found' && outcome !== 'absent') throw new EvidenceError()
  return JSON.stringify({ event: 'finished', run_id, outcome })
}

function* events(run_id: string, outcome: Outcome, steps: Iterable<number>) {
  if (!Value.Check(Uuid, run_id)) throw new EvidenceError()
  let block = ''
  for (const step of steps) {
    const line = progress(run_id, step)
    checkSize(line.length, fileLimits.line)
    block += line + '\n'
    if (block.length >= 32_768) {
      yield Buffer.from(block)
      block = ''
    }
  }
  const last = finished(run_id, outcome)
  checkSize(last.length, fileLimits.line)
  yield Buffer.from(block + last + '\n')
}

class LogCheck {
  private tail = ''
  private ended = false

  constructor(private run_id?: string) {}

  update(bytes: Buffer) {
    // Both canonical records are ASCII. A byte-for-byte comparison rejects
    // extra or duplicate fields, invalid encodings and embedded line breaks.
    const lines = (this.tail + bytes.toString('latin1')).split('\n')
    this.tail = lines.pop()!
    checkSize(this.tail.length, fileLimits.line)
    for (const line of lines) {
      checkSize(line.length, fileLimits.line)
      if (this.ended) throw new EvidenceError()
      const record = JSON.parse(line)
      const run = this.run_id ?? record.run_id
      if (!this.run_id && !Value.Check(Uuid, run)) throw new EvidenceError()
      this.run_id = run
      this.ended = record.event === 'finished'
      const expected = this.ended ? finished(run, record.outcome) : progress(run, record.step)
      if (line !== expected) throw new EvidenceError()
    }
  }

  finish() {
    if (!this.ended || this.tail) throw new EvidenceError()
  }
}

async function directory(root: string) {
  const path = await realpath(root)
  if (!root || relative(root, path) || !(await lstat(root)).isDirectory()) throw new EvidenceError()
  return path
}

async function inspect(root: string, file: Stored, signal: AbortSignal, run_id?: string, chunks?: Buffer[]) {
  signal.throwIfAborted()
  if (!Value.Check(Uuid, file.storage_key) || !Number.isSafeInteger(file.stored_bytes) || file.stored_bytes <= 0 ||
      (file.format !== 'binary' && file.format !== 'jsonl.gz')) throw new EvidenceError()
  checkSize(file.stored_bytes, fileLimits.stored)
  const path = join(await directory(root), file.storage_key)
  const before = await lstat(path, { bigint: true })
  if (!before.isFile() || before.nlink !== 1n || relative(path, await realpath(path))) throw new EvidenceError()
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    // On Windows O_NOFOLLOW may be unavailable. Match the opened file to the
    // regular, single-link directory entry before reading the first byte.
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile() || opened.nlink !== 1n || before.dev !== opened.dev || before.ino !== opened.ino ||
        opened.size !== BigInt(file.stored_bytes)) throw new EvidenceError()
    const hash = createHash('sha256')
    const stored = meter(fileLimits.stored)
    const log = file.format === 'jsonl.gz' ? new LogCheck(run_id) : undefined
    let expanded = 0
    const consume = async (source: AsyncIterable<Buffer>) => {
      for await (const chunk of source) {
        expanded += chunk.length
        checkSize(expanded, fileLimits.expanded)
        log?.update(chunk)
        hash.update(chunk)
        chunks?.push(chunk)
      }
    }
    const source = handle.createReadStream()
    if (log) {
      const gunzip = createGunzip()
      await pipeline(source, stored.stream, gunzip, consume, { signal })
      if (gunzip.bytesWritten !== stored.size) throw new EvidenceError()
      log.finish()
    } else {
      await pipeline(source, stored.stream, consume, { signal })
    }
    if (stored.size !== file.stored_bytes || hash.digest('hex') !== file.sha256) throw new EvidenceError()
    signal.throwIfAborted()
  } finally {
    await handle.close()
  }
}

export async function intact(root: string, file: Stored) {
  try {
    await inspect(root, file, AbortSignal.timeout(fileLimits.timeout))
    return true
  } catch {
    return false
  }
}

function deadline(signal?: AbortSignal) {
  const timer = AbortSignal.timeout(fileLimits.timeout)
  return signal ? AbortSignal.any([timer, signal]) : timer
}

export async function verified(root: string, file: Evidence, run_id: string, signal?: AbortSignal): Promise<Download> {
  const io = deadline(signal)
  // Request-private, bounded staging in memory. No pathname to reopen or
  // scratch file to expose after a disconnect, failure or process exit.
  const chunks: Buffer[] = []
  try {
    if (!Value.Check(Uuid, file.file_id) || !Value.Check(Uuid, run_id) ||
        file.kind !== (file.format === 'binary' ? 'artifact' : 'log')) throw new EvidenceError()
    await inspect(root, file, io, run_id, chunks)
    const bytes = Buffer.concat(chunks)
    io.throwIfAborted()
    return { bytes, format: file.kind === 'log' ? 'jsonl' : 'binary', sha256: file.sha256 }
  } catch (error) {
    signal?.throwIfAborted()
    if (io.aborted) throw new EvidenceError('evidence_limit')
    throw error instanceof EvidenceError ? error : new EvidenceError()
  } finally {
    chunks.length = 0
  }
}

async function save(root: string, run_id: string, kind: Evidence['kind'], content: Iterable<Buffer>,
                    signal: AbortSignal, used = 0): Promise<Evidence> {
  signal.throwIfAborted()
  const storage_key = randomUUID()
  const path = join(root, storage_key)
  const handle = await open(path, 'wx', 0o600)
  try {
    const hash = createHash('sha256')
    const raw = meter(fileLimits.expanded - used, hash)
    const stored = meter(fileLimits.stored - used)
    try {
      const output = handle.createWriteStream()
      if (kind === 'log') {
        await pipeline(content, raw.stream, createGzip(), stored.stream, output, { signal })
      } else {
        await pipeline(content, raw.stream, stored.stream, output, { signal })
      }
    } finally {
      await handle.close()
    }
    const file: Evidence = {
      file_id: randomUUID(), storage_key, kind, format: kind === 'log' ? 'jsonl.gz' : 'binary',
      stored_bytes: stored.size, sha256: hash.digest('hex')
    }
    await inspect(root, file, signal, run_id)
    return file
  } catch (error) {
    await unlink(path)
    throw error
  }
}

export async function stage(root: string, run_id: string, outcome: Outcome, artifact: Buffer,
                            steps: Iterable<number> = [], signal?: AbortSignal) {
  const io = deadline(signal)
  checkSize(artifact.length, fileLimits.stored)
  const path = await directory(root)
  const files = [await save(path, run_id, 'artifact', [artifact], io)]
  const discard = () => Promise.all(files.map(file => unlink(join(path, file.storage_key))))
  let logError: string | null = null
  try {
    files.push(await save(path, run_id, 'log', events(run_id, outcome, steps), io, artifact.length))
  } catch {
    logError = 'log_write_failed'
  }
  if (signal?.aborted) {
    await discard()
    signal.throwIfAborted()
  }
  return { files, logError, discard }
}
