import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { codexReview, PreviewWireError, type ReviewOptions } from '../src/adapters/codex-review.js'
import { afterClose, includedOnly } from '../src/adapters/preview-model.js'
import { PreviewResult, previewFiles, previewLimits, validPreviewResult } from '../src/contracts/preview.js'
import { PlanDraft, PlanReview, type PlanContext } from '../src/contracts/preview-plan.js'
import { sampleDraft, sampleReview } from './preview-output.js'

const runId = '00000000-0000-0000-0000-000000000001', inputDigest = 'a'.repeat(64)
const target = { runId, inputDigest, files: [{ path: 'one.ts', maxLine: 4 }, { path: 'two.ts', maxLine: 2 }] }
const result: PreviewResult = {
  runId, inputDigest, files: [
    { path: 'two.ts', status: 'unchecked', reason: '前提が不明' },
    { path: 'one.ts', status: 'checked', reason: '' },
  ],
  findings: [{ path: 'one.ts', line: 4, observation: '未定義の値を参照', impact: '結果が不定' }],
  unchecked: ['実行時の挙動'],
}
const prompt = runId + '\n' + inputDigest + '\nsynthetic input'
const cwd = 'C:\\empty', codexHome = 'C:\\private', model = 'example', effort = 'low'
const cliVersion = '0.180.0', modelProvider = 'openai', threadId = 'thread-1', turnId = 'turn-1'
const initialized = { id: 1, result: { userAgent: 'app', platformFamily: 'windows', platformOs: 'windows', codexHome } }
const thread = { id: threadId, cwd, modelProvider, cliVersion, status: { type: 'idle' }, ephemeral: true, turns: [] }
const settings = { model, modelProvider, reasoningEffort: effort, cwd, thread,
  sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never' }
const turn = { id: turnId, status: 'inProgress', items: [] }
const ack = { id: 3, result: { turn } }
const done = { method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } }
const agent = { type: 'agentMessage', id: 'item-1', text: JSON.stringify(result), phase: 'final_answer' }
const item = (changes: object = {}) => ({ method: 'item/completed', params: { threadId, turnId, item: { ...agent, ...changes } } })
const final = item()
const delta = { method: 'item/agentMessage/delta', params: { threadId, turnId, delta: 'discard' } }
const login = { method: 'account/updated', params: { authMode: 'chatgpt', planType: 'pro', reason: 'workspaceRoutingReady' } }
const updated = { method: 'thread/settings/updated', params: { threadId, threadSettings: {
  cwd, modelProvider, model, effort, approvalPolicy: 'never', sandboxPolicy: settings.sandbox,
} } }
const line = (value: object) => JSON.stringify(value) + '\n'

export function mockReviewServer(options: Pick<ReviewOptions,
    'cwd' | 'codexHome' | 'cliVersion' | 'model' | 'modelProvider' | 'effort'> & { threadId?: string },
    reply: (prompt: string, schema: unknown) => PreviewResult | PlanDraft | PlanReview) {
  const stdin = new PassThrough(), stdout = new PassThrough()
  const { cwd, codexHome, cliVersion, model, modelProvider, effort } = options
  const assigned = options.threadId ?? threadId
  stdin.on('data', chunk => {
    const { id, method, params } = JSON.parse(chunk.toString())
    if (method === 'initialize') stdout.write(line({ id, result: { ...initialized.result, codexHome } }))
    else if (method === 'thread/start') stdout.write(line({ id, result: {
      ...settings, cwd, model, modelProvider, reasoningEffort: effort, thread: { ...thread, id: assigned, cwd, modelProvider, cliVersion },
    } }))
    else if (method === 'turn/start') {
      const text = JSON.stringify(reply(params.input[0].text, params.outputSchema))
      const messages = [item({ text }), done].map(m => ({ ...m, params: { ...m.params, threadId: assigned } }))
      stdout.write([...messages, { ...ack, id }].map(line).join(''))
    }
  })
  stdin.on('finish', () => stdout.end())
  return { stdin, stdout }
}

