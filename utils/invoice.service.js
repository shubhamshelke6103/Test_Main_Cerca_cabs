const path = require('path')
const Ride = require('../Models/Driver/ride.model')
const Invoice = require('../Models/User/invoice.model')
const InvoiceCounter = require('../Models/User/invoiceCounter.model')
const AppError = require('./errors/AppError')

const roundMoney = amount => Math.round(Number(amount) * 100) / 100

const configuredCompanyDetails = () => ({
  name: process.env.INVOICE_COMPANY_NAME || 'CERCA',
  logoPath: process.env.INVOICE_COMPANY_LOGO_PATH
    ? path.resolve(process.env.INVOICE_COMPANY_LOGO_PATH)
    : path.resolve(process.cwd(), 'Cerca logo.png'),
  logoUrl: process.env.INVOICE_COMPANY_LOGO_URL || null,
  address: process.env.INVOICE_COMPANY_ADDRESS || null,
  contact: process.env.INVOICE_COMPANY_CONTACT || null,
  gstin: process.env.INVOICE_COMPANY_GSTIN || null
})

const getRideTotal = ride => {
  const candidates = [ride.fare, ride.fareBreakdown?.finalFare]
  for (const candidate of candidates) {
    if (candidate !== null && candidate !== undefined && Number.isFinite(Number(candidate)) && Number(candidate) >= 0) {
      return roundMoney(candidate)
    }
  }
  return null
}

const copyAvailableFareComponents = ride => {
  const breakdown = ride.fareBreakdown || {}
  const components = [
    'baseFare',
    'distanceFare',
    'timeFare',
    'subtotal',
    'fareAfterMinimum',
    'discount',
    'finalFare',
    'pickupWaitCharge',
    'tollCharges',
    'parkingCharges',
    'driverAllowance',
    'distanceTierBreakdown',
    'timeBandId',
    'timeMultiplier'
  ]
  const snapshot = {}
  for (const key of components) {
    const value = breakdown[key]
    if (value !== undefined && value !== null) snapshot[key] = value
  }
  if (snapshot.discount === undefined && Number.isFinite(Number(ride.discount))) {
    snapshot.discount = roundMoney(ride.discount)
  }
  if (
    snapshot.pickupWaitCharge === undefined &&
    Number.isFinite(Number(ride.pickupWait?.totalPickupWaitCharge))
  ) {
    snapshot.pickupWaitCharge = roundMoney(ride.pickupWait.totalPickupWaitCharge)
  }
  return snapshot
}

const getVehicleSnapshot = (ride, driver) => {
  const vehicles = Array.isArray(driver?.vehicles) ? driver.vehicles : []
  const activeVehicle = vehicles.find(vehicle => vehicle.isActive && vehicle.approvalStatus === 'APPROVED')
  const vehicle = activeVehicle || driver?.vehicleInfo || {}
  return {
    vehicleNumber: vehicle.licensePlate || null,
    vehicleType: ride.vehicleType || ride.vehicleService || vehicle.vehicleType || null
  }
}

