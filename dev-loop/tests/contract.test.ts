import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { Socket } from 'node:net'
import { buffer, text } from 'node:stream/consumers'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { makeApi } from '../src/api/index.js'
import type { BrowseInput, BrowsePage, Download } from '../src/contracts/browse.js'
import { Fault } from '../src/operations/common.js'
import type {
  Answer, Input, Plan, Receipt, RequestBody, ReviewInterrupt, ReviewLaunch, ReviewResult, ReviewStart, Status,
} from '../src/contracts/index.js'
import { current, initial, item, one, repo as repo_id, request as fixtureRequest, token } from './fixtures.js'

const pr = 42
const base = '/v1/repos/' + repo_id + '/pulls/42/'
const headers = { authorization: 'Bearer ' + token }
const common = { command_id: 'c1', ...current }
const request = { ...common, ...fixtureRequest() }
const correction = { corrects_receipt: 'r1', expected_seq: 1, decision_ref: 'd1' }
const withdraw = { ...common, action: 'withdraw', ...correction } satisfies RequestBody
const start = { ...common, request_id: 'A', ...item }
const choice = { ...start, decision_ref: 'd1' }
const answer = { ...choice, kind: 'test', answer: 'accept_measurement', measurement_receipt: 'm1' } satisfies Answer
const complete = { ...choice, kind: 'operation', answer: 'complete_operation' } satisfies Answer
const acknowledge = { ...choice, kind: 'decision', answer: 'acknowledge' } satisfies Answer
const decline = { ...choice, kind: 'test', answer: 'decline', reason_code: 'user_declined' } satisfies Answer
const register = { ...common, action: 'register', basis_receipt: 'r1', plan_ref: 'v1',
  expected_plan: null, previous_plan_id: null } satisfies Plan
const plan = { ...common, expected_plan: 'p1', plan_id: 'p1' }
const review = { ...plan, action: 'request', assignment_ref: 'a1' } satisfies Plan
const result = { ...plan, action: 'result', expected_plan: 'q1', review_request_id: 'q1', result_ref: 'x1' } satisfies Plan
const apply = { ...plan, action: 'apply', expected_plan: 'ok1', basis_receipt: 'r2',
  approval_receipt: 'ok1', applicability_ref: 'change1' } satisfies Plan
const plans = [register, review, result, apply]
const code = { ...common, expected_review: null, expected_plan: 'ok1', basis_receipt: 'r1',
  assignment_ref: 'a2', kind: 'code' } satisfies ReviewStart
const consistency = { ...code, expected_review: 'c0', kind: 'consistency', code_review_id: 'm1' } satisfies ReviewStart
const launch = { ...common, attempt_id: 'try1', launch_ref: 'launch1' } satisfies ReviewLaunch
const reviewResult = { ...common, attempt_id: 'try1', result_ref: 'done1' } satisfies ReviewResult
const cancel = { ...common, mode: 'cancel' } satisfies ReviewInterrupt
const ended = { ...common, mode: 'ended', attempt_id: 'try1', termination_ref: 'end1' } satisfies ReviewInterrupt
const approval = { plan_id: 'p1', plan_version: 1, review_request_id: 'q1', approval_receipt: 'ok1',
  reviewer: 'codex', evidence_revision: 's1', verdict: 'approved' } as const
const approved = { ...approval, expected_plan: 'ok1', result_receipt: 'ok1', state: 'approved',
  target_epoch: 1, reason: 'independent_review', next: 'inspect' } satisfies Status['plan']
const reviews = {
  code: { review_id: 'm1', state: 'changes_requested', usable: false, reason: 'unresolved', next: 'reply',
    launch_receipt: 'l1', terminal_receipt: 't1', plan_id: 'p1', reviewer: 'codex', verdict: 'changes_requested',
    findings: [{ origin_id: 'm1', finding_id: 'f1' }], blockers: [{ code: 'unresolved', source: 'm1/f1', until: 'reply' }] },
  consistency: { review_id: null, state: 'pending', usable: false, reason: 'code_required', next: 'review_start',
    findings: [], blockers: [] },
} satisfies Status['reviews']
const report = { ...common, expected_report: null, expected_plan: 'p1', basis_receipt: 't1',
  code_review_id: 'r1', consistency_review_id: 'c1', report_ref: 'd1' }
