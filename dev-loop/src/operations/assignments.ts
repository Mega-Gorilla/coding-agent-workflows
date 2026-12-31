import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import type { Pool, PoolClient } from 'pg'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import { Id, PositiveInt, RepoId, strict } from '../contracts/index.js'
import { authorize, type Identity } from '../rules/access.js'
import { isConditionRef } from '../rules/resync.js'
import { decisions, describe } from './decisions.js'
import { revision } from './revisions.js'
import { checkTarget, type Access, type Snapshot } from '../rules/sources.js'
import { Attempt, checkDisplay, type Stamp } from './time.js'
import { atomic, checkRestore, CommitUnknown, digest, Fault } from './common.js'
import { unfinished, matchInterruptions, type Interruption } from './interruptions.js'
import { reservePlanExecutions } from './plans.js'
import { recoverReview } from './reviews.js'

// Internal exercise against migration 008. No fallback to the stage 2 owner.
const scope = { repo_id: RepoId, pr: PositiveInt }
const command = strict({
  ...scope, op: Type.Union([Type.Literal('claim'), Type.Literal('reconnect'),
    Type.Literal('heartbeat'), Type.Literal('release')]),
  command_id: Id, restore_id: Id, target_epoch: PositiveInt,
  generation: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
})
type Command = Static<typeof command>
const inputSchema = Type.Union([command, strict({ ...scope, op: Type.Literal('status') })])
export type AssignmentInput = Static<typeof inputSchema>
type Pull = Pick<Command, 'repo_id' | 'pr'>

// The adapter confirms unshared work and outstanding operations for each
// displaced holder. Blockers include remaining stops even after a handoff.
// Only the trusted restore observer can bind a former holder to a new claim.
type RestoreBinding = Pull & {
  target_epoch: number, restore_id: string, previous_restore_id: string,
  claim_receipt: string, head_repo_id: string, head_ref: string
}
type Holder = Pull & { generation: number, sha: string }
type TransferScope = Holder & {
  binding: {
    claim_receipt: string, restore_id: string, head_repo_id: string, head_ref: string,
    basis_receipt: string, lease_expires_at: string,
    target: Pull & {
      generation: number, restore_id: string, target_epoch: number, basis_receipt: string,
      head_repo_id: string, head_ref: string, actor: string, agent: string, device: string, session: string
    }
  }
}
export type Transfer = TransferScope & {
  restored?: never, expired: boolean, stopped: boolean, running: boolean, reviewing: boolean,
  posting: boolean, send_unknown: boolean, work: 'clean' | 'preserved' | 'unavailable',
  preservation_ref?: string, decision_ref?: string
  interrupts?: readonly Interruption[]
}
type Choice = { work: 'preserved' | 'unavailable', decision_ref: string }
type Consent = TransferScope & {
  work: Choice['work'], preservation_ref?: string, action: 'resume_shared', authorized: boolean, revoked: boolean
}
export type Handoff = Transfer | (Holder & { confirmed: boolean, restored: RestoreBinding })
export type AssignmentSource = {
  identity: Identity, agent: string, pr: number, snapshot: Snapshot, checked_at: string,
  stillCurrent: () => boolean, clockTrusted: boolean, open: boolean, blockers: readonly string[],
  handoffs: readonly Handoff[]
  // Trusted observations, never supplied by the claim command.
  handoffDecisions?: ReadonlyMap<string, Consent>
  // The session sender pins the confirmed sync, including same-epoch amendments.
  basis_receipt?: string
  decisions?: Access['decisions'],
  reviews?: Access['reviews']
  release?: {
    shared: boolean, stopped: boolean, required_wait: boolean, unshared: boolean,
    running: boolean, reviewing: boolean, posting: boolean
  }
}
type Times = { last_heartbeat_at: string, lease_expires_at: string }
type State = 'active' | 'unknown' | 'expired' | 'free'
type Details = Partial<Times> & { generation?: number, blockers?: readonly string[], error?: string, handoff?: Choice }
type Result = Details & { status: number, receipt_id?: string, duplicate?: boolean, state?: State, owner?: string | null }
type Current = Pull & Times & {
  claim_receipt: string, claim_seq: number, basis_receipt: string, amended: boolean, change_ref: string | null,
  generation: number, target_epoch: number, snapshot: Snapshot, state: State,
  actor: string, agent: string, device: string, session: string, restore_id: string,
  head_repo_id: string, head_ref: string, invalid: boolean, restoredEpoch?: number
}

