const { test } = require('node:test')
const assert = require('node:assert/strict')
const { paise } = require('../utils/driverSettlementMath')
const { normalizeEarningFinancials } = require('../utils/driverEarningsFinancials')
const { sourceAmounts } = require('../utils/driverAutoSettlement.service')
const { computeRideEarningsSplit } = require('../utils/rideEarningsSplit')

function completedRow (overrides = {}) {
  return {
    _id: 'earning-1',
    grossFare: 100,
    platformFee: 5,
    driverEarning: 95,
    paymentMethodSnapshot: 'RAZORPAY',
    paymentStatus: 'completed',
    riderFundsStatus: 'captured',
    driverPayoutEligible: true,
    rideId: {
      _id: 'ride-1',
      status: 'completed',
      paymentStatus: 'completed',
      paymentMethod: 'RAZORPAY',
      tips: 0,
      fare: 100,
    },
    ...overrides,
  }
}

test('diagnostic paise validation identifies the exact financial field', () => {
  assert.throws(
    () => paise(-1, 'AdminEarnings.driverEarning', { earningId: 'earning-1' }),
    error => error.code === 'INVALID_AMOUNT' &&
      error.details.field === 'AdminEarnings.driverEarning' &&
      error.details.earningId === 'earning-1'
  )
})

test('historical negative split is repaired by the existing cap-and-remainder rule', () => {
  const normalized = normalizeEarningFinancials(completedRow({ grossFare: 2, platformFee: 4.02, driverEarning: -2.02 }))
  assert.deepEqual(normalized.patch, { platformFee: 2, driverEarning: 0 })
  assert.deepEqual(normalized.issues, [])
})

test('a missing split side is derived only from a valid gross and counterpart', () => {
  const normalized = normalizeEarningFinancials(completedRow({ platformFee: undefined }))
  assert.equal(normalized.patch.platformFee, 5)
  assert.deepEqual(normalized.issues, [])

  const ambiguous = normalizeEarningFinancials(completedRow({ grossFare: undefined, platformFee: undefined, driverEarning: undefined }))
  assert.ok(ambiguous.issues.includes('grossFare:missing'))
  assert.ok(ambiguous.issues.includes('platformFee:missing'))
  assert.ok(ambiguous.issues.includes('driverEarning:missing'))
})

test('malformed tips are reviewed and never defaulted to zero', () => {
  const row = completedRow({ rideId: { ...completedRow().rideId, tips: -3 } })
  const source = sourceAmounts(row)
  assert.equal(source.valid, false)
  assert.ok(source.financialIssues.includes('ride.tips:negative'))
  assert.equal(source.credit, 0)
})

test('historical missing tips remain compatible and retain the commission split', () => {
  const row = completedRow({ rideId: { ...completedRow().rideId, tips: undefined } })
  const source = sourceAmounts(row)
  assert.equal(source.valid, true)
  assert.equal(source.credit, 9500)
  assert.deepEqual(computeRideEarningsSplit(100), { grossFare: 100, platformFee: 5, driverEarning: 95 })
})
