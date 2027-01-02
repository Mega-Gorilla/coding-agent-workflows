import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { listen, send } from '../src/adapters/codex-stdio.js'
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
  child.stderr.resume()
  const listeners = new Set<(message: unknown) => void>()
  let seq = 0
  let pending: { id: number, finish: (ok: boolean, value?: unknown) => void } | undefined
  const stop = listen(child, (id, result) => {
    if (pending?.id === id) pending.finish(true, result)
  }, msg => {
    for (const listener of listeners) listener(msg)
  }, disconnect)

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
      send(child, { id, method, params })
    })
  }

  async function close() {
    if (!child.stdin.writableEnded) child.stdin.end()
    const timer = setTimeout(() => child.kill(), 5000)
    try { return await exited } finally { clearTimeout(timer) }
  }
  t.after(async () => {
    const code = await close()
    stop()
    assert.equal(await realpath(dir), dir)
    await rm(dir, { recursive: true, maxRetries: 5 })
    assert.equal(code, 0)
    assert.equal(pending, undefined)
    assert.equal(listeners.size, 0)
  })

  await call('initialize', { clientInfo: { name: 'dl_heartbeat', title: 'DL heartbeat', version: '0.1' },
    capabilities: { experimentalApi: false } })
  send(child, { method: 'initialized' })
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
