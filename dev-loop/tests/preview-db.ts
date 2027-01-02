import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { ServerResponse } from 'node:http'
import { mock } from 'node:test'
import { Client } from 'pg'
import { listenPreview } from '../src/api/preview.js'
import { display } from '../src/cli/preview.js'
import { previewFiles } from '../src/contracts/preview.js'
import { digest } from '../src/operations/common.js'
import type { PreviewOutcome, PreviewRequest, PreviewSource, RecoveryProof } from '../src/operations/preview.js'
import { allRows, type Cluster } from './postgres.js'

const ref = () => digest({ id: randomUUID() })
export function approval(): PreviewRequest {
  const questionId = ref(), sourceId = ref()
  return { questionId, sourceId, permitId: digest({ questionId }), revision: ref(),
    head: 'a'.repeat(40), base: 'b'.repeat(40), mergeBase: 'c'.repeat(40),
    inputDigest: ref(), settingsDigest: ref(), model: 'simulation', files: previewFiles }
}

function complete(runId: string, input: PreviewRequest): PreviewOutcome {
  return { state: 'completed', threadId: randomUUID(), turnId: randomUUID(), totalTokens: null,
    result: { runId, inputDigest: input.inputDigest, findings: [], unchecked: [],
      files: input.files.map(({ path }) => ({ path, status: 'checked', reason: '' })) } }
}

// The server really committed, but the client cannot tell. Do not retry a write.
async function loseCommit(operation: () => Promise<unknown>) {
  const query = Client.prototype.query
  const failure = mock.method(Client.prototype, 'query', function (this: Client, ...args: unknown[]) {
    const result = Reflect.apply(query, this, args)
    if (args[0] !== 'COMMIT') return result
    return Promise.resolve(result).then(() => { throw new Error('lost COMMIT response') })
  })
  try { await assert.rejects(operation, { status: 503 }) } finally { failure.mock.restore() }
}

export async function loseResponse(status: 200 | 201, operation: () => Promise<unknown>) {
  const end = ServerResponse.prototype.end
  let dropped = false
  const failure = mock.method(ServerResponse.prototype, 'end', function (this: ServerResponse, ...args: unknown[]) {
    if (this.req.url?.startsWith('/preview/v1/') && this.statusCode === status) {
      dropped = true
      return this.destroy()
    }
    return Reflect.apply(end, this, args)
  })
  try {
    await assert.rejects(operation, { status: 503 })
    assert.equal(dropped, true)
  } finally { failure.mock.restore() }
}

