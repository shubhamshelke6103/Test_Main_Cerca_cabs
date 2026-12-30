const { effectiveConfiguration, placeOfSupply } = require('./configuration')
const { calculateGst, fareLines } = require('./calculation')
const { billingSnapshot } = require('./businessProfile')
const AppError = require('../errors/AppError')
function calculateForRide(ride, fare, breakdown, config = ride.gstConfigSnapshot) {
  if (!config) return null
  return calculateGst({ lines: fareLines(fare, breakdown, ride.rideType), config, rideType: ride.rideType, placeOfSupply: ride.gstPlaceOfSupply })
}
async function prepareBooking(req, rideData, settings, userId) {
  const billingType = rideData.billingType ?? 'personal'
  if (!['personal', 'business'].includes(billingType)) throw new AppError('Invalid billingType', 400)
  if (billingType === 'business' && !req.userId) throw new AppError('Business bookings require rider authentication', 401)
  const business = await billingSnapshot(userId, billingType)
  const config = effectiveConfiguration(settings, rideData.scheduledAt || rideData.bookingMeta?.startTime || new Date())
  rideData.billingType = billingType
  rideData.invoiceAutomation = true
  delete rideData.invoiceId
  rideData.businessBillingSnapshot = business
  rideData.gstConfigSnapshot = config
  rideData.gstPlaceOfSupply = config ? placeOfSupply(config, { rideType: rideData.rideType, business, pickupStateCode: rideData.pickupStateCode, recipientStateCode: rideData.recipientStateCode }) : null
  rideData.taxSnapshot = calculateForRide(rideData, rideData.fare, rideData.fareBreakdown, config)
  rideData.fareBeforeGst = rideData.fare
  if (rideData.taxSnapshot) rideData.fare = rideData.taxSnapshot.totalPaise / 100
  // Existing quote floor and rental package math operate in the configured input-price basis.
  rideData.fareAtBooking = rideData.fareBeforeGst
}
async function quoteTax(req, settings, breakdown, rideType = req.body.rideType || 'normal') {
  const config = effectiveConfiguration(settings, req.body.scheduledAt || new Date())
  const business = await billingSnapshot(req.userId, req.body.billingType ?? 'personal')
  if (!config) return {}
  const pos = placeOfSupply(config, { rideType, business, pickupStateCode: req.body.pickupStateCode, recipientStateCode: req.body.recipientStateCode })
  const tax = calculateGst({ lines: fareLines(breakdown.finalFare, breakdown, rideType), config, rideType, placeOfSupply: pos })
  const split = rideType === 'rental'
    ? require('../rentalPricing').computeRentalEarningsSplit({ baseFare: tax.netFarePaise / 100, overageFare: 0, config: require('../rentalPricing').getRentalConfig(settings) })
    : require('../rideEarningsSplit').computeRideEarningsSplit(tax.netFarePaise / 100, settings.pricingConfigurations)
  return { fareBeforeGst: breakdown.finalFare, finalFare: tax.totalPaise / 100, gst: tax, driverEarnings: split.driverEarning, platformFees: split.platformFee, adminEarnings: split.platformFee }
}
module.exports = { calculateForRide, prepareBooking, quoteTax }
