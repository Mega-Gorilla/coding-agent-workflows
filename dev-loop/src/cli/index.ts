import { randomUUID } from 'node:crypto'
import { writeSync } from 'node:fs'
import { text } from 'node:stream/consumers'
import { parseArgs } from 'node:util'
import type { TSchema } from 'typebox'
import { Value } from 'typebox/value'
import {
  Id, PositiveInt, PrParam, Receipt, RepoId, ReviewLaunch, receiptResponses, statusResponses, updateResponses, updates,
} from '../contracts/index.js'
import { browse, browseOptions } from './browse.js'

class Unavailable extends Error {}

function options() {
  const string = { type: 'string' } as const
  const { values, tokens } = parseArgs({
    options: {
      repo: string, pr: string, op: string, id: string, command: string,
      issue: string, from: string, to: string, actor: string, kind: string, answer: string, state: string,
      'run-kind': string, 'run-id': string, q: string, limit: string, after: string, receipt: string, file: string,
    },
    tokens: true,
  })
  // All options are single-valued. parseArgs otherwise keeps the last one.
  if (tokens.length !== Object.keys(values).length) throw new Error()

  const { repo, op, ...args } = values
  const { DL_URL: url, DL_TOKEN: token } = process.env
  const port = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(url ?? '')?.[1]
  if (!port || Number(port) > 65535 || !token || /[\s,]/.test(token) ||
      !Value.Check(RepoId, repo)) throw new Error()
  const base = url + '/v1/repos/' + repo
  if (op === 'history' || op === 'file') return { base, token, read: browseOptions(op, args) }
  const { pr, id, command, ...extra } = args
  if (Object.keys(extra).length || !Value.Check(PrParam, pr) || !Value.Check(PositiveInt, Number(pr)) ||
      (id !== undefined && !Value.Check(Id, id)) ||
      (command !== undefined && !Value.Check(Id, command))) {
    throw new Error()
  }
  const update = updates.find(route => route.op === op)
  if (op === 'receipt') {
    if (Boolean(id) === Boolean(command)) throw new Error()
  } else if (command || Boolean(id) !== Boolean(update?.path.includes(':id'))) throw new Error()
  return { base: base + '/pulls/' + pr + '/', repo, pr: Number(pr), token, op, id, command, update }
}

// The test launcher has no subprocess or posting capability.
function simulateLaunch() {
  writeSync(2, JSON.stringify({ review_launch: 'simulated' }) + '\n')
}

async function main() {
  const parsed = options()
  if (parsed.read) {
    try { return await browse(parsed.base, parsed.token, parsed.read) }
    catch { throw new Unavailable() }
  }
  const { base, repo, pr, token, op, id, command, update } = parsed
  async function send(path: string, responses: Record<number, TSchema>, body?: object) {
    const headers = new Headers({ authorization: 'Bearer ' + token })
    if (body) headers.set('content-type', 'application/json')
    let response: Response, data: unknown
    try {
      response = await fetch(base + path, {
        method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body), redirect: 'error',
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
    if (op === 'review_launch') {
      // A replay or lookup can describe a grant, but cannot exercise it.
      if (body && response.status === 201) {
        if (!Value.Check(ReviewLaunch, body) || !Value.Check(Receipt, data) ||
            data.outcome !== 'accepted' || data.duplicate || data.operation !== op ||
            data.repo_id !== repo || data.pr !== pr || data.review_id !== id ||
            data.command_id !== body.command_id || data.target_epoch !== body.target_epoch ||
            data.attempt_id !== body.attempt_id || data.launch_ref !== body.launch_ref || !data.execution_id) {
          throw new Unavailable()
        }
        simulateLaunch()
      } else {
        writeSync(2, JSON.stringify({ review_launch: 'observed' }) + '\n')
      }
    }
    return data
  }

  if (op === 'status') return send('status', statusResponses)
  if (op === 'receipt') {
    return send(id ? 'receipts/' + id : 'receipts?command_id=' + command, receiptResponses)
  }

  if (!update) throw new Error()
  const body: unknown = JSON.parse(await text(process.stdin))
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error()
  const supplied = 'command_id' in body
  const command_id = supplied ? body.command_id : randomUUID()
  if (!Value.Check(Id, command_id)) throw new Error()

  // Hand the caller the ID before any write can reach the API.
  writeSync(2, JSON.stringify({ command_id }) + '\n')
  try {
    return await send(update.path.replace(':id', id ?? ''), updateResponses, { ...body, command_id })
  } catch (error) {
    if (!(error instanceof Unavailable)) throw error
    // A lookup cannot prove the original content of a caller-supplied ID.
    writeSync(2, JSON.stringify({ lookup: command_id }) + '\n')
    if (supplied) process.exitCode = 1
    return send('receipts?command_id=' + command_id, receiptResponses)
  }
}

try {
  const result = await main()
  if (result !== undefined) console.log(JSON.stringify(result))
} catch (error) {
  console.error(JSON.stringify({ error: error instanceof Unavailable ? 'unavailable' : 'invalid_input' }))
  process.exitCode = 1
}