const createInvoiceSnapshot = (ride, invoiceNumber, options = {}) => {
  const totalAmount = getRideTotal(ride)
  const rider = ride.rider && typeof ride.rider === 'object' ? ride.rider : null
  const driver = ride.driver && typeof ride.driver === 'object' ? ride.driver : null
  const rideDate = ride.actualEndTime || ride.actualStartTime || ride.createdAt || ride.updatedAt || null
  const start = ride.actualStartTime || ride.startOtpVerifiedAt || null
  const completed = ride.actualEndTime || ride.stopOtpVerifiedAt || null
  const actualDistance = Number(ride.actualDistanceInKm)
  const fallbackDistance = Number(ride.distanceInKm)
  const hasActualDistance = ride.actualDistanceInKm !== null &&
    ride.actualDistanceInKm !== undefined &&
    Number.isFinite(actualDistance) &&
    actualDistance >= 0
  const hasFallbackDistance = ride.distanceInKm !== null &&
    ride.distanceInKm !== undefined &&
    Number.isFinite(fallbackDistance) &&
    fallbackDistance >= 0
  let storedDistance = null
  if (hasActualDistance && actualDistance > 0) storedDistance = actualDistance
  else if (hasFallbackDistance) storedDistance = fallbackDistance
  else if (hasActualDistance) storedDistance = actualDistance
  const hasStoredDistance = storedDistance !== null
  const storedDuration = ride.actualDuration === null || ride.actualDuration === undefined
    ? NaN
    : Number(ride.actualDuration)
  const hasStoredDuration = Number.isFinite(storedDuration) && storedDuration >= 0
  const elapsedMinutes = start && completed
    ? Math.round((new Date(completed) - new Date(start)) / 60000)
    : NaN
  const derivedDuration = Number.isFinite(elapsedMinutes) && elapsedMinutes >= 0
    ? elapsedMinutes
    : null
  const vehicle = options.snapshotCurrentDriver ? getVehicleSnapshot(ride, driver) : null
  const historicalDriver = ride.driverSnapshot || {}
  const historicalVehicle = ride.vehicleSnapshot || {}

  return {
    invoiceNumber,
    ride: ride._id,
    customer: rider?._id || ride.rider,
    driver: driver?._id || ride.driver || null,
    paymentReference: ride.razorpayPaymentId || ride.transactionId || null,
    companySnapshot: ride.gstConfigSnapshot ? {
      ...configuredCompanyDetails(),
      name: ride.gstConfigSnapshot.supplier.legalName,
      address: ride.gstConfigSnapshot.supplier.address,
      gstin: ride.gstConfigSnapshot.supplier.gstin
    } : configuredCompanyDetails(),
    billingType: ride.billingType || 'personal',
    businessSnapshot: ride.businessBillingSnapshot || null,
    taxSnapshot: ride.taxSnapshot || null,
    taxConfigSnapshot: ride.gstConfigSnapshot || null,
    rentalSnapshot: ride.rentalPackage ? { package: ride.rentalPackage, billing: ride.fareBreakdown?.rentalBilling, actualKm: storedDistance, actualMinutes: hasStoredDuration ? storedDuration : derivedDuration } : null,
    paymentSnapshot: getCurrentPayment(ride, totalAmount),
    financialYear: financialYear(new Date()),
    email: {
      attempts: 0,
      generation: 0,
      to: ride.businessBillingSnapshot?.email || rider?.email || null,
      status: (ride.gstConfigSnapshot?.email?.automatic || (!ride.gstConfigSnapshot && process.env.INVOICE_AUTO_EMAIL === 'true')) && (ride.businessBillingSnapshot?.email || rider?.email) ? 'pending' : 'disabled',
      nextAttemptAt: new Date()
    },
    customerSnapshot: { name: rider?.fullName || rider?.name || null },
    driverSnapshot: {
      name: options.snapshotCurrentDriver ? driver?.name || null : historicalDriver.name || null,
      vehicleNumber: options.snapshotCurrentDriver
        ? vehicle.vehicleNumber
        : historicalVehicle.licensePlate || historicalDriver.vehicleNumber || null,
      vehicleType: ride.vehicleType || ride.vehicleService ||
        (options.snapshotCurrentDriver ? vehicle.vehicleType : historicalVehicle.vehicleType || historicalDriver.vehicleType) ||
        null
    },
    tripSnapshot: {
      rideDate,
      pickup: ride.pickupAddress || null,
      dropoff: ride.dropoffAddress || null,
      startedAt: start,
      completedAt: completed,
      distanceInKm: hasStoredDistance ? roundMoney(storedDistance) : null,
      durationInMinutes: hasStoredDuration ? storedDuration : derivedDuration
    },
    fareBreakdownSnapshot: copyAvailableFareComponents(ride),
    totalAmount,
    currency: 'INR',
    issuedAt: new Date()
  }
}

