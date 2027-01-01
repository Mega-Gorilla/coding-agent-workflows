// Synthetic checkout. All values are whole yen, 0–999,999 per input.
// At most 100 items. A discount cannot reduce the amount due below zero.
export function orderSummary(prices: readonly number[], discount: number): string {
  if (prices.length > 100) throw new RangeError('too many items')
  let subtotal = 0
  for (const price of prices) subtotal += yen(price)
  const due = Math.max(0, subtotal - yen(discount))
  return `${due} 円`
}

function yen(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 999_999) {
    throw new RangeError('invalid amount')
  }
  return value
}