// Each test drives both pipes in memory. No process or model is started.
function open(changes: Partial<ReviewOptions> = {}) {
  const stdin = new PassThrough(), stdout = new PassThrough(), cancel = new AbortController()
  const writes: { method?: string, id?: number, params?: object, error?: object }[] = []
  stdin.on('data', data => writes.push(JSON.parse(data.toString())))
  let checks = 0
  const review = codexReview({ stdin, stdout }, {
    ...target, prompt, cwd, codexHome, cliVersion, model, modelProvider, effort, signal: cancel.signal,
    async beforeTurn() { checks++ }, ...changes,
  })
  function send(...messages: object[]) {
    stdout.write(messages.map(line).join(''))
  }
  async function start() {
    send(initialized, { method: 'thread/started', params: { thread } }, { id: 2, result: settings })
    await Promise.resolve()
    assert.equal(writes.filter(w => w.method === 'turn/start').length, 1)
    assert.equal(checks, 1)
  }
  async function fails(sent: boolean) {
    if (!stdout.writableEnded) stdout.end()
    await assert.rejects(review, (e: unknown) => e instanceof PreviewWireError && e.sent === sent &&
      !e.message.includes('private'))
    assert.equal(writes.filter(w => w.method === 'turn/start').length, Number(sent))
  }
  return { stdout, stdin, cancel, review, writes, send, start, fails }
}

test('P4: one read-only turn, only the final item and its matching terminal event count', async () => {
  for (const order of [[ack, final, done], [final, ack, done], [final, done, ack]]) {
    const io = open()
    await io.start()
    assert.deepEqual(io.writes.map(w => w.method), ['initialize', 'initialized', 'thread/start', 'turn/start'])
    assert.deepEqual(io.writes[2].params, { model, modelProvider, cwd, ephemeral: true, approvalPolicy: 'never',
      sandbox: 'read-only', config: { model_reasoning_effort: effort, web_search: 'disabled' } })
    assert.deepEqual(io.writes[3].params, { threadId, model, effort, input: [{ type: 'text', text: prompt }],
      outputSchema: JSON.parse(JSON.stringify(PreviewResult)) })
    io.send(updated, { method: 'thread/status/changed', params: { threadId, status: { type: 'active', activeFlags: [] } } },
      { method: 'turn/started', params: { threadId, turn } }, item({ phase: 'commentary', text: 'discard' }),
      delta, item({ phase: 'partial_answer', text: 'discard' }),
      { method: 'turn/plan/updated', params: { threadId, turnId, plan: [] } }, item({ type: 'plan', text: 'discard' }),
      { ...delta, method: 'item/reasoning/summaryTextDelta' }, { ...delta, method: 'item/reasoning/textDelta' },
      { method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: { total: { totalTokens: 321 } } } })
    const bytes = Buffer.from(order.map(line).join(''))
    const split = bytes.indexOf('前') + 1
    io.stdout.write(bytes.subarray(0, split))
    io.stdout.write(bytes.subarray(split))
    assert.equal(io.stdin.writableEnded, true)
    io.stdout.end()
    assert.deepEqual(await io.review, { threadId, turnId, result, totalTokens: 321 })
  }
  const io = open()
  await io.start()
  io.send(ack, final, done)
  io.stdout.end()
  assert.equal((await io.review).totalTokens, null)
})

