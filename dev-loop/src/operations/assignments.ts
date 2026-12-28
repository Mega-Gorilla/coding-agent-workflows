import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import type { Pool, PoolClient } from 'pg'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import { Id, PositiveInt, RepoId, strict } from '../contracts/index.js'
import { authorize, type Identity } from '../rules/access.js'
import { checkTarget, type Snapshot } from '../rules/sources.js'
import { atomic, checkRestore, CommitUnknown, digest, Fault } from './common.js'

// Internal proof against tests/assignments.sql. No fallback to the stage 2 owner.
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
export type Handoff = Pull & { generation: number, sha: string, confirmed: boolean }
export type AssignmentSource = {
  identity: Identity, agent: string, pr: number, snapshot: Snapshot, checked_at: string,
  stillCurrent: () => boolean, clockTrusted: boolean, open: boolean, blockers: readonly string[],
  handoffs: readonly Handoff[],
  release?: {
    shared: boolean, stopped: boolean, required_wait: boolean, unshared: boolean,
    running: boolean, reviewing: boolean, posting: boolean
  }
}
type Times = { last_heartbeat_at: string, lease_expires_at: string }
type State = 'active' | 'unknown' | 'expired' | 'free'
type Details = Partial<Times> & { generation?: number, blockers?: readonly string[], error?: string }
type Result = Details & { status: number, receipt_id?: string, duplicate?: boolean, state?: State, owner?: string | null }
type Current = Pull & Times & {
  generation: number, target_epoch: number, snapshot: Snapshot, state: State,
  actor: string, agent: string, device: string, session: string, restore_id: string,
  head_repo_id: string, head_ref: string, invalid: boolean
}

function verify(input: AssignmentInput, source: AssignmentSource) {
  const { identity, agent, snapshot } = source
  authorize(identity, input.repo_id, input.op !== 'status')
  checkTarget(source)
  if (source.pr !== input.pr || snapshot.base.repo_id !== input.repo_id) throw new Fault(403, 'forbidden')
  if (input.op !== 'status' && input.restore_id !== identity.restore_id) throw new Fault(409, 'stale_owner')
  if (source.stillCurrent() !== true || source.clockTrusted !== true || !Value.Check(Id, agent) ||
      !snapshot.head.ref.startsWith('refs/heads/') || !Array.isArray(source.blockers) ||
      typeof source.open !== 'boolean') throw new Fault(503, 'unavailable')
}

function matches(a: Pull, b: Pull) { return a.repo_id === b.repo_id && a.pr === b.pr }
class LocksChanged extends Error {}

// Only a new claim may need to close another PR's expired assignment.
const related = `(p.repo_id,p.pr)=($1,$2) OR (p.repo_id,p.pr) IN (
  SELECT repo_id,pr FROM assignments WHERE released_at IS NULL AND head_repo_id=$3 AND head_ref=$4)`

async function current(db: PoolClient, keys: unknown[], locked?: Pull[]) {
  // A separate READ COMMITTED statement after FOR UPDATE sees the winner
  // of a wait. Preserve microseconds in both comparisons and subsequent writes.
  const { rows } = await db.query<Current>(`
    WITH observed AS (SELECT clock_timestamp() AS at)
    SELECT p.repo_id,p.pr,p.generation::float8, basis.target_epoch,basis.snapshot,
      a.actor,a.agent,a.device,a.session,a.restore_id,a.head_repo_id,a.head_ref,
      a.generation<>p.generation OR a.last_heartbeat_at>at AS invalid,
      coalesce(assignment_state(a.last_heartbeat_at,a.lease_expires_at,at),'free') AS state,
      to_json(a.last_heartbeat_at) AS last_heartbeat_at,to_json(a.lease_expires_at) AS lease_expires_at
    FROM pulls p CROSS JOIN observed
    LEFT JOIN assignments a ON (a.repo_id,a.pr)=(p.repo_id,p.pr) AND a.released_at IS NULL
    LEFT JOIN LATERAL (
      SELECT r.target_epoch,coalesce(c.snapshot,t.snapshot) AS snapshot
      FROM receipts r JOIN targets t USING(repo_id,pr,target_epoch)
      LEFT JOIN sync_changes c ON (c.repo_id,c.pr,c.receipt_id)=(r.repo_id,r.pr,r.receipt_id)
      WHERE (r.repo_id,r.pr)=(p.repo_id,p.pr) AND (c.receipt_id IS NOT NULL OR t.sync_receipt=r.receipt_id)
      ORDER BY r.event_seq DESC LIMIT 1
    ) basis ON true WHERE ${related}`, keys)
  if (locked && (locked.length !== rows.length || rows.some(p => !locked.some(l => matches(p, l)))))
    throw new LocksChanged()
  return rows
}

