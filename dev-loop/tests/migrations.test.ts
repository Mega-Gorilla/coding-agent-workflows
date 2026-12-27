import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Client } from 'pg'
import { guard, migrate, verifiedSql } from '../src/adapters/migrations.js'
import { ledger, structure } from '../src/adapters/schema.js'
import { listen } from '../src/api/server.js'
import type { Receipt, Status } from '../src/contracts/index.js'
import { Fixtures, answer, current, decision, item, one, repo, request, token, two } from './fixtures.js'
import { apply, assignment, completion, examplePlan } from './plan-fixtures.js'
import { cluster } from './postgres.js'

// Fail inside the migration transaction, before its ledger entry, without editing the bundle.
function interrupt(t: TestContext, sql: string, fault: () => string) {
  const original = Client.prototype.query
  return t.mock.method(Client.prototype, 'query', function (this: Client, ...args: unknown[]) {
    if (args[0] === sql) args[0] += '\n;' + fault()
    return Reflect.apply(original, this, args)
  }).mock
}

test('M: checked migrations and API admission on PostgreSQL', async t => {
  const pg = await cluster()
  const admin = new Client(pg.admin)
  const api = new Client(pg.app)
  t.after(async () => {
    await Promise.all([api.end(), admin.end()])
    await pg.close()
  })
  await admin.connect()
  // Keep pristine copies with the same role grants for each upgrade path.
  await admin.query('CREATE DATABASE prefix2 TEMPLATE postgres')
  await admin.query('CREATE DATABASE prefix3 TEMPLATE postgres')
  await admin.query('CREATE DATABASE prefix4 TEMPLATE postgres')
  await admin.query('CREATE DATABASE prefix5 TEMPLATE postgres')
  await api.connect()
  const start = () => listen(pg.app, new Fixtures().resolve)
  const upgrade = () => migrate(pg.migrator)
  const empty = async () => assert.equal((await admin.query(
    "SELECT FROM pg_class WHERE relnamespace='public'::regnamespace")).rowCount, 0)
  const history = async () => (await admin.query('SELECT * FROM dl_migrations ORDER BY version')).rows
  const files = await verifiedSql()
  const versions = [1, 2, 3, 4, 5, 6]

  await t.test('the bundle, fresh database and installation target must be known', async t => {
    const dir = await mkdtemp(join(process.env.DL_TMP!, 'sql-'))
    t.after(() => rm(dir, { recursive: true }))
    const folder = pathToFileURL(dir + '/')
    for (const { name, sql } of files) await writeFile(new URL(name, folder), sql)
    await verifiedSql(folder)
    const last = files.at(-1)!
    await writeFile(new URL(last.name, folder), last.sql + ' ')
    await assert.rejects(verifiedSql(folder), /differ from manifest/)
    await assert.rejects(start(), /Migration required/)
    await assert.rejects(migrate(pg.admin), /version or role/)
    await assert.rejects(guard(pg.migrator, assert.fail), /version or role/)
    await empty()
    await admin.query('CREATE TABLE unrelated (n int)')
    await assert.rejects(upgrade(), /not empty/)
    await admin.query('DROP TABLE unrelated')
    await empty()
  })

  await t.test('a statement error and a killed backend undo pending migrations and the ledger', async t => {
    let fault = 'SELECT 1 / 0'
    interrupt(t, files[1].sql, () => fault)
    await assert.rejects(upgrade(), { code: '22012' })
    await empty()

    await admin.query('SELECT pg_advisory_lock(711)')
    fault = 'SELECT pg_advisory_xact_lock(711)'
    const interrupted = assert.rejects(upgrade(), { code: '57P01' })
    try {
      const pid = await t.waitFor(async () => {
        const { rows } = await admin.query(`
          SELECT pid FROM pg_locks WHERE locktype='advisory' AND objid=711 AND NOT granted`)
        assert.equal(rows.length, 1)
        return rows[0].pid
      })
      await assert.rejects(upgrade(), /lock unavailable/)
      await assert.rejects(start(), /lock unavailable/)
      await admin.query('SELECT pg_terminate_backend($1, 5000)', [pid])
      await interrupted
    } finally {
      await admin.query('SELECT pg_advisory_unlock(711)')
    }
    await empty()
  })

  await t.test('retry starts clean, replay changes nothing, application privileges are limited', async () => {
    await upgrade()
    const installed = await history()
    assert.deepEqual(installed.map(row => row.version), versions)
    await upgrade()
    assert.deepEqual(await history(), installed)
    for (const statement of [
      'CREATE TABLE forbidden (n int)', 'ALTER TABLE receipts ADD COLUMN forbidden int',
      'DELETE FROM dl_migrations', 'UPDATE dl_migrations SET version=7',
      'DELETE FROM receipts', 'TRUNCATE work_receipts', 'DELETE FROM evidence_files',
      'DELETE FROM request_closures', 'UPDATE request_closures SET expected_seq=1',
      'DELETE FROM answers', 'UPDATE answers SET answer=answer',
      'UPDATE answers SET proposal_ref=NULL',
    ]) await assert.rejects(api.query(statement), { code: '42501' })
    for (const table of ['public.sync_changes', 'public.item_revisions', 'public.plans',
                         'public.plan_requests', 'public.plan_results', 'public.plan_applications',
                         'public.reviews', 'public.review_inputs', 'public.review_launches',
                         'public.review_terminals', 'public.review_findings']) {
      const { rows } = await api.query(`
        SELECT has_table_privilege($1::text, 'SELECT') AND has_table_privilege($1::text, 'INSERT') AS append,
          has_table_privilege($1::text, 'DELETE, TRUNCATE, TRIGGER, MAINTAIN')
          OR has_any_column_privilege($1::text, 'UPDATE, REFERENCES') AS other`, [table])
      assert.deepEqual(rows, [{ append: true, other: false }], table)
    }
  })

  async function checkPrefix(t: TestContext, prefix: 2 | 3 | 4 | 5) {
    const database = 'prefix' + prefix
    const config = { ...pg.migrator, database }
    const app = { ...pg.app, database }
    const db = new Client(config)
    t.after(() => db.end())
    await db.connect()
    await db.query(ledger)
    const fixture = new Fixtures()
    for (const { version, name, sql, sha256 } of files.slice(0, prefix)) {
      await db.query(sql)
      await db.query('INSERT INTO dl_migrations(version,name,sha256) VALUES ($1,$2,$3)', [version, name, sha256])
      await assert.rejects(listen(app, fixture.resolve), /Migration required/)
    }

    // Generate a real request, measurement and user decision through the API.
    // Isolate the cases on separate PRs in the source database.
    const pr = prefix
    async function open(database: string) {
      const server = await listen({ ...pg.app, database }, fixture.resolve)
      t.after(server.stop)
      async function call<T = Receipt>(path: string, body?: object, code = body ? 201 : 200, credential = token) {
        const response = await fetch(server.address + '/v1/repos/' + repo + '/pulls/' + pr + '/' + path, {
          method: body ? 'POST' : 'GET', body: JSON.stringify(body),
          headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' },
        })
        assert.equal(response.status, code, path)
        return await response.json() as T
      }
      return { call, stop: server.stop }
    }
    const source = await open(pg.app.database)
    const sync = await source.call('targets/sync', { ...current, command_id: 'sync', target_epoch: 0 })
    const registration = request(prefix === 4 ? [one, two] : [one])
    const { request_id } = await source.call('requests', { ...current, command_id: 'request', ...registration })
    const start = await source.call('measurements/start', { ...current, command_id: 'start', request_id, ...item })
    const result = await source.call('measurements/' + start.measurement_id + '/result',
      { ...current, command_id: 'result', result: 'pass' })
    const decline = { ...item, request_id: request_id!, kind: 'test',
      answer: 'decline', reason_code: 'user_declined' } as const
    const intent = prefix !== 3 ? decision(pr, request_id!, result.receipt_id)
      : { ...decline, repo_id: repo, pr, target_epoch: 1 }
    const body = { command_id: 'answer', ...answer(intent, fixture.register(intent)) }
    const accepted = await source.call('answers', body)
    const records: { path: string, body: object, accepted: Receipt, credential?: string }[] = [
      { path: 'answers', body, accepted },
    ]
    if (prefix === 4) {
      const refusal = { ...decline, repo_id: repo, pr, target_epoch: 1, item_id: two.item_id, proposal_ref: 'change' }
      const other = { command_id: 'decline', ...answer(refusal, fixture.register(refusal)) }
      records.push({ path: 'answers', body: other, accepted: await source.call('answers', other) })
    }
    const planTables = prefix === 5 ? ['plans', 'plan_requests', 'plan_results', 'plan_applications'] : []
    if (prefix === 5) {
      async function plan(command_id: string, input: object, credential = token) {
        const body = { command_id, ...input }
        const accepted = await source.call('plans', body, 201, credential)
        records.push({ path: 'plans', body, accepted, credential })
        return accepted.receipt_id
      }
      const basis = sync.receipt_id
      const input = examplePlan(fixture, pr, basis)
      const id = await plan('register', input)
      const task = assignment(fixture, pr, id)
      const round = await plan('review', task)
      const result = completion(fixture, task.assignment_ref, round)
      const approval = await plan('approve', result.body, result.credential)
      const trail = fixture.plans.trails.get(input.plan_ref)!
      trail.push({ ...trail[0], evidence_revision: 'S2' })
      await plan('apply', apply(fixture, pr, id, approval, basis, trail))
    }
    const original = await source.call<Status>('status')
    if (prefix === 5) assert.equal(original.plan?.state, 'approved')
    const asLegacy = ({ kind, answer, ...stored }: Partial<Receipt>) => stored
    await source.stop()
    for (const name of ['repositories', 'pulls', 'receipts', 'targets', 'requests', 'items',
                        'measurements', 'results', 'answers', ...planTables]) {
      const { rows } = name === 'repositories' ? await admin.query('SELECT * FROM repositories')
        : await admin.query('SELECT * FROM ' + name + ' WHERE pr=$1', [pr])
      if (name === 'receipts' && prefix < 4) for (const row of rows) {
        if (row.operation === 'sync') row.details = { sha: row.details.sha, checked_at: row.details.checked_at }
        else if (prefix === 2) row.details = asLegacy(row.details)
      }
      await db.query(`INSERT INTO ${name} SELECT * FROM json_populate_recordset(NULL::${name},$1)`,
        [JSON.stringify(rows)])
    }
    async function planRows() {
      const records = []
      for (const table of planTables) records.push((await db.query('SELECT * FROM ' + table + ' ORDER BY receipt_id')).rows)
      return records
    }
    const snapshot = async () => ({
      schema: await structure(db),
      history: (await db.query('SELECT * FROM dl_migrations ORDER BY version')).rows,
      receipts: (await db.query('SELECT * FROM receipts ORDER BY event_seq')).rows,
      answers: (await db.query('SELECT * FROM answers ORDER BY receipt_id')).rows,
      plans: await planRows(),
    })
    const before = await snapshot()
    assert.equal(before.answers.length, records.filter(r => r.path === 'answers').length)
    for (const rows of before.plans) assert.equal(rows.length, 1)
    for (const file of files.slice(prefix)) {
      const fault = interrupt(t, file.sql, () => 'SELECT 1 / 0')
      await assert.rejects(migrate(config), { code: '22012' })
      fault.restore()
      assert.deepEqual(await snapshot(), before)
      await assert.rejects(listen(app, fixture.resolve), /Migration required/)
    }

    await migrate(config)
    const after = await snapshot()
    assert.deepEqual(after.history.map(row => row.version), versions)
    assert.deepEqual(after.history.slice(0, prefix), before.history)
    assert.deepEqual(after.receipts, before.receipts)
    assert.deepEqual(after.plans, before.plans)
    assert.deepEqual(after.answers, before.answers.map(row => ({ proposal_ref: null, ...row,
      ...(prefix === 2 && { answer: 'accept_measurement', reason_code: null, corrects_receipt: null }) })))
    const upgraded = await open(app.database)
    for (const { accepted, body, path, credential } of records) {
      const legacy = prefix === 2 ? asLegacy(accepted) : accepted
      assert.deepEqual(await upgraded.call('receipts/' + accepted.receipt_id, undefined, 200, credential), legacy)
      assert.deepEqual(await upgraded.call('receipts?command_id=' + accepted.command_id, undefined, 200, credential), legacy)
      assert.deepEqual(await upgraded.call(path, body, 200, credential), { ...legacy, duplicate: true })
    }
    const state = await upgraded.call<Status>('status')
    assert.deepEqual(state, original)
    assert.deepEqual(state.answers, prefix !== 3 ? [{ ...item, request_id, origin_request: request_id, kind: 'test',
      receipt_id: accepted.receipt_id, answer: 'accept_measurement', decision_ref: accepted.decision_ref,
      measurement_receipt: result.receipt_id, start_receipt: start.receipt_id, sha: start.sha }] : [])
    const declined = prefix === 3 || prefix === 4 ? records.at(-1)!.accepted : null
    assert.deepEqual(state.declines, !declined ? [] : [{ ...decline, origin_request: request_id,
      receipt_id: declined.receipt_id, decision_ref: declined.decision_ref,
      ...(prefix === 4 && { item_id: two.item_id, proposal_ref: 'change' }) }])
    assert.deepEqual(state.blockers, !declined ? [] : [{ code: 'declined', source: request_id + '/' + declined.item_id,
      until: prefix === 4 ? 'accept_revision_or_withdraw' : 'explicit_answer_or_withdraw' }])
    fixture.decisions.delete(accepted.decision_ref!)
    await upgraded.call('receipts/' + accepted.receipt_id, undefined, 503)
    await upgraded.call('answers', body, 503)
    await upgraded.call('status', undefined, 503)
    if (prefix === 4) {
      fixture.decisions.set(accepted.decision_ref!, intent)
      await db.query("UPDATE deployment SET restore_id='restored', hold=true")
      for (const code of [503, 409]) {
        if (code === 409) await db.query('UPDATE deployment SET hold=false')
        await upgraded.call('status', undefined, code)
        await upgraded.call('receipts/' + accepted.receipt_id, undefined, code)
        await upgraded.call('answers', body, code)
        await upgraded.call('requests', { ...current, ...request(), command_id: 'stale' }, code)
      }
    }
    assert.deepEqual(await snapshot(), after)
  }
  await t.test('003–006 rollback and retry preserve 2A answers', t => checkPrefix(t, 2))
  await t.test('004–006 rollback and retry preserve 2B-1 declines', t => checkPrefix(t, 3))
  await t.test('005–006 preserve 2B-2 decisions and a restored copy rejects old credentials', t => checkPrefix(t, 4))
  await t.test('006 rollback and retry preserve all four plan records and receipt lookups', t => checkPrefix(t, 5))

  const reject = (statement: string, code = '23505', constraint?: string) =>
    assert.rejects(api.query('INSERT INTO ' + statement), { code, ...(constraint && { constraint }) }, statement)

  await t.test('005 enforces plan lineage and review identity even on direct inserts', async () => {
    await api.query(`
      INSERT INTO repositories VALUES ('9');
      INSERT INTO pulls (repo_id, pr) VALUES ('9',1), ('9',2);
      INSERT INTO receipts (repo_id, pr, receipt_id, command_id, event_seq, actor, operation,
                            fingerprint, target_epoch, status, details)
        SELECT '9', pr, id, id, seq, 'tester', 'plan', id, 1, 201, '{}'
        FROM generate_series(1,2) pr CROSS JOIN
          unnest(ARRAY['sync','p1','q1','r1','a1','a2','p2','q2','extra']) WITH ORDINALITY AS events(id,seq);
      INSERT INTO targets VALUES ('9',1,1,'{}','sync'), ('9',2,1,'{}','sync');
      INSERT INTO plans VALUES ('9',1,'p1',1,'{}',1,NULL,'sync','first'),
                               ('9',1,'p2',1,'{}',2,'p1','sync','second');
      INSERT INTO plan_requests VALUES ('9',1,'q1',1,'{}','p1','worker1'),
                                       ('9',1,'q2',1,'{}','p2','worker2');
      INSERT INTO plan_results VALUES ('9',1,'r1',1,'{}','p1','q1','run1','result1','approved');
      INSERT INTO plan_applications VALUES ('9',1,'a1',1,'{}','p1','r1','r1','sync','S2','ref1'),
                                           ('9',1,'a2',1,'{}','p1','r1','a1','sync','S3','ref2')
    `)
    await reject("plans VALUES ('9',1,'extra',1,'{}',3,'p1','sync','branch')")
    await reject("plans VALUES ('9',1,'extra',1,'{}',2,'p2','sync','same-version')")
    await reject("plan_requests VALUES ('9',2,'extra',1,'{}','p1','other-pr')", '23503')
    await reject("plan_requests VALUES ('9',1,'extra',1,'{}','p2','worker1')")
    await reject("plan_results VALUES ('9',1,'extra',1,'{}','p1','q2','run2','other','approved')", '23503')
    await reject("plan_results VALUES ('9',1,'extra',1,'{}','p1','q1','run2','other','approved')")
    await reject("plan_results VALUES ('9',1,'extra',1,'{}','p2','q2','run1','other','approved')")
    await reject("plan_applications VALUES ('9',1,'extra',1,'{}','p2','r1','a2','sync','S4','other')", '23503')
    await reject("plan_applications VALUES ('9',1,'extra',1,'{}','p1','r1','a1','sync','S4','branch')")
    await reject("plan_applications VALUES ('9',1,'extra',1,'{}','p1','r1','a2','sync','S2','repeat')")
  })

  await t.test('006 scopes review chains, launch attempts, outcomes and carried findings on direct inserts', async () => {
    await api.query(`
      INSERT INTO repositories VALUES ('8'), ('7');
      INSERT INTO pulls (repo_id, pr) VALUES ('8',1), ('8',2), ('7',1);
      INSERT INTO receipts (repo_id, pr, receipt_id, command_id, event_seq, actor, operation,
                            fingerprint, target_epoch, status, details)
        SELECT repo_id, pr, id, id, seq, 'tester', 'review', id, CASE WHEN seq <= 4 THEN 1 ELSE 2 END, 201, '{}'
        FROM pulls CROSS JOIN unnest(ARRAY['sync','plan','request','approval','push','apply','r1','l1','t1',
          'r2','cancel','r3','l3','t3','c1','lc','end','extra']) WITH ORDINALITY AS events(id,seq)
        WHERE repo_id IN ('7','8') AND (id <> 'apply' OR (repo_id='8' AND pr=1));
      INSERT INTO targets SELECT repo_id, pr, 1, '{}', 'sync' FROM pulls WHERE repo_id IN ('7','8');
      INSERT INTO plans SELECT repo_id, pr, 'plan', 1, '{}', 1, NULL, 'sync', 'p' FROM pulls WHERE repo_id IN ('7','8');
      INSERT INTO plan_requests SELECT repo_id, pr, 'request', 1, '{}', 'plan', 'q' || repo_id || pr
        FROM pulls WHERE repo_id IN ('7','8');
      INSERT INTO plan_results SELECT repo_id, pr, 'approval', 1, '{}', 'plan', 'request', 'x' || repo_id || pr, 'r', 'approved'
        FROM pulls WHERE repo_id IN ('7','8');
      INSERT INTO targets VALUES ('8',1,2,'{}','push');
      INSERT INTO plan_applications VALUES ('8',1,'apply',2,'{}','plan','approval','approval','push','S2','proof');
      INSERT INTO reviews VALUES
        ('8',1,'r1','code',NULL,2,'plan','approval','apply',NULL,'a1','{}'),
        ('8',1,'r2','code','r1',2,'plan','approval','apply',NULL,'a2','{}'),
        ('8',1,'r3','code','r2',2,'plan','approval','apply',NULL,'a3','{}'),
        ('8',1,'c1','consistency',NULL,2,'plan','approval','apply','r3','ac','{}'),
        ('8',2,'r1','code',NULL,1,'plan','approval',NULL,NULL,'other','{}'),
        ('7',1,'r1','code',NULL,1,'plan','approval',NULL,NULL,'elsewhere','{}');
      INSERT INTO review_inputs VALUES ('8',1,'r1','apply','plan'), ('8',1,'r1','apply','basis');
      INSERT INTO review_launches VALUES ('8',1,'r1','l1','try1','exe1','launch1','{}'),
                                         ('8',1,'r3','l3','try3','exe3','launch3','{}'),
                                         ('8',1,'c1','lc','tryc','exec','launchc','{}')
    `)
    await reject("reviews VALUES ('8',1,'extra','code','r1',2,'plan','approval','apply',NULL,'fork','{}')")
    await reject("reviews VALUES ('8',1,'extra','code','c1',2,'plan','approval','apply',NULL,'kind','{}')", '23503')
    await reject("reviews VALUES ('8',1,'extra','consistency','c1',2,'plan','approval','apply','c1','bad','{}')", '23503')
    await reject("reviews VALUES ('8',2,'extra','consistency',NULL,1,'plan','approval',NULL,'r3','bad','{}')", '23503')
    await reject("reviews VALUES ('8',2,'extra','code','r1',1,'plan','approval','apply',NULL,'bad','{}')", '23503')
    await reject("reviews VALUES ('8',2,'extra','code','r1',1,'plan','approval',NULL,NULL,'a1','{}')",
      '23505', 'reviews_assignment_ref_key')
    await reject("review_inputs VALUES ('8',1,'r1','apply','plan')")
    await reject("review_inputs VALUES ('8',2,'r1','apply','plan')", '23503')
    await reject("review_inputs VALUES ('7',1,'r1','apply','plan')", '23503')
    await reject("review_launches VALUES ('8',1,'r1','extra','try2','exe2','repeat','{}')")
    await reject("review_launches VALUES ('8',2,'r1','l1','try1','exe2','other','{}')",
      '23505', 'review_launches_attempt_id_key')
    await reject("review_launches VALUES ('7',1,'r1','l1','try2','exe1','other','{}')",
      '23505', 'review_launches_execution_id_key')
    await reject("review_terminals VALUES ('8',2,'r1','t1','try1','result','approved','a','{}')", '23503')
    await reject("review_terminals VALUES ('8',1,'r1','t1','try3','result','approved','a','{}')", '23503')
    await reject("review_terminals VALUES ('8',1,'r1','t1','try1','result',NULL,'a','{}')", '23514')
    await reject("review_terminals VALUES ('8',1,'r1','t1','try1','cancel',NULL,NULL,'{}')", '23514')
    await reject("review_terminals VALUES ('8',1,'c1','end','tryc','ended',NULL,NULL,'{}')", '23514')
    await api.query(`
      INSERT INTO review_terminals VALUES ('8',1,'r1','t1','try1','result','changes_requested','ref1','{}'),
                                          ('8',1,'r2','cancel',NULL,'cancel',NULL,NULL,'{}'),
                                          ('8',1,'r3','t3','try3','result','approved','ref3','{}'),
                                          ('8',1,'c1','end','tryc','ended',NULL,'proof','{}');
      INSERT INTO review_findings VALUES ('8',1,'r1','r1','F1','{}'), ('8',1,'r3','r1','F1','{}')
    `)
    await reject("review_terminals VALUES ('8',1,'r1','extra','try1','ended',NULL,'proof','{}')")
    await reject("review_terminals VALUES ('8',1,'c1','extra','tryc','result','approved','a','{}')")
    await reject("review_findings VALUES ('8',1,'r3','r1','F1','{}')")
    await reject("review_findings VALUES ('8',1,'r3','r1','missing','{}')", '23503')
    await reject("review_findings VALUES ('8',1,'r2','r2','F1','{}')", '23503')
  })

  await t.test('neither a pending listener nor a running one permits migration', async t => {
    const release = await guard(pg.app, assert.fail)
    try { await assert.rejects(upgrade(), /lock unavailable/) } finally { await release() }
    const server = await listen({ ...pg.app, application_name: 'gate-test' }, new Fixtures().resolve)
    try {
      await assert.rejects(upgrade(), /lock unavailable/)
      assert.equal((await fetch(server.address)).status, 404)
      const killed = await admin.query(`
        SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE application_name='gate-test'`)
      assert.equal(killed.rowCount, 1)
      await t.waitFor(() => assert.rejects(fetch(server.address), /fetch failed/))
    } finally {
      await server.stop()
    }
    await upgrade()
  })

  await t.test('unknown, divergent or skipped history and missing constraints stop both paths', async () => {
    const reject = async (pattern: RegExp) => {
      await assert.rejects(start(), pattern)
      await assert.rejects(upgrade(), pattern)
    }
    await admin.query("INSERT INTO dl_migrations VALUES (7, '007-future.sql', 'unknown')")
    await reject(/history mismatch/)
    await admin.query("DELETE FROM dl_migrations WHERE version=7; UPDATE dl_migrations SET sha256='fork' WHERE version=1")
    await reject(/history mismatch/)
    await admin.query('UPDATE dl_migrations SET sha256=$1 WHERE version=1', [files[0].sha256])
    await admin.query('UPDATE dl_migrations SET version=8 WHERE version=1')
    await reject(/history mismatch/)
    await admin.query('UPDATE dl_migrations SET version=1 WHERE version=8')
    await admin.query('ALTER TABLE evidence_files DROP CONSTRAINT evidence_files_pkey')
    await reject(/Schema mismatch/)
  })
})