test('T4: choose the schema before sending, require an independent plan review and normal exit', async () => {
  const planRunId = '00000000-0000-4000-8000-000000000003', planDigest = 'c'.repeat(64)
  const files = previewFiles, author = { runId: planRunId, inputDigest, files }
  const draft: PlanContext = { kind: 'draft', planRunId: null, planDigest: null, priorThread: null, open: [] }
  const first = open({ ...author, prompt: prompt.replace(runId, planRunId), plan: draft })
  await first.start()
  assert.deepEqual((first.writes[3].params as { outputSchema: object }).outputSchema, JSON.parse(JSON.stringify(PlanDraft)))
  first.send(ack, item({ text: JSON.stringify(sampleDraft(author)) }), done)
  first.stdout.end()
  const previous = await first.review
  const plan: PlanContext = { kind: 'review', planRunId, planDigest, priorThread: previous.threadId, open: [] }
  const text = [prompt, planRunId, planDigest].join('\n')
  for (const change of [{}, { id: 'new', parentThreadId: threadId }, { id: 'new', turns: [turn] }]) {
    const refused = open({ prompt: text, files, plan })
    refused.send(initialized, { id: 2, result: { ...settings, thread: { ...thread, ...change } } })
    await refused.fails(false)
  }
  const unbound = open({ prompt, files, plan })
  await unbound.fails(false)
  const expected = sampleReview({ ...target, files }, planRunId, planDigest)
  const options = { ...target, files, cwd, model, codexHome, modelProvider, effort, cliVersion, plan,
    prompt: text, signal: new AbortController().signal, async beforeTurn() {} }
  const io = mockReviewServer({ ...options, threadId: 'independent' }, () => expected)
  const second = await codexReview(io, options)
  assert.notEqual(second.threadId, previous.threadId)
  assert.deepEqual(second.result, expected)
  const outcome = { state: 'completed', ...second } as const
  assert.deepEqual(afterClose(outcome, 0, false), outcome)
  assert.equal(afterClose(outcome, null, false).state, 'unknown')
  assert.equal(afterClose(outcome, 0, true).state, 'unknown')

  for (const returned of [result, sampleDraft({ ...target, files }), { ...expected, sources: [] }]) {
    const rejected = open({ files, plan: { ...plan, priorThread: 'different' }, prompt: text })
    await rejected.start()
    assert.deepEqual((rejected.writes[3].params as { outputSchema: object }).outputSchema, JSON.parse(JSON.stringify(PlanReview)))
    rejected.send(ack, item({ text: JSON.stringify(returned) }), done)
    await rejected.fails(true)
  }
})

const config = { config: {
  sandbox_mode: 'read-only', approval_policy: 'never', web_search: 'disabled',
  agents: { enabled: false }, mcp_servers: {}, plugins: {},
  features: { apps: false, browser_use: false, computer_use: false, plugins: false, memories: false, hooks: false,
    shell_tool: false, shell_snapshot: false, unified_exec: false, multi_agent_v2: false, image_generation: false, code_mode: false },
  model_providers: { dl: {
    name: 'OpenAI', base_url: null, auth: null, env_key: null, http_headers: null, env_http_headers: null,
    experimental_bearer_token: null, requires_openai_auth: true, supports_websockets: false,
    request_max_retries: 0, stream_max_retries: 0,
  } },
} }
const account = { account: { type: 'chatgpt', planType: 'pro' }, userId: 'user' }
const rateLimits = { limitId: 'codex', credits: { hasCredits: false, unlimited: false }, planType: 'pro' }
const usage = { ordinaryUsageAllowed: true, rateLimits }
const changed = { method: 'account/rateLimits/updated', params: { rateLimits: { credits: { hasCredits: true } } } }

async function prepared(...duringRead: object[]) {
  const io = open({ prepare: (request, id) => includedOnly(request, cwd, id) })
  io.send(initialized, login, { method: 'remoteControl/status/changed', params: { status: 'disabled' } })
  io.send({ id: 2, result: config })
  await Promise.resolve()
  io.send({ id: 3, result: account })
  await Promise.resolve()
  io.send(...duringRead, { id: 4, result: usage })
  await setImmediate()
  assert.deepEqual(io.writes.map(w => w.method),
    ['initialize', 'initialized', 'config/read', 'account/read', 'account/rateLimits/read', 'thread/start'])
  return io
}

test('P4: inspect the same connection before creating a thread, allow only read requests', async () => {
  const io = await prepared()
  io.send({ id: 5, result: settings })
  await Promise.resolve()
  io.send({ ...ack, id: 6 }, final, done)
  io.stdout.end()
  assert.deepEqual((await io.review).result, result)

  const blocked = open({ async prepare(request) { await request('turn/start', {}) } })
  blocked.send(initialized)
  await blocked.fails(false)
  assert.deepEqual(blocked.writes.map(w => w.method), ['initialize', 'initialized'])
  const remote = open()
  remote.send({ method: 'remoteControl/status/changed', params: { status: 'connected' } })
  await remote.fails(false)
  const fixture = mockReviewServer({ cwd, codexHome, model, modelProvider, effort, cliVersion }, text => {
    assert.equal(text, prompt)
    return result
  })
  const review = await codexReview(fixture, { ...target, cwd, codexHome, model, modelProvider, effort, cliVersion,
    prompt, signal: new AbortController().signal, async beforeTurn() {} })
  assert.deepEqual(review.result, result)
})

