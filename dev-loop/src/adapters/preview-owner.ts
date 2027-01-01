import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { Type } from 'typebox'
import { Value } from 'typebox/value'
import { Id, strict } from '../contracts/index.js'
import { digest } from '../operations/common.js'
import { requirePreview } from '../cli/preview-target.js'

// The trusted launcher can only read the designated local chat. No turn/start,
// model input, thread resume, or secret is passed to the reviewer from this path.
export async function latestOwnerMessage(exe: string, cwd: string, chat: string) {
  requirePreview(process.env.CODEX_THREAD_ID === chat && chat.length > 0)
  const child = spawn(exe, ['app-server','--stdio','--disable','shell_tool','--disable','apps',
    '--disable','hooks','--disable','plugins','-c','analytics.enabled=false','-c','check_for_update_on_startup=false'],
    { cwd, windowsHide: true, env: { SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE,
      TEMP: process.env.TEMP, TMP: process.env.TMP, APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA,
      PATH: process.env.SystemRoot + '\\System32' } })
  const timer = setTimeout(() => child.kill(), 20_000)
  const exit = new Promise<number | null>(resolve => child.once('close', resolve))
  child.on('error', () => child.stdout.destroy())
  child.stderr.resume()
  child.stdin.on('error', () => child.kill())
  const lines = createInterface({ input: child.stdout })
  const write = (method: string, params: object, id?: number) => child.stdin.write(JSON.stringify({ method, params, id }) + '\n')
  try {
    write('initialize', { clientInfo: { name: 'dl_owner', version: '0.1', title: 'DL consent' },
      capabilities: { experimentalApi: false } }, 1)
    let pending = 1
    for await (const line of lines) {
      const message = JSON.parse(line)
      if (!('id' in message)) continue
      requirePreview(message.id === pending && !message.error && !message.method && message.result)
      if (pending === 1) {
        write('initialized', {})
        write('thread/turns/list', { threadId: chat, itemsView: 'full', sortDirection: 'desc', limit: 2 }, ++pending)
        continue
      }
      return ownerMessage(chat, message.result.data)
    }
    throw new Error('No owner message')
  } finally {
    child.stdin.end()
    lines.close()
    await exit
    clearTimeout(timer)
  }
}

export const acceptTrial = '指定した条件で1回の実証を許可する'
const turns = Type.Array(Type.Object({
  id: Id, itemsView: Type.Literal('full'),
  items: Type.Array(Type.Object({ type: Type.String(), id: Type.String(), questions: Type.Optional(Type.Unknown()) })),
}), { minItems: 1, maxItems: 2 })
const issuedQuestion = Type.Object({
  type: Type.Literal('agentMessage'), id: Type.String({ pattern: '^call_[a-zA-Z0-9_-]+$' }),
  delivery: Type.Literal('async'), phase: Type.Literal('final_answer'),
  questions: Type.Tuple([Type.Object({ title: Type.String(), options: Type.Array(Type.String()) })]),
})
const userMessage = Type.Object({
  type: Type.Literal('userMessage'), clientId: Type.String({ minLength: 1 }),
  content: Type.Tuple([Type.Object({ type: Type.Literal('text'), text: Type.String() })]),
})
const answer = Type.Tuple([strict({
  questionItemId: Type.String(), question: Type.String(), answer: Type.Literal(acceptTrial),
})])

// A reply can arrive during the issuing turn or open the next one. Never
// search past another user message or a newer question for a matching grant.
export function ownerMessage(chat: string, data: unknown) {
  requirePreview(Value.Check(turns, data) && data[0].id !== data[1]?.id)
  const items = [...data].reverse().flatMap(t => t.items.map(item => ({ turn: t.id, item })))
  const relevant = items.filter(({ item }) => item.type === 'userMessage' ||
    (item.type === 'agentMessage' && item.questions != null))
  const asked = relevant.at(-2), last = relevant.at(-1)
  requirePreview(asked && Value.Check(issuedQuestion, asked.item) &&
    last?.turn === data[0].id && Value.Check(userMessage, last.item))
  const { id: call, questions: [{ title, options }] } = asked.item
  requirePreview(options.includes(acceptTrial) && items.filter(({ item }) => item.id === call).length === 1)
  return { chat, turn: last.turn, client: last.item.clientId, text: last.item.content[0].text,
    issued: { turn: asked.turn, call, title } }
}
export type OwnerMessage = ReturnType<typeof ownerMessage>

export function permission(message: OwnerMessage, question: string) {
  const { chat, turn, client, issued } = message
  const reply = /^<send_user_message_question_reply>\s*(\[.*\])\s*<\/send_user_message_question_reply>$/su.exec(message.text.trim())
  requirePreview(reply && chat && turn && client && issued.title === question)
  const answers: unknown = JSON.parse(reply[1])
  requirePreview(Value.Check(answer, answers) && answers[0].question === question &&
    answers[0].questionItemId === JSON.stringify(['request_user_input_async', issued.call, 0]))
  const questionId = digest({ chat, call: issued.call, index: 0 })
  const sourceId = digest({ chat, turn, client, questionId, issuedTurn: issued.turn })
  // A different answer source must not mint another grant for this question.
  return { questionId, sourceId, permitId: digest({ questionId }) }
}