function verify(input: AssignmentInput, source: AssignmentSource) {
  const { identity, agent, snapshot } = source
  authorize(identity, input.repo_id, input.op !== 'status')
  checkTarget(source)
  if (source.pr !== input.pr || snapshot.base.repo_id !== input.repo_id) throw new Fault(403, 'forbidden')
  if (input.op !== 'status' && input.restore_id !== identity.restore_id) throw new Fault(409, 'stale_owner')
  if (input.op !== 'status' && identity.agent !== agent) throw new Fault(403, 'forbidden')
  if (input.op === 'claim' && (identity.bootstrap !== 'claim' || identity.claim)) throw new Fault(403, 'forbidden')
  if (source.stillCurrent() !== true || source.clockTrusted !== true || !Value.Check(Id, agent) ||
      !Array.isArray(source.blockers) ||
      typeof source.open !== 'boolean') throw new Fault(503, 'unavailable')
}

function matches(a: Pull, b: Pull) { return a.repo_id === b.repo_id && a.pr === b.pr }
class LocksChanged extends Error {}

const related = `(p.repo_id,p.pr)=($1,$2) OR ($3::text IS NOT NULL AND (p.repo_id,p.pr) IN (
  SELECT repo_id,pr FROM assignments WHERE released_at IS NULL AND head_repo_id=$3 AND head_ref=$4
  UNION ALL
  SELECT repo_id,pr FROM ${unfinished} JOIN targets USING(repo_id,pr,target_epoch)
    WHERE snapshot #>> '{head,repo_id}'=$3 AND snapshot #>> '{head,ref}'=$4))`

// Keep whole seconds and the microsecond remainder separate for the SQL interval.
const instant = (param: string) => `(timestamptz 'epoch' + (${param}::bigint / 1000000) * interval '1 second'
  + (${param}::bigint % 1000000) * interval '1 microsecond')`

async function current(db: PoolClient, keys: unknown[], stamp: Stamp, locked?: Pull[]) {
  // A separate READ COMMITTED statement after FOR UPDATE sees the winner
  // of a wait. Preserve microseconds in both comparisons and subsequent writes.
  const { rows } = await db.query<Current>(`
    WITH observed AS (SELECT ${instant('$5')} AS at)
    SELECT p.repo_id,p.pr,p.generation::float8, basis.target_epoch,basis.snapshot,basis.basis_receipt,
      basis.amended,basis.change_ref,
      a.actor,a.agent,a.device,a.session,a.restore_id,a.head_repo_id,a.head_ref,
      a.claim_receipt,coalesce(c.event_seq,0) AS claim_seq,
      a.generation<>p.generation OR a.last_heartbeat_at>at AS invalid,
      coalesce(assignment_state(a.last_heartbeat_at,a.lease_expires_at,at),'free') AS state,
      to_json(a.last_heartbeat_at) AS last_heartbeat_at,to_json(a.lease_expires_at) AS lease_expires_at
    FROM pulls p CROSS JOIN observed
    LEFT JOIN assignments a ON (a.repo_id,a.pr)=(p.repo_id,p.pr) AND a.released_at IS NULL
    LEFT JOIN receipts c ON (c.repo_id,c.pr,c.receipt_id)=(a.repo_id,a.pr,a.claim_receipt)
    LEFT JOIN LATERAL (
      SELECT r.target_epoch,r.receipt_id AS basis_receipt,coalesce(c.snapshot,t.snapshot) AS snapshot,
        r.receipt_id<>t.sync_receipt AS amended,c.change_ref
      FROM receipts r JOIN targets t USING(repo_id,pr,target_epoch)
      LEFT JOIN sync_changes c ON (c.repo_id,c.pr,c.receipt_id)=(r.repo_id,r.pr,r.receipt_id)
      WHERE (r.repo_id,r.pr)=(p.repo_id,p.pr) AND (c.receipt_id IS NOT NULL OR t.sync_receipt=r.receipt_id)
      ORDER BY r.event_seq DESC LIMIT 1
    ) basis ON true WHERE ${related}`, [...keys, stamp.at])
  if (locked && (locked.length !== rows.length || rows.some(p => !locked.some(l => matches(p, l)))))
    throw new LocksChanged()
  return rows
}