test('P2: refresh changed usage once for the current thread, stop on a conflict or a later change', async () => {
  const io = await prepared(changed)
  io.send({ id: 5, result: settings })
  assert.equal(io.writes.at(-1)?.method, 'account/read')
  io.send({ id: 6, result: account })
  await Promise.resolve()
  assert.deepEqual(io.writes.at(-1), { id: 7, method: 'account/rateLimits/read', params: { threadId } })
  io.send({ id: 7, result: usage })
  await setImmediate()
  assert.equal(io.writes.at(-1)?.method, 'turn/start')
  io.send(changed, { ...ack, id: 8 }, final, done)
  io.stdout.end()
  assert.deepEqual((await io.review).result, result)

  const credits = { ...rateLimits, credits: { hasCredits: true, unlimited: false } }
  for (const [response, ...events] of [
    [{ ...usage, ordinaryUsageAllowed: false }], [{ ...usage, ordinaryUsageAllowed: null }],
    [{ ...usage, rateLimits: credits }], [{ ...usage, rateLimits: { ...rateLimits, planType: 'plus' } }],
    [{ ...usage, rateLimitsByLimitId: { codex: credits } }], [usage, changed],
  ]) {
    const blocked = await prepared()
    blocked.send(changed, { id: 5, result: settings }, { id: 6, result: account })
    await Promise.resolve()
    blocked.send({ id: 7, result: response }, ...events)
    await assert.rejects(blocked.review, { sent: false })
    assert.equal(blocked.writes.at(-1)?.id, 7)
  }
  const late = await prepared()
  late.send({ id: 5, result: settings }, changed)
  await assert.rejects(late.review, { sent: false })
  assert.equal(late.writes.at(-1)?.id, 5)
})

test('P4: reject unexpected identities, operations, errors and replies before or after the terminal event', async () => {
  for (const sequence of [
    [{ ...ack, id: 7 }], [ack, ack], [{ id: 3, error: { message: 'private' } }],
    [{ ...final, params: { ...final.params, threadId: 'other' } }, ack, done],
    [{ ...final, params: { ...final.params, turnId: 'other' } }, ack, done],
    [ack, final, { ...done, params: { threadId, turn: { ...done.params.turn, id: 'other' } } }],
    [ack, final, { ...done, params: { threadId, turn: { ...turn, status: 'failed' } } }],
    [ack, final, { ...done, params: { threadId, turn: { ...done.params.turn, error: {} } } }],
    [ack, login, final, done], [ack, item({ questions: [{}] }), done],
    [ack, { ...updated, params: { threadId, threadSettings: { ...updated.params.threadSettings, model: 'other' } } }, final, done],
    [ack, item({ type: 'commandExecution' }), final, done], [ack, { method: 'model/rerouted', params: { threadId, turnId } }, final, done],
    [ack, item({ phase: undefined }), final, done], [ack, item({ phase: 'commentary' }), done],
    [ack, item({ phase: 'partial_answer' }), done], [ack, delta, done], [ack, done, final],
    [ack, item({ text: '{bad' }), done], [ack, item({ text: ' '.repeat(previewLimits.output) + agent.text }), done],
    [ack, final, final, done], [ack, final, done, final], [ack, final, done, done],
    [ack, final, { ...done, params: { threadId, turn: { ...done.params.turn, items: [agent, agent] } } }],
    [final, done], [ack, final],
  ]) {
    const io = open()
    await io.start()
    io.send(...sequence)
    await io.fails(true)
  }
  const io = open()
  await io.start()
  io.send({ id: 3, method: 'item/commandExecution/requestApproval', params: {} }, ack, final, done)
  await io.fails(true)
  assert.deepEqual(io.writes.at(-1), { id: 3, result: { decision: 'decline' } })
})

