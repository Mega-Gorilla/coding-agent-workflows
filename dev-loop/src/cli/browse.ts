import { Value } from 'typebox/value'
import {
  Uuid, digestHeader, fileLimits, fileQuery, fileResponse, formatHeader, historyQuery,
  validDownload, validError, validPage,
} from '../contracts/browse.js'

export function browseOptions(op: 'history' | 'file', args: Record<string, string>) {
  const { file, ...filters } = args
  const raw = Object.fromEntries(Object.entries(filters).map(([key, value]) =>
    [key === 'receipt' ? 'receipt_id' : key.replace('-', '_'), value]))
  const params = new URLSearchParams(raw)
  if (op === 'history') {
    const query = historyQuery(raw)
    if (!query || file !== undefined) throw new Error()
    return { op, path: '/history?' + params, limit: query.limit }
  }
  if (!Value.Check(Uuid, file) || !fileQuery(raw)) throw new Error()
  return { op, path: '/files/' + file + '?' + params }
}

// Keep the unverified bytes private to this process. Neither a partial read
// nor a failed digest can put any of the attachment on stdout.
async function receive({ headers, body }: Response, signal: AbortSignal) {
  const format = headers.get(formatHeader), sha256 = headers.get(digestHeader)
  const length = headers.get('content-length')
  if (!body || headers.has('content-encoding') || headers.get('content-type') !== 'application/octet-stream' ||
      headers.get('content-disposition') !== 'attachment' ||
      !Value.Check(fileResponse.headers[formatHeader], format) ||
      !Value.Check(fileResponse.headers[digestHeader], sha256) ||
      !length || !/^(0|[1-9][0-9]*)$/.test(length) ||
      Number(length) > (format === 'jsonl' ? fileLimits.expanded : fileLimits.stored)) {
    throw new Error()
  }
  const bytes = Buffer.alloc(Number(length))
  try {
    let offset = 0
    for await (const chunk of body) {
      if (offset + chunk.length > bytes.length) throw new Error()
      bytes.set(chunk, offset)
      offset += chunk.length
    }
    if (offset !== bytes.length || !validDownload({ bytes, format, sha256 })) throw new Error()
    signal.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      process.stdout.once('error', reject)
      process.stdout.write(bytes, error => error ? reject(error) : resolve())
    })
  } finally {
    bytes.fill(0)
  }
}

export async function browse(base: string, token: string, request: ReturnType<typeof browseOptions>) {
  const file = request.op === 'file'
  if (file && process.stdout.isTTY) {
    process.exitCode = 1
    console.error(JSON.stringify({ error: 'redirect_required' }))
    return
  }
  const signal = AbortSignal.timeout(file ? fileLimits.timeout : 10_000)
  const response = await fetch(base + request.path, {
    headers: { authorization: 'Bearer ' + token, 'accept-encoding': 'identity' }, redirect: 'error', signal,
  })
  try {
    if (file && response.status === 200) return await receive(response, signal)
    if (response.headers.get('content-type')?.split(';')[0] !== 'application/json') throw new Error()
    const data: unknown = await response.json()
    if (!file && response.status === 200 && validPage(data, request.limit)) return data
    if (!validError(response.status, data)) throw new Error()
    process.exitCode = 1
    if (file) console.error(JSON.stringify(data))
    else return data
  } finally {
    if (!response.bodyUsed) await response.body?.cancel()
  }
}
