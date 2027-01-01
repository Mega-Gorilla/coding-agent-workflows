import type { Readable, Writable } from 'node:stream'

export type CodexStdio = { stdin: Writable, stdout: Readable }
export type Notification = { method: string, params: Record<string, unknown> }

export function send(io: CodexStdio, message: object) {
  io.stdin.write(JSON.stringify(message) + '\n')
}

// Codex uses newline-delimited JSON. Bound incomplete lines before decoding,
// including when a peer never sends a newline or splits a UTF-8 character.
export function listen(io: CodexStdio, response: (id: number, result: unknown) => void,
                       notify: (message: Notification, bytes: number) => void, close: (eof: boolean) => void) {
  const line = Buffer.alloc(512 * 1024)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let length = 0, closed = false

  function dispatch(size: number) {
    const msg = JSON.parse(decoder.decode(line.subarray(0, size)))
    if (!msg || typeof msg !== 'object' || 'error' in msg) throw new Error()
    if ('method' in msg && 'id' in msg) {
      // Server requests have their own id space, even while our reply is pending.
      if (Number.isSafeInteger(msg.id) || typeof msg.id === 'string') {
        if (msg.method === 'item/commandExecution/requestApproval' || msg.method === 'item/fileChange/requestApproval')
          send(io, { id: msg.id, result: { decision: 'decline' } })
        else send(io, { id: msg.id, error: { code: -32601, message: 'Server requests disabled' } })
      }
      throw new Error()
    }
    if ('id' in msg && Number.isSafeInteger(msg.id) && 'result' in msg) response(msg.id, msg.result)
    else if (!('id' in msg) && !('result' in msg) && typeof msg.method === 'string' &&
             msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)) notify(msg, size)
    else throw new Error()
  }

  function data(chunk: Buffer) {
    try {
      let start = 0
      while (!closed && start < chunk.length) {
        const lf = chunk.indexOf(10, start)
        const end = lf === -1 ? chunk.length : lf
        if (length + end - start > line.length) throw new Error()
        length += chunk.copy(line, length, start, end)
        if (lf === -1) return
        const size = length
        length = 0
        dispatch(size)
        start = end + 1
      }
    } catch {
      stop()
    }
  }

  function stop(eof = false) {
    if (closed) return
    closed = true
    io.stdout.off('data', data)
    close(eof)
  }
  const lost = () => stop()
  io.stdin.on('error', lost)
  io.stdout.on('error', lost).once('close', lost).once('end', () => stop(length === 0)).on('data', data)
  return lost
}
