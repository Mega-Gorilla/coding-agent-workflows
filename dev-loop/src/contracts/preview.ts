import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import { Uuid } from './browse.js'
import { PositiveInt, strict } from './index.js'

export type PreviewFile = { path: string, maxLine: number }
export const previewFiles = [
  { path: 'dev-loop/fixtures/order-summary/summary.test.ts', maxLine: 20 },
  { path: 'dev-loop/fixtures/order-summary/summary.ts', maxLine: 16 },
] as const
export type PreviewTarget = { runId: string, inputDigest: string, files: readonly PreviewFile[] }
export const previewLimits = { input: 64 * 1024, output: 32 * 1024, timeout: 300_000 } as const

export function requirePreview(ok: unknown): asserts ok {
  if (!ok) throw new Error('Preview evidence unavailable')
}

const path = Type.String({ minLength: 1, maxLength: 256 })
const note = Type.String({ minLength: 1, maxLength: 512 })
const digest = Type.String({ pattern: '^[0-9a-f]{64}$' })
export const PreviewResult = strict({
  runId: Uuid, inputDigest: digest,
  files: Type.Array(strict({
    path, status: Type.Enum(['checked', 'unchecked'] as const, { type: 'string' }),
    reason: Type.String({ maxLength: 512 }),
  }), { minItems: 2, maxItems: 2 }),
  findings: Type.Array(strict({ path, line: PositiveInt, observation: note, impact: note }), { maxItems: 20 }),
  unchecked: Type.Array(note, { maxItems: 20 }),
})
export type PreviewResult = Static<typeof PreviewResult>

// Only short, single-line summaries of synthetic material may leave the wire.
// Reject common credential and transcript markers even in otherwise valid summaries.
const credential = /bearer\s|gh[pousr]_|github_pat_|sk-|private key|(?:token|secret|password|api[_-]?key)["'\s]*[:=]|:\/\//i
const transcript = /[\p{C}\p{Zl}\p{Zp}]|(?:stdout|stderr|authorization|cookie|jsonrpc)["'\s]*:|diff --git|@@ -\d/iu
function summary(text: string) {
  return text.trim().length > 0 && !credential.test(text) && !transcript.test(text)
}

export function validPreviewTarget({ runId, inputDigest, files }: PreviewTarget) {
  return Value.Check(Uuid, runId) && Value.Check(digest, inputDigest) && files.length === 2 &&
    files[0].path !== files[1].path && files.every(f => Value.Check(path, f.path) && Value.Check(PositiveInt, f.maxLine))
}

export function validPreviewResult(value: unknown, target: PreviewTarget): value is PreviewResult {
  if (!validPreviewTarget(target) || !Value.Check(PreviewResult, value) || value.runId !== target.runId ||
      value.inputDigest !== target.inputDigest || Buffer.byteLength(JSON.stringify(value)) > previewLimits.output) return false
  const checked = new Set<string>()
  for (const file of target.files) {
    const entry = value.files.find(f => f.path === file.path)
    if (!entry || ((entry.status === 'unchecked' || entry.reason !== '') && !summary(entry.reason))) return false
    if (entry.status === 'checked') checked.add(file.path)
  }
  return checked.size > 0 && value.unchecked.every(summary) && value.findings.every(f =>
    checked.has(f.path) && target.files.some(file => file.path === f.path && f.line <= file.maxLine) &&
    summary(f.observation) && summary(f.impact))
}