const now = '2026-12-24T01:00:00Z'
const receipt: Receipt = {
  receipt_id: 'r1', command_id: 'c1', operation: 'sync', duplicate: false, outcome: 'accepted',
  event_seq: 1, target_epoch: 1, actor: 'tester', recorded_at: now,
}
const sha = 'a'.repeat(40)
const status: Status = {
  repo_id, pr, target_epoch: 1, head: { repo_id, ref: 'feature', sha }, base: { repo_id, ref: 'main', sha },
  merge_base: sha, checked_at: now, generation: 1, owner: 'tester',
  basis_receipt: 'r1', basis_revision: 's1', observed_revision: 's1', accepted_seq: 1,
  report: { report_id: null, state: 'none', reason: 'not_registered', next: 'register', usable: false, blockers: [] },
  requests: [], closures: [], answers: [], declines: [], blockers: [], allowed: ['inspect'], blocked: ['merge'],
}

test('C: OpenAPI, parsed input and JSON responses agree on every route', async t => {
  const calls: Input[] = []
  const app = await makeApi(async input => {
    calls.push(input)
    if (input.op === 'status') return { status: 200, data: { ...status, plan: approved, reviews } }
    if (input.op === 'receipt') return { status: 200, data: receipt }
    return { status: 201, data: { ...receipt, operation: input.op } }
  })
  t.after(() => app.close())
  const doc = app.swagger()
  const prefix = '/v1/repos/{repo_id}/pulls/{pr}/'
  assert.ok('openapi' in doc && doc.openapi === '3.0.3' && doc.paths)
  assert.equal(Object.keys(doc.paths).length, 16)
  const json = (schema: object) => ({ content: { 'application/json': { schema } } })
  const history = doc.paths['/v1/repos/{repo_id}/history']?.get
  assert.partialDeepStrictEqual(history, {
    parameters: [{ name: 'issue', in: 'query' }, { name: 'pr', in: 'query' }, { name: 'q', in: 'query' }],
    responses: { 200: json({ additionalProperties: false, required: ['items', 'total', 'next', 'as_of'],
      properties: { items: { items: { additionalProperties: false } } } }) },
  })
  const file = doc.paths['/v1/repos/{repo_id}/files/{file_id}']?.get
  assert.partialDeepStrictEqual(file, {
    parameters: ['issue', 'run_id', 'receipt_id'].map(name => ({ name, in: 'query', required: true })),
    responses: {
      200: {
        content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
        headers: { 'content-length': {}, 'x-dev-loop-format': {}, 'x-dev-loop-sha256': {} },
      },
      404: json({ additionalProperties: false, required: ['error'] }),
    },
  })
  for (const [op, path, payload] of [
    ['sync', 'targets/sync', { ...common, ...initial }],
    ['sync', 'targets/sync', common], ['sync', 'targets/sync', { ...common, basis_receipt: 'r1', change_ref: 'x1' }],
    ['request', 'requests', request],
    ['request', 'requests', { ...request, kind: 'operation' }],
    ['request', 'requests', { ...request, kind: 'decision', ...correction }],
    ['request', 'requests', withdraw],
    ['start', 'measurements/start', start], ['result', 'measurements/m1/result', { ...common, result: 'pass' }],
    ['answer', 'answers', answer], ['answer', 'answers', complete],
    ['answer', 'answers', { ...acknowledge, corrects_receipt: 'r1' }],
    ['answer', 'answers', { ...decline, proposal_ref: 'p1' }], ['answer', 'answers', decline], ['answer', 'answers', { ...decline, kind: 'operation' }],
    ['answer', 'answers', { ...decline, kind: 'decision', corrects_receipt: 'r1' }],
    ...plans.map(body => ['plan', 'plans', body] as const),
    ['plan', 'plans', { ...register, expected_plan: 'ok1', previous_plan_id: 'p1', plan_ref: 'v2' }],
    ['report', 'reports', report], ['report', 'reports', { ...report, expected_report: 'd0' }],
    ['review_start', 'reviews/start', code], ['review_start', 'reviews/start', consistency],
    ['review_launch', 'reviews/m1/launch', launch], ['review_result', 'reviews/m1/result', reviewResult],
    ['review_interrupt', 'reviews/m1/interrupt', cancel], ['review_interrupt', 'reviews/m1/interrupt', ended],
  ] as const) {
    const route = doc.paths[prefix + path.replace('/m1/', '/{id}/')]?.post
    const optional = op === 'answer' ? ['measurement_receipt', 'corrects_receipt'] : []
    const shape = {
      type: 'object', additionalProperties: false, required: Object.keys(payload).filter(k => !optional.includes(k)),
      properties: {
        generation: payload.generation === 0 ? { enum: [0] } : { type: 'integer', minimum: 1 },
        command_id: { type: 'string' },
        ...(op === 'answer' && { answer: { enum: [payload.answer] }, corrects_receipt: { type: 'string' } }),
        ...(op === 'plan' && { action: { enum: [payload.action] },
          expected_plan: payload.expected_plan === null ? { nullable: true, enum: [null] } : { type: 'string' } }),
        ...(op === 'review_start' && { kind: { enum: [payload.kind] }, expected_review: { type: 'string', nullable: true } }),
        ...(op === 'review_interrupt' && { mode: { enum: [payload.mode] } }),
      },
    }
    assert.partialDeepStrictEqual(route, {
      requestBody: { required: true, ...json(['start', 'result', 'review_launch', 'review_result', 'report'].includes(op)
        ? shape : { anyOf: [shape] }) },
      responses: {
        201: json({ required: Object.keys(receipt), properties: { event_seq: { type: 'integer' } } }),
        400: json({ required: ['error'], properties: { error: { type: 'string' } } }),
      },
    })
    const res = await app.inject({ method: 'POST', url: base + path, headers, payload })
    assert.equal(res.statusCode, 201)
    assert.deepEqual(res.json(), { ...receipt, operation: op })
    assert.deepEqual(calls.pop(), {
      repo_id, pr, token, op, body: payload, ...(path.includes('/m1/') ? { id: 'm1' } : {}),
    })
  }
  for (const [op, path, args] of [
    ['receipt', 'receipts/r1', { id: 'r1' }], ['receipt', 'receipts?command_id=c1', { command: 'c1' }],
    ['status', 'status', {}],
  ] as const) {
    const schema = doc.paths[prefix + path.split('?')[0].replace('/r1', '/{id}')]?.get
    const expected = op === 'status' ? status : receipt
    assert.partialDeepStrictEqual(schema, { responses: { 200: json({ required: Object.keys(expected) }) } })
    const res = await app.inject({ url: base + path, headers })
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.json(), op === 'status' ? { ...status, plan: approved, reviews } : expected)
    assert.deepEqual(calls.pop(), { repo_id, pr, token, op, ...args })
  }
  assert.equal(calls.length, 0)
})

