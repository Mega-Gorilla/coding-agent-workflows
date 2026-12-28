import type { ClientConfig } from 'pg'
import { listen } from '../src/api/server.js'
import type { Amendment, UserDecision, Snapshot } from '../src/rules/sources.js'
import type { Status } from '../src/contracts/index.js'
import { Fixtures } from './fixtures.js'

const sources = new Fixtures()
let server: Awaited<ReturnType<typeof listen>> | undefined
type Message = { db: ClientConfig, decisions: [string, UserDecision][], target: Snapshot, root?: string }
  | Pick<Fixtures, 'plans' | 'launchers' | 'reviews' | 'reports' | 'claims'>
  | { decision: UserDecision } | { status: Status, item: Amendment } | { readable: boolean } | { stop: true }
process.on('message', async (message: Message) => {
  if ('db' in message) {
    const { source_revision, ...snapshot } = message.target
    sources.state.snapshot = snapshot
    sources.targets.set(42, message.target)
    sources.decisions = new Map(message.decisions)
    server = await listen(message.db, sources.resolve, message.root ? sources.readOptions(message.root) : undefined)
    process.send!(server.address)
  } else if ('readable' in message) {
    sources.readable = message.readable
    process.send!('ready')
  } else if ('plans' in message) {
    Object.assign(sources.plans, message.plans)
    Object.assign(sources.reviews, message.reviews)
    Object.assign(sources.reports, message.reports)
    for (const [credential, { pr, generation, claim_receipt }] of message.claims)
      sources.bind(pr, generation, claim_receipt, credential)
    sources.launchers.clear()
    for (const [credential, identity] of message.launchers) sources.launchers.set(credential, identity)
    process.send!('ready')
  } else if ('status' in message) {
    process.send!(sources.amend(42, message.status, [message.item]).change_ref)
  } else if ('decision' in message) {
    process.send!(sources.register(message.decision))
  } else {
    await server?.stop()
    process.disconnect?.()
  }
})
process.on('disconnect', () => { void server?.stop() })
