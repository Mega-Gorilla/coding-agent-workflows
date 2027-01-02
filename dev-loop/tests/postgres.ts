import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, realpath, rm, statfs, unlink, writeFile } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { isAbsolute, join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { Pool, type Client, type ClientConfig, type PoolConfig } from 'pg'
import { openClock, type Authority } from '../src/adapters/clock.js'
import { bindClock } from '../src/operations/time.js'

// One authority per isolated database, including direct calls from the launcher.
const key = (db: ClientConfig) => db.port + '/' + db.database
const clocks = new Map<string, Promise<Authority>>()
const times = new Map<string, bigint>()
export function setTime(db: ClientConfig, at: bigint | undefined) {
  if (at === undefined) times.delete(key(db))
  else times.set(key(db), at)
}
export function testClock(db: ClientConfig) {
  const id = key(db)
  const existing = clocks.get(id)
  if (existing) return existing
  const clock = openClock(db, { trusted: () => true, now: actual => times.get(id) ?? actual })
    .catch(error => {
      if (clocks.get(id) === clock) clocks.delete(id)
      throw error
    })
  clocks.set(id, clock)
  return clock
}
export async function closeClock(db: ClientConfig) {
  const id = key(db)
  const clock = clocks.get(id)
  clocks.delete(id)
  await (await clock)?.close()
}
export function testPool(db: PoolConfig) {
  return bindClock(new Pool(db), () => testClock(db))
}

// Keep PostgreSQL's full timestamp precision, including the ledger and receipt times.
export async function allRows(db: Client) {
  const { rows } = await db.query<{ name: string }>(
    "SELECT quote_ident(tablename) AS name FROM pg_tables WHERE schemaname='public' ORDER BY 1")
  const tables: Record<string, string[]> = {}
  for (const { name } of rows) {
    const data = await db.query<{ value: string }>(`SELECT to_jsonb(t)::text AS value FROM public.${name} t ORDER BY 1`)
    tables[name] = data.rows.map(row => row.value)
  }
  return tables
}

const host = '127.0.0.1'
const password = () => randomBytes(24).toString('hex')

async function freePort(requested = 0) {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.on('error', reject).listen(requested, host, resolve)
  })
  const { port } = server.address() as AddressInfo
  await new Promise<void>(resolve => server.close(() => resolve()))
  return port
}

async function settings() {
  const { DL_PG_BIN: bin, DL_TMP: tmp } = process.env
  if (!bin || !tmp || !isAbsolute(bin) || !isAbsolute(tmp)) {
    throw new Error('Set DL_PG_BIN and DL_TMP to absolute directories for disposable PostgreSQL 17 tests')
  }
  const tools = await realpath(bin)
  const exe = (name: string) => join(tools, name + (process.platform === 'win32' ? '.exe' : ''))
  const env = (dir: string) => ({
    SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, TEMP: dir, TMP: dir, LC_ALL: 'C',
  })
  return { exe, env, root: await realpath(tmp) }
}

// Only the recovery exercise needs the client tools as well as the server.
export async function preflight() {
  const { exe, env, root } = await settings()
  if (process.platform !== 'win32' || !process.versions.node.startsWith('26.') || root !== resolve(process.env.DL_TMP!)) {
    throw new Error('Recovery tests require Windows, Node.js 26 and a dedicated, non-redirected DL_TMP')
  }
  const versions = []
  for (const name of ['initdb', 'postgres', 'pg_ctl', 'pg_dump', 'pg_restore']) {
    if (versions.length) await wait(1000)
    versions.push(execFileSync(exe(name), ['--version'], { cwd: root, env: env(root), windowsHide: true, encoding: 'utf8' })
      .match(/\(PostgreSQL\) (17\.\d+)\b/)?.[1])
  }
  const version = versions[0]
  if (!version || versions.some(v => v !== version)) throw new Error('Expected one PostgreSQL 17 distribution')
  const { bavail, bsize } = await statfs(root)
  const freeBytes = bavail * bsize
  if (freeBytes <= 0) throw new Error('No free space for PostgreSQL tests')
  return { version, freeBytes }
}

