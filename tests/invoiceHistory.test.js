const { test } = require('node:test')
const assert = require('node:assert/strict')
const jwt = require('jsonwebtoken')
const path = require('node:path')
const Invoice = require('../Models/User/invoice.model')
const InvoiceCounter = require('../Models/User/invoiceCounter.model')
const User = require('../Models/User/user.model')
const {
  ensureInvoiceForRide,
  getCurrentPayment,
  getRideTotal
} = require('../utils/invoice.service')
const {
  paymentStatusCondition,
  getPaymentHistory,
  getRideInvoice
} = require('../Controllers/User/paymentHistory.controller')
const { authenticateUser, JWT_SECRET } = require('../utils/userAuth')
const { generateInvoicePdfBuffer } = require('../utils/invoicePdf')
const razorpayWebhook = require('../utils/razorpayWebhook.service')
const driverPaymentService = require('../utils/driverCashSettlement.service')
const Ride = require('../Models/Driver/ride.model')
const AdminEarnings = require('../Models/Admin/adminEarnings.model')

test('invoice snapshot creation is unique and keeps stored fare values', async t => {
  const originalFindOne = Invoice.findOne
  const originalFindOneAndUpdate = Invoice.findOneAndUpdate
  const originalCounterUpdate = InvoiceCounter.findOneAndUpdate
  const records = new Map()
  let sequence = 0

  t.after(() => {
    Invoice.findOne = originalFindOne
    Invoice.findOneAndUpdate = originalFindOneAndUpdate
    InvoiceCounter.findOneAndUpdate = originalCounterUpdate
  })

  Invoice.findOne = async query => records.get(String(query.ride)) || null
  Invoice.findOneAndUpdate = async (query, update) => {
    const key = String(query.ride)
    if (!records.has(key)) {
      records.set(key, { _id: `invoice-${key}`, ...update.$setOnInsert })
    }
    return records.get(key)
  }
  InvoiceCounter.findOneAndUpdate = async () => ({ sequence: ++sequence })

  const rideId = 'ride-1'
  const ride = {
    _id: rideId,
    status: 'completed',
    rider: { _id: 'customer-1', fullName: 'Customer' },
    driver: { _id: 'driver-1', name: 'Driver', vehicleInfo: { licensePlate: 'ABC123' } },
    fare: 500,
    fareBreakdown: { baseFare: 100, distanceFare: 350, timeFare: 50, finalFare: 500 },
    paymentMethod: 'CASH',
    paymentStatus: 'pending',
    pickupAddress: 'Pickup',
    dropoffAddress: 'Dropoff',
    actualEndTime: new Date('2026-04-01T10:00:00Z'),
    actualStartTime: new Date('2026-04-01T09:30:00Z'),
    actualDistanceInKm: 12,
    actualDuration: 30
  }

  const [first, second] = await Promise.all([
    ensureInvoiceForRide(rideId, ride, { snapshotCurrentDriver: true }),
    ensureInvoiceForRide(rideId, ride, { snapshotCurrentDriver: true })
  ])
  assert.equal(first.invoiceNumber, second.invoiceNumber)
  assert.equal(records.size, 1)
  assert.equal(first.totalAmount, 500)
  assert.equal(first.fareBreakdownSnapshot.distanceFare, 350)
  assert.equal(first.fareBreakdownSnapshot.taxAmount, undefined)
  assert.equal(first.driverSnapshot.vehicleNumber, 'ABC123')
})

test('historical invoice generation refuses to invent a missing fare', async t => {
  const originalFindOne = Invoice.findOne
  Invoice.findOne = async () => null
  t.after(() => { Invoice.findOne = originalFindOne })

  const invoice = await ensureInvoiceForRide('ride-2', {
    _id: 'ride-2',
    status: 'completed',
    rider: { _id: 'customer-1', fullName: 'Customer' },
    fare: null,
    fareBreakdown: {}
  })
  assert.equal(invoice, null)
  assert.equal(getRideTotal({ fare: null, fareBreakdown: {} }), null)
  assert.equal(getRideTotal({ fare: null, fareBreakdown: { finalFare: 145 } }), 145)
})

