import { randomBytes } from 'node:crypto'
import { request } from 'node:http'
import Fastify, { type FastifyReply } from 'fastify'
import { Pool, type ClientConfig } from 'pg'
import { Value } from 'typebox/value'
import { previewGuard } from '../adapters/migrations.js'
import { Uuid } from '../contracts/browse.js'
import { Id } from '../contracts/index.js'
import { digest, Fault } from '../operations/common.js'
import {
  previewOperations, type PreviewSource, type PreviewOutcome, type PreviewView, type Reservation,
} from '../operations/preview.js'

type Response = { status: number, body: string }
type Ticket = { method: string, path: string, invoke: () => Promise<Response> }
type Launch = Reservation & { phase: 'new' | 'checking' | 'confirmed', finishDigest?: string }

// Never use a process-wide proxy or follow a redirect with this credential.
function localRequest(url: string, method: string, authorization: string) {
  return new Promise<Response>((resolve, reject) => {
    const req = request(url, { method, agent: false, headers: { authorization },
      signal: AbortSignal.timeout(30_000) }, res => {
      let body = ''
      res.setEncoding('utf8').on('error', reject)
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
    })
    req.on('error', reject).end()
  })
}

// The listener and its trusted launcher live in the same process. One random
// credential names exactly one operation. HTTP never carries caller-supplied
// permission, target, model output, or evidence for clearing a blocked slot.
export async function listenPreview(config: ClientConfig, source: PreviewSource) {
  const tickets = new Map<string, Ticket>()
  const launches = new Map<string, Launch>()
  const pool = new Pool({ ...config, max: 2, connectionTimeoutMillis: 5000 })
  const app = Fastify({ exposeHeadRoutes: false, bodyLimit: 1,
    frameworkErrors: (_error, _req, reply: FastifyReply) => reply.code(400).send({ error: 'invalid_input' }) })
  const unavailable = () => new Fault(503, 'unavailable')
  let closing: Promise<void> | undefined
  let release: (() => Promise<void>) | undefined
  let address: string
  function available() {
    try {
      if (!closing && (!source.stillCurrent || source.stillCurrent() === true)) return
    } catch { /* A missing local observation is not an authorization. */ }
    throw unavailable()
  }
  function stop() {
    tickets.clear()
    launches.clear()
    return closing ??= app.close().finally(() => pool.end()).finally(() => release?.())
  }
  function lost() { void stop().catch(() => { process.exitCode = 1 }) }
  pool.on('error', lost)

  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'not_found' }))
  app.setErrorHandler((_err, _req, reply) => reply.code(400).send({ error: 'invalid_input' }))
  app.route({ method: ['GET', 'POST'], url: '/preview/v1/*', handler: async (req, reply) => {
    reply.header('cache-control', 'no-store')
    const credential = req.headers.authorization ?? ''
    const ticket = tickets.get(credential)
    if (!ticket || ticket.method !== req.method || ticket.path !== req.url ||
        req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0)
      return reply.code(401).send({ error: 'unauthorized' })
    tickets.delete(credential)
    try {
      available()
      const { status, body } = await ticket.invoke()
      available()
      return reply.code(status).type('application/json').send(body)
    } catch (error) {
      const fault = error instanceof Fault ? error : unavailable()
      return reply.code(fault.status).send({ error: fault.code })
    }
  } })

  async function call<T>(method: 'GET' | 'POST', route: string,
                         perform: (operations: ReturnType<typeof previewOperations>) => Promise<T>,
                         status: (value: T) => number = () => 200) {
    const operations = previewOperations(pool, source, available)
    const path = '/preview/v1/' + route
    const authorization = 'Bearer ' + randomBytes(32).toString('hex')
    let receipt: (Response & { value: T }) | undefined
    let failure: Fault | undefined
    tickets.set(authorization, { method, path, invoke: async () => {
      try {
        const value = await perform(operations)
        operations.verify()
        return receipt = { value, status: status(value), body: JSON.stringify(value) }
      } catch (error) {
        failure = error instanceof Fault ? error : unavailable()
        throw failure
      }
    } })
    try {
      available()
      const response = await localRequest(address + path, method, authorization)
      operations.verify()
      if (failure) throw failure
      if (!receipt || response.status !== receipt.status || response.body !== receipt.body) throw unavailable()
      return receipt.value
    } catch (error) {
      throw error instanceof Fault ? error : unavailable()
    } finally {
      tickets.delete(authorization)
    }
  }

  async function start(requestId: string) {
    if (!Value.Check(Id, requestId)) throw new Fault(400, 'invalid_input')
    const result = await call('POST', 'runs', operations => operations.start(requestId), r => r.status)
    // Only receipt of the complete initial 201 arms a turn, never a lookup
    // or an INSERT whose COMMIT or HTTP response was lost.
    if (result.status === 201) launches.set(result.runId, { ...result.reservation, phase: 'new' })
    return { status: result.status, runId: result.runId, bodyDigest: result.reservation?.request.bodyDigest }
  }

  async function beforeTurn(runId: string) {
    const launch = launches.get(runId)
    if (!launch || launch.phase !== 'new' || launch.finishDigest) throw new Fault(409, 'conflict')
    launch.phase = 'checking'
    await call('GET', 'runs/' + runId, operations => operations.run(runId, { op: 'check', reservation: launch }))
    if (launches.get(runId) !== launch || launch.finishDigest) throw unavailable()
    launch.phase = 'confirmed'
  }

  async function finish(runId: string, outcome: PreviewOutcome) {
    const launch = launches.get(runId)
    if (!launch || (outcome.state === 'completed' && launch.phase !== 'confirmed')) throw new Fault(409, 'conflict')
    const finishDigest = digest(outcome)
    if (launch.finishDigest && launch.finishDigest !== finishDigest) throw new Fault(409, 'conflict')
    launch.finishDigest = finishDigest
    const action = { op: 'finish' as const, reservation: launch, outcome: structuredClone(outcome) }
    await call('POST', 'runs/' + runId + '/finish', operations => operations.run(runId, action))
  }

  async function recover(runId: string) {
    if (!Value.Check(Uuid, runId)) throw new Fault(400, 'invalid_input')
    if (launches.has(runId)) throw new Fault(409, 'conflict')
    await call('POST', 'runs/' + runId + '/finish', operations => operations.run(runId, { op: 'recover' }))
  }

  async function read(id: string, op: 'show' | 'lookup'): Promise<PreviewView> {
    if (!Value.Check(op === 'lookup' ? Id : Uuid, id)) throw new Fault(400, 'invalid_input')
    const route = (op === 'lookup' ? 'requests/' : 'runs/') + id
    const result = await call('GET', route, operations => operations.run(id, { op }))
    if (result === true) throw unavailable()
    return result
  }

  try {
    release = await previewGuard(config, lost)
    available()
    address = await app.listen({ host: '127.0.0.1', port: 0 })
    return { address, start, beforeTurn, finish, recover, stop,
      next: (previous: string | null, expected?: string) =>
        call('GET', 'next/' + (previous ?? 'first'), op => op.next(previous, expected)),
      show: (id: string) => read(id, 'show'), lookup: (id: string) => read(id, 'lookup') }
  } catch {
    await stop()
    throw unavailable()
  }
}
