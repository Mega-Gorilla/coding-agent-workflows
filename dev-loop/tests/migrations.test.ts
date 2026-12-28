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
import { round } from './review-fixtures.js'

// Fail inside the migration transaction, before its ledger entry, without editing the bundle.
function interrupt(t: TestContext, sql: string, fault: () => string) {
  const original = Client.prototype.query
  return t.mock.method(Client.prototype, 'query', function (this: Client, ...args: unknown[]) {
    if (args[0] === sql) args[0] += '\n;' + fault()
    return Reflect.apply(original, this, args)
  }).mock
}

// Keep PostgreSQL's full timestamp precision, including the ledger and receipt times.
async function allRows(db: Client) {
  const { rows } = await db.query<{ name: string }>(
    "SELECT quote_ident(tablename) AS name FROM pg_tables WHERE schemaname='public' ORDER BY 1")
  const tables: Record<string, string[]> = {}
  for (const { name } of rows) {
    const data = await db.query<{ value: string }>(`SELECT to_jsonb(t)::text AS value FROM public.${name} t ORDER BY 1`)
    tables[name] = data.rows.map(row => row.value)
  }
  return tables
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
  const prefixes = [2, 3, 4, 5, 6, 7] as const
  for (const prefix of [...prefixes, 'unmanaged']) {
    await admin.query('CREATE DATABASE prefix' + prefix + ' TEMPLATE postgres')
  }
  await api.connect()
  const start = (database = pg.app.database) =>
    listen({ ...pg.app, database }, new Fixtures().resolve).then(server => server.stop())
  const upgrade = (database = pg.migrator.database) => migrate({ ...pg.migrator, database })
  const empty = async () => assert.equal((await admin.query(
    "SELECT FROM pg_class WHERE relnamespace='public'::regnamespace")).rowCount, 0)
  const history = async () => (await admin.query('SELECT * FROM dl_migrations ORDER BY version')).rows
  const files = await verifiedSql()
  const versions = [1, ...prefixes, 8]
  async function rejectBoth(pattern: RegExp, database = pg.app.database, statement?: string) {
    await assert.rejects(start(database), pattern, statement)
    await assert.rejects(upgrade(database), pattern, statement)
  }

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

  async function killMigration(t: TestContext, sql: string, db: Client, database: string) {
    await db.query('SELECT pg_advisory_lock(711)')
    const fault = interrupt(t, sql, () => 'SELECT pg_advisory_xact_lock(711)')
    const interrupted = assert.rejects(upgrade(database), { code: '57P01' })
    try {
      const pid = await t.waitFor(async () => {
        const { rows } = await db.query(`
          SELECT pid FROM pg_locks WHERE locktype='advisory' AND objid=711 AND NOT granted
            AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`)
        assert.equal(rows.length, 1)
        return rows[0].pid
      })
      await rejectBoth(/lock unavailable/, database)
      await admin.query('SELECT pg_terminate_backend($1, 5000)', [pid])
      await interrupted
    } finally {
      fault.restore()
      await db.query('SELECT pg_advisory_unlock(711)')
    }
  }

  await t.test('a statement error and a killed backend undo pending migrations and the ledger', async t => {
    const fault = interrupt(t, files[1].sql, () => 'SELECT 1 / 0')
    await assert.rejects(upgrade(), { code: '22012' })
    fault.restore()
    await empty()
    await killMigration(t, files[1].sql, admin, pg.admin.database)
    await empty()
  })

  await t.test('retry starts clean, replay changes nothing, application privileges are limited', async () => {
    await upgrade()
    const installed = await history()
    assert.deepEqual(installed.map(row => row.version), versions)
    const rows = await allRows(admin)
    await upgrade()
    assert.deepEqual(await allRows(admin), rows)
    for (const statement of [
      'CREATE TABLE forbidden (n int)', 'ALTER TABLE receipts ADD COLUMN forbidden int',
      'DELETE FROM dl_migrations', 'UPDATE dl_migrations SET version=9',
      'DELETE FROM receipts', 'TRUNCATE work_receipts', 'DELETE FROM evidence_files',
      'DELETE FROM request_closures', 'UPDATE request_closures SET expected_seq=1',
      'DELETE FROM answers', 'UPDATE answers SET answer=answer',
      'UPDATE answers SET proposal_ref=NULL',
      'UPDATE reports SET proof=proof', 'DELETE FROM report_inputs',
    ]) await assert.rejects(api.query(statement), { code: '42501' })
    for (const table of ['public.sync_changes', 'public.item_revisions', 'public.plans',
                         'public.plan_requests', 'public.plan_results', 'public.plan_applications',
                         'public.reviews', 'public.review_inputs', 'public.review_launches',
                         'public.review_terminals', 'public.review_findings', 'public.reports', 'public.report_inputs']) {
      const { rows } = await api.query(`
        SELECT has_table_privilege($1::text, 'SELECT') AND has_table_privilege($1::text, 'INSERT') AS append,
          has_table_privilege($1::text, 'DELETE, TRUNCATE, TRIGGER, MAINTAIN')
          OR has_any_column_privilege($1::text, 'UPDATE, REFERENCES') AS other`, [table])
      assert.deepEqual(rows, [{ append: true, other: false }], table)
    }
  })

  async function prepare(t: TestContext, database: string, prefix: number) {
    const config = { ...pg.migrator, database }
    const app = { ...pg.app, database }
    const db = new Client(config)
    t.after(() => db.end())
    await db.connect()
    await db.query(ledger)
    for (const { version, name, sql, sha256 } of files.slice(0, prefix)) {
      await db.query(sql)
      await db.query('INSERT INTO dl_migrations(version,name,sha256) VALUES ($1,$2,$3)', [version, name, sha256])
      // Cover 001 in the first case, then each completed prefix once.
      if (prefix === 2 || version === prefix) await assert.rejects(start(database), /Migration required/)
    }
    return { db, config, app }
  }

  await t.test('007 with assignment DDL outside the ledger blocks startup and migration', async t => {
    const { db, app } = await prepare(t, 'prefixunmanaged', 7)
    await db.query(files[7].sql)
    const before = await allRows(db)
    await rejectBoth(/Schema mismatch/, app.database)
    assert.deepEqual(await allRows(db), before)
  })

  async function checkPrefix(t: TestContext, prefix: typeof prefixes[number]) {
    const fixture = new Fixtures()
    const { db, config, app } = await prepare(t, 'prefix' + prefix, prefix)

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
    async function record(path: string, body: object, credential = token) {
      const accepted = await source.call(path, body, 201, credential)
      records.push({ path, body, accepted, credential })
      return accepted.receipt_id
    }
    const planTables = prefix >= 5 ? ['plans', 'plan_requests', 'plan_results', 'plan_applications'] : []
    if (prefix >= 5) {
      const plan = (command_id: string, input: object, credential = token) =>
        record('plans', { command_id, ...input }, credential)
      const basis = sync.receipt_id
      const input = examplePlan(fixture, pr, basis)
      const id = await plan('register', input)
      const task = assignment(fixture, pr, id)
      const review = await plan('review', task)
      const result = completion(fixture, task.assignment_ref, review)
      const approval = await plan('approve', result.body, result.credential)
      const trail = fixture.plans.trails.get(input.plan_ref)!
      trail.push({ ...trail[0], evidence_revision: 'S2' })
      await plan('apply', apply(fixture, pr, id, approval, basis, trail))
    }
    const reviewTables = prefix >= 6
      ? ['reviews', 'review_inputs', 'review_launches', 'review_terminals', 'review_findings'] : []
    if (prefix >= 6) {
      // Include both the original and the inherited copy of a resolved finding.
      for (const kind of ['code', 'code', 'consistency'] as const) {
        const run = round(fixture, await source.call<Status>('status'), kind)
        const id = await record('reviews/start', run.start)
        const r = run.bind(id)
        await record('reviews/' + id + '/launch', r.launch, r.launcher)
        if (kind === 'code' && !run.start.expected_review) {
          const proof = fixture.reviews.records.get(r.result.result_ref)
          assert.ok(proof?.type === 'result')
          proof.verdict = 'changes_requested'
          proof.findings = [{ finding_id: 'F1', reason: 'scope' }]
        }
        run.verify(await record('reviews/' + id + '/result', r.result, r.reviewer))
      }
    }
    const original = await source.call<Status>('status')
    if (prefix >= 5) assert.equal(original.plan?.state, 'approved')
    if (prefix >= 6) {
      assert.equal(original.reviews!.code.usable, true)
      assert.equal(original.reviews!.consistency.usable, true)
    }
    const asLegacy = ({ kind, answer, ...stored }: Partial<Receipt>) => stored
    await source.stop()
    for (const name of ['repositories', 'pulls', 'receipts', 'targets', 'requests', 'items',
                        'measurements', 'results', 'answers', ...planTables, ...reviewTables]) {
      // Copy only writable columns of the old schema. PostgreSQL recomputes
      // code_kind, result_mode and inherited_from in 006 and later.
      const { rows: [{ columns }] } = await db.query(`
        SELECT string_agg(quote_ident(column_name), ',' ORDER BY ordinal_position) AS columns
        FROM information_schema.columns
        WHERE table_schema='public' AND table_name=$1 AND is_generated='NEVER'`, [name])
      const { rows } = name === 'repositories' ? await admin.query('SELECT * FROM repositories')
        : await admin.query(`SELECT ${columns} FROM ${name} WHERE pr=$1`, [pr])
      if (name === 'receipts' && prefix < 4) for (const row of rows) {
        if (row.operation === 'sync') row.details = { sha: row.details.sha, checked_at: row.details.checked_at }
        else if (prefix === 2) row.details = asLegacy(row.details)
      }
      await db.query(`INSERT INTO ${name} (${columns}) SELECT ${columns} FROM json_populate_recordset(NULL::${name},$1)`,
        [JSON.stringify(rows)])
    }
    async function tableRows(tables: string[]) {
      const rows = []
      for (const table of tables) rows.push((await db.query(`SELECT * FROM ${table} t ORDER BY t`)).rows)
      return rows
    }
    const snapshot = async () => ({
      schema: await structure(db),
      history: (await db.query('SELECT * FROM dl_migrations ORDER BY version')).rows,
      receipts: (await db.query('SELECT * FROM receipts ORDER BY event_seq')).rows,
      answers: (await db.query('SELECT * FROM answers ORDER BY receipt_id')).rows,
      plans: await tableRows(planTables),
      reviews: await tableRows(reviewTables),
      data: prefix === 7 ? await allRows(db) : undefined,
    })
    // An upgrade must never reset a restored database to the initial, writable state.
    if (prefix === 7) await db.query("UPDATE deployment SET restore_id='isolated', hold=true")
    const before = await snapshot()
    assert.equal(before.answers.length, records.filter(r => r.path === 'answers').length)
    for (const rows of before.plans) assert.equal(rows.length, 1)
    for (const rows of before.reviews) assert.ok(rows.length > 0)
    for (const file of files.slice(prefix)) {
      const fault = interrupt(t, file.sql, () => 'SELECT 1 / 0')
      await assert.rejects(migrate(config), { code: '22012' })
      fault.restore()
      assert.deepEqual(await snapshot(), before)
      await assert.rejects(listen(app, fixture.resolve), /Migration required/)
    }
    if (prefix === 7) {
      await killMigration(t, files[7].sql, db, config.database)
      assert.deepEqual(await snapshot(), before)
      // Detect drift before committing 008, including its ledger entry.
      const fault = interrupt(t, files[7].sql, () => 'REVOKE EXECUTE ON FUNCTION assignment_state FROM dl_api')
      await assert.rejects(migrate(config), /Schema mismatch/)
      fault.restore()
      assert.deepEqual(await snapshot(), before)
    }

    await migrate(config)
    const after = await snapshot()
    assert.deepEqual(after.history.map(row => row.version), versions)
    assert.deepEqual(after.history.slice(0, prefix), before.history)
    assert.deepEqual(after.receipts, before.receipts)
    assert.deepEqual(after.plans, before.plans)
    assert.deepEqual(after.reviews, before.reviews)
    if (prefix === 7) {
      assert.equal(after.schema, await structure(admin))
      assert.deepEqual((await db.query('SELECT repo_id, pr, next_seq, generation FROM pulls')).rows,
        [{ repo_id: repo, pr, next_seq: before.receipts.length + 1, generation: '0' }])
      assert.ok(before.data && after.data)
      assert.deepEqual(after.data, { ...before.data, dl_migrations: after.data.dl_migrations,
        pulls: after.data.pulls, assignments: [] })
    }
    if (prefix >= 6) {
      await migrate(config)
      assert.deepEqual(await snapshot(), after)
      assert.deepEqual(await tableRows(['reports', 'report_inputs']), [[], []])
    }
    assert.deepEqual(after.answers, before.answers.map(row => ({ proposal_ref: null, ...row,
      ...(prefix === 2 && { answer: 'accept_measurement', reason_code: null, corrects_receipt: null }) })))
    const upgraded = await open(app.database)
    if (prefix === 7) {
      await upgraded.call('status', undefined, 503)
      assert.deepEqual(await snapshot(), after)
      return // The pinned 007 exercise covers readable receipts on an unheld 007 → 008.
    }
    for (const { accepted, body, path, credential } of records) {
      const legacy: Partial<Receipt> = prefix === 2 ? asLegacy(accepted) : accepted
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
  await t.test('003–008 rollback and retry preserve 2A answers', t => checkPrefix(t, 2))
  await t.test('004–008 rollback and retry preserve 2B-1 declines', t => checkPrefix(t, 3))
  await t.test('005–008 preserve 2B-2 decisions and a restored copy rejects old credentials', t => checkPrefix(t, 4))
  await t.test('006–008 rollback and retry preserve all four plan records and receipt lookups', t => checkPrefix(t, 5))
  await t.test('007–008 rollback and retry preserve reviews, findings and their receipts', t => checkPrefix(t, 6))
  await t.test('008 error, disconnect and drift leave 007 intact, retry initializes generation once', t => checkPrefix(t, 7))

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

  await t.test('007 binds a single report chain to two review results and PR-local inputs', async () => {
    // Continue the 006 fixture after the cancelled code review and interrupted consistency review.
    await api.query(`
      INSERT INTO receipts (repo_id, pr, receipt_id, command_id, event_seq, actor, operation,
                            fingerprint, target_epoch, status, details)
        SELECT repo_id, pr, id, id, seq, 'tester', op, id, 2, 201, '{}'
        FROM (VALUES ('8',1,'c2',19,'review'), ('8',1,'lc2',20,'review'), ('8',1,'tc2',21,'review'),
                     ('8',1,'d1',22,'report'), ('8',1,'d2',23,'report'), ('8',1,'d3',24,'report'),
                     ('8',2,'other-pr',19,'report'), ('7',1,'other-repo',19,'report')) AS e(repo_id,pr,id,seq,op);
      INSERT INTO reviews VALUES ('8',1,'c2','consistency','c1',2,'plan','approval','apply','r3','ac2','{}');
      INSERT INTO review_launches VALUES ('8',1,'c2','lc2','tryc2','exec2','launchc2','{}');
      INSERT INTO review_terminals VALUES ('8',1,'c2','tc2','tryc2','result','approved','refc2','{}')
    `)
    await reject("reports VALUES ('8',1,'d1',NULL,NULL,'r3','c2','{}')", '23502')
    await reject("reports VALUES ('8',1,'d1',NULL,2,NULL,'c2','{}')", '23502')
    await reject("reports VALUES ('8',1,'d1',NULL,2,'r3',NULL,'{}')", '23502')
    await reject("reports VALUES ('8',1,'d1',NULL,2,'r3','c2',NULL)", '23502')
    await reject("reports VALUES ('8',1,'d1',NULL,2,'r3','c2','[]')", '23514')
    await reject("reports VALUES ('8',1,'d1','d1',2,'r3','c2','{}')", '23514')
    await reject("reports VALUES ('8',1,'d1','missing',2,'r3','c2','{}')", '23503')
    await reject("reports VALUES ('8',1,'d1',NULL,3,'r3','c2','{}')", '23503')
    await reject("reports VALUES ('8',1,'d1',NULL,2,'c2','c2','{}')", '23503')
    await reject("reports VALUES ('8',1,'d1',NULL,2,'r3','r3','{}')", '23503')
    await reject("reports VALUES ('8',1,'d1',NULL,2,'r2','c2','{}')", '23503')
    await reject("reports VALUES ('8',1,'d1',NULL,2,'r3','c1','{}')", '23503')
    for (const other of ['other-pr', 'other-repo'])
      await reject(`reports VALUES ('8',1,'${other}',NULL,2,'r3','c2','{}')`, '23503')
    await api.query(`
      INSERT INTO reports VALUES ('8',1,'d1',NULL,2,'r3','c2','{}'), ('8',1,'d2','d1',2,'r3','c2','{}');
      INSERT INTO report_inputs VALUES ('8',1,'d1','apply','code'), ('8',1,'d1','apply','consistency'),
                                       ('8',1,'d2','apply','code')
    `)
    await reject("reports VALUES ('8',1,'d3',NULL,2,'r3','c2','{}')")
    await reject("reports VALUES ('8',1,'d3','d1',2,'r3','c2','{}')")
    await reject("reports VALUES ('8',1,'d1','d2',2,'r3','c2','{}')")
    await reject("report_inputs VALUES ('8',1,'d1','apply','code')")
    await reject("report_inputs VALUES ('8',1,'d1','apply',NULL)", '23502')
    await reject("report_inputs VALUES ('8',1,'d1','other-pr','code')", '23503')
    await reject("report_inputs VALUES ('8',1,'d1','other-repo','code')", '23503')
    await reject("report_inputs VALUES ('8',2,'d1','plan','code')", '23503')
    await reject("report_inputs VALUES ('7',1,'d1','plan','code')", '23503')
  })

  await t.test('008 replay keeps an existing generation, claim, receipt order and next sequence', async () => {
    await api.query(`
      INSERT INTO repositories VALUES ('6');
      INSERT INTO pulls (repo_id, pr, next_seq, generation) VALUES ('6',1,3,1);
      INSERT INTO receipts (repo_id, pr, receipt_id, command_id, event_seq, actor, operation,
                            fingerprint, target_epoch, status, details)
        VALUES ('6',1,'sync','sync',1,'tester','sync','sync',1,201,'{}'),
               ('6',1,'claim','claim',2,'tester','claim','claim',1,201,'{"generation":1}');
      INSERT INTO targets VALUES ('6',1,1,'{}','sync');
      INSERT INTO assignments (repo_id, pr, generation, head_repo_id, head_ref, actor, agent, device, session,
                               restore_id, target_epoch, claim_receipt, last_heartbeat_at, lease_expires_at)
        SELECT repo_id, pr, 1, '6', 'refs/heads/migration', actor, 'codex', 'pc', 'session',
               'initial', target_epoch, receipt_id, recorded_at, recorded_at + interval '300 seconds'
        FROM receipts WHERE repo_id='6' AND pr=1 AND receipt_id='claim'
    `)
    const before = await allRows(admin)
    assert.equal(before.assignments.length, 1)
    await upgrade()
    assert.deepEqual(await allRows(admin), before)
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

  await t.test('008 checks function, grants and source collation on both startup and replay', async () => {
    const schema = await structure(admin)
    const { rows: [original] } = await admin.query<{ definition: string }>(
      "SELECT pg_get_functiondef('public.assignment_state'::regproc) AS definition")
    const signature = 'assignment_state(timestamptz, timestamptz, timestamptz)'
    const changes = [
      [`CREATE OR REPLACE FUNCTION assignment_state(last_heartbeat_at timestamptz, lease_expires_at timestamptz,
          observed_at timestamptz) RETURNS text LANGUAGE sql IMMUTABLE STRICT RETURN 'active'::text`, original.definition],
      [`ALTER FUNCTION ${signature} VOLATILE`, `ALTER FUNCTION ${signature} IMMUTABLE`],
      ["CREATE FUNCTION assignment_state(timestamptz) RETURNS text LANGUAGE sql RETURN 'active'::text",
        'DROP FUNCTION assignment_state(timestamptz)'],
      [`REVOKE EXECUTE ON FUNCTION ${signature} FROM dl_api`, `GRANT EXECUTE ON FUNCTION ${signature} TO dl_api`],
      [`GRANT EXECUTE ON FUNCTION ${signature} TO PUBLIC`, `REVOKE EXECUTE ON FUNCTION ${signature} FROM PUBLIC`],
      ['REVOKE UPDATE (generation) ON pulls FROM dl_api', 'GRANT UPDATE (generation) ON pulls TO dl_api'],
      ['GRANT UPDATE (actor) ON assignments TO dl_api', 'REVOKE UPDATE (actor) ON assignments FROM dl_api'],
      ['REVOKE SELECT ON assignments FROM dl_backup', 'GRANT SELECT ON assignments TO dl_backup'],
      ['ALTER TABLE assignments ALTER COLUMN head_ref TYPE text COLLATE "POSIX"',
        'ALTER TABLE assignments ALTER COLUMN head_ref TYPE text COLLATE "C"'],
    ]
    for (const [change, restore] of changes) {
      await admin.query(change)
      try {
        assert.notEqual(await structure(admin), schema, change)
        await rejectBoth(/Schema mismatch/, pg.app.database, change)
      } finally {
        await admin.query(restore)
        assert.equal(await structure(admin), schema, restore)
      }
    }
    await upgrade()
  })

  await t.test('unknown, divergent or skipped history and missing constraints stop both paths', async () => {
    const before = await allRows(admin)
    await admin.query("INSERT INTO dl_migrations VALUES (9, '009-future.sql', 'unknown')")
    await rejectBoth(/history mismatch/)
    await admin.query("DELETE FROM dl_migrations WHERE version=9; UPDATE dl_migrations SET sha256='fork' WHERE version=8")
    await rejectBoth(/history mismatch/)
    await admin.query('UPDATE dl_migrations SET sha256=$1 WHERE version=8', [files[7].sha256])
    await admin.query('UPDATE dl_migrations SET version=9 WHERE version=1')
    await rejectBoth(/history mismatch/)
    await admin.query('UPDATE dl_migrations SET version=1 WHERE version=9')
    assert.deepEqual(await allRows(admin), before)
    await admin.query('ALTER TABLE evidence_files DROP CONSTRAINT evidence_files_pkey')
    await rejectBoth(/Schema mismatch/)
  })
})
