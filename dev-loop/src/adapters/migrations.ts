import { Client, type ClientConfig } from 'pg'
import { manifest } from './manifest.js'
import { ledger, readSql, structure } from './schema.js'

export async function verifiedSql(folder = new URL('../../migrations/', import.meta.url)) {
  const files = await readSql(folder)
  if (files.length !== manifest.length || files.some(({ version, name, sha256 }, i) =>
    version !== manifest[i].version || name !== manifest[i].name || sha256 !== manifest[i].sha256)) {
    throw new Error('Migration files differ from manifest')
  }
  return files
}

type Listener = 'dl_api' | 'dl_preview'

async function begin(db: Client, role: Listener | 'dl_migrator') {
  const writing = role === 'dl_migrator'
  await db.connect()
  await db.query(writing ? 'BEGIN' : 'BEGIN READ ONLY')
  await db.query('SET LOCAL search_path = public')
  const lock = writing ? 'pg_try_advisory_xact_lock' : 'pg_try_advisory_lock_shared'
  const { rows: [server] } = await db.query(`
    SELECT ${lock}(984201) AS acquired, current_user AS role,
           current_setting('server_version_num')::int / 10000 AS major`)
  if (!server.acquired) throw new Error('Migration lock unavailable')
  if (server.major !== 17 || server.role !== role) {
    throw new Error('Unexpected PostgreSQL version or role')
  }
}

async function checkedVersion(db: Client) {
  const { rows: [state] } = await db.query(`
    SELECT to_regclass('public.dl_migrations') IS NOT NULL AS initialized,
      NOT EXISTS (SELECT FROM pg_depend WHERE refclassid = 'pg_namespace'::regclass
        AND refobjid = 'public'::regnamespace AND classid <> 'pg_default_acl'::regclass)
      AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN ('information_schema', 'public')
        AND nspname !~ '^pg_') AS empty
  `)
  if (!state.initialized) {
    if (!state.empty) throw new Error('Unmanaged database is not empty')
    return 0
  }
  const { rows } = await db.query('SELECT version, name, sha256 FROM public.dl_migrations ORDER BY version')
  if (!rows.length || rows.length > manifest.length || rows.some(({ version, name, sha256 }, i) =>
    version !== manifest[i].version || name !== manifest[i].name || sha256 !== manifest[i].sha256)) {
    throw new Error('Migration history mismatch')
  }
  if (await structure(db) !== manifest[rows.length - 1].structure) throw new Error('Schema mismatch')
  return rows.length
}

export async function migrate(config: ClientConfig): Promise<void> {
  const files = await verifiedSql()
  const db = new Client(config)
  db.on('error', () => { /* An interrupted query rejects. Retry starts with a fresh connection. */ })
  try {
    await begin(db, 'dl_migrator')
    const applied = await checkedVersion(db)
    if (!applied) await db.query(ledger)
    for (const { version, name, sha256, sql } of files.slice(applied)) {
      await db.query(sql)
      await db.query('INSERT INTO public.dl_migrations(version, name, sha256) VALUES ($1,$2,$3)',
        [version, name, sha256])
      if (await checkedVersion(db) !== version) throw new Error('Incomplete migration')
    }
    await db.query('COMMIT')
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    await db.end()
  }
}

export function guard(config: ClientConfig, onLost: () => void) {
  return listenerGuard('dl_api', config, onLost)
}

export function previewGuard(config: ClientConfig, onLost: () => void) {
  return listenerGuard('dl_preview', config, onLost)
}

// The session lock survives COMMIT and spans the entire lifetime of the listener.
async function listenerGuard(role: Listener, config: ClientConfig, onLost: () => void) {
  await verifiedSql()
  const db = new Client(config)
  let active = false
  let lost = false
  const disconnected = () => {
    if (active && !lost) onLost()
    lost = true
  }
  db.on('error', disconnected).on('end', disconnected)
  try {
    await begin(db, role)
    if (await checkedVersion(db) !== manifest.length) throw new Error('Migration required')
    await db.query('COMMIT')
    if (lost) throw new Error('Migration lock lost')
    active = true
    return async () => {
      active = false
      await db.end()
    }
  } catch (error) {
    await db.end()
    throw error
  }
}
