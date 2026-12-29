const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const { redis } = require('../config/redis')

after(() => {
  try {
    redis.disconnect()
  } catch {}
})
const {
  generateTokenForRide,
  buildShareChannelLinks,
} = require('../utils/shareToken.service')
const { sanitizeRideData } = require('../middleware/shareToken.middleware')
const Settings = require('../Models/Admin/settings.modal')
const Ride = require('../Models/Driver/ride.model')
const Driver = require('../Models/Driver/driver.model')

test('share token TTL covers full 12-hour rental duration plus buffer', () => {
  const before = Date.now()
  const { token, expiresAt } = generateTokenForRide({
    status: 'accepted',
    rideType: 'rental',
    bookingType: 'RENTAL',
    rentalPackage: { durationHours: 12, durationMinutes: 720 },
  })
  assert.ok(token.length >= 32)
  const ttlMinutes = (expiresAt.getTime() - before) / 60000
  // 12h (720) + 3h (180) = 900 min
  assert.ok(ttlMinutes >= 899 && ttlMinutes <= 905)
})

test('buildShareChannelLinks returns encoded WhatsApp and SMS share links', () => {
  const links = buildShareChannelLinks('https://api.cerca.app/shared-ride/abc123', {
    rideType: 'rental',
    rentalPackage: { label: '8 Hr / 80 km' },
  })
  assert.ok(links.whatsappShareUrl.startsWith('https://wa.me/?text='))
  assert.ok(links.smsShareUrl.startsWith('sms:?body='))
  assert.ok(links.message.includes('8 Hr / 80 km'))
  assert.ok(links.message.includes('https://api.cerca.app/shared-ride/abc123'))
})

test('sanitizeRideData exposes driver photo, plate, rentalStatus and strips contact numbers', () => {
  const startedAt = new Date(Date.now() - 45 * 60 * 1000)
  const sanitized = sanitizeRideData({
    _id: 'ride123',
    status: 'in_progress',
    rideType: 'rental',
    bookingType: 'RENTAL',
    vehicleType: 'cercaGlide',
    actualStartTime: startedAt,
    rentalPackage: {
      code: '4H_40KM',
      label: '4 Hr / 40 km',
      durationHours: 4,
      durationMinutes: 240,
      includedKm: 40,
    },
    rentalMatchState: { confirmationStatus: 'confirmed' },
    driver: {
      name: 'Rajesh',
      phone: '9876543210',
      rating: 4.9,
      profilePic: 'https://cdn.cerca.app/drivers/rajesh.jpg',
      vehicleInfo: {
        make: 'Maruti',
        model: 'Dzire',
        color: 'White',
        licensePlate: 'MH12AB1234',
        vehicleType: 'cercaGlide',
      },
    },
    rider: { fullName: 'Anita', phoneNumber: '9123456789' },
  })

  assert.equal(sanitized.rideType, 'rental')
  assert.equal(sanitized.driver.profilePic, 'https://cdn.cerca.app/drivers/rajesh.jpg')
  assert.equal(sanitized.driver.vehicleInfo.licensePlate, 'MH12AB1234')
  assert.equal('phone' in sanitized.driver, false)
  assert.equal(sanitized.rider, null)
  assert.equal(sanitized.rentalStatus.packageCode, '4H_40KM')
  assert.equal(sanitized.rentalStatus.confirmationStatus, 'confirmed')
  assert.ok(sanitized.rentalStatus.elapsedMinutes >= 44)
})

test('Mongoose schemas include rental config, rental fields, and rental driver rideType', () => {
  assert.ok(Settings.schema.path('rentalPricingConfigurations.enabled'))
  assert.ok(Settings.schema.path('rentalPricingConfigurations.packages'))
  assert.ok(Settings.schema.path('rentalPricingConfigurations.overageRates.cercaZip.extraKmRate'))
  assert.ok(Settings.schema.path('rentalPricingConfigurations.cancellationFees.cercaTitan'))
  assert.ok(Ride.schema.path('rideType').enumValues.includes('rental'))
  assert.ok(Ride.schema.path('rentalPackage.code'))
  assert.ok(Ride.schema.path('rentalMatchState.confirmationStatus'))
  assert.ok(Ride.schema.path('sosState.active'))
  assert.ok(Driver.schema.path('currentRideType').enumValues.includes('rental'))

  // Validate Settings default instantiation produces exact PDF 2 8H_80KM mid-range prices
  const settingsDoc = new Settings({
    pricingConfigurations: {
      baseFare: 0,
      perKmRate: 12,
      minimumFare: 100,
      cancellationFees: 50,
      platformFees: 10,
      driverCommissions: 90,
    },
  })
  const pkg8h = settingsDoc.rentalPricingConfigurations.packages.find((p) => p.code === '8H_80KM')
  assert.ok(pkg8h)
  assert.equal(pkg8h.prices.cercaZip, 1450)
  assert.equal(pkg8h.prices.cercaGlide, 1800)
  assert.equal(pkg8h.prices.cercaTitan, 2600)
})