type Event = { actor: string, op: Command['op'] | 'expire', command_id: string, fingerprint: string }
async function record(db: PoolClient, p: Current, event: Event, details: Details) {
  const { actor, op, command_id, fingerprint } = event
  const advance = !details.error && (op === 'claim' || op === 'release' || op === 'expire')
  const renew = !details.error && (op === 'claim' || op === 'heartbeat')
  // Capture the actual acceptance time after waiting for the receipt table.
  // The receipt, the returned result and the assignment all use this instant.
  const { rows: [entry] } = await db.query<{ receipt_id: string, details: Details, at: string }>(`
    WITH issued AS (
      UPDATE pulls SET next_seq=next_seq+1,generation=generation+$3
      WHERE repo_id=$1 AND pr=$2 RETURNING repo_id,pr,next_seq-1 AS seq,clock_timestamp() AS at
    )
    INSERT INTO receipts (repo_id,pr,receipt_id,command_id,event_seq,actor,operation,fingerprint,target_epoch,status,recorded_at,details)
    SELECT repo_id,pr,$4,$5,seq,$6,$7,$8,$9,$10,at,
      $11::jsonb || CASE WHEN $12 THEN jsonb_build_object('last_heartbeat_at',at,'lease_expires_at',at+interval '300 seconds')
                         ELSE '{}'::jsonb END FROM issued
    RETURNING receipt_id,details,to_json(recorded_at) AS at`,
    [p.repo_id, p.pr, advance ? 1 : 0, randomUUID(), command_id, actor, op, fingerprint, p.target_epoch,
      details.error ? 409 : 201, details, renew])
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

async function claim(db: PoolClient, rows: Current[], source: AssignmentSource) {
  if (!source.open || rows.some(p => p.state === 'active' || p.state === 'unknown')) throw new Fault(409, 'conflict')
  for (const p of rows) {
    if (p.state === 'free') continue
    const { repo_id, pr, generation, restore_id, lease_expires_at } = p
    const proof = source.handoffs.find(h => matches(h, p) && h.generation === generation)
    if (proof?.confirmed !== true) throw new Fault(409, 'conflict')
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
    if (!shared || shared.sha !== proof.sha) throw new Fault(409, 'conflict')
    // '@' is outside the client command ID alphabet. Scope and sequence
    // belong to the expiring PR, even if the applicant targets another PR.
    const receipt = await record(db, { ...p, target_epoch: shared.target_epoch }, {
      actor: 'system', op: 'expire', command_id: `@expire:${generation}`,
      fingerprint: digest({ repo_id, pr, generation, restore_id, lease_expires_at }),
    }, { generation: effective(p) })
    await close(db, p, receipt.receipt_id, 'expired', lease_expires_at)
  }
}

function requireOwner(p: Current, source: AssignmentSource, release: boolean) {
  const { identity: who, agent, snapshot, release: ready } = source
  if (p.state === 'free' || p.state === 'expired' || p.actor !== who.actor || p.agent !== agent ||
      p.device !== who.device || p.session !== who.session || !sameHead(p, snapshot)) throw new Fault(409, 'stale_owner')
  if (release && (ready?.shared !== true || ready.stopped !== true || ready.required_wait !== false ||
      ready.unshared !== false || ready.running !== false || ready.reviewing !== false || ready.posting !== false))
    throw new Fault(409, 'conflict')
}

async function update(db: PoolClient, p: Current, rows: Current[], input: Command,
                      source: AssignmentSource, event: Event): Promise<Result> {
  const { op, repo_id, pr } = input
  const { identity: { actor, device, session, restore_id }, agent, snapshot, blockers } = source
  await db.query('SAVEPOINT assignment_change')
  try {
    if (!same(p.snapshot, snapshot)) throw new Fault(409, 'target_changed')
    if (input.target_epoch !== p.target_epoch) throw new Fault(409, 'stale_source')
    if (input.generation !== effective(p)) throw new Fault(409, 'stale_owner')
    if (op === 'claim') await claim(db, rows, source)
    else requireOwner(p, source, op === 'release')

    const generation = input.generation + (op === 'claim' || op === 'release' ? 1 : 0)
    const { receipt_id, details, at } = await record(db, p, event, { generation, blockers })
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
    const limit = op === 'claim' ? details.lease_expires_at : p.lease_expires_at
    const { rowCount } = await db.query('SELECT WHERE clock_timestamp() < $1::timestamptz', [limit])
    if (!rowCount) throw new Fault(409, 'stale_owner')
    return { status: 201, receipt_id, duplicate: false, ...details }
  } catch (cause) {
    const collision = cause instanceof Error && 'code' in cause && cause.code === '23505' &&
      'constraint' in cause && (cause.constraint === 'assignments_open_pr' || cause.constraint === 'assignments_open_head')
    if (!collision && !(cause instanceof Fault && cause.status === 409)) throw cause
    await db.query('ROLLBACK TO SAVEPOINT assignment_change')
    const error = cause instanceof Fault ? cause.code : 'conflict'
    const { receipt_id } = await record(db, p, event, { error })
    return { status: 409, receipt_id, error, duplicate: false }
  }
}

async function execute(db: PoolClient, input: AssignmentInput, source: AssignmentSource, lookup: boolean): Promise<Result> {
  const { repo_id, pr, op } = input
  const { identity: { actor, device, session, restore_id }, agent, snapshot: { head } } = source
  const keys = [repo_id, pr, op === 'claim' ? head.repo_id : null, head.ref]
  const read = op === 'status' || lookup
  await db.query(read ? 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED, READ ONLY'
                      : 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
  const locked = read ? undefined : (await db.query<Pull>(
    `SELECT p.repo_id,p.pr FROM pulls p WHERE ${related} ORDER BY p.repo_id,p.pr FOR UPDATE OF p`, keys)).rows
  await checkRestore(db, source.identity)
  verify(input, source)
  const fingerprint = digest({ input, actor, agent, device, session })
  if (op !== 'status') {
    const { rows: [old] } = await db.query(`SELECT receipt_id,fingerprint,details FROM receipts
      WHERE repo_id=$1 AND pr=$2 AND command_id=$3`, [repo_id, pr, input.command_id])
    if (old) {
      if (old.fingerprint !== fingerprint) throw new Fault(409, 'conflict')
      return { status: 200, duplicate: true, receipt_id: old.receipt_id, ...old.details }
    }
    if (lookup) throw new Fault(503, 'unavailable')
  }
  if (op === 'status') {
    // A pending heartbeat may still replace the old deadline. Take a new
    // snapshot in current() only after acquiring the corresponding read lock.
    const { rows: [gate] } = await db.query(
      'SELECT pg_try_advisory_xact_lock_shared(hashtext($1), $2::int) AS ready', [repo_id, pr])
    if (!gate.ready) throw new Fault(503, 'unavailable')
  }
  const rows = await current(db, keys, locked)
  const p = rows.find(r => matches(r, input))
  if (!p || rows.some(r => !r.snapshot || r.invalid || (r.state !== 'free' && r.restore_id !== restore_id)))
    throw new Fault(503, 'unavailable')
  if (op !== 'status') return update(db, p, rows, input, source, { actor, op, command_id: input.command_id, fingerprint })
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
  const attempt = (lookup: boolean) => atomic(pool, async db => {
    const result = await execute(db, input, source, lookup)
    // New successes already rechecked restore immediately before the deadline.
    if (result.status !== 201) await checkRestore(db, source.identity)
    verify(input, source)
    return result
  })
  try {
    if (!Value.Check(inputSchema, input)) throw new Fault(400, 'invalid_input')
    verify(input, source)
    try {
      return await attempt(false).catch(error => {
        if (error instanceof LocksChanged) return attempt(false)
        throw error
      })
    } catch (error) {
      if (error instanceof CommitUnknown && input.op !== 'status') return await attempt(true)
      throw error
    }
  } catch (error) {
    if (error instanceof Fault) return { status: error.status, error: error.code }
    return { status: 503, error: 'unavailable' }
  }
}
