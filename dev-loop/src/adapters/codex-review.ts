import { Type } from 'typebox'
import { Value } from 'typebox/value'
import { Id } from '../contracts/index.js'
import { PlanDraft, PlanReview, validPlanContext, validPlanResult, type PlanContext } from '../contracts/preview-plan.js'
import { PreviewResult, previewLimits, validPreviewResult, validPreviewTarget, type PreviewTarget } from '../contracts/preview.js'
import { listen, send, type CodexStdio, type Notification } from './codex-stdio.js'

export type ReviewOptions = PreviewTarget & {
  prompt: string, cwd: string, codexHome: string, cliVersion: string,
  model: string, modelProvider: string, effort: string,
  plan?: PlanContext
  prepare?: (request: (method: string, params: object) => Promise<unknown>, threadId?: string) => Promise<void>
  signal: AbortSignal, beforeTurn: () => Promise<void>,
}
type Review = { threadId: string, turnId: string, result: PreviewResult | PlanDraft | PlanReview, totalTokens: number | null }
export class PreviewWireError extends Error {
  readonly sent: boolean
  constructor(sent: boolean) {
    super(sent ? 'Unconfirmed review' : 'Review not sent')
    this.sent = sent
  }
}

// Check what this server actually loaded before giving it any review material.
const initialized = Type.Object({
  codexHome: Type.String(), userAgent: Type.String({ minLength: 1 }),
  platformFamily: Type.Literal('windows'), platformOs: Type.Literal('windows'),
})
const thread = Type.Object({
  id: Id, cliVersion: Type.String(), cwd: Type.String(), modelProvider: Type.String(),
  model: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  reasoningEffort: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  ephemeral: Type.Literal(true), turns: Type.Array(Type.Unknown(), { maxItems: 0 }),
  forkedFromId: Type.Optional(Type.Null()), parentThreadId: Type.Optional(Type.Null()),
  status: Type.Object({ type: Type.Literal('idle') }),
})
const sandbox = Type.Object({ type: Type.Literal('readOnly'), networkAccess: Type.Literal(false) })
const runtime = {
  cwd: Type.String(), model: Type.String(), modelProvider: Type.String(), approvalPolicy: Type.Literal('never'),
  serviceTier: Type.Optional(Type.Null()),
}
const settings = Type.Object({
  ...runtime, thread, sandbox, reasoningEffort: Type.String(),
  instructionSources: Type.Optional(Type.Array(Type.String(), { maxItems: 0 })),
})
const updated = Type.Object({ ...runtime, sandboxPolicy: sandbox, effort: Type.String() })
const item = Type.Object({
  id: Id, type: Type.Enum(['agentMessage', 'userMessage', 'reasoning', 'plan'] as const),
  text: Type.Optional(Type.String()), phase: Type.Optional(Type.Union([Type.Null(),
    Type.Enum(['commentary', 'partial_answer', 'final_answer'] as const)])),
  questions: Type.Optional(Type.Null()), memoryCitation: Type.Optional(Type.Null()),
})
const turn = Type.Object({
  id: Id, items: Type.Array(item), status: Type.String(), error: Type.Optional(Type.Null()),
})
const status = Type.Object({ type: Type.String(), activeFlags: Type.Optional(Type.Array(Type.Unknown())) })
const usage = Type.Object({ total: Type.Object({ totalTokens: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }) }) })
const ignored = new Set(['item/agentMessage/delta', 'item/plan/delta', 'turn/plan/updated', 'item/reasoning/summaryTextDelta',
  'item/reasoning/summaryPartAdded', 'item/reasoning/textDelta', 'turn/moderationMetadata', 'model/verification'])

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error()
}