test('C: invalid types, unknown keys, ambiguous selectors and missing tokens never dispatch', async t => {
  let calls = 0
  const app = await makeApi(async () => { calls++; throw new Error() })
  t.after(() => app.close())
  for (const payload of [
    ...['1', false, undefined, -1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1].map(generation => ({ ...request, generation })),
    { ...request, role: 'owner' }, { ...request, items: [{ ...one, actor: 'owner' }] },
    ...['definition', 'version', 'conditions'].flatMap(key => [' ', '\u3000'].map(blank =>
      ({ ...request, items: [{ ...one, [key]: blank }] }))),
    { ...request, items: [{ ...one, required: 'true' }] }, { ...request, command_id: '../other' },
    { ...request, target_epoch: 2147483648 }, { ...request, items: [{ ...one, issue: 2147483648 }] },
    { ...request, kind: 'review' }, { ...request, corrects_receipt: 'r1' },
    { ...request, ...correction, decision_ref: undefined }, { ...request, ...correction, expected_seq: 0 },
    { ...withdraw, expected_seq: '1' }, { ...withdraw, corrects_receipt: undefined }, { ...withdraw, ...request },
  ]) {
    const res = await app.inject({ method: 'POST', url: base + 'requests', headers, payload })
    assert.equal(res.statusCode, 400)
    assert.deepEqual(res.json(), { error: 'invalid_input' })
  }
  for (const payload of [{ change_ref: 'c1' }, { basis_receipt: 'r1' }, { generation: 0 },
    { ...initial, basis_receipt: 'r1', change_ref: 'c1' },
    { basis_receipt: 'r1', change_ref: 'c1', observations: [] }]) {
    const res = await app.inject({ method: 'POST', url: base + 'targets/sync', headers, payload: { ...common, ...payload } })
    assert.equal(res.statusCode, 400)
  }
  for (const payload of [
    ...plans.map(body => ({ ...body, verdict: 'approved' })),
    { ...register, expected_plan: undefined }, { ...register, previous_plan_id: 'p1' },
    { ...register, basis_receipt: null }, { ...register, plan_ref: ' ' }, { ...register, target_epoch: 0 },
    { ...review, expected_plan: null }, { ...review, assignment_ref: false }, { ...review, reviewer: 'self' },
    { ...result, review_request_id: undefined }, { ...result, result_ref: 'https://example.org' },
    { ...apply, approval_receipt: undefined }, { ...apply, evidence_revision: 's2' }, { ...apply, action: 'approve' },
  ]) {
    const res = await app.inject({ method: 'POST', url: base + 'plans', headers, payload })
    assert.equal(res.statusCode, 400)
    assert.deepEqual(res.json(), { error: 'invalid_input' })
  }
  for (const [path, payloads] of [
    ['start', [
      { ...code, kind: 'plan' }, { ...code, expected_plan: null }, { ...code, expected_review: undefined },
      { ...code, expected_review: ' ' }, { ...code, basis_receipt: '' }, { ...code, assignment_ref: 'https://example.org' },
      { ...code, code_review_id: 'r1' }, { ...consistency, code_review_id: undefined }, { ...consistency, reviewer: 'self' },
    ]],
    ['m1/launch', [{ ...launch, launch_ref: ' ' }, { ...launch, attempt_id: undefined }, { ...launch, execution_id: 'e1' }]],
    ['%20/launch', [launch]],
    ['m1/result', [{ ...reviewResult, result_ref: null }, { ...reviewResult, verdict: 'approved' }, { ...reviewResult, attempt_id: 1 }]],
    ['m1/interrupt', [
      { ...cancel, mode: 'stop' }, { ...cancel, attempt_id: 'try1' }, { ...cancel, termination_ref: 'end1' },
      { ...ended, attempt_id: undefined }, { ...ended, termination_ref: undefined }, { ...ended, target_epoch: 0 },
    ]],
  ] as const) {
    for (const payload of payloads) {
      const res = await app.inject({ method: 'POST', url: base + 'reviews/' + path, headers, payload })
      assert.equal(res.statusCode, 400, path)
      assert.deepEqual(res.json(), { error: 'invalid_input' })
    }
  }
  for (const payload of [
    { ...decline, kind: 'operation', proposal_ref: 'p1' }, { ...answer, proposal_ref: 'p1' },
    { ...answer, kind: 'operation' }, { ...complete, kind: 'decision' }, { ...acknowledge, kind: 'test' },
    { ...decline, reason_code: undefined }, { ...decline, reason_code: 'free_text' },
    { ...decline, decision_ref: undefined }, { ...decline, corrects_receipt: '' },
    { ...answer, reason_code: 'user_declined' }, { ...answer, actor: 'owner' },
    ...[decline, complete, acknowledge].map(value => ({ ...value, measurement_receipt: 'm1' })),
  ]) {
    const res = await app.inject({ method: 'POST', url: base + 'answers', headers, payload })
    assert.equal(res.statusCode, 400)
    assert.deepEqual(res.json(), { error: 'invalid_input' })
  }
  for (const url of [
    base + 'receipts', base + 'receipts?command_id=c1&command_id=c2', base + 'receipts/r1?command_id=c1',
    base + 'status?token=other', '/v1/repos/012/pulls/42/status', '/v1/repos/1/pulls/2147483648/status',
    base + 'receipts/%zz', base + 'receipts/' + 'x'.repeat(129),
  ]) {
    const res = await app.inject({ url, headers })
    assert.equal(res.statusCode, 400, url)
    assert.deepEqual(res.json(), { error: 'invalid_input' })
  }
  assert.equal((await app.inject({ url: base + 'status' })).statusCode, 401)
  assert.equal(calls, 0)
})

