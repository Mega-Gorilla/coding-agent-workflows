import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { Client } from 'pg'
import { structure } from '../src/adapters/schema.js'
import type { Cluster } from './postgres.js'

const initial = { restore_id: 'initial', hold: false }
const freshRoles = ['dl_admin', 'dl_api', 'dl_backup', 'dl_migrator', 'dl_preview']
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

async function deployment(db: Client) {
  const { rows } = await db.query<typeof initial>('SELECT restore_id, hold FROM deployment WHERE singleton')
  assert.equal(rows.length, 1)
  return rows[0]
}

export async function connect(db: Client) {
  const { rows } = await db.query<{ rolname: string }>(`
    SELECT rolname FROM pg_roles WHERE rolcanlogin AND has_database_privilege(oid, current_database(), 'CONNECT')
    ORDER BY rolname`)
  return rows.map(row => row.rolname)
}

// Compare names, never local OIDs, passwords or ACL array order. Explicit
// CONNECT grants during isolation are accounted for separately.
async function permissions(db: Client, version: number) {
  const { rows } = await db.query<{ line: string }>(`
    WITH relations AS (SELECT * FROM pg_class WHERE relnamespace='public'::regnamespace)
    SELECT json_build_array('role', rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin,
                            rolreplication, rolconnlimit, rolvaliduntil, rolbypassrls, rolconfig)::text AS line
      FROM pg_roles
    UNION ALL SELECT json_build_array('member', roleid::regrole, member::regrole, grantor::regrole,
                                      admin_option, inherit_option, set_option)::text FROM pg_auth_members
    UNION ALL SELECT json_build_array('database', datdba::regrole, a::text)::text
      FROM pg_database LEFT JOIN LATERAL unnest(datacl) a ON true
      WHERE datname=current_database() AND a::text NOT IN
        ('dl_api=c/dl_admin','dl_backup=c/dl_admin','dl_migrator=c/dl_admin','dl_preview=c/dl_admin')
    UNION ALL SELECT json_build_array('schema', nspname, nspowner::regrole, a::text)::text
      FROM pg_namespace LEFT JOIN LATERAL unnest(nspacl) a ON true WHERE nspname='public'
    UNION ALL SELECT json_build_array('relation', relname, relowner::regrole, a::text)::text
      FROM relations LEFT JOIN LATERAL unnest(relacl) a ON true
    UNION ALL SELECT json_build_array('column', relname, attname, a::text)::text
      FROM relations r JOIN pg_attribute ON attrelid=r.oid CROSS JOIN LATERAL unnest(attacl) a
    UNION ALL SELECT json_build_array('function', p.oid::regprocedure, proowner::regrole, a::text)::text
      FROM pg_proc p LEFT JOIN LATERAL unnest(proacl) a ON true WHERE pronamespace='public'::regnamespace
    UNION ALL SELECT json_build_array('defaults', defaclrole::regrole, defaclnamespace::regnamespace,
                                      defaclobjtype, a::text)::text FROM pg_default_acl, unnest(defaclacl) a`)
  const updates = async (role: string) => (await db.query(`
    SELECT relname || '.' || attname AS column FROM pg_class JOIN pg_attribute ON attrelid=pg_class.oid
    WHERE relnamespace='public'::regnamespace AND relkind='r' AND attnum>0 AND NOT attisdropped
      AND has_column_privilege($1::name, pg_class.oid, attnum, 'UPDATE') ORDER BY 1`, [role]))
    .rows.map(row => row.column)
  assert.ok(version === 7 || version === 8 || version === 9)
  const columns = ['issues.condition_version', 'pulls.next_seq']
  if (version >= 8) columns.push('pulls.generation', 'assignments.last_heartbeat_at',
    'assignments.lease_expires_at', 'assignments.released_at', 'assignments.release_reason', 'assignments.release_receipt')
  assert.deepEqual(await updates('dl_api'), columns.sort())
  assert.deepEqual(await updates('dl_preview'), version === 9
    ? ['finished_at', 'invalidated', 'reason', 'result', 'result_digest', 'status'].map(c => 'preview_runs.' + c)
    : [])
  const unsafe = await db.query(`
    SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r' AND (
      NOT has_table_privilege('dl_backup', oid, 'SELECT')
      OR has_table_privilege('dl_backup', oid, 'DELETE, TRUNCATE, TRIGGER, MAINTAIN')
      OR has_any_column_privilege('dl_backup', oid, 'INSERT, UPDATE, REFERENCES')
      OR has_schema_privilege('dl_backup', 'public', 'CREATE')
      OR has_database_privilege('dl_backup', current_database(), 'CREATE, TEMP'))`)
  assert.deepEqual(unsafe.rows, [])
  return digest(rows.map(row => row.line).sort())
}