// One private connection. The launcher owns isolation, stderr drainage and
// checking that the child exited normally after the last stdout byte.
export function codexReview(io: CodexStdio, options: ReviewOptions): Promise<Review> {
  return new Promise((resolve, reject) => {
    const { model, modelProvider, effort, cwd, prompt, signal } = options
    const plan = structuredClone(options.plan)
    const outputSchema = !plan ? PreviewResult : plan.kind === 'draft' ? PlanDraft : PlanReview
    const early: Notification[] = []
    let threadId = '', turnId = '', sent = false, started = false, complete = false, closed = false
    let final: { id: string, text: string, result: Review['result'] } | undefined
    let totalTokens: number | null = null
    let seq = 0, totalBytes = 0, earlyBytes = 0, threadRequested = false, usageChanged = false
    let pending: ((value: unknown) => void) | undefined
    let cancelPreparation: (() => void) | undefined
    const deadline = performance.now() + previewLimits.timeout
    let timer: NodeJS.Timeout, until: number

    function arm(ms: number = previewLimits.timeout) {
      clearTimeout(timer)
      until = Math.min(deadline, performance.now() + ms)
      timer = setTimeout(stop, Math.max(0, until - performance.now()))
    }
    function live() {
      return !closed && !signal.aborted && performance.now() < until
    }
    function close(eof: boolean) {
      const ok = live() && eof && complete
      closed = true
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      cancelPreparation?.()
      if (ok && final) resolve({ threadId, turnId, result: final.result, totalTokens })
      else reject(new PreviewWireError(sent))
    }
    function threadInfo(value: unknown) {
      check(Value.Check(thread, value) && value.id !== plan?.priorThread &&
        value.cwd === cwd && value.cliVersion === options.cliVersion &&
        (value.model == null || value.model === model) && (value.reasoningEffort == null || value.reasoningEffort === effort) &&
        value.modelProvider === modelProvider && (!threadId || value.id === threadId))
      threadId = value.id
    }
    function event({ method, params }: Notification) {
      check(params.threadId === threadId)
      if (method === 'turn/started' || method === 'turn/completed') {
        const t = params.turn
        check(!complete && Value.Check(turn, t) && t.id === turnId)
        if (method === 'turn/started') {
          check(!started && !final && t.status === 'inProgress' && !t.items.some(i => i.type === 'agentMessage'))
          started = true
          return
        }
        check(final && t.status === 'completed')
        let echoed = false
        for (const entry of t.items) {
          if (entry.type !== 'agentMessage') continue
          check(entry.phase)
          if (entry.phase === 'final_answer') {
            check(!echoed && entry.id === final.id && entry.text === final.text)
            echoed = true
          }
        }
        complete = true
        io.stdin.end()
        return
      }
      check(params.turnId === turnId)
      if (method === 'thread/tokenUsage/updated') {
        check(Value.Check(usage, params.tokenUsage))
        totalTokens = params.tokenUsage.total.totalTokens
        return
      }
      check(!complete)
      if (ignored.has(method)) return
      if (method === 'model/safetyBuffering/updated') return check(params.model === model)
      const entry = params.item
      check((method === 'item/started' || method === 'item/completed') && Value.Check(item, entry))
      if (method === 'item/started' || entry.type !== 'agentMessage') return
      check(entry.phase && typeof entry.text === 'string')
      if (entry.phase !== 'final_answer') return
      check(!final && Buffer.byteLength(entry.text) <= previewLimits.output)
      const result: unknown = JSON.parse(entry.text)
      if (plan) check(validPlanResult(result, options, plan))
      else check(validPreviewResult(result, options))
      final = { id: entry.id, text: entry.text, result }
    }
    function notify(message: Notification, bytes: number) {
      check(live() && (totalBytes += bytes) <= 4 * 1024 * 1024)
      const { method, params } = message
      if (method === 'remoteControl/status/changed') return check(params.status === 'disabled')
      if (method === 'account/rateLimits/updated' || method === 'account/updated') {
        if (method === 'account/updated') check(!sent && params.authMode === 'chatgpt' &&
          params.planType === 'pro' && params.reason === 'workspaceRoutingReady')
        if (!sent) usageChanged = true
        return
      }
      if (method === 'thread/started') {
        check(threadRequested && !complete)
        return threadInfo(params.thread)
      }
      check(threadId && params.threadId === threadId)
      if (method === 'thread/readState/changed') return
      if (method === 'thread/settings/updated') {
        const s = params.threadSettings
        return check(Value.Check(updated, s) && s.cwd === cwd && s.modelProvider === modelProvider &&
          s.model === model && s.effort === effort)
      }
      if (method === 'thread/status/changed') {
        const s = params.status
        check(Value.Check(status, s) && (s.type === 'idle' || (sent && !complete && s.type === 'active' && s.activeFlags?.length === 0)))
        return
      }
      check(sent)
      if (turnId) return event(message)
      check(early.length < 128 && (earlyBytes += bytes) <= 256 * 1024)
      early.push(message)
    }
    function request(method: string, params: object, receive: (value: unknown) => void) {
      check(live() && !pending && io.stdin.writable && io.stdout.readable)
      pending = receive
      arm(12_000)
      send(io, { id: ++seq, method, params })
    }
    function response(id: number, value: unknown) {
      check(live() && pending && id === seq)
      const receive = pending
      pending = undefined
      arm()
      receive(value)
    }
    async function inspect(id?: string) {
      check(options.prepare)
      const allowed = new Set(['account/read', 'account/rateLimits/read'])
      if (!id) allowed.add('config/read')
      await options.prepare((method, params) => new Promise((resolve, reject) => {
        check(!pending && allowed.delete(method))
        if (!id && method === 'account/read') usageChanged = false
        cancelPreparation = () => reject(new PreviewWireError(false))
        request(method, params, result => {
          cancelPreparation = undefined
          resolve(result)
        })
      }), id)
      check(!allowed.size && !pending)
    }
    async function startTurn() {
      // Updates are sparse. Refresh once, before consuming the one-shot launcher check.
      if (usageChanged) {
        usageChanged = false
        await inspect(threadId)
        check(!usageChanged)
      }
      await options.beforeTurn()
      check(!usageChanged && live() && io.stdin.writable && io.stdout.readable)
      sent = true
      request('turn/start', {
        threadId, model, effort, input: [{ type: 'text', text: prompt }], outputSchema,
      }, value => {
        check(Value.Check(Type.Object({ turn }), value) && value.turn.status === 'inProgress' &&
          !value.turn.items.some(i => i.type === 'agentMessage'))
        turnId = value.turn.id
        for (const message of early) event(message)
        early.length = 0
      })
    }
    async function prepare(value: unknown) {
      check(Value.Check(initialized, value) && value.codexHome === options.codexHome)
      send(io, { method: 'initialized' })
      if (options.prepare) await inspect()
      threadRequested = true
      request('thread/start', {
        model, modelProvider, cwd, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only',
        config: { model_reasoning_effort: effort, web_search: 'disabled' },
      }, value => {
        check(Value.Check(settings, value) && value.model === model && value.modelProvider === modelProvider &&
          value.reasoningEffort === effort && value.cwd === cwd)
        threadInfo(value.thread)
        startTurn().catch(stop)
      })
    }

    const stop = listen(io, response, notify, close)
    signal.addEventListener('abort', stop, { once: true })
    try {
      arm()
      check(validPreviewTarget(options) &&
        Buffer.byteLength(prompt) <= previewLimits.input && prompt.includes(options.runId) && prompt.includes(options.inputDigest))
      if (plan !== undefined) {
        check(plan && validPlanContext(plan, options.runId))
        if (plan.kind === 'review') check(plan.planRunId && prompt.includes(plan.planRunId) &&
          plan.planDigest && prompt.includes(plan.planDigest))
      }
      request('initialize', {
        clientInfo: { name: 'dl_preview', title: 'DL preview', version: '0.1' }, capabilities: { experimentalApi: false },
      }, value => { prepare(value).catch(stop) })
    } catch {
      stop()
    }
  })
}
