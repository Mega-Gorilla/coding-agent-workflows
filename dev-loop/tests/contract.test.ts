import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import type { Socket } from 'node:net'
import { text } from 'node:stream/consumers'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { makeApi } from '../src/api/index.js'
import type { Answer, Input, Receipt, RequestBody, Status } from '../src/contracts/index.js'
import { current, item, one, repo as repo_id, request as fixtureRequest, token } from './fixtures.js'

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
const now = '2026-12-24T01:00:00Z'
const receipt: Receipt = {
  receipt_id: 'r1', command_id: 'c1', operation: 'sync', duplicate: false, outcome: 'accepted',
  event_seq: 1, target_epoch: 1, actor: 'tester', recorded_at: now,
}
const sha = 'a'.repeat(40)
const status: Status = {
  repo_id, pr, target_epoch: 1, head: { repo_id, ref: 'feature', sha }, base: { repo_id, ref: 'main', sha },
  merge_base: sha, checked_at: now, generation: 1, owner: 'tester',
  basis_receipt: 'r1', basis_revision: 's1', accepted_seq: 1,
  requests: [], closures: [], answers: [], declines: [], blockers: [], allowed: ['inspect'], blocked: ['merge'],
}

test('C: OpenAPI, parsed input and JSON responses agree on every route', async t => {
  const calls: Input[] = []
  const app = await makeApi(async input => {
    calls.push(input)
    if (input.op === 'status') return { status: 200, data: status }
    if (input.op === 'receipt') return { status: 200, data: receipt }
    return { status: 201, data: { ...receipt, operation: input.op } }
  })
  t.after(() => app.close())
  const doc = app.swagger()
  const prefix = '/v1/repos/{repo_id}/pulls/{pr}/'
  assert.ok('openapi' in doc && doc.openapi === '3.0.3' && doc.paths)
  assert.equal(Object.keys(doc.paths).length, 8)
  const json = (schema: object) => ({ content: { 'application/json': { schema } } })
  for (const [op, path, payload] of [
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
  ] as const) {
    const route = doc.paths[prefix + path.replace('/m1/', '/{id}/')]?.post
    const optional = op === 'answer' ? ['measurement_receipt', 'corrects_receipt'] : []
    const shape = {
      type: 'object', additionalProperties: false, required: Object.keys(payload).filter(k => !optional.includes(k)),
      properties: {
        generation: { type: 'integer', minimum: 1 }, command_id: { type: 'string' },
        ...(op === 'answer' && { answer: { enum: [payload.answer] }, corrects_receipt: { type: 'string' } }),
      },
    }
    assert.partialDeepStrictEqual(route, {
      requestBody: { required: true, ...json(op === 'sync' || op === 'request' || op === 'answer' ? { anyOf: [shape] } : shape) },
      responses: {
        201: json({ required: Object.keys(receipt), properties: { event_seq: { type: 'integer' } } }),
        400: json({ required: ['error'], properties: { error: { type: 'string' } } }),
      },
    })
    const res = await app.inject({ method: 'POST', url: base + path, headers, payload })
    assert.equal(res.statusCode, 201)
    assert.deepEqual(res.json(), { ...receipt, operation: op })
    assert.deepEqual(calls.pop(), {
      repo_id, pr, token, op, body: payload, ...(op === 'result' ? { id: 'm1' } : {}),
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
    assert.deepEqual(res.json(), expected)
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
  for (const payload of [{ change_ref: 'c1' }, { basis_receipt: 'r1' },
    { basis_receipt: 'r1', change_ref: 'c1', observations: [] }]) {
    const res = await app.inject({ method: 'POST', url: base + 'targets/sync', headers, payload: { ...common, ...payload } })
    assert.equal(res.statusCode, 400)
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
    Object.assign({ ...status }, { generation: '1' }),
  ]
  const app = await makeApi(async () => {
    const data = values.shift()
    if (!data) throw new Error(privateUrl)
    return { status: 200, data }
  })
  t.after(() => app.close())
  for (let i = 0; i < 3; i++) {
    const res = await app.inject({ url: base + 'status', headers })
    assert.equal(res.statusCode, 503)
    assert.deepEqual(res.json(), { error: 'unavailable' })
  }
})

async function cli(url: string, argv: string[], body: object) {
  const file = fileURLToPath(new URL('../src/cli/index.js', import.meta.url))
  const child = spawn(process.execPath, [file, '--repo', repo_id, '--pr', '42', '--op', 'sync', ...argv], {
    env: { DL_URL: url, DL_TOKEN: token }, windowsHide: true, timeout: 15_000,
  })
  const done = Promise.all([once(child, 'close'), text(child.stdout), text(child.stderr)])
  child.stdin.end(JSON.stringify(body))
  const [[code], out, err] = await done
  return { code, out, err }
}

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
    const { code, out, err } = await cli(url, [], supplied ? common : { ...current, target_epoch: 0 })
    assert.equal(code, supplied ? 1 : 0)
    assert.deepEqual(calls.map(c => c.op), ['sync', 'receipt'])
    const command_id = calls[0].body!.command_id
    if (supplied) assert.equal(command_id, 'c1')
    else assert.match(command_id, /^[a-f0-9-]{36}$/)
    assert.deepEqual(err.trim().split('\n').map(line => JSON.parse(line)), [{ command_id }, { lookup: command_id }])
    assert.deepEqual(JSON.parse(out), { ...receipt, command_id })
  }
})