type Event = { actor: string, op: Command['op'] | 'expire' | 'attempt_interrupt' | 'review_interrupt',
  command_id: string, fingerprint: string }
async function record(db: PoolClient, p: Current, event: Event, details: Details, time: Attempt) {
  const { actor, op, command_id, fingerprint } = event
  const advance = !details.error && (op === 'claim' || op === 'release' || op === 'expire')
  const renew = !details.error && (op === 'claim' || op === 'heartbeat')
  // Wait for INSERT's table lock before sampling. An independent local clock here
  // could regress between two valid samples on other PRs.
  await db.query('LOCK TABLE receipts IN ROW EXCLUSIVE MODE')
  const { at } = await time.sample()
  const { rows: [entry] } = await db.query<{ receipt_id: string, details: Details, at: string }>(`
    WITH issued AS (
      UPDATE pulls SET next_seq=next_seq+1,generation=generation+$3
      WHERE repo_id=$1 AND pr=$2 RETURNING repo_id,pr,next_seq-1 AS seq,${instant('$13')} AS at
    )
    INSERT INTO receipts (repo_id,pr,receipt_id,command_id,event_seq,actor,operation,fingerprint,target_epoch,status,recorded_at,details)
    SELECT repo_id,pr,$4,$5,seq,$6,$7,$8,$9,$10,at,
      $11::jsonb || CASE WHEN $12 THEN jsonb_build_object('last_heartbeat_at',at,'lease_expires_at',at+interval '300 seconds')
                         ELSE '{}'::jsonb END FROM issued
    RETURNING receipt_id,details,to_json(recorded_at) AS at`,
    [p.repo_id, p.pr, advance ? 1 : 0, randomUUID(), command_id, actor, op, fingerprint, p.target_epoch,
      details.error ? 409 : 201, details, renew, at])
  return entry
}

function effective(p: Current) {
  const generation = p.generation + (p.state === 'expired' ? 1 : 0)
  if (!Number.isSafeInteger(generation)) throw new Fault(503, 'unavailable')
  return generation
}

async function close(db: PoolClient, p: Current, receipt: string, reason: 'expired' | 'manual', at: string) {
  const { rowCount } = await db.query(`UPDATE assignments SET released_at=$4,release_reason=$5,release_receipt=$6
    WHERE repo_id=$1 AND pr=$2 AND generation=$3 AND released_at IS NULL
      AND ($5='expired' OR $4<lease_expires_at)`,
    [p.repo_id, p.pr, p.generation, at, reason, receipt])
  if (!rowCount) throw new Fault(409, 'stale_owner')
}

function sameHead(p: Current, { head }: Snapshot) {
  return p.head_repo_id === head.repo_id && p.head_ref === head.ref
}

export async function checkIdle(db: PoolClient, { repo_id, pr }: Pull) {
  const { rowCount } = await db.query(`SELECT FROM ${unfinished}
    WHERE repo_id=$1 AND pr=$2 LIMIT 1`, [repo_id, pr])
  if (rowCount) throw new Fault(409, 'conflict')
}

