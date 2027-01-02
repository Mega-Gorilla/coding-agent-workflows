import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { Type } from 'typebox'
import { Value } from 'typebox/value'
import { model, settingsDigest, checkInstall, review, type Installation } from '../adapters/preview-model.js'
import { latestOwnerMessage, permission, acceptTrial, type OwnerMessage } from '../adapters/preview-owner.js'
import { listenPreview } from '../api/preview.js'
import { digest, Fault } from '../operations/common.js'
import type { PreviewSource, PreviewView } from '../operations/preview.js'
import { Id, strict } from '../contracts/index.js'
import { Uuid } from '../contracts/browse.js'
import { PreviewTargetChanged, requirePreview } from '../contracts/preview.js'
import { fixture, inspectTarget, matchesObservation, material } from './preview-target.js'
import { planDisplay, planInput, type Observation } from './preview-plan.js'

type Input = ReturnType<typeof material>
type Api = Awaited<ReturnType<typeof listenPreview>>
const scope = '試用・未投稿'
const url = 'https://github.com/Mega-Gorilla/coding-agent-workflows/pull/149'
const bodyDigest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

export function describe(input: Input, revision: string, restoreId: string, chat: string) {
  const { base, head, mergeBase, files, inputDigest } = input
  const template = input.prompt('00000000-0000-4000-8000-000000000000')
  const bytes = Buffer.byteLength(template)
  const templateDigest = bodyDigest(template)
  const binding = digest({ revision, restoreId, chat, inputDigest, templateDigest, settingsDigest, base, head, mergeBase })
  const question = '#149 合成注文2ファイル（' + bytes + 'バイト、照合 ' + binding.slice(0,24) + '）を ' +
    model + '・low に1ターン、5分まで送信します。ChatGPT通常枠のみ、追加課金・再送・投稿なし。' +
    '試用専用の読み取り環境で実行し、対象版・許可の出典・所見・利用量を手元のDBに保存してよいですか？'
  return { scope, url, base, head, mergeBase, files, inputDigest, templateDigest, settingsDigest, revision, bytes,
    question, answer: acceptTrial }
}

// A-1 can still look up the receipt after a verified change, without material
// for a new run. Deny all other failures on both the initial and in-API checks.
export async function singleTarget(mode: string, observe: () => Promise<Observation>) {
  async function readReceiptTarget() {
    try { return await observe() }
    catch (error) {
      if (error instanceof PreviewTargetChanged) return undefined
      throw new Fault(403, 'forbidden')
    }
  }
  const initial = mode === 'lookup' || mode === 'show' ? await readReceiptTarget() : await observe()
  const input = initial && material(initial.mergeBase, initial.patch)
  return {
    initial, input,
    async current() {
      const target = await readReceiptTarget()
      requirePreview(target?.a1)
      return target.revision
    },
  }
}

export function previewSource(input: Input | undefined, chat: string, restoreId: string,
    current: () => Promise<string>, answer: () => Promise<OwnerMessage>,
    matches: (version: string) => boolean, stillCurrent: () => boolean): PreviewSource {
  return {
    launcher: digest({ chat, url }), restoreId, matchesObservation: matches, stillCurrent,
    bodyDigest(runId) { requirePreview(input); return bodyDigest(input.prompt(runId)) },
    async current() {
      // A changed target can leave us without input. Recheck the reader even then.
      const revision = await current()
      requirePreview(input)
      const owner = await answer()
      requirePreview(owner.chat === chat)
      const { question, templateDigest } = describe(input, revision, restoreId, chat)
      const evidence = permission(owner, question)
      const { base, head, mergeBase, files, inputDigest } = input
      return { ...evidence, revision, base, head, mergeBase, files, inputDigest, model,
        settingsDigest: digest({ settingsDigest, templateDigest }) }
    },
  }
}

export async function runPreview(api: Api, requestId: string, input: Input | ReturnType<typeof planInput>,
    send: (job: Parameters<typeof review>[1]) => ReturnType<typeof review>) {
  const { runId, status, bodyDigest: expected } = await api.start(requestId)
  if (status === 201) {
    let prompt: string | undefined
    try { prompt = input.prompt(runId) } catch { /* no model child yet */ }
    const outcome = prompt && bodyDigest(prompt) === expected
      ? await send({ runId, files: input.files, inputDigest: input.inputDigest, prompt,
          ...('step' in input && { plan: input.step.context }),
          beforeTurn: () => api.beforeTurn(runId) })
      : { state: 'stopped', reason: 'not_sent' } as const
    await api.finish(runId, outcome)
  }
  return api.show(runId)
}

