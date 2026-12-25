import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { isAbsolute, join } from 'node:path'
import { Client } from 'pg'

const host = '127.0.0.1'
const password = () => randomBytes(24).toString('hex')

async function freePort() {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.on('error', reject).listen(0, host, resolve)
  })
  const { port } = server.address() as AddressInfo
  await new Promise<void>(resolve => server.close(() => resolve()))
  return port
}

// Each test file owns one cluster. Never fall back to a developer's PGDATA or server.
export async function cluster() {
  const { DL_PG_BIN: bin, DL_TMP: tmp } = process.env
  if (!bin || !tmp || !isAbsolute(bin) || !isAbsolute(tmp)) {
    throw new Error('Set DL_PG_BIN and DL_TMP to absolute directories for disposable PostgreSQL 17 tests')
  }
  const port = await freePort()
  const dir = await mkdtemp(join(await realpath(tmp), 'pg-'))
  const data = join(dir, 'data')
  const pw = join(dir, 'password')
  // PostgreSQL on Windows inherits pg_ctl's handles. Do not pipe them back to Node.
  const run = (name: string, ...args: string[]) => execFileSync(
    join(bin, name + (process.platform === 'win32' ? '.exe' : '')),
    ['-D', data, ...args],
    { cwd: dir, windowsHide: true, stdio: 'ignore', env: { ...process.env, TEMP: dir, TMP: dir } }
  )
  const close = async () => {
    if (await realpath(dir) !== dir) throw new Error('Refusing to remove a redirected test cluster')
    const pid = join(data, 'postmaster.pid')
    if (existsSync(pid)) run('pg_ctl', 'stop', '-m', 'fast', '-w')
    if (existsSync(pid)) throw new Error('PostgreSQL is still running')
    await rm(dir, { recursive: true, maxRetries: 5 })
  }

  const config = (user: string) => ({ host, port, user, database: 'postgres', password: password(), ssl: false })
  const admin = config('dl_admin')
  const migrator = config('dl_migrator')
  const app = config('dl_api')
  try {
    await writeFile(pw, admin.password + '\n', { mode: 0o600, flag: 'wx' })
    run('initdb', '-U', admin.user, '--auth=scram-sha-256', '--pwfile=' + pw, '-E', 'UTF8', '--locale=C')
    await unlink(pw)
    run('pg_ctl', 'start', '-w', '-l', join(dir, 'pg.log'), '-o', `-h ${host} -p ${port}`)

    const db = new Client({ ...admin, connectionTimeoutMillis: 5000 })
    await db.connect()
    try {
      const { rows: [server] } = await db.query('show data_directory')
      if (await realpath(server.data_directory) !== await realpath(data)) throw new Error('Unexpected PostgreSQL cluster')
      await db.query(`
        create role dl_api login password '${app.password}';
        create role dl_migrator login password '${migrator.password}';
        create role dl_backup login password '${password()}';
        revoke all on database postgres from public;
        grant connect on database postgres to dl_api, dl_migrator, dl_backup;
        revoke all on schema public from public;
        grant usage on schema public to dl_api, dl_migrator, dl_backup;
        grant create on schema public to dl_migrator;
        alter default privileges for role dl_migrator in schema public grant select on tables to dl_backup;
        alter default privileges for role dl_migrator in schema public grant select on sequences to dl_backup;
      `)
    } finally {
      await db.end()
    }
    return { admin, migrator, app, close }
  } catch (error) {
    await close()
    throw error
  }
}