async function checkRelease(db: PoolClient, p: Current, source: AssignmentSource) {
  const { repo_id, pr, target_epoch } = p
  await checkIdle(db, p)
  const access = assignmentAccess(source)
  const { changed, pending } = await revision(db, { repo_id, pr, op: 'release' }, access)
  const state = describe(await decisions(db, access, target_epoch), changed, pending)
  if (state.blockers.some(b => b.code === 'unanswered' || b.code === 'declined'))
    throw new Fault(409, 'conflict')
}

function assignmentAccess({ identity, pr, snapshot, checked_at, decisions, reviews }: AssignmentSource): Access {
  return { identity, pr, snapshot, checked_at, reviews, changes: new Map(), decisions: decisions ?? new Map() }
}

async function sharedEpoch(db: PoolClient, p: Current, sha: string): Promise<number | undefined> {
  const { repo_id, pr, generation } = p
  // A PR can move to another head. Use the last synchronized version of
  // the branch actually held by this generation, including intermediate pushes.
  const { rows: [shared] } = await db.query(`
    SELECT t.target_epoch,t.snapshot #>> '{head,sha}' AS sha
    FROM assignments a JOIN targets t USING (repo_id,pr)
    WHERE a.repo_id=$1 AND a.pr=$2 AND a.generation=$3
      AND t.target_epoch >= a.target_epoch
      AND t.snapshot #>> '{head,repo_id}' = a.head_repo_id
      AND t.snapshot #>> '{head,ref}' = a.head_ref
    ORDER BY t.target_epoch DESC LIMIT 1`, [repo_id, pr, generation])
  if (shared && shared.sha === sha) return shared.target_epoch
}

// Run after receipt lookup and the locked reread, before any rejection can be recorded.
// Bind every displaced holder, including another PR using the same source branch.
async function checkRestored(db: PoolClient, rows: Current[], input: AssignmentInput, source: AssignmentSource) {
  const { restore_id } = source.identity
  const previous = rows.filter(p => p.state !== 'free' && p.restore_id !== restore_id)
  if (input.op !== 'claim') {
    if (previous.length) throw new Fault(503, 'unavailable')
    return
  }
  if (source.handoffs.filter(h => h.restored !== undefined).length !== previous.length)
    throw new Fault(503, 'unavailable')
  for (const p of previous) {
    const proofs = source.handoffs.filter(h => matches(h, p))
    const binding: RestoreBinding = {
      repo_id: input.repo_id, pr: input.pr, target_epoch: input.target_epoch, restore_id,
      previous_restore_id: p.restore_id, claim_receipt: p.claim_receipt,
      head_repo_id: p.head_repo_id, head_ref: p.head_ref,
    }
    if (p.state !== 'expired' || proofs.length !== 1 || proofs[0].generation !== p.generation ||
        !proofs[0].restored || 'interrupts' in proofs[0] || proofs[0].confirmed !== true ||
        !same(proofs[0].restored, binding)) throw new Fault(503, 'unavailable')
    p.restoredEpoch = await sharedEpoch(db, p, proofs[0].sha)
    if (!p.restoredEpoch) throw new Fault(503, 'unavailable')
  }
}

