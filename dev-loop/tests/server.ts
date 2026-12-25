import type { ClientConfig } from 'pg'
import { listen } from '../src/api/server.js'
import type { Decision, Snapshot } from '../src/rules/sources.js'
import { Fixtures } from './fixtures.js'

const sources = new Fixtures()
let server: Awaited<ReturnType<typeof listen>> | undefined
type Message = { db: ClientConfig, decisions: [string, Decision][], target: Snapshot } | { decision: Decision } | { stop: true }
process.on('message', async (message: Message) => {
  if ('db' in message) {
    const { source_revision, ...snapshot } = message.target
    sources.state.snapshot = snapshot
    sources.targets.set(42, message.target)
    sources.decisions = new Map(message.decisions)
    server = await listen(message.db, sources.resolve)
    process.send!(server.address)
  } else if ('decision' in message) {
    process.send!(sources.register(message.decision))
  } else {
    await server?.stop()
    process.disconnect?.()
  }
})
process.on('disconnect', () => { void server?.stop() })
