const { test } = require('node:test')
const assert = require('node:assert/strict')
const {
  DEFAULT_RENTAL_CONFIG,
  getRentalConfig,
  validateRentalConfig,
  validateRentalScheduleWindow,
  calculateRentalQuote,
  calculateRentalCompletionFare,
  computeRentalEarningsSplit,
  evaluateRentalCancellationFee,
  doTimeSlotsOverlap,
  formatPublicRentalCatalog,
  stripOtpForDriverPayload,
} = require('../utils/rentalPricing')

test('default catalog exposes all 5 packages using Cerca Zip, Glide, Titan', () => {
  const catalog = formatPublicRentalCatalog({})
  assert.equal(catalog.enabled, true)
  assert.equal(catalog.allowInstantRental, false)
  assert.deepEqual(catalog.vehicleTiers, ['cercaZip', 'cercaGlide', 'cercaTitan'])
  assert.equal(catalog.packages.length, 5)
  assert.deepEqual(
    catalog.packages.map((p) => p.code),
    ['1H_10KM', '2H_20KM', '4H_40KM', '8H_80KM', '12H_120KM']
  )
  assert.equal(catalog.passThroughFees.tollsAndStateTaxes.paidDirectly, true)
  assert.equal(catalog.passThroughFees.parking.paidDirectly, true)
  assert.equal(catalog.passThroughFees.tollsAndStateTaxes.commissionApplicable, false)
  assert.equal(catalog.passThroughFees.parking.commissionApplicable, false)
})

test('8 Hr / 80 km commission model matches PDF 2 example exactly', () => {
  const zip = calculateRentalQuote({ packageCode: '8H_80KM', vehicleType: 'cercaZip' })
  assert.equal(zip.baseFare, 1450)
  assert.equal(zip.earningsBreakdown.platformFee, 174)
  assert.equal(zip.earningsBreakdown.driverEarning, 1276)

  const glide = calculateRentalQuote({ packageCode: '8H_80KM', vehicleType: 'cercaGlide' })
  assert.equal(glide.baseFare, 1800)
  assert.equal(glide.earningsBreakdown.platformFee, 216)
  assert.equal(glide.earningsBreakdown.driverEarning, 1584)

  const titan = calculateRentalQuote({ packageCode: '8H_80KM', vehicleType: 'cercaTitan' })
  assert.equal(titan.baseFare, 2600)
  assert.equal(titan.earningsBreakdown.platformFee, 312)
  assert.equal(titan.earningsBreakdown.driverEarning, 2288)
})

test('legacy vehicle tier names resolve to canonical Cerca Zip / Glide / Titan', () => {
  const q1 = calculateRentalQuote({ packageCode: '4H_40KM', vehicleType: 'Hatchback' })
  const q2 = calculateRentalQuote({ packageCode: '4H_40KM', vehicleType: 'Sedan' })
  const q3 = calculateRentalQuote({ packageCode: '4H_40KM', vehicleType: 'SUV' })
  assert.equal(q1.vehicleType, 'cercaZip')
  assert.equal(q2.vehicleType, 'cercaGlide')
  assert.equal(q3.vehicleType, 'cercaTitan')
})

test('admin-configured package prices override PDF defaults cleanly', () => {
  const customSettings = {
    rentalPricingConfigurations: {
      packages: [
        {
          code: '8H_80KM',
          label: '8 Hr / 80 km',
          durationHours: 8,
          durationMinutes: 480,
          includedKm: 80,
          enabled: true,
          prices: { cercaZip: 1500, cercaGlide: 1900, cercaTitan: 2700 },
        },
      ],
      commission: { baseCommissionPercent: 12, overageCommissionPercent: 10 },
      gracePeriodMinutes: 8,
    },
  }
  const quote = calculateRentalQuote({
    packageCode: '8H_80KM',
    vehicleType: 'cercaZip',
    settings: customSettings,
  })
  assert.equal(quote.baseFare, 1500)
  assert.equal(quote.gracePeriodMinutes, 8)
  assert.equal(quote.earningsBreakdown.platformFee, 180)
  assert.equal(quote.earningsBreakdown.driverEarning, 1320)
  assert.equal(quote.earningsBreakdown.driverOverageKeepPercent, 90)
})