// A deadline observed before expiry cannot become evidence by waiting for a lock.
// Check both sides against the locked rows, even for two PRs on the same branch.
function checkTransfer(p: Current, target: Current, proof: Transfer, source: AssignmentSource): Choice | undefined {
  const { repo_id, pr, generation, claim_receipt, restore_id, head_repo_id, head_ref, basis_receipt, lease_expires_at } = p
  const { identity: { actor, device, session }, agent, snapshot: { head } } = source
  const binding = { claim_receipt, restore_id, head_repo_id, head_ref, basis_receipt, lease_expires_at,
    target: { repo_id: target.repo_id, pr: target.pr, generation: effective(target), restore_id,
      target_epoch: target.target_epoch, basis_receipt: target.basis_receipt,
      head_repo_id: head.repo_id, head_ref: head.ref, actor, agent, device, session } }
  if (proof.generation !== generation || !same(proof.binding, binding) || proof.expired !== true ||
      proof.stopped !== true || proof.running !== false || proof.reviewing !== false ||
      proof.posting !== false || proof.send_unknown !== false) throw new Fault(409, 'conflict')

  const { sha, work, preservation_ref, decision_ref } = proof
  if (work === 'clean' && preservation_ref === undefined && decision_ref === undefined) return
  if (!decision_ref || !Value.Check(Id, decision_ref) ||
      !(work === 'preserved' && Value.Check(Id, preservation_ref) ||
        work === 'unavailable' && preservation_ref === undefined)) throw new Fault(409, 'conflict')
  const expected: Consent = { repo_id, pr, generation, sha, binding, work,
    ...work === 'preserved' && { preservation_ref }, action: 'resume_shared', authorized: true, revoked: false }
  const decision = source.handoffDecisions?.get(decision_ref)
  if (decision?.revoked === true) throw new Fault(503, 'unavailable')
  if (!same(decision, expected)) throw new Fault(409, 'conflict')
  return { work, decision_ref }
}

// The caller's savepoint covers all terminals and the subsequent lease events.
async function interrupt(db: PoolClient, p: Current, access: Access,
                         evidence: readonly Interruption[], time: Attempt) {
  const { ordered, owner } = await matchInterruptions(db, p, access, evidence)
  await reservePlanExecutions(db, ordered.flatMap(e =>
    e.kind === 'plan' && e.mode === 'ended' ? [e.execution_id] : []))
  const { repo_id, pr, generation, target_epoch, basis_receipt, claim_receipt } = p
  for (const e of ordered) {
    const { kind, start_receipt, evidence_ref } = e
    const end = 'end' in e ? e.end : e
    const execution_id = end.mode === 'ended' ? ('proof' in end ? end.proof.execution_id : end.execution_id) : undefined
    const details = { generation, kind, start_receipt, evidence_ref, claim_receipt, mode: end.mode, execution_id }
    const receipt = await record(db, p, {
      actor: 'system', op: 'end' in e ? 'review_interrupt' : 'attempt_interrupt',
      command_id: `@interrupt:${start_receipt}`, fingerprint: digest({ claim_receipt, ...e }),
    }, details, time)
    if ('end' in e) await recoverReview(db, access, {
      repo_id, pr, review_id: start_receipt, kind: e.kind, target_epoch, basis_receipt, owner,
    }, e.end, receipt.receipt_id)
  }
}

async function claim(db: PoolClient, target: Current, rows: Current[], source: AssignmentSource, time: Attempt) {
  if (!source.open || rows.some(p => p.state === 'active' || p.state === 'unknown')) throw new Fault(409, 'conflict')
  const transfers = source.handoffs.filter((h): h is Transfer => h.restored === undefined)
  if (transfers.length !== rows.filter(p => p.state === 'expired' && !p.restoredEpoch).length)
    throw new Fault(409, 'conflict')
  for (const p of rows) {
    if (p.state === 'free') {
      await checkIdle(db, p)
      continue
    }
    let epoch = p.restoredEpoch, handoff: Choice | undefined
    if (!epoch) {
      const proofs = transfers.filter(h => matches(h, p))
      if (proofs.length !== 1) throw new Fault(409, 'conflict')
      handoff = checkTransfer(p, target, proofs[0], source)
      epoch = await sharedEpoch(db, p, proofs[0].sha)
      const { interrupts } = proofs[0]
      if (interrupts !== undefined) {
        if (!matches(p, target) || !sameHead(p, source.snapshot) || epoch !== p.target_epoch)
          throw new Fault(409, 'conflict')
        await interrupt(db, p, assignmentAccess(source), interrupts, time)
      }
    }
    if (!epoch) throw new Fault(409, 'conflict')
    await expire(db, p, epoch, time, handoff)
  }
}

