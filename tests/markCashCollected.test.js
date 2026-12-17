const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const source = fs.readFileSync(require.resolve('../Controllers/Driver/driver.controller'), 'utf8')
const handlerSource = source.slice(source.indexOf('const markCashCollected ='), source.indexOf('// new helper: retrieve driver documents'))
test('cash collection delegates financial changes to atomic settlement service', async () => {
  const ride = { _id: '000000000000000000000001', driver: '000000000000000000000002', status: 'completed', paymentMethod: 'CASH', fare: 100, save: async () => {} }
  let calls = 0
  const handler = vm.runInNewContext(handlerSource + '\nmarkCashCollected', {
    Driver: { findById: async () => ({}) }, Ride: { findById: async () => ride },
    logger: { info() {}, error() {} },
    require: dependency => {
      if (dependency.endsWith('paymentDispute.model')) return { findOne: async () => null, TERMINAL_STATUSES: [] }
      if (dependency.endsWith('adminEarningsSettlement')) return { syncAdminEarningsAfterRidePaid: async id => { assert.equal(id, ride._id); calls++ } }
      throw Error('Unexpected dependency ' + dependency)
    }
  })
  const res = { status(code) { this.code = code; return this }, json(body) { this.body = body } }
  await handler({ params: { driverId: ride.driver, rideId: ride._id } }, res)
  assert.equal(res.code, 200)
  assert.equal(calls, 1)
  assert.equal(ride.paymentCollection.amountReceived, 100)
})