test('zero surge gouging clamps peak multiplier at 1.25x', () => {
  const q = calculateRentalQuote({
    packageCode: '8H_80KM',
    vehicleType: 'cercaZip',
    peakMultiplier: 2.5,
  })
  assert.equal(q.peakMultiplier, 1.25)
  assert.equal(q.baseFare, 1812.5)
})

test('validateRentalConfig enforces bounds on grace, surge cap, commission, and scheduling', () => {
  assert.doesNotThrow(() => validateRentalConfig(DEFAULT_RENTAL_CONFIG))
  assert.throws(() => validateRentalConfig({ gracePeriodMinutes: 4 }), /between 5 and 10/)
  assert.throws(() => validateRentalConfig({ gracePeriodMinutes: 11 }), /between 5 and 10/)
  assert.throws(() => validateRentalConfig({ surgeCap: { minMultiplier: 1, maxMultiplier: 1.5 } }), /1\.25/)
  assert.throws(() => validateRentalConfig({ commission: { overageCommissionPercent: 20 } }), /10 and 15/)
  assert.throws(() => validateRentalConfig({ scheduling: { dispatchLeadMinutes: 30 } }), /45 and 60/)
  assert.throws(() => validateRentalConfig({ scheduling: { driverConfirmWindowMinutes: 3 } }), /5 and 10/)
  assert.throws(() => validateRentalConfig({ maxTrustedContactsPerRide: 6 }), /1 and 5/)
})

test('strict package floor applies on early return', () => {
  const snapshot = {
    durationHours: 4,
    durationMinutes: 240,
    includedKm: 40,
    baseFare: 974,
    gracePeriodMinutes: 10,
    extraKmRate: 16,
    extraMinuteRate: 2.5,
    baseCommissionPercent: 12,
    overageCommissionPercent: 12,
  }
  const result = calculateRentalCompletionFare({
    packageSnapshot: snapshot,
    actualDurationMinutes: 65,
    actualDistanceKm: 12,
  })
  assert.equal(result.finalFare, 974)
  assert.equal(result.overageTotal, 0)
  assert.equal(result.packageFloorApplied, true)
})

test('grace period prevents extra time charge until exceeded', () => {
  const snapshot = {
    durationHours: 4,
    durationMinutes: 240,
    includedKm: 40,
    baseFare: 764,
    gracePeriodMinutes: 10,
    extraKmRate: 11,
    extraMinuteRate: 2,
    baseCommissionPercent: 12,
    overageCommissionPercent: 15,
  }
  // Exactly at includedMinutes + gracePeriodMinutes = 250 -> no extra time charge
  const withinGrace = calculateRentalCompletionFare({
    packageSnapshot: snapshot,
    actualDurationMinutes: 250,
    actualDistanceKm: 40,
  })
  assert.equal(withinGrace.billableExtraMinutes, 0)
  assert.equal(withinGrace.overageTotal, 0)

  // 265 min (+15 billable) and 50 km (+10 billable)
  const over = calculateRentalCompletionFare({
    packageSnapshot: snapshot,
    actualDurationMinutes: 265,
    actualDistanceKm: 50,
  })
  assert.equal(over.billableExtraMinutes, 15)
  assert.equal(over.extraTimeFare, 30)
  assert.equal(over.billableExtraKm, 10)
  assert.equal(over.extraDistanceFare, 110)
  assert.equal(over.overageTotal, 140)
  assert.equal(over.finalFare, 904)
  // Driver keeps 85% of overage (15% platform fee on 140 = 21)
  assert.equal(over.earningsBreakdown.overagePlatformFee, 21)
  assert.equal(over.earningsBreakdown.overageDriverEarning, 119)
  assert.equal(
    Math.round((over.earningsBreakdown.platformFee + over.earningsBreakdown.driverEarning) * 100),
    Math.round(over.finalFare * 100)
  )
})

test('computeRentalEarningsSplit maintains integer-paise sum invariant', () => {
  for (const [base, overage] of [[1450, 0], [1800, 123.45], [2600, 99.99], [209, 17.5]]) {
    const split = computeRentalEarningsSplit({ baseFare: base, overageFare: overage })
    assert.equal(
      Math.round((split.platformFee + split.driverEarning) * 100),
      Math.round(split.grossFare * 100)
    )
    assert.equal(split.baseDriverEarning + split.basePlatformFee, base)
  }
})

