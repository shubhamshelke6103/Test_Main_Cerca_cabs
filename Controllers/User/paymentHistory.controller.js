const mongoose = require('mongoose')
const Ride = require('../../Models/Driver/ride.model')
const Invoice = require('../../Models/User/invoice.model')
const AppError = require('../../utils/errors/AppError')
const asyncHandler = require('../../utils/errors/asyncHandler')
const {
  ensureInvoiceForRide,
  getCurrentPayment,
  getRideTotal
} = require('../../utils/invoice.service')
const { generateInvoicePdfBuffer } = require('../../utils/invoicePdf')

const parsePositiveInteger = (value, fallback, maximum = Number.MAX_SAFE_INTEGER) => {
  if (value === undefined) return fallback
  if (typeof value !== 'string' && typeof value !== 'number') return null
  if (!/^\d+$/.test(String(value))) return null
  const parsed = Number(value)
  return parsed > 0 && parsed <= maximum ? parsed : null
}

const parseDateFilter = (value, fieldName, endOfDay = false) => {
  if (value === undefined) return null
  const isoDateTime =
    /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/
  if (typeof value !== 'string' || !isoDateTime.test(value)) {
    throw new AppError(`${fieldName} must be a valid date`, 400, { code: 'INVALID_DATE_FILTER' })
  }
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) {
    throw new AppError(`${fieldName} must be a valid date`, 400, { code: 'INVALID_DATE_FILTER' })
  }
  if (endOfDay && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    date.setUTCHours(23, 59, 59, 999)
  }
  return date
}

const paymentStatusCondition = status => {
  if (status !== undefined && typeof status !== 'string') {
    throw new AppError('Unsupported paymentStatus filter', 400, {
      code: 'INVALID_PAYMENT_STATUS_FILTER'
    })
  }
  const normalized = String(status || '').toLowerCase()
  if (!normalized) return null
  if (['paid', 'completed'].includes(normalized)) {
    return {
      paymentStatus: 'completed',
      $or: [
        { refundAmount: { $lte: 0 } },
        { refundAmount: null }
      ]
    }
  }
  if (normalized === 'pending' || normalized === 'failed' || normalized === 'partial') {
    return { paymentStatus: normalized }
  }
  const total = { $ifNull: ['$fare', '$fareBreakdown.finalFare'] }
  if (normalized === 'refunded') {
    return {
      $or: [
        { paymentStatus: 'refunded' },
        { $expr: { $gte: [{ $ifNull: ['$refundAmount', 0] }, total] } }
      ]
    }
  }
  if (normalized === 'partially_refunded') {
    return {
      $expr: {
        $and: [
          { $gt: [{ $ifNull: ['$refundAmount', 0] }, 0] },
          { $lt: [{ $ifNull: ['$refundAmount', 0] }, total] }
        ]
      }
    }
  }
  throw new AppError('Unsupported paymentStatus filter', 400, {
    code: 'INVALID_PAYMENT_STATUS_FILTER'
  })
}

const getRideDate = ride =>
  ride.actualEndTime || ride.actualStartTime || ride.createdAt || ride.updatedAt || null

