import { createHash, randomUUID } from 'node:crypto'
import { open, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'

export const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')

type Evidence = {
  file_id: string
  storage_key: string
  kind: 'artifact' | 'log'
  format: 'binary' | 'jsonl.gz'
  stored_bytes: number
  sha256: string
}

// Storage keys are private, server-generated UUIDs. Never open a caller-supplied path.
export async function intact(root: string, file: Pick<Evidence, 'storage_key' | 'format' | 'stored_bytes' | 'sha256'>) {
  try {
    const bytes = await readFile(join(root, file.storage_key))
    return bytes.length === file.stored_bytes &&
      digest(file.format === 'jsonl.gz' ? gunzipSync(bytes) : bytes) === file.sha256
  } catch {
    return false
  }
}

async function save(root: string, kind: Evidence['kind'], content: Buffer): Promise<Evidence> {
  const bytes = kind === 'log' ? gzipSync(content) : content
  const file: Evidence = {
    file_id: randomUUID(), storage_key: randomUUID(), kind,
    format: kind === 'log' ? 'jsonl.gz' : 'binary',
    stored_bytes: bytes.length, sha256: digest(content)
  }
  const path = join(root, file.storage_key)
  const handle = await open(path, 'wx', 0o600)
  try {
    try { await handle.writeFile(bytes) } finally { await handle.close() }
    if (!await intact(root, file)) throw new Error('evidence_mismatch')
    return file
  } catch (error) {
    await unlink(path)
    throw error
  }
}

export async function stage(root: string, run_id: string, outcome: 'found' | 'absent', artifact: Buffer) {
  const files = [await save(root, 'artifact', artifact)]
  // Only these fields are allowed in the synthetic log. No input or credentials.
  const event = JSON.stringify({ event: 'finished', run_id, outcome }) + '\n'
  let logError: string | null = null
  try {
    files.push(await save(root, 'log', Buffer.from(event)))
  } catch {
    logError = 'log_write_failed'
  }
  return {
    files, logError,
    discard: () => Promise.all(files.map(file => unlink(join(root, file.storage_key))))
  }
}