test('advance scheduling window enforces 2 hours to 30 days ahead', () => {
  const now = new Date('2026-12-29T10:00:00Z')
  assert.equal(
    validateRentalScheduleWindow('2026-12-29T11:30:00Z', now).code,
    'RENTAL_LEAD_TIME_TOO_SHORT'
  )
  assert.equal(
    validateRentalScheduleWindow('2026-12-29T12:00:00Z', now).valid,
    true
  )
  assert.equal(
    validateRentalScheduleWindow('2027-01-15T10:00:00Z', now).valid,
    true
  )
  assert.equal(
    validateRentalScheduleWindow('2027-02-15T10:00:00Z', now).code,
    'RENTAL_LEAD_TIME_EXCEEDED'
  )
})

test('cancellation fee policy enforces free window and ₹80/₹100/₹150 post-dispatch fees', () => {
  const config = getRentalConfig({})
  const now = new Date('2026-12-29T10:00:00Z')

  // No driver assigned -> free
  const unassigned = evaluateRentalCancellationFee({
    ride: { vehicleType: 'cercaZip', driver: null, scheduledAt: new Date('2026-12-29T10:30:00Z') },
    cancelledBy: 'rider',
    now,
    config,
  })
  assert.equal(unassigned.isFree, true)
  assert.equal(unassigned.feeAmount, 0)

  // >= 2 hrs before pickup -> free
  const earlyCancel = evaluateRentalCancellationFee({
    ride: {
      vehicleType: 'cercaTitan',
      driver: 'driver1',
      scheduledAt: new Date('2026-12-29T12:30:00Z'),
      rentalMatchState: { driverAssignedAt: new Date('2026-12-29T09:00:00Z') },
    },
    cancelledBy: 'rider',
    now,
    config,
  })
  assert.equal(earlyCancel.isFree, true)

  // Within 5 min of assignment -> free
  const withinGrace = evaluateRentalCancellationFee({
    ride: {
      vehicleType: 'cercaGlide',
      driver: 'driver1',
      scheduledAt: new Date('2026-12-29T10:45:00Z'),
      rentalMatchState: { driverAssignedAt: new Date('2026-12-29T09:57:00Z') },
    },
    cancelledBy: 'rider',
    now,
    config,
  })
  assert.equal(withinGrace.isFree, true)

  // After 5 min grace & within 2 hrs of pickup -> flat tier fee, 100% to driver by default
  for (const [tier, expectedFee] of [['cercaZip', 80], ['cercaGlide', 100], ['cercaTitan', 150]]) {
    const charged = evaluateRentalCancellationFee({
      ride: {
        vehicleType: tier,
        driver: 'driver1',
        scheduledAt: new Date('2026-12-29T10:45:00Z'),
        rentalMatchState: { driverAssignedAt: new Date('2026-12-29T09:50:00Z') },
      },
      cancelledBy: 'rider',
      now,
      config,
    })
    assert.equal(charged.isFree, false)
    assert.equal(charged.feeAmount, expectedFee)
    assert.equal(charged.driverShare, expectedFee)
    assert.equal(charged.platformShare, 0)
  }

  // Driver cancel -> free for rider
  const driverCancel = evaluateRentalCancellationFee({
    ride: { vehicleType: 'cercaTitan', driver: 'driver1', scheduledAt: new Date('2026-12-29T10:15:00Z') },
    cancelledBy: 'driver',
    now,
    config,
  })
  assert.equal(driverCancel.isFree, true)
})

test('slot overlap detection and OTP stripping work accurately', () => {
  assert.equal(
    doTimeSlotsOverlap('2026-12-29T10:00:00Z', '2026-12-29T14:00:00Z', '2026-12-29T13:00:00Z', '2026-12-29T16:00:00Z'),
    true
  )
  assert.equal(
    doTimeSlotsOverlap('2026-12-29T10:00:00Z', '2026-12-29T14:00:00Z', '2026-12-29T14:00:00Z', '2026-12-29T18:00:00Z'),
    false
  )

  const rentalDriverView = stripOtpForDriverPayload({
    _id: 'r1',
    rideType: 'rental',
    bookingType: 'RENTAL',
    startOtp: '1234',
    stopOtp: '5678',
  })
  assert.equal('startOtp' in rentalDriverView, false)
  assert.equal('stopOtp' in rentalDriverView, false)

  const normalDriverView = stripOtpForDriverPayload({
    _id: 'r2',
    rideType: 'normal',
    bookingType: 'INSTANT',
    startOtp: '1234',
  })
  assert.equal(normalDriverView.startOtp, '1234')
})
