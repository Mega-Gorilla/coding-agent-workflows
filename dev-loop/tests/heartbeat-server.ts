import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { TestContext } from 'node:test'
import type { SessionConnection } from '../src/cli/session-heartbeat.js'

// One private stdio connection. No sign-in, saved chats, model turns or extra subscriptions.
export async function appServer(t: TestContext, root: string, exe: string) {
  const dir = await mkdtemp(join(root, 'heartbeat-'))
  const env: NodeJS.ProcessEnv = { CODEX_HOME: dir, TEMP: dir, TMP: dir }
  for (const key of ['SYSTEMROOT', 'WINDIR', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'PATH',
    'COMSPEC', 'PATHEXT', 'SYSTEMDRIVE', 'PROGRAMFILES']) env[key] = process.env[key]
  const child = spawn(exe, ['app-server', '-c', 'analytics.enabled=false', '-c', 'check_for_update_on_startup=false'],
    { cwd: dir, env, windowsHide: true })
  const lost = new AbortController()
  const disconnect = () => lost.abort()
  const exited = new Promise<number | null>(resolve => child.once('close', resolve))
  child.once('error', disconnect).once('exit', disconnect)
  child.stdin.on('error', disconnect)
  child.stdout.on('error', disconnect).once('end', disconnect)
  child.stderr.resume()
  const lines = createInterface({ input: child.stdout })
  const listeners = new Set<(message: unknown) => void>()
  let seq = 0
  let pending: { id: number, finish: (ok: boolean, value?: unknown) => void } | undefined
  lines.on('line', line => {
    let msg
    try { msg = JSON.parse(line) } catch { return disconnect() }
    if (!msg || typeof msg !== 'object') return disconnect()
    if ('id' in msg) {
      if (pending && msg.id === pending.id)
        pending.finish('result' in msg && !('error' in msg) && !('method' in msg), msg.result)
    } else {
      for (const listener of listeners) listener(msg)
    }
  })

  // Calls are serial, including launch and the two observation-only probes.
  async function call(method: string, params: object, signal?: AbortSignal): Promise<unknown> {
    const cancel = AbortSignal.any([lost.signal, signal ?? AbortSignal.timeout(12_000)])
    cancel.throwIfAborted()
    assert.ok(!pending, 'overlapping App Server calls')
    const id = ++seq
    return new Promise((resolve, reject) => {
      const abort = () => finish(false)
      function finish(ok: boolean, value?: unknown) {
        cancel.removeEventListener('abort', abort)
        pending = undefined
        if (ok) resolve(value)
        else reject(new Error(method + ' failed or cancelled'))
      }
      pending = { id, finish }
      cancel.addEventListener('abort', abort, { once: true })
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
    })
  }

  async function close() {
    if (!child.stdin.writableEnded) child.stdin.end()
    const timer = setTimeout(() => child.kill(), 5000)
    try { return await exited } finally { clearTimeout(timer) }
  }
  t.after(async () => {
    const code = await close()
    lines.close()
    assert.equal(await realpath(dir), dir)
    await rm(dir, { recursive: true, maxRetries: 5 })
    assert.equal(code, 0)
    assert.equal(pending, undefined)
    assert.equal(listeners.size, 0)
  })

  await call('initialize', { clientInfo: { name: 'dl_heartbeat', title: 'DL heartbeat', version: '0.1' },
    capabilities: { experimentalApi: false } })
  child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n')
  async function start() {
    const result = await call('thread/start', { cwd: dir, ephemeral: true, approvalPolicy: 'never',
      sandbox: 'read-only', config: { web_search: 'disabled' } }) as { thread: { id: string } }
    assert.ok(typeof result.thread.id === 'string' && result.thread.id.length)
    return result.thread.id
  }
  const a = await start(), b = await start()
  assert.notEqual(a, b)
  const connection: SessionConnection = {
    closed: lost.signal,
    onNotification(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    request: call,
  }
  async function idle(threadId: string) {
    const result = await call('thread/read', { threadId, includeTurns: false }) as
      { thread: { id: string, status: { type: string } } }
    assert.ok(result.thread.id === threadId && result.thread.status.type === 'idle')
  }
  return { a, b, connection, idle, close }
}
