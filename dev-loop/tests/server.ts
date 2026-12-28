import assert from 'node:assert/strict'
import { Pool, type ClientConfig } from 'pg'
import { childClock } from '../src/adapters/clock-ipc.js'
import { listen } from '../src/api/server.js'
import { assignment } from '../src/operations/assignments.js'
import { bindClock } from '../src/operations/time.js'
import type { Amendment, UserDecision, Snapshot } from '../src/rules/sources.js'
import type { Status } from '../src/contracts/index.js'
import { claimToken, current, Fixtures, repo } from './fixtures.js'

const sources = new Fixtures()
const clock = childClock()
let server: Awaited<ReturnType<typeof listen>> | undefined
let leases: Pool | undefined
async function stop() {
  const pool = leases
  leases = undefined
  await Promise.all([server?.stop(), pool?.end()])
}
type Message = { db: ClientConfig, decisions: [string, UserDecision][], target: Snapshot, root?: string }
  | Pick<Fixtures, 'plans' | 'launchers' | 'reviews' | 'reports' | 'claims'>
  | { decision: UserDecision } | { status: Status, item: Amendment } | { readable: boolean }
  | { select: number, target: Snapshot, session: string } | { claim: string, pr: number }
  | { heartbeat: string } | { stop: true }
process.on('message', async (control: { channel: string, id: string, payload: Message }) => {
  if (control?.channel !== 'fixture') return
  const { id, payload: message } = control
  const reply = (value: string) => process.send!({ channel: 'fixture', id, value })
  if ('db' in message) {
    const { source_revision, ...snapshot } = message.target
    sources.state.snapshot = snapshot
    sources.targets.set(42, message.target)
    sources.decisions = new Map(message.decisions)
    server = await listen(message.db, sources.resolve, message.root ? sources.readOptions(message.root) : undefined, clock)
    leases = bindClock(new Pool({ ...message.db, max: 1, application_name: 'leases-' + process.pid }), clock)
    reply(server.address)
  } else if ('select' in message) {
    // One case at a time. Preserve the exact observed revision across child restarts.
    const { source_revision, ...snapshot } = message.target
    sources.state.snapshot = snapshot
    sources.targets.set(message.select, message.target)
    sources.state.identity.session = message.session
    reply('ready')
  } else if ('readable' in message) {
    sources.readable = message.readable
    reply('ready')
  } else if ('plans' in message) {
    Object.assign(sources.plans, message.plans)
    Object.assign(sources.reviews, message.reviews)
    Object.assign(sources.reports, message.reports)
    for (const [credential, { pr, generation, claim_receipt }] of message.claims)
      sources.bind(pr, generation, claim_receipt, credential)
    sources.launchers.clear()
    for (const [credential, identity] of message.launchers) sources.launchers.set(credential, identity)
    reply('ready')
  } else if ('status' in message) {
    reply(sources.amend(42, message.status, [message.item]).change_ref)
  } else if ('decision' in message) {
    reply(sources.register(message.decision))
  } else if ('claim' in message) {
    const { pr } = message
    const { access, stillCurrent } = await sources.resolve(claimToken, repo, pr)
    const { identity, snapshot, checked_at } = access
    const source = { identity, snapshot, checked_at, agent: identity.agent!, pr,
      stillCurrent, clockTrusted: true, open: true, blockers: [], handoffs: [] }
    assert.partialDeepStrictEqual(identity, { bootstrap: 'claim', write: true, role: 'implementer', repo_id: repo })
    assert.ok(source.open && !source.blockers.length && !identity.claim && stillCurrent())
    const result = await assignment(leases!, { ...current, op: 'claim', command_id: message.claim,
      repo_id: repo, pr, generation: 0 }, source)
    const credential = result.status === 201 ? sources.bind(pr, result.generation!, result.receipt_id!) : undefined
    reply(JSON.stringify({ result, credential, snapshot, session: identity.session, pid: process.pid }))
  } else if ('heartbeat' in message) {
    // Assignment operations stay internal to the exercise, outside the HTTP API.
    const { access, stillCurrent } = await sources.resolve(sources.token(42), repo, 42)
    const { identity, snapshot, checked_at } = access
    const result = await assignment(leases!, { ...current, op: 'heartbeat', command_id: message.heartbeat,
      repo_id: repo, pr: 42, generation: identity.claim!.generation }, { identity, snapshot, checked_at,
      agent: identity.agent!, pr: 42, stillCurrent, clockTrusted: true, open: true, blockers: [], handoffs: [] })
    reply(JSON.stringify(result))
  } else {
    await stop()
    process.disconnect?.()
  }
})
process.on('disconnect', () => { void stop() })