test('C: omitted measurement reaches the service and its refusal retains the receipt', async t => {
  const rejected: Receipt = { ...receipt, operation: 'answer', outcome: 'rejected', error: 'missing_source' }
  const app = await makeApi(async input => {
    assert.ok(input.body && !('measurement_receipt' in input.body))
    return { status: 422, data: rejected }
  })
  t.after(() => app.close())
  const { measurement_receipt, ...payload } = answer
  const res = await app.inject({ method: 'POST', url: base + 'answers', headers, payload })
  assert.equal(res.statusCode, 422)
  assert.deepEqual(res.json(), rejected)
})

test('C: reject private fields and type coercion before serialization, suppress exception details', async t => {
  const privateUrl = 'postgres://app:synthetic-secret@127.0.0.1/example'
  const values = [
    { ...status, head: { ...status.head, privateUrl } },
    { ...status, plan: { ...approved, result_ref: privateUrl } },
    { ...status, reviews: { ...reviews, code: { ...reviews.code, launch_ref: privateUrl } } },
    Object.assign({ ...status }, { generation: '1' }),
  ]
  const app = await makeApi(async () => {
    const data = values.shift()
    if (!data) throw new Error(privateUrl)
    return { status: 200, data }
  })
  t.after(() => app.close())
  for (let i = values.length; i >= 0; i--) {
    const res = await app.inject({ url: base + 'status', headers })
    assert.equal(res.statusCode, 503)
    assert.deepEqual(res.json(), { error: 'unavailable' })
  }
})

