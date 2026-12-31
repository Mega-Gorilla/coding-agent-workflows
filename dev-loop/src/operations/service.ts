import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Pool, PoolClient } from 'pg'
import { Value } from 'typebox/value'
import {
  Resync, authorizeResync, checkResyncGrant, isConditionMode, isConditionRef, isRecovery, type ConditionMode, type SyncMode,
} from '../rules/resync.js'
import type { Input, Plan, Receipt, Report, Result, Service, Status } from '../contracts/index.js'
import { authorizeOperation, returnScope } from '../rules/plans.js'
import { Attempt, checkDisplay } from './time.js'
import { checkIdle, expireForSync, readGate, readLease } from './assignments.js'
import { checkPlanGrant, checkPlanReceipt, preparePlan } from './plans.js'
import { checkTarget, currentOwner, liveOwner, sameBranch, type Access, type Observation, type Resolve } from '../rules/sources.js'
import { atomic, checkRestore, CommitUnknown, digest, Fault } from './common.js'
import { checkReceipt } from './decisions.js'
import { applyChange, revision } from './revisions.js'
import { prepare } from './records.js'
import { checkReviewGrant, checkReviewReceipt, prepareReview } from './reviews.js'
import { checkReportReceipt, prepareReport, reportContext, reportStatus } from './reports.js'

type ReturnScope = NonNullable<ReturnType<typeof returnScope>>
type Details = Partial<Receipt> & {
  fingerprint_version?: 2
  return_scope?: ReturnScope
  rejected_result?: { ref: string, fingerprint: string } | null
}
type Stored = Omit<Receipt, 'duplicate' | 'outcome' | 'recorded_at'> & {
  recorded_at: Date, status: number, fingerprint: string, details: Details
}

function view(row: Stored, duplicate: boolean): Receipt {
  const { receipt_id, command_id, actor, operation, event_seq, target_epoch } = row
  const { return_scope, rejected_result, fingerprint_version, ...details } = row.details
  return {
    receipt_id, command_id, actor, operation, event_seq, target_epoch, duplicate,
    recorded_at: row.recorded_at.toISOString(),
    outcome: row.status === 201 ? 'accepted' : 'rejected', ...details,
  }
}

function fingerprint(input: Input, access: Access, version?: 2) {
  const { repo_id, pr, op, id, body } = input
  const { actor, session, device, agent, claim, bootstrap, role, grant } = access.identity
  const prior = { repo_id, pr, op, id, body, actor, session, device }
  // A pre-recovery build must not replay this receipt under an ordinary resync grant.
  const purpose = role === 'resync' && access.identity.resync_purpose
  return digest(version === undefined ? prior : {
    ...prior, agent, claim, bootstrap, role, grant, ...purpose && { purpose },
  })
}

// Never let a rejected submission depend on a reference outside the caller's grant.
function rejectedResult(access: Access, scope: ReturnScope, ref: string) {
  if (scope.purpose !== 'plan_result') {
    const proof = access.reviews?.records.get(ref)
    if (!proof || proof.type === 'assignment' || proof.pr !== scope.pr || proof.repo_id !== access.identity.repo_id ||
        proof.attempt_id !== scope.attempt_id || proof.review_id !== scope.review_request_id ||
        proof.assignment_ref !== scope.assignment_ref ||
        (scope.purpose === 'review_return') !== (proof.type === 'result')) return null
    const who = proof.type === 'result' ? proof.reviewer : proof.launcher
    if (who.actor !== scope.actor || who.device !== scope.device || who.session !== scope.session) return null
    return { ref, fingerprint: digest(proof) }
  }
  const p = access.plans?.records.get(ref)
  if (p?.kind !== 'result' || p.repo_id !== access.identity.repo_id || p.pr !== scope.pr || p.launcher !== scope.actor ||
      p.assignment_ref !== scope.assignment_ref || p.review_request_id !== scope.review_request_id) return null
  return { ref, fingerprint: digest(p) }
}

