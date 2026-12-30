const { test } = require('node:test')
const assert = require('node:assert/strict')
const { validateGstin, checksum } = require('../utils/gst/gstin')
const { calculateGst, fareLines, components, paise } = require('../utils/gst/calculation')
const { validateConfiguration, effectiveConfiguration, placeOfSupply } = require('../utils/gst/configuration')
const { normalizeProfile } = require('../utils/gst/businessProfile')
const { financialYear } = require('../utils/invoice.service')
const { calculateRentalCompletionFare, getRentalConfig } = require('../utils/rentalPricing')
const { deriveAdminEarningsSettlementFields } = require('../utils/adminEarningsSettlement')
const { computeRideEarningsSplit } = require('../utils/rideEarningsSplit')
const { rejectProtectedBilling } = require('../middleware/gstBilling')

const gstin = first14 => first14 + checksum(first14)
const profile = { legalName: 'Fixture Company', gstin: gstin('27ABCDE1234F1Z'), billingAddress: '10 Test Road', state: 'Maharashtra', stateCode: '27', pinCode: '400001', email: 'billing@example.test' }
function config(pricing = 'exclusive') {
  const rule = { rateBps: 500, pricing, sac: '996412', placeOfSupplyRule: 'passenger_transport', components: Object.fromEntries(components.map(k => [k, { taxable: true }])) }
  return { version: 1, enabled: true, invoiceDeclaration: 'Test exemption declaration', effectiveFrom: '2020-01-01', supplier: { legalName: 'Fixture CERCA', gstin: profile.gstin, address: 'Registered test address', state: 'Maharashtra', stateCode: '27', pinCode: '400001' }, approvalReference: 'TEST-ONLY-NOT-A-RATE-RECOMMENDATION', liabilityModel: 'company_collects', commissionBasis: 'net_of_gst', cashTaxCollectionApproved: true, irp: { status: 'exempt', reason: 'test only' }, numbering: { prefix: 'CER', digits: 6 }, email: { automatic: true }, utgstStateCodes: ['04', '26', '31', '35', '38'], rules: { normal: structuredClone(rule), rental: structuredClone(rule) } }
}
test('GSTIN validates format, mod-36 checksum, jurisdiction and state match without asserting verification', () => {
  assert.equal(validateGstin(profile.gstin.toLowerCase(), '27'), profile.gstin)
  for (const value of ['', '27ABCDE1234F1Z1', '00ABCDE1234F1Z0', '27ABCDE1234F0Z0', '27ABCDE1234F1X0']) assert.throws(() => validateGstin(value))
  assert.throws(() => validateGstin(profile.gstin, '29'))
  assert.equal(normalizeProfile(profile).verification, undefined)
  assert.throws(() => normalizeProfile({ ...profile, pinCode: '123' }))
  assert.throws(() => normalizeProfile({ ...profile, email: 'wrong' }))
})
test('exclusive intra-state GST uses paise and conserves total', () => {
  const result = calculateGst({ lines: [{ code: 'baseFare', amountPaise: 10000 }], config: config(), placeOfSupply: '27' })
  assert.equal(result.cgstPaise, 250); assert.equal(result.sgstPaise, 250)
  assert.equal(result.netFarePaise, 10000); assert.equal(result.totalPaise, 10500)
})
test('inclusive inter-state GST extracts tax without increasing the payable', () => {
  const result = calculateGst({ lines: [{ code: 'baseFare', amountPaise: 10500 }], config: config('inclusive'), placeOfSupply: '29' })
  assert.equal(result.igstPaise, 500); assert.equal(result.netFarePaise, 10000); assert.equal(result.totalPaise, 10500)
})
test('UTGST uses explicitly approved jurisdiction mapping; odd paise reconcile', () => {
  const c = config(); c.supplier.stateCode = '04'
  const result = calculateGst({ lines: [{ code: 'baseFare', amountPaise: 10010 }], config: c, placeOfSupply: '04' })
  assert.equal(result.cgstPaise, 250); assert.equal(result.utgstPaise, 251); assert.equal(result.sgstPaise, 0)
  assert.equal(result.totalPaise, result.netFarePaise + result.taxPaise)
})
test('rental package and overage use existing pricing and component tax treatments', () => {
  const rentalConfig = getRentalConfig({})
  const fare = calculateRentalCompletionFare({ packageSnapshot: { baseFare: 1000, includedKm: 40, durationMinutes: 240, gracePeriodMinutes: 10, extraKmRate: 10, extraMinuteRate: 2, baseCommissionPercent: 12, overageCommissionPercent: 12 }, actualDistanceKm: 45, actualDurationMinutes: 265, config: rentalConfig })
  const lines = fareLines(fare.finalFare, { baseFare: fare.baseFare, distanceFare: fare.extraDistanceFare, timeFare: fare.extraTimeFare }, 'rental')
  assert.ok(lines.find(l => l.code === 'extraKm').amountPaise > 0)
  assert.ok(lines.find(l => l.code === 'extraMinutes').amountPaise > 0)
  const c = config(); c.rules.rental.components.extraMinutes.taxable = false
  const result = calculateGst({ lines, config: c, rideType: 'rental', placeOfSupply: '27' })
  assert.equal(result.taxPaise, Math.round((fare.baseFare + fare.extraDistanceFare) * 5))
  assert.equal(result.nonTaxablePaise, paise(fare.extraTimeFare))
})
test('discount, toll, parking and minimum/quote adjustment preserve original fare', () => {
  const c = config(); c.rules.normal.components.tollCharges.taxable = false
  const lines = fareLines(115, { baseFare: 100, tollCharges: 10, parkingCharges: 10, discount: 20 })
  assert.equal(lines.reduce((s, l) => s + l.amountPaise, 0), 11500)
  const g = calculateGst({ lines, config: c, placeOfSupply: '27' })
  assert.equal(g.nonTaxablePaise, 1000); assert.equal(g.taxPaise, 525)
  assert.throws(() => calculateGst({ lines: [{ code: 'unknown', amountPaise: 1 }], config: c, placeOfSupply: '27' }))
  assert.throws(() => paise(Infinity)); assert.throws(() => paise(null))
  assert.equal(paise('1.005'), 101); assert.equal(paise('-1.005'), -101)
})
test('rates, IRP applicability and accounting approval cannot be silently assumed', () => {
  assert.equal(validateConfiguration(config()).enabled, true)
  for (const patch of [{ approvalReference: '' }, { liabilityModel: 'driver_pays' }, { cashTaxCollectionApproved: false }, { irp: { status: 'required' } }, { rules: {} }]) assert.throws(() => validateConfiguration({ ...config(), ...patch }))
})
test('effective versions honor master gate and future dates', t => {
  const before = process.env.GST_CALCULATIONS_ENABLED
  t.after(() => { if (before === undefined) delete process.env.GST_CALCULATIONS_ENABLED; else process.env.GST_CALCULATIONS_ENABLED = before })
  const settings = { gstInvoicing: { versions: [config(), { enabled: false, version: 2, effectiveFrom: '2030-01-01' }] } }
  delete process.env.GST_CALCULATIONS_ENABLED
  assert.equal(effectiveConfiguration(settings), null)
  process.env.GST_CALCULATIONS_ENABLED = 'true'
  assert.equal(effectiveConfiguration(settings, '2026-01-01').version, 1)
  assert.equal(effectiveConfiguration(settings, '2031-01-01'), null)
})
test('place of supply is rule-driven and tax is not contingent on business selection', () => {
  assert.equal(placeOfSupply(config(), { pickupStateCode: '29' }), '29')
  assert.equal(placeOfSupply(config(), { business: profile, pickupStateCode: '29' }), '27')
  assert.throws(() => placeOfSupply(config(), {}))
  const c = config(); c.rules.rental.placeOfSupplyRule = 'recipient_or_supplier'
  assert.equal(placeOfSupply(c, { rideType: 'rental', recipientStateCode: '29' }), '29')
})
test('financial year rolls at midnight IST on April 1', () => {
  assert.equal(financialYear('2026-03-31T18:29:59Z'), '2526')
  assert.equal(financialYear('2026-03-31T18:30:00Z'), '2627')
})
test('commission applies to net fare and approved cash GST is a separate receivable', () => {
  const g = calculateGst({ lines: [{ code: 'baseFare', amountPaise: 10000 }], config: config(), placeOfSupply: '27' })
  const split = computeRideEarningsSplit(g.netFarePaise / 100, { platformFees: 20, driverCommissions: 80 })
  assert.equal(split.driverEarning, 80); assert.equal(split.platformFee, 20)
  const cash = deriveAdminEarningsSettlementFields({ paymentMethod: 'CASH', paymentStatus: 'completed', taxSnapshot: g }, split.platformFee)
  assert.equal(cash.cashPlatformReceivable.amount, 25)
  const online = deriveAdminEarningsSettlementFields({ paymentMethod: 'RAZORPAY', paymentStatus: 'completed', taxSnapshot: g }, split.platformFee)
  assert.equal(online.driverPayoutEligible, true); assert.equal(online.cashPlatformReceivable, undefined)
})
test('legacy bulk update APIs reject injected billing and Mongo operators', () => {
  for (const body of [{ 'businessProfile.enabled': true }, { $set: { businessProfile: {} } }, { taxSnapshot: {} }]) {
    let error; rejectProtectedBilling({ body }, {}, e => { error = e }); assert.equal(error.statusCode, 400)
  }
})
module.exports = { config, profile }
