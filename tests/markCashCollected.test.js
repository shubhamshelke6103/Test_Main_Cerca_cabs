const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const AdminEarnings = require('../Models/Admin/adminEarnings.model')
const { computeRideEarningsSplit } = require('../utils/rideEarningsSplit')

// Isolate the endpoint from unrelated controller services and external connections.
const source = fs.readFileSync(require.resolve('../Controllers/Driver/driver.controller'), 'utf8')
const handlerSource = source.slice(
  source.indexOf('const markCashCollected ='),
  source.indexOf('// new helper: retrieve driver documents')
)

for (const settled of [false, true]) {
  test(`cash collection repairs legacy negative earnings (settled=${settled})`, async () => {
    const earning = new AdminEarnings({
      rideId: '000000000000000000000001',
      driverId: '000000000000000000000002',
      riderId: '000000000000000000000003',
      grossFare: 2,
      platformFee: 4.02,
      driverEarning: -2.0199999999999996,
      rideDate: new Date(),
      ...(settled ? { cashPlatformReceivable: { amount: 2, status: 'settled' } } : {})
    })
    let saves = 0
    earning.save = async () => { await earning.validate(); saves++ }
    const ride = {
      _id: earning.rideId,
      driver: earning.driverId,
      status: 'completed',
      paymentMethod: 'CASH',
      fare: 2,
      save: async () => {}
    }
    const handler = vm.runInNewContext(`${handlerSource}\nmarkCashCollected`, {
      Driver: { findById: async () => ({}) },
      Ride: { findById: async () => ride },
      computeRideEarningsSplit,
      logger: { info () {}, error () {} },
      require: (path) => {
        if (path.endsWith('paymentDispute.model')) {
          return { findOne: async () => null, TERMINAL_STATUSES: [] }
        }
        if (path.endsWith('adminEarnings.model')) return { findOne: async () => earning }
        throw new Error(`Unexpected dependency: ${path}`)
      }
    })
    const res = { status (code) { this.code = code; return this }, json (body) { this.body = body } }
    const req = { params: { driverId: String(earning.driverId), rideId: String(earning.rideId) } }
    await handler(req, res)
    assert.equal(res.code, 200, res.body?.error)
    assert.equal(earning.driverEarning, 0)
    assert.equal(earning.platformFee, 2)
    assert.equal(earning.cashPlatformReceivable.amount, 2)
    assert.equal(earning.cashPlatformReceivable.status, settled ? 'settled' : 'outstanding')
    assert.equal(earning.driverPayoutEligible, false)
    assert.equal(ride.paymentCollection.amountReceived, 2)
    await handler(req, res)
    assert.equal(res.code, 200, res.body?.error)
    assert.equal(saves, 2)
    assert.equal(earning.cashPlatformReceivable.status, settled ? 'settled' : 'outstanding')
  })
}