async function invoke(url: string, argv: string[], body?: object) {
  const file = fileURLToPath(new URL('../src/cli/index.js', import.meta.url))
  const child = spawn(process.execPath, [file, '--repo', repo_id, ...argv], {
    env: { DL_URL: url, DL_TOKEN: token }, windowsHide: true, timeout: 15_000,
  })
  const done = Promise.all([once(child, 'close'), buffer(child.stdout), text(child.stderr)])
  child.stdin.end(JSON.stringify(body))
  const [[code], out, err] = await done
  return { code, out, err }
}

async function cli(url: string, argv: string[], body: object, op = 'sync') {
  const result = await invoke(url, ['--pr', '42', '--op', op, ...argv], body)
  return { ...result, out: result.out.toString() }
}

const historyUrl = '/v1/repos/' + repo_id + '/history'
const run_id = '12222222-2222-4222-8222-222222222222'
const receipt_id = '22222222-2222-4222-8222-222222222222'
const file_id = '32222222-2222-4222-8222-222222222222'
const fileUrl = '/v1/repos/' + repo_id + '/files/' + file_id + '?issue=7&run_id=' + run_id + '&receipt_id=' + receipt_id
const fileArgs = ['--op', 'file', '--issue', '7', '--run-id', run_id, '--receipt', receipt_id, '--file', file_id]
const row = { kind: 'answer', pr, issue: 7, receipt_id, event_seq: 1, actor: 'dev', recorded_at: now,
  state: 'declined', summary: '辞退 %_ 二重投稿', answer: 'decline' } as const
const page: BrowsePage = { items: [row], total: 1, next: null, as_of: now }
const bytes = Buffer.from([0, 255, 13, 10, 128])
const sha256 = createHash('sha256').update(bytes).digest('hex')
const download: Download = { bytes, sha256, format: 'binary' }
const noUpdates = async () => assert.fail('unexpected PR operation')