test('customer payment summary ignores driver commission state and reflects refunds', () => {
  assert.deepEqual(
    getCurrentPayment({
      fare: 500,
      paymentMethod: 'CASH',
      paymentStatus: 'completed',
      driverCommissionPaymentStatus: 'pending'
    }, 500),
    {
      method: 'CASH',
      status: 'paid',
      transactionReference: null,
      amountPaid: 500,
      outstandingAmount: 0,
      refundAmount: 0,
      refundReference: null
    }
  )

  const unpaidCash = getCurrentPayment({
    paymentMethod: 'CASH',
    paymentStatus: 'pending'
  }, 500)
  assert.equal(unpaidCash.status, 'pending')
  assert.equal(unpaidCash.amountPaid, 0)

  const verifiedOnlinePayment = getCurrentPayment({
    paymentMethod: 'RAZORPAY',
    paymentStatus: 'completed',
    razorpayPaymentId: 'pay_verified'
  }, 500)
  assert.equal(verifiedOnlinePayment.status, 'paid')
  assert.equal(verifiedOnlinePayment.transactionReference, 'pay_verified')

  const pending = getCurrentPayment({
    paymentMethod: 'RAZORPAY',
    paymentStatus: 'pending'
  }, 300)
  assert.equal(pending.status, 'pending')
  assert.equal(pending.outstandingAmount, 300)

  const failed = getCurrentPayment({ paymentStatus: 'failed' }, 300)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.outstandingAmount, 300)

  const partialRefund = getCurrentPayment({
    paymentStatus: 'partial',
    paymentMethod: 'RAZORPAY',
    razorpayPaymentId: 'pay_123',
    refundAmount: 125,
    razorpayRefundId: 'rfnd_123'
  }, 500)
  assert.equal(partialRefund.status, 'partially_refunded')
  assert.equal(partialRefund.amountPaid, 375)
  assert.equal(partialRefund.outstandingAmount, 0)
  assert.equal(partialRefund.refundReference, 'rfnd_123')

  const fullRefund = getCurrentPayment({
    paymentStatus: 'refunded',
    paymentMethod: 'RAZORPAY',
    refundAmount: 500
  }, 500)
  assert.equal(fullRefund.status, 'refunded')
  assert.equal(fullRefund.amountPaid, 0)
})

test('verified Razorpay refund webhooks update only customer ride payment state', async t => {
  const originalGetGateway = driverPaymentService.getRazorpayInstance
  const originalRideFindOne = Ride.findOne
  const originalRideUpdateOne = Ride.updateOne
  const originalEarningsFindOne = AdminEarnings.findOne
  const ride = {
    _id: 'ride-1',
    fare: 500,
    razorpayPaymentId: 'pay_1'
  }
  const updates = []
  let amountRefunded = 12500

  driverPaymentService.getRazorpayInstance = () => ({
    payments: {
      fetch: async () => ({
        status: amountRefunded === 50000 ? 'refunded' : 'captured',
        amount: 50000,
        amount_refunded: amountRefunded
      })
    }
  })
  Ride.findOne = async () => ride
  Ride.updateOne = async (filter, update) => { updates.push(update.$set) }
  AdminEarnings.findOne = async () => null
  t.after(() => {
    driverPaymentService.getRazorpayInstance = originalGetGateway
    Ride.findOne = originalRideFindOne
    Ride.updateOne = originalRideUpdateOne
    AdminEarnings.findOne = originalEarningsFindOne
  })

  const event = {
    event: 'refund.processed',
    payload: { refund: { entity: { payment_id: 'pay_1', id: 'rfnd_1', status: 'processed' } } }
  }
  await razorpayWebhook.handleCustomerEvent(event)
  assert.equal(updates[0].paymentStatus, 'partial')
  assert.equal(updates[0].refundAmount, 125)
  assert.equal(updates[0].razorpayRefundId, 'rfnd_1')

  amountRefunded = 50000
  await razorpayWebhook.handleCustomerEvent(event)
  assert.equal(updates[1].paymentStatus, 'refunded')
  assert.equal(updates[1].refundAmount, 500)
})

test('invoice detail query is scoped to the authenticated customer', async t => {
  const rideModel = require('../Models/Driver/ride.model')
  const originalFindOne = rideModel.findOne
  const customerId = '507f1f77bcf86cd799439011'
  let capturedFilter
  rideModel.findOne = filter => {
    capturedFilter = filter
    return {
      populate() { return this },
      then(resolve) { return Promise.resolve(null).then(resolve) }
    }
  }
  t.after(() => { rideModel.findOne = originalFindOne })

  const error = await new Promise(resolve => {
    getRideInvoice(
      { params: { rideId: '507f1f77bcf86cd799439012' }, userId: customerId },
      { status() { return this }, json() { assert.fail('an unowned ride must not be returned') } },
      resolve
    )
  })
  assert.equal(error.statusCode, 404)
  assert.deepEqual(capturedFilter, {
    _id: '507f1f77bcf86cd799439012',
    rider: customerId,
    status: 'completed'
  })
})

