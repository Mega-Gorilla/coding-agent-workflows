import { randomUUID } from 'node:crypto'
import { writeSync } from 'node:fs'
import { text } from 'node:stream/consumers'
import { parseArgs } from 'node:util'
import type { TSchema } from 'typebox'
import { Value } from 'typebox/value'
import {
  Id, PositiveInt, PrParam, RepoId, receiptResponses, statusResponses, updateResponses, updates,
} from '../contracts/index.js'

class Unavailable extends Error {}

function options() {
  const string = { type: 'string' } as const
  const { values, tokens } = parseArgs({
    options: { repo: string, pr: string, op: string, id: string, command: string },
    tokens: true,
  })
  // All options are single-valued. parseArgs otherwise keeps the last one.
  if (tokens.length !== Object.keys(values).length) throw new Error()

  const { repo, pr, op, id, command } = values
  const { DL_URL: url, DL_TOKEN: token } = process.env
  const port = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(url ?? '')?.[1]
  if (!port || Number(port) > 65535 || !token || /[\s,]/.test(token) ||
      !Value.Check(RepoId, repo) || !Value.Check(PrParam, pr) || !Value.Check(PositiveInt, Number(pr)) ||
      (id !== undefined && !Value.Check(Id, id)) ||
      (command !== undefined && !Value.Check(Id, command))) {
    throw new Error()
  }
  if (op === 'receipt') {
    if (Boolean(id) === Boolean(command)) throw new Error()
  } else if (command || Boolean(id) !== (op === 'result')) throw new Error()
  return { base: url + '/v1/repos/' + repo + '/pulls/' + pr + '/', token, op, id, command }
}

async function main() {
  const { base, token, op, id, command } = options()
  async function send(path: string, responses: Record<number, TSchema>, body?: string) {
    const headers = new Headers({ authorization: 'Bearer ' + token })
    if (body) headers.set('content-type', 'application/json')
    let response: Response, data: unknown
    try {
      response = await fetch(base + path, {
        method: body ? 'POST' : 'GET', headers, body, redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      })
      data = await response.json()
    } catch {
      throw new Unavailable()
    }
    if (!responses[response.status] || !Value.Check(responses[response.status], data)) throw new Unavailable()
    if (!response.ok || (typeof data === 'object' && data && 'outcome' in data && data.outcome === 'rejected')) {
      process.exitCode = 1
    }
    return data
  }

  if (op === 'status') return send('status', statusResponses)
  if (op === 'receipt') {
    return send(id ? 'receipts/' + id : 'receipts?command_id=' + command, receiptResponses)
  }

  const update = updates.find(route => route.op === op)
  if (!update) throw new Error()
  const body: unknown = JSON.parse(await text(process.stdin))
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error()
  const supplied = 'command_id' in body
  const command_id = supplied ? body.command_id : randomUUID()
  if (!Value.Check(Id, command_id)) throw new Error()

  // Hand the caller the ID before any write can reach the API.
  writeSync(2, JSON.stringify({ command_id }) + '\n')
  try {
    return await send(update.path.replace(':id', id ?? ''), updateResponses, JSON.stringify({ ...body, command_id }))
  } catch (error) {
    if (!(error instanceof Unavailable)) throw error
    // A lookup cannot prove the original content of a caller-supplied ID.
    writeSync(2, JSON.stringify({ lookup: command_id }) + '\n')
    if (supplied) process.exitCode = 1
    return send('receipts?command_id=' + command_id, receiptResponses)
  }
}

try {
  console.log(JSON.stringify(await main()))
} catch (error) {
  console.error(JSON.stringify({ error: error instanceof Unavailable ? 'unavailable' : 'invalid_input' }))
  process.exitCode = 1
}
