import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, isAbsolute, join } from 'node:path'
import { test } from 'node:test'
import { listen, send } from '../src/adapters/codex-stdio.js'
import { build, modelConfig, modelEnv, reviewSettings } from '../src/adapters/preview-model.js'
import { PreviewResult } from '../src/contracts/preview.js'

// Explicit Windows probe. One installed CLI, a private home and two fresh
// threads. Only an unauthenticated, loopback-only provider receives the input.
test('P2: no tools, inherited input or retries after HTTP 503 and a truncated stream', async t => {
  const { DL_CODEX_EXE: exe, DL_TMP: tmp } = process.env
  assert.ok(process.platform === 'win32' && exe && isAbsolute(exe) && tmp && isAbsolute(tmp))
  assert.equal(await realpath(exe), exe)
  assert.equal(await realpath(tmp), tmp)
  assert.equal(createHash('sha256').update(await readFile(exe)).digest('hex'), build)
  const root = await mkdtemp(join(tmp, 'preview-'))
  const home = join(root, 'home'), cwd = join(root, 'empty'), temp = join(root, 'temp')
  t.after(async () => {
    assert.equal(dirname(root), tmp)
    assert.equal(await realpath(root), root)
    await rm(root, { recursive: true, maxRetries: 5 })
  })
  for (const path of [home, cwd, temp]) await mkdir(path)
  const marker = randomUUID()
  const credential = join(root, 'private.txt'), instructions = join(root, 'AGENTS.md')
  for (const file of [credential, instructions]) await writeFile(file, marker)
  const env = modelEnv(home, temp)
  assert.deepEqual(Object.keys(env).sort(), ['APPDATA', 'CODEX_HOME', 'LOCALAPPDATA', 'PATH', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE'])
  const { model, modelProvider, effort } = reviewSettings
  const failures = ['503', 'truncated']
  const observed: { failure: string, tools: number, anonymous: boolean, input: boolean }[] = []
  const ended: string[] = [], turns: string[] = [], threads: string[] = []
  const prompt = () => 'Synthetic trial ' + failures[ended.length]
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString()
      const headers = JSON.stringify(req.headers)
      const failure = failures[ended.length]
      const record = { failure, tools: -1, anonymous: !/authorization|cookie|api-key|chatgpt-account-id/i.test(headers), input: false }
      observed.push(record)
      try {
        const body = JSON.parse(raw)
        if (body.tools === undefined) record.tools = 0
        else if (Array.isArray(body.tools)) record.tools = body.tools.length
        record.input = req.url === '/v1/responses' && req.method === 'POST' && body.model === model &&
          raw.includes(prompt()) && !(headers + raw).includes(marker) && !raw.includes('AGENTS.md instructions for')
      } catch { /* Fail closed without logging private headers or messages. */ }
      if (failure === '503') res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":{"message":"Unavailable"}}')
      else res.writeHead(200, { 'content-type': 'text/event-stream' })
        .end('data: {"type":"response.created","response":{"id":"r1"}}\n\n')
    })
  })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const provider = 'requires_openai_auth = false\nbase_url = "http://127.0.0.1:' + address.port + '/v1"'
  const config = modelConfig.replace('requires_openai_auth = true', provider)
  assert.ok(config.includes(provider))
  await writeFile(join(home, 'config.toml'), config)
  const child = spawn(exe, ['app-server', '--stdio', '--strict-config'], { cwd, env, windowsHide: true })
  child.stderr.resume()
  const exit = new Promise<number | null>(resolve => child.once('close', resolve))
  child.once('error', () => child.stdout.destroy())
  const timer = setTimeout(() => child.kill(), 30_000)
  let id = 0
  function call(method: string, params: object) { send(child, { id: ++id, method, params }) }
  function start() {
    call('thread/start', { model, modelProvider, cwd, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only',
      config: { model_reasoning_effort: effort, web_search: 'disabled' } })
  }
  // Keep listening through each failed turn so that a client-side disconnect
  // cannot mask an internal HTTP retry. Count every request, including extras.
  listen(child, (reply, value) => {
    assert.equal(reply, id)
    if (reply === 1) {
      send(child, { method: 'initialized' })
      start()
    } else if (reply % 2 === 0) {
      const { thread } = value as { thread: { id: string } }
      threads.push(thread.id)
      call('turn/start', { threadId: thread.id, model, effort, input: [{ type: 'text', text: prompt() }], outputSchema: PreviewResult })
    } else {
      turns.push((value as { turn: { id: string } }).turn.id)
    }
  }, ({ method, params }) => {
    if (method !== 'turn/completed') return
    const turn = params.turn as { id: string, status: string }
    assert.equal(params.threadId, threads.at(-1))
    assert.equal(turn.id, turns.at(-1))
    ended.push(turn.status)
    if (ended.length < failures.length) start()
    else child.stdin.end()
  }, () => child.stdin.end())
  call('initialize', { clientInfo: { name: 'dl_preview', version: '0.1' }, capabilities: { experimentalApi: false } })
  const code = await exit
  clearTimeout(timer)
  assert.equal(code, 0)
  assert.deepEqual(observed, failures.map(failure => ({ failure, tools: 0, anonymous: true, input: true })))
  assert.deepEqual(ended, ['failed', 'failed'])
  assert.equal(new Set(threads).size, 2)
  assert.equal(new Set(turns).size, 2)
  assert.deepEqual(await readdir(cwd), [])
  for (const file of [credential, instructions]) assert.ok(await readFile(file, 'utf8') === marker)
  t.diagnostic('2 failed turns, 2 loopback requests, 0 retries, 0 tools, 0 files in the working directory')
})
