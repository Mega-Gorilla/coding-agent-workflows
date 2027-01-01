import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { acceptTrial, ownerMessage, permission } from '../src/adapters/preview-owner.js'

const turn = (...items: object[]) => ({ id: randomUUID(), itemsView: 'full', items })
function exchange(question: string, answer: string, call: string) {
  const ask = { type: 'agentMessage', id: call, delivery: 'async', phase: 'final_answer',
    questions: [{ title: question, options: ['decline', acceptTrial] }] }
  const questionItemId = JSON.stringify(['request_user_input_async', call, 0])
  const text = ' <send_user_message_question_reply>\n' + JSON.stringify([{ questionItemId, question, answer }]) +
    '\n</send_user_message_question_reply>\n'
  const reply = { type: 'userMessage', id: 'item-1', clientId: randomUUID(), content: [{ type: 'text', text }] }
  return { ask, reply }
}

export function ownerReply(chat: string, question: string, answer = acceptTrial, call = 'call_' + randomUUID()) {
  const { ask, reply } = exchange(question, answer, call)
  return ownerMessage(chat, [turn(ask, reply)])
}

test('P3: only the first reply to a recorded question can authorize one trial', () => {
  const chat = randomUUID(), question = 'test conditions'
  const { ask, reply } = exchange(question, acceptTrial, 'call_test')
  const verify = (...data: object[]) => permission(ownerMessage(chat, data), question)
  const history = turn(ask, { type: 'reasoning', id: 'item-0' }, reply)
  const first = verify(history)
  assert.deepEqual(verify(structuredClone(history)), first)
  const later = { ...reply, clientId: randomUUID() }
  const acrossTurns = verify(turn(later), turn(ask))
  assert.notEqual(acrossTurns.sourceId, first.sourceId)
  assert.equal(acrossTurns.permitId, first.permitId)
  assert.notEqual(permission(ownerReply(chat, question), question).permitId, first.permitId)
  assert.throws(() => verify(turn(later), history))
  assert.throws(() => verify(turn(ask, reply, later)))
  assert.throws(() => verify(turn(), history))
  assert.throws(() => verify(turn(reply)))
  assert.throws(() => verify(turn(reply, ask)))
  assert.throws(() => verify(turn(ask, ask, reply)))
  assert.throws(() => verify(turn(ask, reply, { ...ask, id: 'call_next' })))
  assert.throws(() => verify({ ...history, itemsView: 'summary' }))
  assert.throws(() => verify(turn(ask, { ...reply, clientId: null })))
  for (const change of [
    { id: 'call_other' }, { delivery: null }, { phase: 'commentary' },
    { questions: [{ title: 'other', options: [acceptTrial] }] },
    { questions: [{ title: question, options: ['decline'] }] },
    { questions: [...ask.questions, ...ask.questions] },
  ]) assert.throws(() => verify(turn({ ...ask, ...change }, reply)))
  for (const [field, value] of [
    ['call_test', 'call_other'], ['0]', '1]'], ['0]', '0,1]'], [question, 'other'], [acceptTrial, 'decline'],
  ]) assert.throws(() => verify(turn(ask, { ...reply,
    content: [{ type: 'text', text: reply.content[0].text.replace(field, value) }] })))
})
