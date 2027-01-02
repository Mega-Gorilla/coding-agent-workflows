import assert from 'node:assert/strict'
import { test } from 'node:test'
import { orderSummary } from './summary.ts'

test('totals a synthetic order and applies one discount', () => {
  assert.equal(orderSummary([800, 650], 250), '1200 円')
  assert.equal(orderSummary([75], 0), '75 円')
})

test('caps the discount at the subtotal', () => {
  assert.equal(orderSummary([200, 100], 450), '0 円')
  assert.equal(orderSummary([], 0), '0 円')
})

test('rejects invalid amounts and oversized orders', () => {
  assert.throws(() => orderSummary([500, -1], 0), RangeError)
  assert.throws(() => orderSummary([1.5], 0), RangeError)
  assert.throws(() => orderSummary([100], 1_000_000), RangeError)
  assert.throws(() => orderSummary(Array(101).fill(1), 0), RangeError)
})