test('H3/H5: repository queries preserve literal search, microseconds and binary attachments', async t => {
  const calls: BrowseInput[] = []
  const app = await makeApi(noUpdates, async ({ signal, ...input }) => {
    assert.equal(signal?.aborted, false)
    calls.push(input)
    return input.op === 'file' ? download : page
  })
  t.after(() => app.close())
  const q = '辞退 %_ 二重投稿'
  const from = '2024-02-29T23:59:59.000001Z', to = '2024-02-29T23:59:59.000002Z'
  const params = { actor: 'dev', kind: 'answer', state: 'declined', answer: 'decline', q, from, to }
  const url = historyUrl + '?issue=7&pr=42&limit=1&' + new URLSearchParams(params)
  const history = await app.inject({ url, headers })
  assert.equal(history.headers['cache-control'], 'no-store')
  assert.deepEqual(history.json(), page)
  assert.deepEqual(calls.pop(), { repo_id, token, op: 'history', query: { ...params, issue: 7, pr, limit: 1 } })
  const file = await app.inject({ url: fileUrl + '&pr=42', headers })
  assert.deepEqual(file.rawPayload, bytes)
  assert.partialDeepStrictEqual(file.headers, {
    'content-type': 'application/octet-stream', 'content-disposition': 'attachment', 'content-length': '5',
    'x-dev-loop-format': 'binary', 'x-dev-loop-sha256': sha256, 'cache-control': 'no-store',
  })
  assert.deepEqual(calls.pop(), { repo_id, token, op: 'file', file_id, query: { issue: 7, pr, run_id, receipt_id } })
  const address = await app.listen({ host: '127.0.0.1', port: 0 })
  const result = await invoke(address, ['--op', 'history', '--q', q, '--issue', '7', '--limit', '1'])
  assert.equal(result.code, 0, result.err)
  assert.equal(result.err, '')
  assert.deepEqual(JSON.parse(result.out.toString()), page)
  assert.deepEqual(calls.pop(), { repo_id, token, op: 'history', query: { issue: 7, q, limit: 1 } })
  assert.deepEqual(await invoke(address, fileArgs), { code: 0, out: bytes, err: '' })
  assert.deepEqual(calls.pop(), { repo_id, token, op: 'file', file_id, query: { issue: 7, run_id, receipt_id } })
})

test('H3/H6: ambiguous selectors, invalid bounds and cross-operation flags never dispatch', async t => {
  let calls = 0
  const app = await makeApi(noUpdates, async () => { calls++; return page })
  t.after(() => app.close())
  for (const url of [
    ...[
      'q=', 'q=+', 'q=%E3%80%80', 'q=%0A', 'q=%ZZ', 'q=' + 'x'.repeat(129), 'q=x&q=x', 'actor=',
      'issue=01', 'pr=0', 'issue=2147483648', 'limit=101', 'limit=1.0', 'limit=+1', 'limit=1&limit=2',
      'from=2026-02-29T10:00:00Z', 'to=2026-02-01', 'from=2026-02-01T00:00:00.0000001Z',
      'from=' + now + '&to=' + now, 'from=2026-12-24T01:00:00.000001Z&to=' + now,
      'kind=plan&state=declined', 'kind=request&answer=decline', 'kind=log', 'state=accepted',
      'run_id=' + run_id, 'run_kind=research', 'run_kind=research&run_id=x', 'run_kind=review&run_id=a',
      'run_kind=external&run_id=' + run_id, 'role=implementer', 'after=', 'after=' + 'x'.repeat(2049),
    ].map(query => historyUrl + '?' + query),
    fileUrl.replace(file_id, 'x'), fileUrl.replace(run_id, 'x'), fileUrl.replace(receipt_id, 'x'),
    fileUrl.replace('issue=7&', ''), fileUrl + '&issue=7', fileUrl + '&path=private', fileUrl + '&pr=-1',
  ]) {
    const response = await app.inject({ url, headers })
    assert.equal(response.statusCode, 400, url)
    assert.equal(response.headers['cache-control'], 'no-store')
    assert.deepEqual(response.json(), { error: 'invalid_input' })
  }
  assert.equal((await app.inject({ url: historyUrl })).statusCode, 401)
  const address = await app.listen({ host: '127.0.0.1', port: 0 })
  for (const argv of [
    ['--op', 'history', '--q', 'private', '--q', 'private'], ['--op', 'history', '--limit', '01'],
    ['--op', 'history', '--file', file_id], ['--op', 'status'], ['--op', 'status', '--pr', '42', '--issue', '7'],
    [...fileArgs, '--q', 'private'], [...fileArgs, '--path', 'private'], fileArgs.slice(0, -2),
  ]) {
    const result = await invoke(address, argv)
    assert.equal(result.code, 1)
    assert.deepEqual(JSON.parse(result.err), { error: 'invalid_input' })
    assert.equal(result.out.length, 0)
  }
  assert.equal(calls, 0)
})