test('invoice model declares unique invoice-number and ride indexes', () => {
  const indexes = Invoice.schema.indexes()
  assert.ok(indexes.some(([keys, options]) => keys.invoiceNumber === 1 && options.unique))
  assert.ok(indexes.some(([keys, options]) => keys.ride === 1 && options.unique))
})

test('payment history validates filters and paginates rides for the token customer', async t => {
  const originalAggregate = require('../Models/Driver/ride.model').aggregate
  const originalCount = require('../Models/Driver/ride.model').countDocuments
  const originalPopulate = require('../Models/Driver/ride.model').populate
  const originalInvoiceFind = Invoice.find
  let capturedFilter
  let capturedPipeline
  const rideModel = require('../Models/Driver/ride.model')
  rideModel.aggregate = async pipeline => {
    capturedPipeline = pipeline
    capturedFilter = pipeline[0].$match
    return []
  }
  rideModel.populate = async rides => rides
  rideModel.countDocuments = async () => 12
  Invoice.find = () => ({
    select() { return this },
    lean: async () => []
  })
  t.after(() => {
    rideModel.aggregate = originalAggregate
    rideModel.countDocuments = originalCount
    rideModel.populate = originalPopulate
    Invoice.find = originalInvoiceFind
  })

  const response = await new Promise((resolve, reject) => {
    getPaymentHistory(
      {
        userId: '507f1f77bcf86cd799439011',
        query: {
          page: '3',
          limit: '5',
          paymentStatus: 'paid',
          startDate: '2026-03-01',
          endDate: '2026-03-31'
        }
      },
      {
        status() { return this },
        json(body) { resolve(body) }
      },
      reject
    )
  })
  assert.deepEqual(response.pagination, { page: 3, limit: 5, total: 12, totalPages: 3 })
  assert.deepEqual(paymentStatusCondition('paid'), {
    paymentStatus: 'completed',
    $or: [
      { refundAmount: { $lte: 0 } },
      { refundAmount: null }
    ]
  })
  assert.equal(String(capturedFilter.$and[0].rider), '507f1f77bcf86cd799439011')
  assert.equal(capturedFilter.$and[0].status, 'completed')
  assert.deepEqual(capturedFilter.$and[1], paymentStatusCondition('paid'))
  assert.ok(capturedFilter.$and[2].$expr.$and.length === 2)
  assert.deepEqual(capturedPipeline[2].$sort, { _historySortDate: -1, _id: -1 })

  await new Promise(resolve => {
    getPaymentHistory(
      { userId: '507f1f77bcf86cd799439011', query: { limit: '101' } },
      { status() { return this }, json() { assert.fail('invalid pagination should not succeed') } },
      error => {
        assert.equal(error.code, 'INVALID_PAGINATION')
        resolve()
      }
    )
  })
})

test('customer authentication derives identity from a valid bearer token', async t => {
  const originalFindById = User.findById
  const customerId = '507f1f77bcf86cd799439011'
  User.findById = () => ({ select: async () => ({ _id: customerId }) })
  t.after(() => { User.findById = originalFindById })

  const token = jwt.sign({ id: customerId }, JWT_SECRET)
  const req = { headers: { authorization: `Bearer ${token}` } }
  await new Promise((resolve, reject) => {
    authenticateUser(
      req,
      {},
      error => error ? reject(error) : resolve()
    )
  })
  assert.equal(req.userId, customerId)
})

test('invoice PDF is generated as a valid downloadable PDF', async () => {
  const pdf = await generateInvoicePdfBuffer({
    invoiceNumber: 'CERCA-2026-00000001',
    invoiceDate: new Date('2026-04-01T10:00:00Z'),
    bookingId: 'ride-1',
    currency: 'INR',
    company: { name: 'CERCA' },
    customer: { name: 'Customer' },
    driver: {},
    trip: {},
    fareBreakdown: { finalPayableAmount: 500 },
    payment: { method: 'CASH', status: 'paid', amountPaid: 500, outstandingAmount: 0 }
  }, path.resolve(process.cwd(), 'Cerca logo.png'))
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-')
  assert.ok(pdf.length > 1000)
})