async function previous(db: PoolClient, input: Input, access: Access): Promise<Result | undefined> {
  const { repo_id, pr, body } = input
  const { rows: [row] } = await db.query<Stored>(`
    SELECT * FROM receipts WHERE repo_id=$1 AND pr=$2
      AND (command_id=$3 OR receipt_id=$4)`,
    [repo_id, pr, body?.command_id ?? input.command, body ? null : input.id])
  if (!row) return
  if (row.command_id.startsWith('@interrupt:') ||
      ['claim', 'reconnect', 'heartbeat', 'release', 'expire'].includes(row.operation)) {
    if (body) throw new Fault(409, 'conflict')
    return
  }
  // Never consult an unrelated return grant on an ID collision. Legacy fingerprints omit roles.
  if (access.identity.role === 'resync' && (row.operation !== 'sync' || row.details.fingerprint_version !== 2))
    throw new Fault(409, 'conflict')
  const scope = returnScope(access)
  const { return_scope, rejected_result } = row.details
  if (scope && !isDeepStrictEqual(scope, return_scope)) throw new Fault(403, 'forbidden')
  // Only explicit null establishes that no scoped result was readable at rejection.
  if (return_scope && row.status !== 201 && rejected_result !== null) {
    const current = rejected_result && rejectedResult(access, return_scope, rejected_result.ref)
    if (!current || !isDeepStrictEqual(current, rejected_result)) throw new Fault(503, 'unavailable')
  }
  if (body && row.fingerprint !== fingerprint(input, access, row.details.fingerprint_version)) throw new Fault(409, 'conflict')
  if (row.status === 201) await checkAccepted(db, access, row)
  return { status: 200, data: view(row, Boolean(body)) }
}

// Present applicability does not establish access to a superseded decision.
export async function checkAccepted(db: PoolClient, access: Access,
                                    row: Pick<Stored, 'operation' | 'receipt_id' | 'target_epoch' | 'details'>) {
  if (row.operation === 'report') await checkReportReceipt(db, access, row.receipt_id)
  else if (row.operation === 'plan') await checkPlanReceipt(db, access, row.receipt_id)
  else if (row.operation.startsWith('review_')) await checkReviewReceipt(db, access, row.receipt_id)
  else {
    // Fingerprint metadata is not part of an answer or of its source proof.
    const { fingerprint_version, ...details } = row.details
    await checkReceipt(db, access, { ...row, details })
  }
}

export async function status(db: PoolClient, input: Input, access: Access,
                      current: Awaited<ReturnType<typeof revision>>): Promise<Status> {
  const { epoch, changed, basis, accepted } = current
  if (!basis) throw new Fault(404, 'not_found')
  const { repo_id, pr } = input
  const { identity, snapshot, checked_at } = access
  const lease = access.lease!
  const ctx = await reportContext(db, access, current)
  const { state, position: { plan }, review: { reviews, canCancel, busy } } = ctx
  const report = await reportStatus(db, access, current, ctx)
  const canSync = currentOwner(access) && identity.write && identity.role === 'implementer'
  const canWrite = canSync && !changed
  const writes = ['request', 'start', 'result', 'answer']
  const allowed = ['inspect', ...canSync ? ['sync'] : [], ...canWrite ? writes : []]
  const blocked = ['review', 'post', 'merge', ...canSync ? [] : ['sync'], ...canWrite ? [] : writes]
  if (plan) {
    const ready = canWrite && !busy && plan.state === 'approved' && !state.blockers.length
    const grant = (op: string, enabled: boolean) => (enabled ? allowed : blocked).push(op)
    grant('review_start', ready)
    grant('review_interrupt', canSync && canCancel)
    blocked.push('review_launch', 'review_result')
  }
  if (canWrite && ctx.ready) allowed.push('report')
  else blocked.push('report')
  return { repo_id, pr, target_epoch: epoch, head: snapshot.head, base: snapshot.base,
    basis_receipt: basis.receipt_id, basis_revision: basis.snapshot.source_revision,
    observed_revision: snapshot.source_revision, accepted_seq: accepted,
    merge_base: snapshot.merge_base, checked_at, generation: lease.generation,
    owner: liveOwner(access) && sameBranch(snapshot.head, basis.snapshot.head) ? lease.actor : null,
    ...state, ...(plan && { plan }), reviews, report, allowed, blocked }
}

