import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { Answer, Finish, Input, Receipt, RequestBody, Start } from '../contracts/index.js'
import { requireSource, usable, type Access, type Item, type Source } from '../rules/sources.js'
import { Fault } from './common.js'

type Details = Omit<Partial<Receipt>, 'error'>
type Change = { details: Details, save: () => Promise<void> }

// Decide first. Only after a receipt exists do we append the corresponding
// domain rows. SQL errors must roll back everything, including the receipt.
export async function prepare(db: PoolClient, input: Input, access: Access,
                              epoch: number, receipt: string): Promise<Change> {
  const scope = [input.repo_id, input.pr]
  const { snapshot } = access
  if (input.op === 'sync') {
    return { details: { sha: snapshot.head.sha, checked_at: access.checked_at }, async save() {
      if (!epoch) await db.query('INSERT INTO targets VALUES ($1,$2,1,$3,$4)', [...scope, snapshot, receipt])
    } }
  }
  if (input.op === 'request') {
    const { items } = input.body as RequestBody
    const versions = items.map(({ item_id }) => ({ item_id, item_epoch: 1 }))
    if (items.length !== new Set(items.map(x => x.item_id)).size) throw new Fault(409, 'conflict')
    if (items.some(i => i.issue && !snapshot.requirements[i.issue])) throw new Fault(422, 'missing_source')
    const request = randomUUID()
    return { details: { request_id: request, items: versions }, async save() {
      await db.query("INSERT INTO requests VALUES ($1,$2,$3,$4,'test',$5)", [...scope, request, epoch, receipt])
      for (const [index, item] of items.entries()) {
        const { item_id, required, definition, version, conditions, issue } = item
        await db.query('INSERT INTO items VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
          [...scope, request, item_id, versions[index].item_epoch, required, definition, version, conditions,
           issue, issue && snapshot.requirements[issue]])
      }
    } }
  }
  if (input.op === 'result') {
    const { result } = input.body as Finish
    const { rows: [start] } = await db.query(`
      SELECT m.start_receipt, m.target_epoch, m.item_epoch, m.request_id, m.item_id, m.sha, r.result
      FROM measurements m LEFT JOIN results r USING (repo_id,pr,measurement_id)
      WHERE m.repo_id=$1 AND m.pr=$2 AND m.measurement_id=$3`, [...scope, input.id])
    if (!start) throw new Fault(422, 'missing_source')
    if (start.result) throw new Fault(409, 'conflict')
    if (start.target_epoch !== epoch || start.sha !== snapshot.head.sha) throw new Fault(409, 'stale_source')
    return { details: { ...start, measurement_id: input.id, measurement_receipt: receipt, result }, async save() {
      await db.query('INSERT INTO results VALUES ($1,$2,$3,$4,$5)', [...scope, input.id, receipt, result])
    } }
  }

  const { request_id, item_id, item_epoch } = input.body as Start
  const dest = [...scope, request_id, item_id, item_epoch]
  const { rows: [item] } = await db.query<Item>(`
    SELECT i.* FROM items i JOIN requests q USING (repo_id,pr,request_id)
    WHERE i.repo_id=$1 AND i.pr=$2 AND i.request_id=$3 AND i.item_id=$4
      AND i.item_epoch=$5 AND q.target_epoch=$6`, [...dest, epoch])
  if (!item) throw new Fault(409, 'stale_source')
  const sha = snapshot.head.sha
  if (input.op === 'start') {
    const measurement = randomUUID()
    const { definition, version, conditions } = item
    return { details: { measurement_id: measurement, request_id, item_id, item_epoch,
      sha, definition, version, conditions }, async save() {
      await db.query('INSERT INTO measurements VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [...scope, measurement, receipt, request_id, item_id, item_epoch, epoch, sha])
    } }
  }

  const { measurement_receipt, decision_ref } = input.body as Answer
  if (!measurement_receipt) throw new Fault(422, 'missing_source')
  requireSource(access, epoch, input.body as Answer, false)
  const { rows: [source] } = await db.query<Source>(`
    SELECT m.start_receipt, m.sha, m.target_epoch, r.result, i.*
    FROM results r JOIN measurements m USING (repo_id,pr,measurement_id)
      JOIN items i USING (repo_id,pr,request_id,item_id,item_epoch)
    WHERE r.repo_id=$1 AND r.pr=$2 AND r.measurement_receipt=$3`, [...scope, measurement_receipt])
  if (!usable(source, item, epoch, sha)) throw new Fault(422, 'missing_source')
  const existing = await db.query(`
    SELECT 1 FROM answers WHERE repo_id=$1 AND pr=$2 AND
      ((request_id=$3 AND item_id=$4 AND item_epoch=$5) OR decision_ref=$6)`, [...dest, decision_ref])
  if (existing.rowCount) throw new Fault(409, 'conflict')
  return { details: { request_id, item_id, item_epoch, measurement_receipt,
    start_receipt: source.start_receipt, decision_ref, sha }, async save() {
    await db.query('INSERT INTO answers VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [...dest, receipt, measurement_receipt, decision_ref])
  } }
}