async function expire(db: PoolClient, p: Current, epoch: number, time: Attempt, handoff?: Choice) {
  await checkIdle(db, p)
  const { repo_id, pr, generation, restore_id, lease_expires_at } = p
  // Scope and sequence belong to the expiring PR, even for a cross-PR claim.
  const receipt = await record(db, { ...p, target_epoch: epoch }, {
    actor: 'system', op: 'expire', command_id: `@expire:${generation}`,
    fingerprint: digest({ repo_id, pr, generation, restore_id, lease_expires_at }),
  }, { generation: effective(p), handoff }, time)
  await close(db, p, receipt.receipt_id, 'expired', lease_expires_at)
}

// Only after validating the proposed Git transitions under this PR's lock.
// Match unfinished work against the last synchronized snapshot, never the incoming SHA.
export async function expireForSync(db: PoolClient, access: Access, time: Attempt) {
  const proof = access.recovery!
  const [p] = await current(db, [access.identity.repo_id, access.pr, null, null], await time.sample())
  if (p.invalid || p.state !== 'expired' || p.claim_receipt !== proof.claim_receipt ||
      p.generation !== proof.generation || p.restore_id !== proof.restore_id ||
      p.lease_expires_at !== proof.lease_expires_at) throw new Fault(409, 'stale_owner')
  if (!proof.expired || !proof.stopped || proof.work !== 'clean' ||
      p.head_repo_id !== proof.head_repo_id || p.head_ref !== proof.head_ref ||
      p.basis_receipt !== proof.basis_receipt || p.snapshot.head.sha !== proof.sha ||
      await sharedEpoch(db, p, proof.sha) !== p.target_epoch) throw new Fault(409, 'conflict')
  await interrupt(db, p, { ...access, snapshot: p.snapshot }, proof.interrupts, time)
  await expire(db, p, p.target_epoch, time)
}

function requireOwner(p: Current, source: AssignmentSource, release: boolean) {
  const { identity: who, agent, snapshot, release: ready } = source
  if (p.state === 'free' || p.state === 'expired' || p.actor !== who.actor || p.agent !== agent ||
      who.bootstrap || who.claim?.pr !== p.pr || who.claim.generation !== p.generation ||
      who.claim.claim_receipt !== p.claim_receipt || p.device !== who.device || p.session !== who.session || !sameHead(p, snapshot)) throw new Fault(409, 'stale_owner')
  if (release && (ready?.shared !== true || ready.stopped !== true || ready.required_wait !== false ||
      ready.unshared !== false || ready.running !== false || ready.reviewing !== false || ready.posting !== false))
    throw new Fault(409, 'conflict')
}

