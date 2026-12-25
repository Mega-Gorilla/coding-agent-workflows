import { Fault } from '../operations/common.js'

export type Identity = {
  actor: string
  device: string
  session: string
  expires: number
  role: 'viewer' | 'implementer'
  repo_id: string
  write: boolean
  restore_id: string
}

export function authorize(who: Identity, repo: string, write: boolean) {
  if (!who.actor || !who.device || !who.session || !Number.isFinite(who.expires) ||
      who.expires <= Date.now()) throw new Fault(401, 'unauthorized')
  if (who.repo_id !== repo || (write && (who.role !== 'implementer' || !who.write))) {
    throw new Fault(403, 'forbidden')
  }
}
