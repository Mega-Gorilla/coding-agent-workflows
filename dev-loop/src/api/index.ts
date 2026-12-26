import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import swagger from '@fastify/swagger'
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { TSchema } from 'typebox'
import { Value } from 'typebox/value'
import {
  Id, PositiveInt, PrParam, RepoId, receiptResponses, statusResponses, strict, updateResponses, updates,
  type Body, type Op, type Service,
} from '../contracts/index.js'

const base = '/v1/repos/:repo_id/pulls/:pr'
const target = { repo_id: RepoId, pr: PrParam }
const params = strict(target)
const byId = strict({ ...target, id: Id })
const empty = strict({})
const unavailable = { error: 'unavailable' }
const invalid = { error: 'invalid_input' }

type Request = FastifyRequest<{ Params: { repo_id: string; pr: string; id?: string } }>

export async function makeApi(service: Service) {
  const app = Fastify({
    exposeHeadRoutes: false,
    routerOptions: { maxParamLength: 128 },
    // Parsing failures occur before route-level error handling and can echo the raw URL.
    frameworkErrors: (_error, _request, reply: FastifyReply) => reply.code(400).send(invalid),
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false, useDefaults: false } },
  }).withTypeProvider<TypeBoxTypeProvider>()
  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3', info: { title: 'Dev Loop', version: '1' },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
      security: [{ bearer: [] }],
    },
  })

  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'not_found' }))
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
    const token = /^Bearer ([^\s,]+)$/i.exec(req.headers.authorization ?? '')?.[1]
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
  await app.ready()
  return app
}