// Each test file owns one cluster. Never fall back to a developer's PGDATA or server.
export async function cluster() {
  const { exe, env, root } = await settings()
  const port = await freePort()
  const dir = await mkdtemp(join(root, 'pg-'))
  const data = join(dir, 'data')
  const pw = join(dir, 'password')
  // PostgreSQL on Windows inherits pg_ctl's handles. Do not pipe them back to Node.
  const run = (name: string, ...args: string[]) => execFileSync(
    exe(name), ['-D', data, ...args],
    { cwd: dir, windowsHide: true, stdio: 'ignore', env: env(dir) }
  )
  const stopDatabase = async () => {
    if (!adminPool.ended) await adminPool.end()
    if (await realpath(dir) !== dir || (existsSync(data) && await realpath(data) !== data)) {
      throw new Error('Refusing to stop a redirected test cluster')
    }
    const pid = join(data, 'postmaster.pid')
    if (!existsSync(pid)) return
    run('pg_ctl', 'stop', '-m', 'fast', '-w')
    if (existsSync(pid)) throw new Error('PostgreSQL is still running')
    await freePort(port)
  }
  const shutdown = async (remove: boolean) => {
    const errors: unknown[] = []
    for (const id of clocks.keys()) {
      if (!id.startsWith(port + '/')) continue
      try { await closeClock({ port, database: id.slice(id.indexOf('/') + 1) }) }
      catch (error) { errors.push(error) }
    }
    for (const id of times.keys()) if (id.startsWith(port + '/')) times.delete(id)
    try {
      await stopDatabase()
      if (remove) await rm(dir, { recursive: true, maxRetries: 5 })
    } catch (error) { errors.push(error) }
    if (errors.length > 1) throw new AggregateError(errors, 'Test cluster shutdown failed')
    if (errors.length) throw errors[0]
  }
  const stop = () => shutdown(false)
  const close = () => shutdown(true)

  const config = (user: string) => ({
    host, port, user, database: 'postgres', password: password(), ssl: false,
    options: '-c timezone=UTC', application_name: 'dev-loop-test', client_encoding: 'UTF8',
  })
  const admin = config('dl_admin')
  const migrator = config('dl_migrator')
  const app = config('dl_api')
  const preview = config('dl_preview')
  const backup = config('dl_backup')
  // On Windows every new connection starts another backend process. Keep a
  // single admin session for consecutive checks, except at isolation boundaries.
  const adminPool = new Pool({ ...admin, max: 1, connectionTimeoutMillis: 5000, idleTimeoutMillis: 0 })
  const withAdmin = async <T>(operation: (db: Client) => Promise<T>, reconnect = false) => {
    const db = await adminPool.connect()
    try {
      const { rows: [server] } = await db.query(`
        SELECT current_setting('data_directory') AS path FROM pg_database
        WHERE datname=current_database() AND datname='postgres' AND current_user='dl_admin'
          AND inet_server_addr()=$1 AND inet_server_port()=$2
          AND current_setting('server_version_num')::int / 10000=17
          AND pg_encoding_to_char(encoding)='UTF8' AND datcollate='C' AND datctype='C'`, [host, port])
      if (!server || await realpath(server.path) !== data) throw new Error('Unexpected PostgreSQL cluster')
      return await operation(db)
    } catch (error) {
      reconnect = true
      throw error
    } finally {
      db.release(reconnect)
    }
  }
  const client = (name: 'pg_dump' | 'pg_restore', args: string[]) => {
    const role = name === 'pg_dump' ? backup : admin
    execFileSync(exe(name), [
      '--host', host, '--port', String(port), '--username', role.user, '--dbname=postgres', '--no-password', ...args,
    ], { cwd: dir, windowsHide: true, stdio: 'ignore', env: { ...env(dir), PGPASSWORD: role.password, PGSSLMODE: 'disable' } })
  }
  try {
    await writeFile(pw, admin.password + '\n', { mode: 0o600, flag: 'wx' })
    run('initdb', '-U', admin.user, '--auth=scram-sha-256', '--pwfile=' + pw, '-E', 'UTF8', '--locale=C')
    await unlink(pw)
    run('pg_ctl', 'start', '-w', '-l', join(dir, 'pg.log'), '-o', `-h ${host} -p ${port}`)

    await withAdmin(async db => {
      await db.query('SET log_min_error_statement = panic')
      await db.query(`
        create role dl_api login password '${app.password}';
        create role dl_preview login password '${preview.password}';
        create role dl_migrator login password '${migrator.password}';
        create role dl_backup login password '${backup.password}';
        revoke all on database postgres from public;
        grant connect on database postgres to dl_api, dl_migrator, dl_backup, dl_preview;
        revoke all on schema public from public;
        grant usage on schema public to dl_api, dl_migrator, dl_backup, dl_preview;
        grant create on schema public to dl_migrator;
        alter default privileges for role dl_migrator in schema public grant select on tables to dl_backup;
        alter default privileges for role dl_migrator in schema public grant select on sequences to dl_backup;
      `)
    }, true)
    return { admin, migrator, app, preview, root, withAdmin, client, stop, close }
  } catch (error) {
    await close()
    throw error
  }
}

export type Cluster = Awaited<ReturnType<typeof cluster>>