const financialYear = date => {
  const ist = new Date(new Date(date).getTime() + 330 * 60000)
  const year = ist.getUTCFullYear() - (ist.getUTCMonth() < 3 ? 1 : 0)
  return `${String(year).slice(-2)}${String(year + 1).slice(-2)}`
}
const allocateInvoiceNumber = async (date, numbering = { prefix: 'CER', digits: 6 }, kind = 'I') => {
  const fy = financialYear(date || new Date())
  const key = `gst-${numbering.prefix}-${kind}-${fy}`
  let counter
  try {
    counter = await InvoiceCounter.findOneAndUpdate(
      { key },
      { $inc: { sequence: 1 } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    )
  } catch (error) {
    if (error.code !== 11000) throw error
    counter = await InvoiceCounter.findOneAndUpdate(
      { key },
      { $inc: { sequence: 1 } },
      { new: true }
    )
  }
  if (counter.sequence >= 10 ** numbering.digits) throw new AppError('Invoice sequence exhausted; configure a new series', 409)
  return `${numbering.prefix}${kind}/${fy}/${String(counter.sequence).padStart(numbering.digits, '0')}`
}

const ensureInvoiceForRide = async (rideId, suppliedRide = null, options = {}) => {
  let invoice = await Invoice.findOne({ ride: rideId })
  if (invoice) return invoice
  const ride = suppliedRide || await Ride.findById(rideId).select('+businessBillingSnapshot +gstConfigSnapshot').populate('rider', 'fullName name email')
    .populate('driver', 'name vehicleInfo vehicles')
  if (ride?.billingType === 'business' && !ride.businessBillingSnapshot || ride?.taxSnapshot && !ride.gstConfigSnapshot) {
    if (suppliedRide) return ensureInvoiceForRide(rideId, null, options)
    throw new AppError('Historical billing snapshot missing; manual review required', 409, { code: 'INVOICE_SNAPSHOT_MISSING' })
  }
  if (!ride || ride.status !== 'completed') {
    throw new AppError('Invoice is available only for completed rides', 404, {
      code: 'COMPLETED_RIDE_NOT_FOUND'
    })
  }
  const totalAmount = getRideTotal(ride)
  if (!ride.rider || totalAmount === null) {
    return null
  }

  const invoiceNumber = await allocateInvoiceNumber(new Date(), ride.gstConfigSnapshot?.numbering)
  const snapshot = createInvoiceSnapshot(ride, invoiceNumber, options)
  try {
    invoice = await Invoice.findOneAndUpdate(
      { ride: ride._id },
      { $setOnInsert: snapshot },
      { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
    )
  } catch (error) {
    if (error.code !== 11000) throw error
    invoice = await Invoice.findOne({ ride: ride._id })
    if (!invoice) throw error
  }

  return invoice
}

const getCurrentPayment = (ride, totalAmount) => {
  const rawStatus = String(ride.paymentStatus || 'pending').toLowerCase()
  const refundAmount = Math.min(totalAmount, Math.max(0, Number(ride.refundAmount) || 0))
  let status = rawStatus
  if (refundAmount > 0) {
    status = refundAmount >= totalAmount ? 'refunded' : 'partially_refunded'
  } else if (rawStatus === 'completed') {
    status = 'paid'
  } else if (!['pending', 'failed', 'partial', 'refunded'].includes(rawStatus)) {
    status = 'pending'
  }

  let amountPaid = 0
  if (rawStatus === 'completed' || (refundAmount > 0 && ride.razorpayPaymentId)) {
    amountPaid = totalAmount
  } else {
    const collectionReceived = Number(ride.paymentCollection?.amountReceived) || 0
    const recordedPrepayment =
      (Number(ride.walletAmountUsed) || 0) + (Number(ride.razorpayAmountPaid) || 0)
    amountPaid = Math.min(totalAmount, Math.max(collectionReceived, recordedPrepayment))
  }
  amountPaid = Math.max(0, roundMoney(amountPaid - refundAmount))

  const outstandingAmount = refundAmount > 0
    ? 0
    : ['pending', 'failed', 'partial'].includes(rawStatus)
      ? Math.max(0, roundMoney(totalAmount - amountPaid))
      : 0

  return {
    method: ride.paymentMethod || null,
    status,
    transactionReference: ride.razorpayPaymentId || ride.transactionId || null,
    amountPaid,
    outstandingAmount,
    refundAmount,
    refundReference: ride.razorpayRefundId || null
  }
}

module.exports = {
  allocateInvoiceNumber,
  financialYear,
  ensureInvoiceForRide,
  getCurrentPayment,
  getRideTotal,
  configuredCompanyDetails,
  createInvoiceSnapshot
}