async function update(db: PoolClient, p: Current, rows: Current[], input: Command,
                      source: AssignmentSource, event: Event, time: Attempt): Promise<Result> {
  const { op, repo_id, pr } = input
  const { identity: { actor, device, session, restore_id }, agent, snapshot, blockers } = source
  await db.query('SAVEPOINT assignment_change')
  try {
    if (!same(p.snapshot, snapshot)) throw new Fault(409, 'target_changed')
    // An epoch alone cannot identify a same-epoch amendment or prove a post-sync read.
    const pinned = source.basis_receipt !== undefined || (op === 'claim' && (p.amended || isConditionRef(p.change_ref ?? '')))
    if (input.target_epoch !== p.target_epoch || (pinned && source.basis_receipt !== p.basis_receipt))
      throw new Fault(409, 'stale_source')
    if (input.generation !== effective(p)) throw new Fault(409, 'stale_owner')
    if (op === 'claim') {
      const { changed, pending } = await revision(db, { repo_id, pr, op }, assignmentAccess(source))
      if (changed || pending.size) throw new Fault(409, 'target_changed')
      await claim(db, p, rows, source, time)
    } else requireOwner(p, source, op === 'release')
    if (op === 'release') await checkRelease(db, p, source)

    const generation = input.generation + (op === 'claim' || op === 'release' ? 1 : 0)
    const { receipt_id, details, at } = await record(db, p, event, { generation, blockers }, time)
    if (op === 'claim') {
      await db.query(`
        INSERT INTO assignments (repo_id,pr,generation,head_repo_id,head_ref,actor,agent,device,session,
          restore_id,target_epoch,claim_receipt,last_heartbeat_at,lease_expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [repo_id, pr, generation, snapshot.head.repo_id, snapshot.head.ref, actor, agent, device, session,
          restore_id, p.target_epoch, receipt_id, at, details.lease_expires_at])
    } else if (op === 'heartbeat') {
      await db.query(`UPDATE assignments SET last_heartbeat_at=$4,lease_expires_at=$5
        WHERE repo_id=$1 AND pr=$2 AND generation=$3`, [repo_id, pr, generation, at, details.lease_expires_at])
    } else if (op === 'release') await close(db, p, receipt_id, 'manual', at)
    // Serialize the final heartbeat decision with status until COMMIT.
    // A reader admitted earlier must finish before we check the old deadline.
    if (op === 'heartbeat') {
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1), $2::int)', [repo_id, pr])
    }
    await checkRestore(db, source.identity)
    // The original lease must still hold after any wait. Roll back the
    // provisional event and generation before recording a refusal.
    if (op === 'release') await checkRelease(db, p, source)
    const limit = op === 'claim' ? details.lease_expires_at : p.lease_expires_at
    time.confirm(await time.finalSample(), limit!, true)
    return { status: 201, receipt_id, duplicate: false, ...details }
  } catch (cause) {
    const collision = cause instanceof Error && 'code' in cause && cause.code === '23505' &&
      'constraint' in cause && (cause.constraint === 'assignments_open_pr' || cause.constraint === 'assignments_open_head')
    if (!collision && !(cause instanceof Fault && cause.status === 409)) throw cause
    await db.query('ROLLBACK TO SAVEPOINT assignment_change')
    const error = cause instanceof Fault ? cause.code : 'conflict'
    const { receipt_id } = await record(db, p, event, { error }, time)
    return { status: 409, receipt_id, error, duplicate: false }
  }
}

// The gate and the following statement use separate READ COMMITTED snapshots.
export async function readGate(db: PoolClient, repo: string, pr: number) {
  const { rows: [gate] } = await db.query(
    'SELECT pg_try_advisory_xact_lock_shared(hashtext($1), $2::int) AS ready', [repo, pr])
  if (!gate.ready) throw new Fault(503, 'unavailable')
}

export async function readLease(db: PoolClient, { identity, pr }: Access, stamp: Stamp,
                                synced?: Pick<Current, 'basis_receipt' | 'target_epoch'>): Promise<NonNullable<Access['lease']>> {
  const [p] = await current(db, [identity.repo_id, pr, null, null], stamp)
  if (synced && (p?.basis_receipt !== synced.basis_receipt || p.target_epoch !== synced.target_epoch))
    throw new Fault(503, 'unavailable')
  if (p?.invalid || (p?.claim_receipt && p.restore_id !== identity.restore_id))
    throw new Fault(503, 'unavailable')
  return {
    state: p?.state ?? 'free', generation: p ? effective(p) : 0,
    claim_receipt: p?.claim_receipt ?? null, claim_seq: p?.claim_seq ?? 0,
    actor: p?.actor ?? null, agent: p?.agent ?? null, device: p?.device ?? null,
    session: p?.session ?? null, restore_id: identity.restore_id,
    last_heartbeat_at: p?.last_heartbeat_at ?? null, lease_expires_at: p?.lease_expires_at ?? null,
    aligned: !!p?.snapshot && sameHead(p, p.snapshot),
  }
}

async function execute(db: PoolClient, input: AssignmentInput, source: AssignmentSource, lookup: boolean, time: Attempt): Promise<Result> {
  const { repo_id, pr, op } = input
  const { identity: { actor, device, session }, agent, snapshot: { head } } = source
  const keys = [repo_id, pr, op === 'claim' ? head.repo_id : null, head.ref]
  const read = op === 'status' || lookup
  await db.query(read ? 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED, READ ONLY'
                      : 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
  await time.enter(db)
  const locked = read ? undefined : (await db.query<Pull>(
    `SELECT p.repo_id,p.pr FROM pulls p WHERE ${related} ORDER BY p.repo_id,p.pr FOR UPDATE OF p`, keys)).rows
  await checkRestore(db, source.identity)
  verify(input, source)
  const fingerprint = digest({ input, actor, agent, device, session, claim: source.identity.claim })
  if (op !== 'status') {
    const { rows: [old] } = await db.query(`SELECT receipt_id,fingerprint,details FROM receipts
      WHERE repo_id=$1 AND pr=$2 AND command_id=$3`, [repo_id, pr, input.command_id])
    if (old) {
      if (old.fingerprint !== fingerprint) throw new Fault(409, 'conflict')
      return { status: 200, duplicate: true, receipt_id: old.receipt_id, ...old.details }
    }
    if (lookup) throw new Fault(503, 'unavailable')
  }
  if (op === 'status') await readGate(db, repo_id, pr)
  const rows = await current(db, keys, await time.sample(), locked)
  const p = rows.find(r => matches(r, input))
  if (!p || rows.some(r => !r.snapshot || r.invalid)) throw new Fault(503, 'unavailable')
  await checkRestored(db, rows, input, source)
  if (op !== 'status') return update(db, p, rows, input, source, { actor, op, command_id: input.command_id, fingerprint }, time)
  const { state, last_heartbeat_at, lease_expires_at } = p
  const owned = state === 'active' || state === 'unknown'
  if (!same(p.snapshot, source.snapshot) || (owned && !sameHead(p, source.snapshot)))
    throw new Fault(409, 'target_changed')
  return { status: 200, state, generation: effective(p), blockers: source.blockers,
    owner: owned ? p.actor : null,
    ...state !== 'free' && { last_heartbeat_at, lease_expires_at } }
}

export async function assignment(pool: Pool, input: AssignmentInput, observed: AssignmentSource): Promise<Result> {
  // The general target observer does not cover the assignment-specific
  // release conditions or handoff proofs. Bind those to this attempt too.
  const facts = () => ({ ...observed, stillCurrent: undefined })
  const initial = structuredClone(facts())
  const source = { ...initial, stillCurrent: () => observed.stillCurrent() === true && same(facts(), initial) }
  let time = await Attempt.begin(pool)
  const attempt = (lookup: boolean) => atomic(pool, async db => {
    const result = await execute(db, input, source, lookup, time)
    // New successes already rechecked restore immediately before the deadline.
    if (result.status !== 201) {
      await checkRestore(db, source.identity)
      const stamp = await time.finalSample()
      if (result.state) checkDisplay(time, stamp, {
        state: result.state, lease_expires_at: result.lease_expires_at ?? null })
    }
    return result
  }, () => {
    verify(input, source)
    time.check()
  })
  try {
    if (!Value.Check(inputSchema, input)) throw new Fault(400, 'invalid_input')
    verify(input, source)
    let result: Result
    try {
      result = await attempt(false).catch(error => {
        if (error instanceof LocksChanged) return attempt(false)
        throw error
      })
    } catch (error) {
      if (!(error instanceof CommitUnknown) || input.op === 'status') throw error
      time = time.forLookup()
      result = await attempt(true)
    }
    if (result.status === 200) {
      verify(input, source)
      time.check()
    }
    return result
  } catch (error) {
    if (error instanceof Fault) {
      const fault = time.diagnostic(error)
      return { status: fault.status, error: fault.code }
    }
    return { status: 503, error: 'unavailable' }
  }
}
