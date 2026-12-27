import { Readable } from 'node:stream'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import swagger from '@fastify/swagger'
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { TSchema } from 'typebox'
import { Value } from 'typebox/value'
import {
  Id, PositiveInt, PrParam, RepoId, receiptResponses, statusResponses, strict, updateResponses, updates,
  type Body, type Op, type Service,
} from '../contracts/index.js'
import {
  BrowsePage, FileParams, HistoryParams, Uuid, browseErrors, digestHeader, fileLimits, fileQuery, fileResponse,
  formatHeader, historyQuery, validDownload, validError, validPage, type Browse, type BrowseSelection, type Download,
} from '../contracts/browse.js'
import { Fault } from '../operations/common.js'

const repository = '/v1/repos/:repo_id'
const base = repository + '/pulls/:pr'
const target = { repo_id: RepoId, pr: PrParam }
const params = strict(target)
const byId = strict({ ...target, id: Id })
const empty = strict({})
const unavailable = { error: 'unavailable' }
const invalid = { error: 'invalid_input' }

type Request = FastifyRequest<{ Params: { repo_id: string; pr: string; id?: string } }>

function bearer(req: FastifyRequest) {
  return /^Bearer ([^\s,]+)$/i.exec(req.headers.authorization ?? '')?.[1]
}

function sendFile(reply: FastifyReply, file: Download) {
  function current() {
    try { return !file.stillCurrent || file.stillCurrent() === true } catch { return false }
  }
  if (!validDownload(file) || !current()) return reply.code(503).send(unavailable)
  const timeout = setTimeout(() => reply.raw.destroy(), fileLimits.timeout)
  reply.raw.once('close', () => clearTimeout(timeout))
  function* chunks() {
    for (let offset = 0; offset < file.bytes.length; offset += 65536) {
      if (!current()) {
        // Never append JSON to a partial attachment. The receiver verifies
        // the complete length and digest before using any of these bytes.
        reply.raw.destroy()
        return
      }
      yield file.bytes.subarray(offset, offset + 65536)
    }
  }
  return reply.headers({
    'content-type': 'application/octet-stream', 'content-disposition': 'attachment',
    'content-length': file.bytes.length, [formatHeader]: file.format, [digestHeader]: file.sha256,
  }).send(Readable.from(chunks(), { objectMode: false }))
}

export async function makeApi(service: Service, browse?: Browse) {
  const app = Fastify({
    exposeHeadRoutes: false,
    routerOptions: { maxParamLength: 128 },
    // Parsing failures occur before route-level error handling and can echo the raw URL.
    frameworkErrors: (_error, _request, reply: FastifyReply) => reply.header('cache-control', 'no-store').code(400).send(invalid),
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false, useDefaults: false } },
  }).withTypeProvider<TypeBoxTypeProvider>()
  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3', info: { title: 'Dev Loop', version: '1' },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
      security: [{ bearer: [] }],
    },
  })

  app.setNotFoundHandler((_req, reply) => reply.header('cache-control', 'no-store').code(404).send({ error: 'not_found' }))
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof Error && 'statusCode' in error &&
        typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500) {
      return reply.code(400).send(invalid)
    }
    return reply.code(503).send(unavailable)
  })

  async function run(
    req: Request, reply: FastifyReply, op: Op, responses: Record<number, TSchema>,
    values: { body?: Body; command?: string } = {},
  ) {
    const token = bearer(req)
    if (!token) return reply.code(401).send({ error: 'unauthorized' })
    const pr = Number(req.params.pr)
    if (!Value.Check(PositiveInt, pr)) return reply.code(400).send(invalid)

    const { status, data } = await service({ ...req.params, ...values, pr, op, token })
    // Fastify's serializer can silently coerce values or omit undeclared fields.
    if (!responses[status] || !Value.Check(responses[status], data)) {
      return reply.code(503).send(unavailable)
    }
    return reply.code(status).send(data)
  }

  for (const { op, path, body } of updates) {
    app.post(base + '/' + path, {
      schema: { params: path.includes(':id') ? byId : params, querystring: empty, body, response: updateResponses },
    }, (req, reply) => run(req, reply, op, updateResponses, { body: req.body }))
  }
  app.get(base + '/receipts/:id', {
    schema: { params: byId, querystring: empty, response: receiptResponses },
  }, (req, reply) => run(req, reply, 'receipt', receiptResponses))
  app.get(base + '/receipts', {
    schema: { params, querystring: strict({ command_id: Id }), response: receiptResponses },
  }, (req, reply) => run(req, reply, 'receipt', receiptResponses, { command: req.query.command_id }))
  app.get(base + '/status', {
    schema: { params, querystring: empty, response: statusResponses },
  }, (req, reply) => run(req, reply, 'status', statusResponses))

  async function onRequest(req: FastifyRequest, reply: FastifyReply) {
    reply.header('cache-control', 'no-store')
    if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) {
      return reply.code(400).send(invalid)
    }
    // The default query parser tolerates malformed percent escapes.
    try { decodeURIComponent(req.url) } catch { return reply.code(400).send(invalid) }
  }

  async function read(req: FastifyRequest, reply: FastifyReply, repo_id: string, selection?: BrowseSelection) {
    if (!selection) return reply.code(400).send(invalid)
    const token = bearer(req)
    if (!token) return reply.code(401).send({ error: 'unauthorized' })
    if (!browse) return reply.code(503).send(unavailable)
    const controller = new AbortController()
    reply.raw.once('close', () => controller.abort())
    try {
      const result = await browse({ repo_id, token, ...selection, signal: controller.signal })
      if (selection.op === 'file' && 'bytes' in result) return sendFile(reply, result)
      if (selection.op === 'history' && validPage(result, selection.query.limit)) return reply.send(result)
    } catch (error) {
      if (error instanceof Fault && validError(error.status, { error: error.code })) {
        return reply.code(error.status).send({ error: error.code })
      }
    }
    return reply.code(503).send(unavailable)
  }

  app.get(repository + '/history', {
    onRequest, schema: { params: strict({ repo_id: RepoId }), querystring: HistoryParams,
      response: { ...browseErrors, 200: BrowsePage } },
  }, (req, reply) => {
    const query = historyQuery(req.query)
    return read(req, reply, req.params.repo_id, query && { op: 'history', query })
  })
  app.get(repository + '/files/:file_id', {
    onRequest, schema: { params: strict({ repo_id: RepoId, file_id: Uuid }), querystring: FileParams,
      response: { ...browseErrors, 200: fileResponse } },
  }, (req, reply) => {
    const query = fileQuery(req.query)
    return read(req, reply, req.params.repo_id, query && { op: 'file', file_id: req.params.file_id, query })
  })
  await app.ready()
  return app
}