// Keep timestamps and numbers in PostgreSQL through hashing. A stopped restore
// can retain the exact JSON text for selected tables in this same snapshot.
export type RowValues = Record<string, Record<string, string>>
export async function snapshot(c: Cluster, values: RowValues = {}) {
  return c.withAdmin(async db => {
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL TIME ZONE 'UTC'")
    const { rows: names } = await db.query<{ name: string, key: string }>(`
      SELECT relname AS name, string_agg(quote_ident(attname), ',' ORDER BY n) AS key
      FROM pg_class r LEFT JOIN pg_index i ON indrelid=r.oid AND indisprimary
      LEFT JOIN LATERAL unnest(indkey) WITH ORDINALITY k(num,n) ON true
      LEFT JOIN pg_attribute a ON attrelid=r.oid AND attnum=num
      WHERE relnamespace='public'::regnamespace AND relkind='r' AND relname<>'deployment'
      GROUP BY relname ORDER BY relname`)
    const tables: Record<string, { count: number, sha256: string, rows: Record<string, string> }> = {}
    for (const { name, key } of names) {
      assert.match(name, /^[a-z_]+$/)
      assert.ok(key, 'Missing primary key on ' + name)
      const retain = Object.hasOwn(values, name)
      const { rows } = await db.query<{ id: string, sha256: string, value: string }>(`
        SELECT json_build_array(${key})::text AS id,
               encode(sha256(convert_to(to_jsonb(t)::text, 'UTF8')), 'hex') AS sha256
               ${retain ? ', to_jsonb(t)::text AS value' : ''} FROM public.${name} t ORDER BY 1`)
      if (retain) values[name] = Object.fromEntries(rows.map(row => [row.id, row.value]))
      tables[name] = { count: rows.length, sha256: digest(rows.map(({ id, sha256 }) => ({ id, sha256 }))),
        rows: Object.fromEntries(rows.map(row => [row.id, row.sha256])) }
    }
    const { rows: migrations } = await db.query<{ version: number, name: string, sha256: string }>(
      'SELECT version, name, sha256 FROM dl_migrations ORDER BY version')
    const result = { deployment: await deployment(db), connect: await connect(db), structure: await structure(db),
      acl: await permissions(db, migrations.at(-1)!.version), migrations, tables }
    await db.query('COMMIT')
    return result
  })
}

export type Snapshot = Awaited<ReturnType<typeof snapshot>>

export function diff(before: Snapshot, after: Snapshot) {
  const changes: Record<string, { added: string[], changed: string[], removed: string[] }> = {}
  for (const name of new Set([...Object.keys(before.tables), ...Object.keys(after.tables)])) {
    const a = before.tables[name]?.rows ?? {}
    const b = after.tables[name]?.rows ?? {}
    const added = Object.keys(b).filter(id => !a[id])
    const changed = Object.keys(a).filter(id => b[id] && a[id] !== b[id])
    const removed = Object.keys(a).filter(id => !b[id])
    if (added.length || changed.length || removed.length) changes[name] = { added, changed, removed }
  }
  return changes
}

async function idle(db: Client) {
  const { rowCount } = await db.query(`
    SELECT FROM pg_stat_activity WHERE datname=current_database() AND backend_type='client backend'
      AND pid<>pg_backend_pid() UNION ALL SELECT FROM pg_prepared_xacts WHERE database=current_database()`)
  assert.equal(rowCount, 0, 'Other connections or prepared transactions remain')
}

async function archive(c: Cluster, file: string) {
  const path = relative(c.root, file)
  assert.ok(path && !isAbsolute(path) && !path.startsWith('..') && resolve(file) === file)
  assert.equal(await realpath(dirname(file)), dirname(file))
}

export async function dump(c: Cluster, file: string) {
  await archive(c, file)
  await c.withAdmin(async db => {
    await idle(db)
    assert.deepEqual(await deployment(db), initial)
    const { rows: [schema] } = await db.query("SELECT to_regclass('public.preview_runs') IS NOT NULL AS preview")
    assert.deepEqual(await connect(db), schema.preview ? ['dl_admin', 'dl_backup'] : freshRoles)
    await writeFile(file, '', { flag: 'wx', mode: 0o600 })
    c.client('pg_dump', ['--format=custom', '--file=' + file])
    await idle(db)
  })
}

const generations = new Set<string>()

export async function restore(c: Cluster, file: string, restoreId: string) {
  await archive(c, file)
  const entry = await lstat(file)
  assert.ok(entry.isFile() && entry.nlink === 1)
  assert.ok(restoreId && restoreId !== initial.restore_id && !generations.has(restoreId), 'Expected a new restore ID')
  generations.add(restoreId)
  await c.withAdmin(async db => {
    const { rowCount } = await db.query("SELECT FROM pg_class WHERE relnamespace='public'::regnamespace")
    assert.equal(rowCount, 0, 'Restore target must be empty')
    assert.deepEqual(await connect(db), freshRoles, 'Discard a previously failed target')
    await db.query('REVOKE CONNECT ON DATABASE postgres FROM public, dl_api, dl_migrator, dl_backup, dl_preview')
    await idle(db)
    assert.deepEqual(await connect(db), ['dl_admin'])
    c.client('pg_restore', ['--single-transaction', '--exit-on-error', file])
    await idle(db)
    await db.query('BEGIN')
    assert.deepEqual(await connect(db), ['dl_admin'])
    assert.deepEqual(await deployment(db), initial)
    const held = await db.query('UPDATE deployment SET restore_id=$1, hold=true WHERE singleton', [restoreId])
    assert.equal(held.rowCount, 1)
    await db.query('COMMIT')
  }, true)
  // If the restore, hold or read-back fails, no client can open the database.
  await c.withAdmin(async db => {
    await idle(db)
    assert.deepEqual(await connect(db), ['dl_admin'])
    assert.deepEqual(await deployment(db), { restore_id: restoreId, hold: true })
    // The preview launcher remains disconnected even if no pending turn was backed up.
    await db.query('BEGIN; GRANT CONNECT ON DATABASE postgres TO dl_api')
    assert.deepEqual(await connect(db), ['dl_admin', 'dl_api'])
    await db.query('COMMIT')
  })
}

export async function release(c: Cluster, restoreId: string) {
  await c.withAdmin(async db => {
    await db.query('BEGIN')
    const { rowCount } = await db.query(
      'UPDATE deployment SET hold=false WHERE singleton AND restore_id=$1 AND hold', [restoreId])
    assert.equal(rowCount, 1, 'Expected exactly one held deployment for this restore ID')
    await db.query('COMMIT')
  })
}