const getPaymentHistory = asyncHandler(async (req, res) => {
  const page = parsePositiveInteger(req.query.page, 1)
  const limit = parsePositiveInteger(req.query.limit, 20, 100)
  if (!page || !limit) {
    throw new AppError('page and limit must be positive integers (limit max 100)', 400, {
      code: 'INVALID_PAGINATION'
    })
  }

  const startDate = parseDateFilter(req.query.startDate, 'startDate')
  const endDate = parseDateFilter(req.query.endDate, 'endDate', true)
  if (startDate && endDate && startDate > endDate) {
    throw new AppError('startDate must be on or before endDate', 400, {
      code: 'INVALID_DATE_RANGE'
    })
  }

  const conditions = [
    { rider: new mongoose.Types.ObjectId(req.userId), status: 'completed' }
  ]
  const statusCondition = paymentStatusCondition(req.query.paymentStatus)
  if (req.query.billingType !== undefined) {
    if (!['personal', 'business'].includes(req.query.billingType)) throw new AppError('Invalid billingType filter', 400)
    conditions.push(req.query.billingType === 'personal' ? { billingType: { $in: ['personal', null] } } : { billingType: 'business' })
  }
  if (statusCondition) conditions.push(statusCondition)
  if (startDate || endDate) {
    const rideDate = {
      $ifNull: ['$actualEndTime', {
        $ifNull: ['$actualStartTime', {
          $ifNull: ['$createdAt', '$updatedAt']
        }]
      }]
    }
    const dateChecks = []
    if (startDate) dateChecks.push({ $gte: [rideDate, startDate] })
    if (endDate) dateChecks.push({ $lte: [rideDate, endDate] })
    conditions.push({ $expr: { $and: dateChecks } })
  }

  const filter = conditions.length === 1 ? conditions[0] : { $and: conditions }
  const [rides, total] = await Promise.all([
    Ride.aggregate([
      { $match: filter },
      {
        $addFields: {
          _historySortDate: {
            $ifNull: ['$actualEndTime', {
              $ifNull: ['$actualStartTime', {
                $ifNull: ['$createdAt', '$updatedAt']
              }]
            }]
          }
        }
      },
      { $sort: { _historySortDate: -1, _id: -1 } },
      { $skip: (page - 1) * limit },
      { $limit: limit },
      {
        $project: {
          _id: 1,
          billingType: 1,
          taxSnapshot: 1,
          rider: 1,
          driver: 1,
          bookingId: 1,
          status: 1,
          fare: 1,
          fareBreakdown: 1,
          paymentMethod: 1,
          paymentStatus: 1,
          refundAmount: 1,
          paymentCollection: 1,
          transactionId: 1,
          razorpayPaymentId: 1,
          razorpayRefundId: 1,
          walletAmountUsed: 1,
          razorpayAmountPaid: 1,
          pickupAddress: 1,
          dropoffAddress: 1,
          vehicleType: 1,
          vehicleService: 1,
          vehicleSnapshot: 1,
          driverSnapshot: 1,
          actualDistanceInKm: 1,
          distanceInKm: 1,
          actualDuration: 1,
          actualStartTime: 1,
          actualEndTime: 1,
          startOtpVerifiedAt: 1,
          stopOtpVerifiedAt: 1,
          createdAt: 1,
          updatedAt: 1
        }
      }
    ]),
    Ride.countDocuments(filter)
  ])
  await Ride.populate(rides, [
    { path: 'driver', select: 'name vehicleInfo vehicles' },
    { path: 'rider', select: 'fullName' }
  ])

  const existingInvoices = await Invoice.find({ ride: { $in: rides.map(ride => ride._id) } })
    .select('ride invoiceNumber totalAmount tripSnapshot')
    .lean()
  const invoicesByRideId = new Map(existingInvoices.map(invoice => [String(invoice.ride), invoice]))

  const data = await Promise.all(rides.map(async ride => {
    let invoice = invoicesByRideId.get(String(ride._id)) || null
    if (!invoice) {
      invoice = await ensureInvoiceForRide(ride._id, ride)
    }
    const totalFare = invoice?.totalAmount ?? getRideTotal(ride)
    const payment = getCurrentPayment(ride, totalFare || 0)
    return {
      rideId: String(ride._id),
      billingType: ride.billingType || 'personal',
      bookingId: String(ride.bookingId || ride._id),
      invoiceNumber: invoice?.invoiceNumber || null,
      rideDate: invoice?.tripSnapshot?.rideDate || getRideDate(ride),
      pickup: invoice?.tripSnapshot?.pickup || ride.pickupAddress || null,
      dropoff: invoice?.tripSnapshot?.dropoff || ride.dropoffAddress || null,
      vehicleType: invoice?.driverSnapshot?.vehicleType || ride.vehicleType || ride.vehicleService || null,
      totalRideFare: totalFare,
      currency: invoice?.currency || 'INR',
      paymentMethod: payment.method,
      paymentStatus: payment.status,
      rideStatus: ride.status,
      invoiceAvailable: Boolean(invoice)
    }
  }))

  return res.status(200).json({
    success: true,
    data,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit)
    }
  })
})

