import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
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
        write('thread/turns/list', { threadId: chat, itemsView: 'full', sortDirection: 'desc', limit: 1 }, ++pending)
        continue
      }
      const turn = message.result.data[0]
      const last = turn.items.findLast((item: {type:string}) => item.type === 'userMessage')
      requirePreview(turn.id && last?.clientId && last.content.length === 1 && last.content[0].type === 'text')
      return { chat, turn: String(turn.id), client: String(last.clientId), text: String(last.content[0].text) }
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
export type OwnerMessage = Awaited<ReturnType<typeof latestOwnerMessage>>

export function permission(message: OwnerMessage, question: string) {
  const reply = /^<send_user_message_question_reply>\s*(\[.*\])\s*<\/send_user_message_question_reply>$/su.exec(message.text.trim())
  requirePreview(reply && message.chat && message.turn && message.client)
  const answers = JSON.parse(reply[1])
  requirePreview(Array.isArray(answers) && answers.length === 1 &&
    answers[0].question === question && answers[0].answer === acceptTrial)
  const [method, call, index] = JSON.parse(answers[0].questionItemId)
  requirePreview(method === 'request_user_input_async' && /^call_[a-zA-Z0-9_-]+$/.test(call) && index === 0)
  const questionId = digest({ chat: message.chat, call, index })
  const sourceId = digest({ chat: message.chat, turn: message.turn, client: message.client, questionId })
  return { questionId, sourceId, permitId: digest({ questionId, sourceId }) }
}