// P3 / P5 use the same disposable database and launcher as the end-to-end mock.
export async function previewDb(pg: Cluster) {
  const baseline = await pg.withAdmin(allRows)
  let input = approval(), active = true, revoked = false
  let recovery: RecoveryProof | undefined
  const source: PreviewSource = {
    launcher: 'local-test', restoreId: 'initial', stillCurrent: () => active, bodyDigest: runId => digest({ runId }),
    current: async () => {
      if (revoked) throw new Error('synthetic-private-response')
      return input
    },
    recovery: async () => {
      if (!recovery) throw new Error('missing evidence')
      return recovery
    },
  }
  const setDeployment = (id: string, hold: boolean) => pg.withAdmin(db =>
    db.query('UPDATE deployment SET restore_id=$1,hold=$2 WHERE singleton', [id, hold]))
  const listeners: Awaited<ReturnType<typeof listenPreview>>[] = []
  async function open() {
    const listener = await listenPreview(pg.preview, source)
    listeners.push(listener)
    return listener
  }
  const conflict = { status: 409 }
  const stopped = { state: 'stopped', reason: 'not_sent' } as const
  try {
    const first = await open(), second = await open()
    assert.match(first.address, /^http:\/\/127\.0\.0\.1:\d+$/)
    const denied = await fetch(first.address + '/preview/v1/runs',
      { method: 'POST', headers: { authorization: 'Bearer synthetic-wrong' } })
    assert.equal(denied.status, 401)
    assert.doesNotMatch(await denied.text(), /synthetic-wrong/)

    const [left, right] = await Promise.all([first.start('same'), second.start('same')])
    assert.deepEqual([left.status, right.status].sort(), [200, 201])
    const [owner, other] = left.status === 201 ? [first, second] : [second, first]
    const { runId } = left
    assert.equal(right.runId, runId)
    await assert.rejects(other.beforeTurn(runId), conflict)
    await assert.rejects(other.finish(runId, stopped), conflict)
    await assert.rejects(other.start('different'), conflict)
    const original = input
    input = approval()
    await assert.rejects(other.start('busy'), conflict)
    input = original
    const attempts = await Promise.allSettled([owner.beforeTurn(runId), owner.beforeTurn(runId)])
    assert.equal(attempts.filter(a => a.status === 'fulfilled').length, 1)
    const result = complete(runId, input)
    await loseCommit(() => owner.finish(runId, result))
    assert.equal((await other.lookup('same')).state, 'completed')
    await owner.finish(runId, result)
    await assert.rejects(owner.finish(runId, stopped), conflict)
    await owner.stop()
    const restarted = await open()
    assert.equal((await restarted.start('same')).status, 200)
    await assert.rejects(restarted.start('new-request-same-answer'), conflict)
    await assert.rejects(restarted.beforeTurn(runId), conflict)
    const saved = (await restarted.show(runId)).result
    assert.ok(saved && 'files' in saved && saved.files.length === 2)
    input = { ...original, base: 'd'.repeat(40) }
    assert.equal((await restarted.show(runId)).state, 'stale')
    await restarted.stop()
    input = original
    assert.equal((await other.show(runId)).result, undefined)

    input = approval()
    const changed = await other.start('changed')
    const initialSettings = input.settingsDigest
    input = { ...input, settingsDigest: ref() }
    await assert.rejects(other.start('changed'), conflict)
    input = { ...input, settingsDigest: initialSettings }
    await assert.rejects(other.beforeTurn(changed.runId), conflict)
    await other.finish(changed.runId, stopped)

    input = approval()
    const ended = await other.start('http-finish')
    await other.beforeTurn(ended.runId)
    await loseResponse(200, () => other.finish(ended.runId, complete(ended.runId, input)))
    assert.equal((await other.lookup('http-finish')).state, 'completed')

    input = approval()
    const updated = await other.start('updated')
    await other.beforeTurn(updated.runId)
    input = { ...input, revision: ref() }
    await other.finish(updated.runId, complete(updated.runId, input))
    assert.equal((await other.show(updated.runId)).state, 'stopped')
    const row = await pg.withAdmin(db => db.query('SELECT result FROM preview_runs WHERE run_id=$1', [updated.runId]))
    assert.deepEqual(row.rows[0].result, { state: 'stopped', reason: 'stale' })

    input = approval()
    await loseResponse(201, () => other.start('lost'))
    const lost = await other.lookup('lost')
    assert.equal(lost.state, 'pending')
    assert.equal((await other.start('lost')).status, 200)
    await assert.rejects(other.beforeTurn(lost.runId), conflict)
    await assert.rejects(other.recover(lost.runId))
    await other.stop()
    const next = await open()
    recovery = { runId: lost.runId, restoreId: 'initial', childStopped: true, previousLauncherStopped: true,
      workPreserved: true, sourceId: ref() }
    await next.recover(lost.runId)
    assert.equal((await next.show(lost.runId)).reason, 'manual_stop')

    input = approval()
    const held = await next.start('hold')
    await setDeployment('initial', true)
    await assert.rejects(next.beforeTurn(held.runId), { status: 503 })
    await assert.rejects(next.finish(held.runId, stopped), { status: 503 })
    await setDeployment('restored', false)
    await assert.rejects(next.finish(held.runId, stopped), conflict)
    await setDeployment('initial', false)
    await assert.rejects(next.beforeTurn(held.runId), conflict)
    await next.finish(held.runId, stopped)

    input = approval()
    const stale = await next.start('revoked')
    revoked = true
    await assert.rejects(next.beforeTurn(stale.runId), conflict)
    const pending = await next.show(stale.runId)
    assert.equal(pending.reason, 'completion_unconfirmed')
    assert.equal(pending.request, undefined)
    assert.match(display(pending).next, /再送しない/)
    revoked = false
    await next.finish(stale.runId, stopped)
    assert.equal((await next.show(stale.runId)).request, undefined)
    input = approval()
    const expired = await next.start('expired')
    active = false
    await assert.rejects(next.beforeTurn(expired.runId), { status: 503 })
    active = true
    await assert.rejects(next.beforeTurn(expired.runId), conflict)
    await next.finish(expired.runId, stopped)

    input = approval()
    const disconnected = await next.start('disconnect')
    await loseCommit(() => next.beforeTurn(disconnected.runId))
    await assert.rejects(next.beforeTurn(disconnected.runId), conflict)
    await next.finish(disconnected.runId, stopped)
    input = approval()
    await loseCommit(() => next.start('commit'))
    const abandoned = await next.lookup('commit')
    assert.equal(abandoned.state, 'pending')
    await assert.rejects(next.beforeTurn(abandoned.runId), conflict)
    await next.stop()
    const recoveryApi = await open()
    recovery = { ...recovery, runId: abandoned.runId, sourceId: ref() }
    await recoveryApi.recover(abandoned.runId)
    input = approval()
    const unknown = await recoveryApi.start('unknown')
    await recoveryApi.beforeTurn(unknown.runId)
    await recoveryApi.finish(unknown.runId, { state: 'unknown', reason: 'disconnected' })
    await assert.rejects(recoveryApi.finish(unknown.runId, complete(unknown.runId, input)), conflict)
    await recoveryApi.stop()
    const finalApi = await open()
    input = approval()
    const hidden = await finalApi.lookup('unknown')
    assert.equal(hidden.reason, 'disconnected')
    assert.equal(hidden.request, undefined)
    assert.match(display(hidden).next, /再送しない/)
    await assert.rejects(finalApi.start('blocked'), conflict)
    await assert.rejects(finalApi.recover(unknown.runId), { status: 403 })
    recovery = { ...recovery, runId: unknown.runId, sourceId: ref() }
    const verified = recovery
    recovery = { ...verified, childStopped: false } as unknown as RecoveryProof
    await assert.rejects(finalApi.recover(unknown.runId), { status: 403 })
    recovery = verified
    await setDeployment('initial', true)
    await assert.rejects(finalApi.recover(unknown.runId), { status: 503 })
    await setDeployment('restored', false)
    await assert.rejects(finalApi.recover(unknown.runId), conflict)
    await assert.rejects(finalApi.start('old-restore'), conflict)
    await setDeployment('initial', false)
    await finalApi.recover(unknown.runId)
    assert.equal((await finalApi.show(unknown.runId)).state, 'stopped')
    const after = await pg.withAdmin(allRows)
    delete baseline.preview_runs
    delete after.preview_runs
    assert.deepEqual(after, baseline)
  } finally {
    await Promise.all(listeners.map(listener => listener.stop()))
    await setDeployment('initial', false)
  }
}
