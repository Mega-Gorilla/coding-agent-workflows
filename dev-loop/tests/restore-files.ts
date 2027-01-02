// Only consumes archives created in this exercise. Never accepts user-supplied dumps.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { digest, verified, type Evidence } from '../src/adapters/files.js'
import type { Cluster } from './postgres.js'
import { dump, restore, snapshot } from './restore-db.js'

type Entry = Evidence & { run_id: string, receipt_id: string, repo_id: string, issue: number, expires: number, required: boolean }
type Archive = Awaited<ReturnType<typeof capture>>

export async function evidence(pg: Cluster) {
  return pg.withAdmin(async db => (await db.query<Entry>(`
    SELECT repo_id,issue,run_id,receipt_id,file_id,storage_key,format,kind,required,stored_bytes,sha256,
           (extract(epoch FROM expires_at)*1000)::float8 AS expires
    FROM evidence_files ORDER BY file_id`)).rows)
}

async function copy(root: string, to: string, entry: Entry) {
  await verified(root, entry, entry.run_id)
  await copyFile(join(root, entry.storage_key), join(to, entry.storage_key), constants.COPYFILE_EXCL)
  await verified(to, entry, entry.run_id)
}

// Write the completion marker last. Its digest and the end-of-service record
// stay with the experiment driver, outside the bundle being recovered.
export async function capture(pg: Cluster, root: string, dir: string, deleted = new Set<string>()) {
  const start = performance.now()
  await mkdir(dir)
  const file = join(dir, 'db.dump')
  const db = await snapshot(pg)
  const entries = await evidence(pg)
  assert.deepEqual(db.deployment, { restore_id: 'initial', hold: false })
  await dump(pg, file)
  const dumped = performance.now()
  const bytes = await readFile(file)
  const manifest = { id: randomUUID(), db, entries, deleted: [...deleted], archive: digest(bytes) }
  let archiveBytes = bytes.length
  for (const entry of entries) {
    if (deleted.has(entry.file_id)) {
      assert.ok(entry.kind === 'log')
      continue
    }
    await copy(root, dir, entry)
    archiveBytes += entry.stored_bytes
  }
  assert.deepEqual(await snapshot(pg), db)
  const data = JSON.stringify(manifest)
  await writeFile(join(dir, 'complete.json'), data, { flag: 'wx' })
  return { dir, db, entries, hash: digest(data), archiveBytes,
    backupMs: dumped - start, copyMs: performance.now() - dumped }
}

async function checkedManifest(archive: Archive) {
  const data = await readFile(join(archive.dir, 'complete.json'))
  assert.equal(digest(data), archive.hash, 'wrong or incomplete backup')
  const manifest = JSON.parse(data.toString())
  const file = join(archive.dir, 'db.dump')
  assert.equal(digest(await readFile(file)), manifest.archive, 'wrong database archive')
  assert.deepEqual(manifest.db, archive.db)
  assert.deepEqual(manifest.entries, archive.entries)
  return { file, deleted: manifest.deleted }
}

// Retain the stopped checkpoint independently of the rollback.
export async function checkFinal(archive: Archive, current: Pick<Current, 'end' | 'deleted'>) {
  assert.equal(archive.hash, current.end)
  const { deleted } = await checkedManifest(archive)
  assert.deepEqual(deleted, current.deleted)
  for (const entry of archive.entries) {
    if (!entry.required && current.deleted.includes(entry.file_id)) continue
    await verified(archive.dir, entry, entry.run_id)
  }
}

export async function recover(archive: Archive, target: Cluster) {
  const start = performance.now()
  const { file } = await checkedManifest(archive)
  const restoreId = randomUUID()
  await restore(target, file, restoreId)
  const restored = performance.now()
  const held = await snapshot(target)
  assert.deepEqual(held, { ...archive.db, deployment: { restore_id: restoreId, hold: true },
    connect: ['dl_admin', 'dl_api'] })
  assert.deepEqual(await evidence(target), archive.entries)
  return { restoreId, held, restoreMs: restored - start, checkMs: performance.now() - restored }
}

// A sealed observation from the stopped source is a prerequisite, not a
// permission supplied by an old archive. Do not infer "nothing changed".
export type Current = {
  end: string, at: number, deleted: string[], revoked: string[], pending: number, stale?: number[]
}

export function allowed(entry: Entry, now: Current) {
  if (now.stale?.includes(entry.issue)) return 'changed'
  if (now.revoked.includes(entry.run_id)) return 'revoked'
  if (now.deleted.includes(entry.file_id)) return 'deleted'
  if (entry.expires <= now.at) return 'expired'
  return 'readable'
}

export async function publishable(archive: Archive, to: string, current: Current | undefined, seal: string) {
  assert.ok(current && current.end && Number.isFinite(current.at) &&
    digest(JSON.stringify(current)) === seal && current.pending === 0,
    'cannot establish the current scope')
  assert.equal(await realpath(to), to)
  assert.deepEqual(await readdir(to), [])
  const files = new Set<string>()
  const excluded = new Map<string, string>()
  for (const entry of archive.entries) {
    const reason = allowed(entry, current)
    if (reason === 'readable') {
      await copy(archive.dir, to, entry)
      files.add(entry.file_id)
    } else excluded.set(entry.file_id, reason)
  }
  return { files, excluded }
}