export function display(view: PreviewView) {
  const { runId, requestId, state, reason, request, result, totalTokens } = view
  const next = state === 'pending' || state === 'unknown'
    ? '未完。終了確認・未共有分の保全・本人の明示指示が揃うまで再送しない'
    : reason === 'stale' ? '対象と権限を確認。旧所見は使用しない'
    : state === 'completed' ? '所見と未確認事項を本人が確認。正式承認には使えません'
    : '停止理由を確認。再試行には新しい許可が必要'
  return { scope, url, runId, requestId, state, reason, next, result, totalTokens,
    ...(request && { head: request.head, base: request.base, mergeBase: request.mergeBase,
      inputDigest: request.inputDigest, bodyDigest: request.bodyDigest }) }
}

// A trusted operator provisions one permanent station. Only the preview role is
// available to this launcher. Never accept a DB, a chat answer or a model via argv.
const station = strict({
  chat: Uuid, port: Type.Integer({ minimum: 1, maximum: 65535 }), password: Type.String({ minLength: 32 }),
  restoreId: Id, exe: Type.String({ minLength: 1 }),
})

export function readStation(dir: string, chat: string | undefined) {
  const path = join(dir, 'station.json')
  const original = readFileSync(path, 'utf8')
  const config: unknown = JSON.parse(original)
  requirePreview(Value.Check(station, config) && config.chat === chat)
  // A replaced or removed configuration invalidates the running launcher.
  return { config, stillCurrent: () => readFileSync(path, 'utf8') === original }
}

async function main(args: string[]) {
  const planning = args[0] === 'plan'
  if (planning) args = args.slice(1)
  const [mode, id, expected] = args
  if (planning && (mode === 'inspect' || mode === 'run')) {
    requirePreview((id === 'first' || Value.Check(Uuid, id)) &&
      (mode === 'inspect' ? args.length === 2 : args.length === 3 && /^a2a:[a-f0-9]{64}$/.test(expected)))
  } else requirePreview(args.length === 2 && (mode === 'inspect' ? id === String(fixture.pr) : mode === 'show'
    ? Value.Check(Uuid, id) : ['lookup','run'].includes(mode) && Value.Check(Id, id)))
  const root = fileURLToPath(new URL('../../../../', import.meta.url))
  const dir = await realpath(join(root, '..', '..', 'personal-a1'))
  const { config, stillCurrent } = readStation(dir, process.env.CODEX_THREAD_ID)
  const { port, password, chat, restoreId, exe } = config
  const installation: Installation = { exe, home: join(dir, 'model'), cwd: join(dir, 'empty'), temp: join(dir, 'temp') }
  if (mode === 'inspect' || mode === 'run') await checkInstall(installation)
  const observe = () => inspectTarget(root, dir)
  const answer = () => latestOwnerMessage(exe, installation.cwd, chat)
  const matches = (v: string) => matchesObservation(dir, v)
  const db = { user: 'dl_preview', database: 'postgres', host: '127.0.0.1',
    port, password, ssl: false as const, options: '-c timezone=UTC', client_encoding: 'UTF8' }
  if (planning) {
    let target: Observation | undefined, job: ReturnType<typeof planInput> | undefined
    const source: PreviewSource = {
      launcher: digest({ chat, url }), restoreId, matchesObservation: matches, stillCurrent,
      planRevision: async () => (target = await observe()).revision,
      bodyDigest(runId) { requirePreview(job); return job.bodyDigest(runId) },
      async current() {
        requirePreview(job && (await observe()).revision === job.request.revision)
        const owner = await answer()
        requirePreview(owner.chat === chat)
        return { ...job.request, ...permission(owner, job.notice.question) }
      },
    }
    const api = await listenPreview(db, source)
    try {
      if (mode === 'show' || mode === 'lookup') return planDisplay(await api[mode](id))
      const next = await api.next(id === 'first' ? null : id, expected)
      requirePreview(target)
      job = planInput(target, next, chat, restoreId)
      if (mode === 'inspect') return job.notice
      requirePreview(expected === next.requestId)
      return planDisplay(await runPreview(api, expected, job, j => review(installation, j)))
    } finally { await api.stop() }
  }
  const { initial, input, current } = await singleTarget(mode, observe)
  if (mode === 'inspect') {
    requirePreview(initial?.a1 && input)
    return describe(input, initial.revision, restoreId, chat)
  }
  const source = previewSource(input, chat, restoreId, current, answer, matches, stillCurrent)
  const api = await listenPreview(db, source)
  try {
    if (mode === 'show' || mode === 'lookup') return display(await api[mode](id))
    requirePreview(input)
    return display(await runPreview(api, id, input, job => review(installation, job)))
  } finally {
    await api.stop()
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(result => {
    console.log(JSON.stringify(result))
    if ('state' in result && result.state !== 'completed') process.exitCode = 1
  }).catch(e => {
    console.error(JSON.stringify({ scope, code: e instanceof Fault ? e.code : 'precondition_failed',
      next: '対象・実行環境・本人の回答を確認。開始済みの可能性があれば依頼 ID で照会し、自動再送しない' }))
    process.exitCode = 1
  })
}