class ObservationChanged extends Error {}

async function execute(db: PoolClient, input: Input, observed: Observation, lookupOnly: boolean, time: Attempt,
                       authorize: typeof authorizeOperation, recovering: boolean): Promise<Result> {
  const { access } = observed
  const { body, repo_id, pr, op } = input
  const { identity } = access
  const scope = [repo_id, pr]
  const read = !body || lookupOnly
  await db.query(read ? 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY'
                      : 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
  await time.enter(db)
  let seq: number | undefined
  const lock = async () => (await db.query(
    'SELECT next_seq FROM pulls WHERE repo_id=$1 AND pr=$2 FOR UPDATE', scope)).rows[0]?.next_seq
  if (!read) {
    // A prior rejection can already have created a PR row before the first sync.
    seq = await lock()
    if (seq === undefined && identity.role !== 'resync') {
      await db.query('INSERT INTO repositories VALUES ($1) ON CONFLICT DO NOTHING', [repo_id])
      await db.query('INSERT INTO pulls (repo_id,pr) VALUES ($1,$2) ON CONFLICT DO NOTHING', scope)
      seq = await lock()
    }
  }
  // Check again after waiting for the parent row. No external calls in the transaction.
  if (!observed.stillCurrent()) throw new ObservationChanged()
  authorize(access, input)
  await checkRestore(db, identity)
  access.lease = await readLease(db, access, await time.sample())
  await checkReviewGrant(db, access)
  if (op !== 'status') {
    const old = await previous(db, input, access)
    if (old) return old
    if (lookupOnly) throw new Fault(503, 'unavailable')
    if (op === 'receipt') throw new Fault(404, 'not_found')
  }
  if (identity.role === 'resync') {
    // Replays above require only read access. Reject invalid new writers before locking shared Issues.
    authorize(access, input, true)
    if (seq === undefined) throw new Fault(409, 'stale_source')
  }
  const current = op === 'review_interrupt' && body ? undefined : await revision(db, input, access)
  const epoch = current?.epoch ?? body!.target_epoch
  let acceptedEpoch = epoch || 1
  if (!body) return { status: 200, data: await status(db, input, access, current!) }
  // revision() may have waited for a shared Issue. Never rely on the pre-wait clock.
  access.lease = await readLease(db, access, await time.sample())
  if (identity.role === 'resync' && !observed.stillCurrent()) throw new ObservationChanged()
  authorize(access, input, true)
  if (identity.bootstrap && epoch) throw new Fault(409, 'stale_source')
  await checkPlanGrant(db, access)
  const id = randomUUID()
  let code = 201
  let details: Details
  let save: (() => Promise<void>) | undefined
  if (recovering) await db.query('SAVEPOINT expired_sync')
  try {
    const update = op === 'sync' && 'change_ref' in body
    if (current?.changed && !update) throw new Fault(409, 'target_changed')
    if (body.target_epoch !== epoch || (!epoch && op !== 'sync')) throw new Fault(409, 'stale_source')
    if (identity.role === 'resync' && !recovering) await checkIdle(db, input)
    const change = op.startsWith('review_') ? await prepareReview(db, input, access, current, id)
      : update ? await applyChange(db, access, current!, body, id)
      : op === 'plan' ? await preparePlan(db, access, current!, body as Plan, id)
      : op === 'report' ? await prepareReport(db, access, current!, body as Report, id)
      : await prepare(db, input, access, epoch, id, current!.pending)
    if (recovering) {
      // applyChange checked expected_seq before the terminal and expiry receipts.
      await expireForSync(db, access, time)
      seq = await lock()
    }
    if ('epoch' in change && change.epoch) acceptedEpoch = change.epoch
    details = change.details
    save = change.save
  } catch (error) {
    if (!(error instanceof Fault) || ![409, 422].includes(error.status)) throw error
    if (recovering) await db.query('ROLLBACK TO SAVEPOINT expired_sync')
    code = error.status
    details = { error: error.code }
  }
  const scopeOfReturn = returnScope(access)
  const receiptDetails = () => {
    if (!scopeOfReturn) return details
    const ref = 'result_ref' in body ? body.result_ref : 'launch_ref' in body ? body.launch_ref
      : 'termination_ref' in body ? body.termination_ref : undefined
    const rejected_result = code !== 201 && ref ? rejectedResult(access, scopeOfReturn, ref) : undefined
    return { ...details, return_scope: scopeOfReturn, rejected_result }
  }
  const insert = () => db.query<Stored>(`
    INSERT INTO receipts (repo_id, pr, receipt_id, command_id, event_seq, actor, operation,
      fingerprint, target_epoch, status, details)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [...scope, id, body.command_id, seq, identity.actor, op, fingerprint(input, access, 2),
     code === 201 ? acceptedEpoch : epoch, code, { ...receiptDetails(), fingerprint_version: 2 }])
  // Global assignment and execution IDs can race under different PR locks.
  // Keep the losing command's authorized refusal, not an accepted receipt.
  const reserved = op === 'review_start' || op === 'review_launch' ||
    op === 'plan' && (details.action === 'request' || details.action === 'result')
  if (reserved) await db.query('SAVEPOINT plan_reservation')
  let row: Stored
  try {
    row = (await insert()).rows[0]
    await save?.()
  } catch (error) {
    if (!reserved || !(error instanceof Error) || !('code' in error) || error.code !== '23505' ||
        !('constraint' in error) || !['plan_requests_assignment_ref_key', 'plan_results_execution_id_key',
          'reviews_assignment_ref_key', 'review_launches_attempt_id_key', 'review_launches_execution_id_key']
          .includes(String(error.constraint))) throw error
    await db.query('ROLLBACK TO SAVEPOINT plan_reservation')
    code = 409
    details = { error: 'conflict' }
    row = (await insert()).rows[0]
  }
  await db.query('UPDATE pulls SET next_seq=next_seq+1 WHERE repo_id=$1 AND pr=$2', scope)
  return { status: code, data: view(row, false) }
}

// A lock taken inside a REPEATABLE READ transaction cannot refresh its snapshot.
// Release the first client before rechecking, including with a single-client pool.
export async function verifyReads(pool: Pool, observed: Access[], time: Attempt) {
  if (!observed.length) return
  await atomic(pool, async db => {
    await db.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED, READ ONLY')
    await time.enter(db)
    for (const { identity, pr } of [...observed].sort((a,b) => a.pr - b.pr))
      await readGate(db, identity.repo_id, pr)
    const stamp = await time.sample()
    for (const access of observed) {
      if (!isDeepStrictEqual(access.lease, await readLease(db, access, stamp))) throw new Fault(503, 'unavailable')
    }
    await checkRestore(db, observed[0].identity)
    const final = await time.finalSample()
    for (const access of observed) checkDisplay(time, final, access.lease!)
  }, () => time.check())
  time.check()
}

export function service(pool: Pool, resolve: Resolve): Service {
  return run(pool, resolve)
}

// No route or command flag can opt into the unassigned path.
export function resync(pool: Pool, resolve: Resolve): Service {
  return internalSync(run(pool, resolve, 'free_git'))
}

export function recoverExpiredGit(pool: Pool, resolve: Resolve): Service {
  return internalSync(run(pool, resolve, 'expired_git_sync'))
}

export function syncConditions(pool: Pool, resolve: Resolve, mode: ConditionMode): Service {
  if (!isConditionMode(mode)) throw new Fault(400, 'invalid_input')
  return internalSync(run(pool, resolve, mode))
}

function internalSync(submit: Service): Service {
  return async input => {
    if (!Value.Check(Resync, input)) return { status: 400, data: { error: 'invalid_input' } }
    return submit(structuredClone(input))
  }
}

function run(pool: Pool, resolve: Resolve, mode?: SyncMode): Service {
  const authorize = (access: Access, input: Input, write = false, completed = false) => {
    if (mode) return authorizeResync(access, input, mode, write, completed)
    authorizeOperation(access, input, write)
    if (input.body && 'change_ref' in input.body && isConditionRef(input.body.change_ref))
      throw new Fault(403, 'forbidden')
  }
  return async input => {
    let time = await Attempt.begin(pool)
    async function attempt(lookupOnly: boolean, refresh = true): Promise<Result> {
      const { repo_id, pr, token } = input
      const source = await resolve(token, repo_id, pr)
      const access: Access = { ...source.access, lease: undefined }
      const observed = { access, stillCurrent: () => source.stillCurrent() }
      authorize(access, input)
      checkTarget(access)
      if (access.pr !== pr || access.snapshot.base.repo_id !== repo_id) throw new Fault(403, 'forbidden')
      try {
        let write = false, completed = false
        const result = await atomic(pool, async db => {
          const result = await execute(db, input, observed, lookupOnly, time, authorize, isRecovery(mode))
          if (result.status !== 200) {
            await checkRestore(db, access.identity)
            const synced = mode && result.status === 201 && 'receipt_id' in result.data
              ? { basis_receipt: result.data.receipt_id, target_epoch: result.data.target_epoch } : undefined
            completed = !!synced
            const latest = await readLease(db, access, await time.sample(), synced)
            // A successful head transition invalidates this holder for future writes.
            // Check its original claim through commit, not ownership of the new branch.
            if (input.op === 'sync' && result.status === 201 && access.lease?.aligned &&
                latest.claim_receipt === access.lease.claim_receipt) latest.aligned = true
            access.lease = latest
            const stamp = await time.finalSample()
            if (liveOwner(access)) time.confirm(stamp, latest.lease_expires_at!, true)
            write = true
          }
          return result
        }, () => {
          if (!observed.stillCurrent()) throw new ObservationChanged()
          authorize(access, input, write, completed)
          time.check()
        })
        if (result.status === 200) {
          await verifyReads(pool, [access], time)
          if (!observed.stillCurrent()) throw new ObservationChanged()
          authorize(access, input)
          time.check()
        }
        return result
      } catch (error) {
        // A lookup miss can reveal existence just as a successful lookup can.
        if (error instanceof ObservationChanged || (error instanceof Fault && !observed.stillCurrent())) {
          if (mode) {
            // Diagnose revocation only. A new observation needs a fresh proposal.
            const latest = await resolve(token, repo_id, pr)
            checkResyncGrant(latest.access, input, !lookupOnly && access.identity.write, mode)
            throw new Fault(503, 'unavailable')
          }
          if (refresh) return attempt(lookupOnly, false)
          throw new Fault(503, 'unavailable')
        }
        if (error instanceof Fault) {
          authorize(access, input)
          // A held clock cannot grant a write or identify a saved replay.
          if (error.status === 503 && input.body && !lookupOnly) {
            const { role, write } = access.identity
            if (role === 'viewer' || role === 'implementer' && !write ||
                role === 'plan_return' && !access.planOwnerAuthorized) authorize(access, input, true)
          }
          // A scoped read can see the old expiry while a renewal is committing.
          // Confirm the denial against a fresh snapshot, just like a successful read.
          if ((!input.body || lookupOnly) && access.lease && error.status === 403)
            await verifyReads(pool, [access], time)
        }
        throw error
      }
    }
    try {
      return await attempt(false).catch(error => {
        if (input.body && error instanceof CommitUnknown) {
          time = time.forLookup()
          return attempt(true)
        }
        throw error
      })
    } catch (error) {
      if (error instanceof Fault) {
        const fault = time.diagnostic(error)
        return { status: fault.status, data: { error: fault.code } }
      }
      return { status: 503, data: { error: 'unavailable' } }
    }
  }
}