test('H4/H5: suppress undeclared fields, unknown faults, stale or mismatched downloads', async t => {
  const results = [
    { ...page, allowed: ['merge'] }, { ...page, items: [{ ...row, details: 'private' }] },
    { ...page, items: [{ ...row, state: 'valid' }] }, { ...download, sha256: '0'.repeat(64) },
    { ...download, stillCurrent: () => false },
  ]
  let fault = new Fault(422, 'private')
  const app = await makeApi(noUpdates, async () => {
    const result = results.shift()
    if (!result) throw fault
    return result
  })
  t.after(() => app.close())
  for (const url of [historyUrl, historyUrl, historyUrl, fileUrl, fileUrl, fileUrl]) {
    const response = await app.inject({ url, headers })
    assert.equal(response.statusCode, 503)
    assert.deepEqual(response.json(), { error: 'unavailable' })
    assert.equal(response.headers['x-dev-loop-sha256'], undefined)
  }
  for (const [status, error] of [[401, 'unauthorized'], [403, 'forbidden'], [409, 'stale_owner'],
    [409, 'file_expired'], [422, 'evidence_limit'], [422, 'evidence_unavailable'], [404, 'not_found']] as const) {
    fault = new Fault(status, error)
    const response = await app.inject({ url: fileUrl, headers })
    assert.equal(response.statusCode, status)
    assert.deepEqual(response.json(), { error })
    assert.equal(response.headers['cache-control'], 'no-store')
  }
  const address = await app.listen({ host: '127.0.0.1', port: 0 })
  assert.deepEqual(await invoke(address, fileArgs), { code: 1, out: Buffer.alloc(0), err: '{"error":"not_found"}\n' })
})

test('H5: no CLI output from an interrupted, oversized, unverified or mislabeled response', async t => {
  let mode = ''
  const server = createServer((_req, res) => {
    if (mode === 'private') {
      res.setHeader('content-type', 'application/json')
      return res.end(JSON.stringify({ ...page, details: 'private' }))
    }
    res.writeHead(200, {
      'content-type': 'application/octet-stream', 'content-disposition': 'attachment',
      'content-length': mode === 'oversized' ? 67_108_865 : bytes.length,
      'x-dev-loop-format': mode === 'format' ? 'gzip' : 'binary',
      'x-dev-loop-sha256': mode === 'digest' ? '0'.repeat(64) : sha256,
    })
    if (mode === 'partial') {
      res.write(bytes.subarray(0, 2), () => res.destroy())
    } else res.end(bytes)
  })
  t.after(() => { server.close() })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  for (mode of ['partial', 'oversized', 'format', 'digest', 'private']) {
    const args = mode === 'private' ? ['--op', 'history', '--q', 'private'] : fileArgs
    const result = await invoke('http://127.0.0.1:' + address.port, args)
    assert.deepEqual(result, { code: 1, out: Buffer.alloc(0), err: '{"error":"unavailable"}\n' }, mode)
  }
})

test('C: CLI sends every plan action to the same PR route without an ID argument', async t => {
  const calls: Input[] = []
  const app = await makeApi(async input => {
    calls.push(input)
    const { action } = input.body as Plan
    return { status: 201, data: { ...receipt, operation: 'plan', action, ...(action === 'result' && approval) } }
  })
  t.after(() => app.close())
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  for (const body of plans) {
    const { code, out, err } = await cli(url, [], body, 'plan')
    assert.equal(code, 0, err)
    assert.deepEqual(calls.splice(0), [{ repo_id, pr, token, op: 'plan', body }])
    assert.deepEqual(JSON.parse(out), { ...receipt, operation: 'plan', action: body.action, ...(body === result && approval) })
  }
})

test('C: CLI requires the review ID only on routes scoped to a previous start', async t => {
  const calls: Input[] = []
  const app = await makeApi(async input => {
    calls.push(input)
    return { status: 201, data: { ...receipt, operation: input.op, review_id: 'm1' } }
  })
  t.after(() => app.close())
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  const id = ['--id', 'm1']
  for (const [op, body] of [
    ['review_start', code], ['review_launch', launch], ['review_result', reviewResult], ['review_interrupt', ended],
    ['report', report],
  ] as const) {
    const start = op === 'review_start' || op === 'report'
    const bad = await cli(url, start ? id : [], body, op)
    assert.equal(bad.code, 1)
    assert.deepEqual(JSON.parse(bad.err), { error: 'invalid_input' })
    assert.equal(calls.length, 0)
    if (op === 'review_launch') continue
    const ok = await cli(url, start ? [] : id, body, op)
    assert.equal(ok.code, 0, ok.err)
    assert.deepEqual(calls.splice(0), [{ repo_id, pr, token, op, body, ...(!start && { id: 'm1' }) }])
  }
})

