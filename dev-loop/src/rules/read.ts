import { isDeepStrictEqual } from 'node:util'
import { Fault } from '../operations/common.js'
import { authenticate, type Identity } from './access.js'
import type { Resolve } from './sources.js'
import type { HistoryRow } from '../contracts/browse.js'

// A full grant covers the PR and ALL of its underlying sources. For partial
// access the authority must explicitly name readable receipts, never just a role.
export type Visibility = {
  identity: Identity
  pr: (pr: number) => 'full' | ReadonlySet<string> | undefined
  issue: (issue: number) => boolean
  research: (issue: number, run: string, receipt: string, viaPr?: number) => boolean
  file: (id: string) => boolean
  // Only safe, source-specific excerpts approved by the trusted adapter.
  excerpt?: (source: Readonly<HistoryRow>) => string | undefined
  stillCurrent: () => boolean
}
export type ReadOptions = {
  root: string
  resolve: (token: string, repo: string) => Promise<Visibility>
}

export function sameViewer(view: Visibility, identity: Identity) {
  if (!isDeepStrictEqual(view.identity, identity)) throw new Fault(403, 'forbidden')
}

// Legacy operations can return unredacted PR facts, including on replay.
// Preserve the distinct, assignment-bound roles and their own checks.
export function guarded(resolve: Resolve, options: ReadOptions): Resolve {
  return async (token, repo, pr) => {
    const view = await options.resolve(token, repo)
    authenticate(view.identity, repo)
    const { role } = view.identity
    if ((role === 'viewer' || role === 'implementer') && view.pr(pr) !== 'full')
      throw new Fault(403, 'forbidden')
    const observed = await resolve(token, repo, pr)
    sameViewer(view, observed.access.identity)
    return { access: observed.access, stillCurrent: () => view.stillCurrent() && observed.stillCurrent() }
  }
}