test('P4: an abnormal CLI exit preserves proof of a non-send only before turn/start', async () => {
  for (const sent of [false, true]) {
    const io = open()
    if (sent) await io.start()
    io.stdout.end()
    await assert.rejects(io.review, (e: unknown) => {
      assert.ok(e instanceof PreviewWireError)
      for (const exit of [1, null]) assert.deepEqual(afterClose(e, exit, false),
        sent ? { state: 'unknown', reason: 'interrupted' } : { state: 'stopped', reason: 'not_sent' })
      return true
    })
  }
})

test('P4: check server settings and reauthorize just before sending, never retry', async () => {
  for (const change of [
    { model: 'other' }, { reasoningEffort: 'other' }, { cwd: 'other' }, { modelProvider: 'other' },
    { sandbox: { type: 'readOnly', networkAccess: true } }, { approvalPolicy: 'on-request' },
    { instructionSources: ['other'] }, { thread: { ...thread, ephemeral: false } },
    { thread: { ...thread, model: 'other' } },
    { thread: { ...thread, forkedFromId: 'other' } }, { thread: { ...thread, turns: [turn] } },
    { thread: { ...thread, cliVersion: 'unknown' } },
  ]) {
    const io = open()
    io.send(initialized, { id: 2, result: { ...settings, ...change } })
    await io.fails(false)
  }
  const wrongHome = open()
  wrongHome.send({ id: 1, result: { ...initialized.result, codexHome: cwd } })
  await wrongHome.fails(false)
  assert.equal(wrongHome.writes.length, 1)
  const large = open({ prompt: prompt + 'あ'.repeat(22_000) })
  await large.fails(false)
  assert.equal(large.writes.length, 0)
  const denied = open({ async beforeTurn() { throw new Error('private') } })
  denied.send(initialized, { id: 2, result: settings })
  await denied.fails(false)
  let ready!: () => void
  const interrupted = open({ beforeTurn: () => new Promise<void>(resolve => { ready = resolve }) })
  interrupted.send(initialized, { id: 2, result: settings })
  interrupted.cancel.abort()
  ready()
  await interrupted.fails(false)
})

test('P4: bound early traffic, line size and decoding, reject truncated output', async () => {
  for (const data of [
    line(delta).repeat(129) + [ack, final, done].map(line).join(''),
    line({ ...delta, params: { ...delta.params, delta: 'x'.repeat(256 * 1024) } }) + [ack, final, done].map(line).join(''),
    'x'.repeat(512 * 1024 + 1), '{broken\n', Buffer.from([0xff, 10]),
    [ack, final, done].map(line).join('') + 'unfinished',
  ]) {
    const io = open()
    await io.start()
    io.stdout.write(data)
    await io.fails(true)
  }
})

test('P4: deadlines cover the early queue and the whole turn', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const [sequence, ms] of [[[final, done], 12_000], [[ack, final], previewLimits.timeout]] as const) {
    const io = open()
    await io.start()
    io.send(...sequence)
    t.mock.timers.tick(ms)
    await assert.rejects(io.review, PreviewWireError)
  }
})

test('P4: check coverage, target, line ranges and allowed summaries at the persistence boundary', () => {
  assert.equal(validPreviewResult(result, target), true)
  assert.equal(validPreviewResult({ ...result, findings: [] }, target), true)
  const [unchecked, checked] = result.files, finding = result.findings[0]
  for (const change of [
    { extra: 'private' }, { inputDigest: 'b'.repeat(64) }, { runId: inputDigest }, { unchecked: undefined },
    { files: [checked, checked] }, { files: [checked] }, { files: [checked, { ...unchecked, reason: ' ' }] },
    { files: [unchecked, { ...checked, status: 'unchecked', reason: 'missing' }], findings: [] },
    { unchecked: [''] }, { unchecked: ['Bearer private'] }, { unchecked: ['stderr: private'] },
    { unchecked: ['log\nline'] }, { unchecked: ['postgres://private'] }, { unchecked: ['a'.repeat(513)] },
    { findings: Array(21).fill(finding) }, { findings: [{ ...finding, extra: 'private' }] },
    { findings: [{ ...finding, line: 0 }] }, { findings: [{ ...finding, line: 5 }] },
    { findings: [{ ...finding, path: unchecked.path, line: 1 }] }, { findings: [{ ...finding, path: 'other' }] },
  ]) assert.equal(validPreviewResult({ ...result, ...change }, target), false)
})