test('C/R: simulate launch only for the matching direct POST 201, never a replay or lookup', async t => {
  const grant: Receipt = { ...receipt, repo_id, pr, operation: 'review_launch', review_id: 'm1',
    attempt_id: launch.attempt_id, launch_ref: launch.launch_ref, execution_id: 'exec1' }
  const calls: Input[] = []
  let reply = { status: 201, data: grant }
  let lost: Socket | undefined
  const app = await makeApi(async input => {
    calls.push(input)
    if (input.op === 'receipt') return { status: 200, data: grant }
    lost?.destroy()
    return reply
  })
  t.after(() => app.close())
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  async function submit(status: number, change: Partial<Receipt>, expected: 'simulated' | 'observed', lookup = false) {
    reply = { status, data: { ...grant, ...change } }
    const result = await cli(url, ['--id', 'm1'], launch, 'review_launch')
    assert.equal(result.code, lookup || status === 409 ? 1 : 0, result.err)
    assert.deepEqual(calls.splice(0), [
      { repo_id, pr, token, op: 'review_launch', id: 'm1', body: launch },
      ...(lookup ? [{ repo_id, pr, token, op: 'receipt', command: 'c1' }] : []),
    ])
    assert.deepEqual(result.err.trim().split('\n').map(line => JSON.parse(line)), [
      { command_id: 'c1' }, ...(lookup ? [{ lookup: 'c1' }] : []), { review_launch: expected },
    ])
    assert.deepEqual(JSON.parse(result.out), lookup ? grant : reply.data)
  }
  await submit(201, {}, 'simulated')
  await submit(200, { duplicate: true }, 'observed')
  await submit(200, {}, 'observed')
  await submit(409, { outcome: 'rejected', error: 'conflict' }, 'observed')
  for (const mismatch of [
    { operation: 'review_start' }, { repo_id: '1' }, { pr: 43 }, { review_id: 'm2' }, { command_id: 'c2' },
    { attempt_id: 'try2' }, { launch_ref: 'launch2' }, { execution_id: undefined }, { target_epoch: 2 },
    { duplicate: true }, { outcome: 'rejected' },
  ] as const) await submit(201, mismatch, 'observed', true)
  app.server.prependOnceListener('request', req => { lost = req.socket })
  await submit(201, {}, 'observed', true)
})

test('C/R: reject duplicate options, then recover a lost HTTP response by command without resending', async t => {
  let socket: Socket
  const calls: Input[] = []
  const app = await makeApi(async input => {
    calls.push(input)
    if (input.op === 'sync') {
      const data = { ...receipt, command_id: input.body!.command_id }
      socket.destroy()
      return { status: 201, data }
    }
    const original = calls[0].body!.command_id
    assert.equal(input.command, original)
    return { status: 200, data: { ...receipt, command_id: original } }
  })
  t.after(() => app.close())
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  const bad = await cli(url, ['--repo', repo_id], common)
  assert.equal(bad.code, 1)
  assert.equal(calls.length, 0)
  for (const supplied of [false, true]) {
    calls.length = 0
    app.server.prependOnceListener('request', req => { socket = req.socket })
    const { code, out, err } = await cli(url, [], supplied ? common : initial)
    assert.equal(code, supplied ? 1 : 0)
    assert.deepEqual(calls.map(c => c.op), ['sync', 'receipt'])
    const command_id = calls[0].body!.command_id
    if (supplied) assert.equal(command_id, 'c1')
    else assert.match(command_id, /^[a-f0-9-]{36}$/)
    assert.deepEqual(err.trim().split('\n').map(line => JSON.parse(line)), [{ command_id }, { lookup: command_id }])
    assert.deepEqual(JSON.parse(out), { ...receipt, command_id })
  }
})