const getOwnedRideAndInvoice = async (rideId, customerId) => {
  if (!mongoose.Types.ObjectId.isValid(rideId)) {
    throw new AppError('Ride not found', 404, { code: 'RIDE_NOT_FOUND' })
  }
  const ride = await Ride.findOne({ _id: rideId, rider: customerId, status: 'completed' })
    .populate('rider', 'fullName')
    .populate('driver', 'name vehicleInfo vehicles')
  if (!ride) {
    throw new AppError('Completed ride not found', 404, { code: 'RIDE_NOT_FOUND' })
  }
  const invoice = await ensureInvoiceForRide(ride._id, ride)
  if (!invoice) {
    throw new AppError('Invoice cannot be generated because historical fare data is unavailable', 409, {
      code: 'INVOICE_DATA_UNAVAILABLE'
    })
  }
  return { ride, invoice }
}

const serializeInvoice = (ride, invoice) => {
  const payment = getCurrentPayment(ride, invoice.totalAmount)
  const storedFare = invoice.fareBreakdownSnapshot || {}
  const details = {
    billingType: invoice.billingType || 'personal',
    business: invoice.businessSnapshot || null,
    gst: invoice.taxSnapshot || null,
    rental: invoice.rentalSnapshot || null,
    supplierState: invoice.taxConfigSnapshot?.supplier?.state,
    supplierStateCode: invoice.taxConfigSnapshot?.supplier?.stateCode,
    supplierPinCode: invoice.taxConfigSnapshot?.supplier?.pinCode,
    declaration: invoice.taxConfigSnapshot?.invoiceDeclaration || null,
    irp: { registered: false, status: invoice.taxConfigSnapshot?.irp?.status || 'not_assessed' },
    emailStatus: invoice.email?.status || 'disabled',
    invoiceNumber: invoice.invoiceNumber,
    invoiceDate: invoice.issuedAt,
    bookingId: String(ride.bookingId || ride._id),
    rideId: String(ride._id),
    currency: invoice.currency,
    company: {
      name: invoice.companySnapshot.name,
      logoUrl: invoice.companySnapshot.logoUrl,
      registeredAddress: invoice.companySnapshot.address,
      contact: invoice.companySnapshot.contact,
      gstin: invoice.companySnapshot.gstin
    },
    customer: { name: invoice.customerSnapshot.name },
    driver: invoice.driverSnapshot,
    trip: invoice.tripSnapshot,
    fareBreakdown: {
      baseFare: storedFare.baseFare ?? null,
      distanceCharges: storedFare.distanceFare ?? null,
      timeCharges: storedFare.timeFare ?? null,
      waitingCharges: storedFare.pickupWaitCharge ?? null,
      tollCharges: storedFare.tollCharges ?? null,
      parkingCharges: storedFare.parkingCharges ?? null,
      additionalCharges: storedFare.driverAllowance ?? null,
      bookingPlatformFees: storedFare.platformFee ?? null,
      discount: storedFare.discount ?? null,
      taxes: invoice.taxSnapshot ? invoice.taxSnapshot.taxPaise / 100 : (storedFare.taxAmount ?? storedFare.gstAmount ?? null),
      finalPayableAmount: invoice.totalAmount
    },
    payment: {
      method: payment.method,
      status: payment.status,
      transactionReference: invoice.paymentReference || payment.transactionReference,
      amountPaid: payment.amountPaid,
      outstandingAmount: payment.outstandingAmount,
      refundAmount: payment.refundAmount,
      refundReference: payment.refundReference
    }
  }
  return details
}

const getRideInvoice = asyncHandler(async (req, res) => {
  const { ride, invoice } = await getOwnedRideAndInvoice(req.params.rideId, req.userId)
  res.set?.('Cache-Control', 'private, no-store')
  return res.status(200).json({
    success: true,
    data: { ...serializeInvoice(ride, invoice), notes: await require('../../Models/User/invoiceNote.model').find({ invoice: invoice._id }).sort({ issuedAt: 1 }).lean() }
  })
})

const downloadRideInvoice = asyncHandler(async (req, res) => {
  const { ride, invoice } = await getOwnedRideAndInvoice(req.params.rideId, req.userId)
  const details = serializeInvoice(ride, invoice)
  const pdf = await generateInvoicePdfBuffer(details, invoice.companySnapshot.logoPath)
  const filename = `${invoice.invoiceNumber.replace(/\//g, '-')}.pdf`
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Content-Length': pdf.length,
    'Cache-Control': 'private, no-store'
  })
  return res.status(200).send(pdf)
})

module.exports = {
  getOwnedRideAndInvoice,
  getPaymentHistory,
  getRideInvoice,
  downloadRideInvoice,
  paymentStatusCondition,
  serializeInvoice
}
