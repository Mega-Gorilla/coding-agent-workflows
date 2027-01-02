import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import type { Client } from 'pg'

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

export async function readSql(folder: URL) {
  const names = (await readdir(folder)).filter(name => name.endsWith('.sql')).sort()
  if (!names.length) throw new Error('Missing migration files')
  return Promise.all(names.map(async (name, i) => {
    const version = i + 1
    if (!/^\d{3}-[a-z-]+\.sql$/.test(name) || Number(name.slice(0, 3)) !== version) {
      throw new Error('Invalid migration sequence')
    }
    const bytes = await readFile(new URL(name, folder))
    const sql = bytes.toString('utf8')
    if (!isUtf8(bytes) || sql.startsWith('\uFEFF') || sql.includes('\r')) {
      throw new Error(`${name} must be UTF-8 without BOM and use LF`)
    }
    return { version, name, sql, sha256: sha256(sql) }
  }))
}

export const ledger = `
  CREATE TABLE public.dl_migrations (
    version integer PRIMARY KEY,
    name text NOT NULL UNIQUE,
    sha256 text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  GRANT SELECT ON public.dl_migrations TO dl_api
`

// PostgreSQL 17. Include indexes (including predicates), not just constraints.
// Sort in JS to avoid database locale order. No OIDs, row counts or timestamps.
export async function structure(db: Client) {
  const { rows } = await db.query<{ line: string }>(`
    WITH relations AS (SELECT * FROM pg_class WHERE relnamespace = 'public'::regnamespace),
    tracked AS (
      SELECT * FROM relations WHERE relkind='r' AND (
        (relname IN ('pulls','assignments') AND EXISTS (SELECT FROM relations WHERE relname='assignments'))
        OR EXISTS (SELECT FROM relations WHERE relname='preview_runs'))
    )
    SELECT json_build_array('relation', relname, relkind, relpersistence, relrowsecurity)::text AS line
      FROM relations
    UNION ALL
    SELECT json_build_array('column', relname, attnum, attname, format_type(atttypid, atttypmod),
                            attnotnull, attidentity, attgenerated, pg_get_expr(adbin, adrelid))::text
      FROM relations r JOIN pg_attribute a ON a.attrelid = r.oid
      LEFT JOIN pg_attrdef d ON d.adrelid = r.oid AND d.adnum = a.attnum
      WHERE attnum > 0 AND NOT attisdropped
    UNION ALL
    SELECT json_build_array('constraint', relname, conname, convalidated, pg_get_constraintdef(c.oid))::text
      FROM relations r JOIN pg_constraint c ON c.conrelid = r.oid
    UNION ALL
    SELECT json_build_array('index', pg_get_indexdef(indexrelid), indisvalid, indisready)::text
      FROM relations r JOIN pg_index i ON i.indrelid = r.oid
    UNION ALL
    SELECT json_build_array('trigger', pg_get_triggerdef(t.oid), tgenabled)::text
      FROM relations r JOIN pg_trigger t ON t.tgrelid = r.oid AND NOT tgisinternal
    -- 008 tracks lease grants. From 009 also reject grants to the preview role
    -- on any other table. Keep fingerprints of all earlier versions intact.
    -- One row per grant so pg_restore may replay ACLs in a different order.
    UNION ALL
    SELECT json_build_array('grants', relname, relowner::regrole, acl::text)::text
      FROM tracked LEFT JOIN LATERAL unnest(relacl) acl ON true
    UNION ALL
    SELECT json_build_array('field', relname, attname, c.collnamespace::regnamespace, c.collname, acl::text)::text
      FROM tracked r JOIN pg_attribute a ON attrelid=r.oid AND attnum>0 AND NOT attisdropped
      LEFT JOIN pg_collation c ON c.oid=attcollation
      LEFT JOIN LATERAL unnest(attacl) acl ON true
    UNION ALL
    SELECT json_build_array('routine', proowner::regrole, pg_get_functiondef(p.oid), acl::text)::text
      FROM pg_proc p LEFT JOIN LATERAL unnest(proacl) acl ON true
      WHERE pronamespace='public'::regnamespace AND proname='assignment_state'
        AND EXISTS (SELECT FROM tracked)
    UNION ALL
    SELECT json_build_array('preview', rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls,
        has_database_privilege(oid, current_database(), 'CREATE, TEMP'),
        has_schema_privilege(oid, 'public', 'CREATE'),
        EXISTS (SELECT FROM pg_auth_members WHERE roleid=r.oid OR member=r.oid))::text
      FROM pg_roles r WHERE rolname='dl_preview' AND EXISTS (SELECT FROM relations WHERE relname='preview_runs')
  `)
  return sha256(JSON.stringify(rows.map(row => row.line).sort()))
}
