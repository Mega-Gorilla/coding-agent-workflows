import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { Type } from 'typebox'
import { Value } from 'typebox/value'
import { digest } from '../operations/common.js'
import { previewLimits } from '../contracts/preview.js'
import type { PreviewOutcome } from '../operations/preview.js'
import { codexReview, PreviewWireError, type ReviewOptions } from './codex-review.js'

// Measured Windows trial. Recheck isolation and the protocol before changing this build.
export const model = 'gpt-6.2-astra'
export const build = '1ced3037c27ab68bd7e53e7ef5801293fea743ec7474b6318d2788c8d0bbf9a2'
export const reviewSettings = { model, effort: 'low', modelProvider: 'dl', cliVersion: '0.180.0' }
export const modelConfig = `sandbox_mode = "read-only"
approval_policy = "never"
web_search = "disabled"
project_doc_max_bytes = 0
check_for_update_on_startup = false
[analytics]
enabled = false
[features]
shell_tool = false
unified_exec = false
shell_snapshot = false
multi_agent_v2 = false
browser_use = false
computer_use = false
apps = false
plugins = false
hooks = false
memories = false
image_generation = false
code_mode = false
[agents]
enabled = false
[model_providers.dl]
name = "OpenAI"
request_max_retries = 0
stream_max_retries = 0
requires_openai_auth = true
wire_api = "responses"`
export const settingsDigest = digest({ build, ...reviewSettings, modelConfig, previewLimits, includedOnly: true })

export function modelEnv(home: string, temp: string): NodeJS.ProcessEnv {
  return { CODEX_HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home,
    TEMP: temp, TMP: temp, SystemRoot: process.env.SystemRoot, PATH: process.env.SystemRoot + '\\System32' }
}

const config = Type.Object({ config: Type.Object({
  sandbox_mode: Type.Literal('read-only'), approval_policy: Type.Literal('never'), web_search: Type.Literal('disabled'),
  agents: Type.Object({ enabled: Type.Literal(false) }),
  mcp_servers: Type.Object({}, { additionalProperties: false }), plugins: Type.Object({}, { additionalProperties: false }),
  features: Type.Object(Object.fromEntries(['apps','browser_use','computer_use','plugins','memories','hooks',
    'shell_tool','shell_snapshot','unified_exec','multi_agent_v2','image_generation','code_mode'].map(k => [k, Type.Literal(false)]))),
  model_providers: Type.Object({ dl: Type.Object({
    name: Type.Literal('OpenAI'), base_url: Type.Null(), auth: Type.Null(), env_key: Type.Null(),
    http_headers: Type.Null(), env_http_headers: Type.Null(), experimental_bearer_token: Type.Null(),
    requires_openai_auth: Type.Literal(true), supports_websockets: Type.Literal(false),
    request_max_retries: Type.Literal(0), stream_max_retries: Type.Literal(0),
  }) }),
}) })
const account = Type.Object({
  account: Type.Object({ type: Type.Literal('chatgpt'), planType: Type.Literal('pro') }),
  userId: Type.String({ minLength: 1 }),
})
const codexLimits = Type.Object({
  limitId: Type.Literal('codex'), planType: Type.Optional(Type.Union([Type.Literal('pro'), Type.Null()])),
  credits: Type.Object({ hasCredits: Type.Literal(false), unlimited: Type.Optional(Type.Literal(false)) }),
})
const limits = Type.Object({
  ordinaryUsageAllowed: Type.Literal(true), rateLimits: codexLimits,
  rateLimitsByLimitId: Type.Optional(Type.Union([Type.Null(), Type.Object({ codex: codexLimits })])),
})

export async function includedOnly(request: Parameters<NonNullable<ReviewOptions['prepare']>>[0], cwd: string, threadId?: string) {
  if ((!threadId && !Value.Check(config, await request('config/read', { includeLayers: false, cwd }))) ||
      !Value.Check(account, await request('account/read', { refreshToken: false })) ||
      !Value.Check(limits, await request('account/rateLimits/read', threadId ? { threadId } : {})))
    throw new Error('Model not available')
}

export type Installation = { exe: string, home: string, cwd: string, temp: string }
type Job = Pick<ReviewOptions, 'runId' | 'inputDigest' | 'files' | 'prompt' | 'beforeTurn' | 'plan'>

export async function checkInstall({ exe, home, cwd, temp }: Installation) {
  if (process.platform !== 'win32' ||
      createHash('sha256').update(await readFile(exe)).digest('hex') !== build ||
      await readFile(join(home, 'config.toml'), 'utf8') !== modelConfig ||
      (await readdir(cwd)).length || new Set([home, cwd, temp]).size !== 3) throw new Error('Unexpected preview configuration')
  for (const path of [exe, home, cwd, temp, join(home, 'config.toml')]) {
    if (await realpath(path) !== path) throw new Error('Redirected preview path')
  }
}

export async function review(installation: Installation, job: Job): Promise<PreviewOutcome> {
  const { exe, home, cwd, temp } = installation
  let child
  try {
    await checkInstall(installation)
    child = spawn(exe, ['app-server', '--stdio', '--strict-config', '--forced-login-method', 'chatgpt'],
      { cwd, windowsHide: true, env: modelEnv(home, temp) })
  } catch {
    return { state: 'stopped', reason: 'not_sent' }
  }
  const start = performance.now()
  const signal = AbortSignal.timeout(previewLimits.timeout)
  const closed = new Promise<number | null>(resolve => child.once('close', resolve))
  child.once('error', () => child.stdout.destroy())
  child.stderr.resume()
  let outcome: PreviewOutcome | PreviewWireError
  try {
    const result = await codexReview(child, { ...job, ...reviewSettings, cwd, codexHome: home, signal,
      prepare: (request, threadId) => includedOnly(request, cwd, threadId) })
    outcome = { state: 'completed', ...result }
  } catch (e) {
    outcome = e instanceof PreviewWireError ? e : { state: 'unknown', reason: 'disconnected' }
  }
  child.stdin.end()
  const kill = setTimeout(() => child.kill(), 3000)
  const exit = await closed
  clearTimeout(kill)
  // Node can report a spawn failure asynchronously, without ever creating a process.
  if (child.pid === undefined) return { state: 'stopped', reason: 'not_sent' }
  const elapsedMs = Math.ceil(performance.now() - start)
  const result = afterClose(outcome, exit, signal.aborted || elapsedMs > previewLimits.timeout)
  return result.state === 'completed' && job.plan ? { ...result, elapsedMs } : result
}

export function afterClose(outcome: PreviewOutcome | PreviewWireError, exit: number | null, timedOut: boolean): PreviewOutcome {
  // Once the child is closed, a confirmed non-send survives even an abnormal exit.
  if (outcome instanceof PreviewWireError && !outcome.sent) return { state: 'stopped', reason: 'not_sent' }
  if (exit !== 0 || timedOut) return { state: 'unknown', reason: 'interrupted' }
  return outcome instanceof PreviewWireError ? { state: 'unknown', reason: 'disconnected' } : outcome
}
