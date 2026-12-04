const { test } = require('node:test')
const assert = require('node:assert/strict')
const { computeRideEarningsSplit } = require('../utils/rideEarningsSplit')

test('a two rupee fare cannot create negative driver earnings', () => {
  assert.deepEqual(computeRideEarningsSplit(2), {
    grossFare: 2, platformFee: 2, driverEarning: 0
  })
})

test('earnings remain nonnegative and sum to the fare around the fee threshold', () => {
  for (const fare of [0, 0.01, 1, 4, 4.04, 4.05, 5, 99.99, 100, 200, 1000]) {
    const split = computeRideEarningsSplit(fare)
    assert.ok(split.platformFee >= 0 && split.platformFee <= fare)
    assert.ok(split.driverEarning >= 0)
    assert.ok(Math.abs(split.platformFee + split.driverEarning - fare) < 1e-9)
  }
})

test('standard fares retain the existing split', () => {
  assert.deepEqual(computeRideEarningsSplit(100), {
    grossFare: 100, platformFee: 5, driverEarning: 95
  })
  assert.deepEqual(computeRideEarningsSplit(200), {
    grossFare: 200, platformFee: 6, driverEarning: 194
  })
})
