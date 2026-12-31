import { Fault } from '../operations/common.js'

export type Identity = {
  actor: string
  device: string
  session: string
  expires: number
  agent?: string
  bootstrap?: 'sync' | 'claim'
  claim?: { pr: number, generation: number, claim_receipt: string }
  role: 'viewer' | 'implementer' | 'plan_return' | 'review_launcher' | 'review_return' | 'resync'
  resync_pr?: number
  resync_purpose?: 'expired_git_sync' | 'free_conditions' | 'expired_conditions'
  grant?: { pr: number, review_request_id: string, assignment_ref: string, attempt_id?: string }
  repo_id: string
  write: boolean
  restore_id: string
}

export function authenticate(who: Identity, repo: string) {
  if (!who.actor || !who.device || !who.session || !Number.isFinite(who.expires) ||
      who.expires <= Date.now()) throw new Fault(401, 'unauthorized')
  if (who.repo_id !== repo) throw new Fault(403, 'forbidden')
}

export function authorize(who: Identity, repo: string, write: boolean) {
  authenticate(who, repo)
  if (!['viewer', 'implementer'].includes(who.role) || (write && (who.role !== 'implementer' || !who.write))) {
    throw new Fault(403, 'forbidden')
  }
}
