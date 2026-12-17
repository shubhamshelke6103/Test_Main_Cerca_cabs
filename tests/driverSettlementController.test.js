const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Settlement = require('../Models/Driver/driverSettlement.model');
const Earning = require('../Models/Admin/adminEarnings.model');
const Driver = require('../Models/Driver/driver.model');
const service = require('../utils/driverAutoSettlement.service');
const controller = require('../Controllers/Driver/settlement.controller');

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
    send(data) { this.body = data; return this; },
  };
}

async function runHandler(handler, req) {
  const res = makeRes();
  let nextErr = null;
  await handler(req, res, err => { nextErr = err; });
  return { res, nextErr };
}

test('filters and pagination reject invalid parameters', async () => {
  const validId = String(new mongoose.Types.ObjectId());
  assert.throws(() => controller.filters({ params: { driverId: 'bad-id' }, query: {} }), { code: 'INVALID_ID' });
  assert.throws(() => controller.filters({ params: { driverId: validId }, query: { settlementType: 'UNKNOWN' } }), { code: 'INVALID_FILTER' });
  assert.throws(() => controller.filters({ params: { driverId: validId }, query: { paymentStatus: 'UNKNOWN' } }), { code: 'INVALID_FILTER' });
  assert.throws(() => controller.filters({ params: { driverId: validId }, query: { startDate: 'not-a-date' } }), { code: 'INVALID_DATE' });
  assert.throws(() => controller.filters({ params: { driverId: validId }, query: { startDate: '2026-05-10', endDate: '2026-05-01' } }), { code: 'INVALID_DATE' });
  assert.throws(() => controller.pagination({ query: { page: 0 } }), { code: 'INVALID_PAGINATION' });
  assert.throws(() => controller.pagination({ query: { page: '0' } }), { code: 'INVALID_PAGINATION' });
  assert.throws(() => controller.pagination({ query: { page: 1, limit: 101 } }), { code: 'INVALID_PAGINATION' });

  const parsed = controller.filters({
    params: { driverId: validId },
    query: { settlementType: 'AUTO_ADJUSTMENT', paymentStatus: 'SUCCESS', startDate: '2026-01-01', endDate: '2026-01-31' },
  });
  assert.equal(String(parsed.driverId), validId);
  assert.equal(parsed.settlementType, 'AUTO_ADJUSTMENT');
  assert.equal(parsed.paymentStatus, 'SUCCESS');
  assert.ok(parsed.createdAt.$gte instanceof Date);
  assert.ok(parsed.createdAt.$lte instanceof Date);
});

test('driver settlement summary, receipt, detail, history CSV, adminSummary and outstanding', async () => {
  const driverId = new mongoose.Types.ObjectId();
  const settlementId = new mongoose.Types.ObjectId();
  const earningCashId = new mongoose.Types.ObjectId();
  const earningOnlineId = new mongoose.Types.ObjectId();
  const rideId = new mongoose.Types.ObjectId();

  const origProcess = service.processAutomaticAdjustment;
  const origCollectManual = service.collectManual;
  const origSettleAgg = Settlement.aggregate;
  const origSettleFind = Settlement.find;
  const origSettleCount = Settlement.countDocuments;
  const origSettleFindOne = Settlement.findOne;
  const origEarningAgg = Earning.aggregate;
  const origDriverFindById = Driver.findById;
  const origDriverFind = Driver.find;

  try {
    service.processAutomaticAdjustment = async () => ({
      currency: 'INR',
      outstandingDuesPaise: 10000,
      availableOnlineEarningsPaise: 0,
      reservedPayoutPaise: 0,
      paidOutPaise: 0,
      recoveryReviewPaise: 0,
      payoutableAmountPaise: 0,
      outstandingCompanyDues: 100,
      availableForPayout: 0,
      reservedPayoutAmount: 0,
      availableOnlineEarnings: 0,
      netSettlementBalance: -100,
      reconciliationRequired: false,
      legacyPayouts: [],
      canPayDues: true,
      canRequestPayout: false,
      rows: [
        {
          _id: earningCashId,
          rideId: { _id: rideId },
          rideDate: new Date('2026-01-01'),
          paymentMethodSnapshot: 'CASH',
          paymentStatus: 'completed',
          grossFare: 1000,
          platformFee: 200,
          settlement: { creditedPaise: 0, adjustedPaise: 0, duesPaise: 10000 },
        },
        {
          _id: earningOnlineId,
          rideId: { _id: rideId },
          rideDate: new Date('2026-01-02'),
          paymentMethodSnapshot: 'RAZORPAY',
          paymentStatus: 'completed',
          grossFare: 125,
          platformFee: 25,
          settlement: { creditedPaise: 10000, adjustedPaise: 10000, duesPaise: 0 },
        },
      ],
    });

    Settlement.aggregate = async pipeline => {
      if (pipeline[0]?.$match?.driverId) {
        return [
          { _id: { type: 'AUTO_ADJUSTMENT', status: 'SUCCESS' }, amountPaise: 10000, unallocatedPaise: 0, refundedPaise: 0, count: 1 },
          { _id: { type: 'RAZORPAY_PAYMENT', status: 'SUCCESS' }, amountPaise: 5000, unallocatedPaise: 0, refundedPaise: 1000, count: 1 },
        ];
      }
      return [
        { _id: { type: 'AUTO_ADJUSTMENT', status: 'SUCCESS' }, amountPaise: 10000, unallocatedPaise: 0, refundedPaise: 0, count: 1 },
        { _id: { type: 'RAZORPAY_PAYMENT', status: 'PENDING' }, amountPaise: 5000, unallocatedPaise: 0, refundedPaise: 0, count: 1 },
      ];
    };

    const summaryOut = await runHandler(controller.summary, { params: { driverId: String(driverId) }, query: {} });
    assert.equal(summaryOut.nextErr, null);
    assert.equal(summaryOut.res.body.success, true);
    assert.equal(summaryOut.res.body.data.totalCashCollected, 1000);
    assert.equal(summaryOut.res.body.data.totalPlatformFees, 225);
    assert.equal(summaryOut.res.body.data.totalOnlineEarnings, 100);
    assert.equal(summaryOut.res.body.data.totalAutoAdjusted, 100);
    assert.equal(summaryOut.res.body.data.totalManualPayments, 40);
    assert.equal(summaryOut.res.body.data.outstandingCompanyDues, 100);
    assert.equal(summaryOut.res.body.data.lifetime.totalAutoAdjusted, 100);

    const mockItem = {
      _id: settlementId,
      settlementNumber: 'DS-123',
      driverId: { _id: driverId, name: '=EvilDriver', phone: '9999999999', email: 'd@example.com' },
      settlementType: 'RAZORPAY_PAYMENT',
      paymentStatus: 'SUCCESS',
      paymentMethod: 'RAZORPAY',
      amountPaise: 10000,
      unallocatedPaise: 0,
      refundedPaise: 0,
      previousDuesPaise: 20000,
      remainingDuesPaise: 10000,
      razorpayOrderId: 'order_1',
      razorpayPaymentId: 'pay_1',
      creditAllocations: [{ earningId: earningCashId, rideId, amountPaise: 10000 }],
      debitAllocations: [],
      settledAt: new Date('2026-01-03T00:00:00Z'),
      createdAt: new Date('2026-01-03T00:00:00Z'),
    };

    Settlement.find = () => ({
      populate() { return this; },
      sort() { return this; },
      skip() { return this; },
      limit() { return this; },
      lean: async () => [mockItem],
    });
    Settlement.countDocuments = async () => 1;

    const csvOut = await runHandler(controller.history, { params: {}, query: { format: 'csv' } });
    assert.equal(csvOut.nextErr, null);
    assert.match(csvOut.res.headers['Content-Type'], /text\/csv/);
    assert.match(csvOut.res.body, /"'=EvilDriver"/);

    Settlement.findOne = () => ({ lean: async () => ({ ...mockItem, driverId }) });
    Driver.findById = () => ({ select: () => ({ lean: async () => ({ _id: driverId, name: 'Test Driver', phone: '9999999999', email: 'd@example.com' }) }) });
    const receiptOut = await runHandler(controller.receipt, { params: { driverId: String(driverId), settlementId: String(settlementId) }, query: {} });
    assert.equal(receiptOut.nextErr, null);
    assert.equal(receiptOut.res.body.data.receiptAvailable, true);
    assert.equal(receiptOut.res.body.data.receipt.receiptNumber, 'DS-123');
    assert.equal(receiptOut.res.body.data.receipt.amountPaid, 100);
    assert.equal(receiptOut.res.body.data.receipt.driver.name, 'Test Driver');

    const adminSummaryOut = await runHandler(controller.adminSummary, { params: {}, query: {} });
    assert.equal(adminSummaryOut.nextErr, null);
    assert.equal(adminSummaryOut.res.body.data.totals.totalAutoAdjusted, 100);
    assert.equal(adminSummaryOut.res.body.data.totals.totalPending, 50);

    Earning.aggregate = async () => [{ items: [{ _id: driverId }], count: [{ total: 1 }] }];
    Driver.find = () => ({ select: () => ({ lean: async () => [{ _id: driverId, name: 'Test Driver', phone: '9999999999', email: 'd@example.com' }] }) });
    const outstandingOut = await runHandler(controller.outstanding, { params: {}, query: {} });
    assert.equal(outstandingOut.nextErr, null);
    assert.equal(outstandingOut.res.body.data.items[0].driver.name, 'Test Driver');
    assert.equal(outstandingOut.res.body.data.items[0].rides.length, 1);

    const outstandingCsv = await runHandler(controller.outstanding, { params: {}, query: { format: 'csv' } });
    assert.equal(outstandingCsv.nextErr, null);
    assert.match(outstandingCsv.res.headers['Content-Type'], /text\/csv/);
    assert.match(outstandingCsv.res.body, /"Test Driver"/);

    let manualCalled = false;
    service.collectManual = async payload => {
      manualCalled = true;
      assert.equal(payload.idempotencyKey, 'adm-key-1');
      return { _id: settlementId, amountPaise: 5000 };
    };
    const manualOut = await runHandler(controller.manual, {
      body: { driverId: String(driverId), amount: 50, notes: 'Cash collected' },
      adminId: new mongoose.Types.ObjectId(),
      headers: { 'idempotency-key': 'adm-key-1' },
    });
    assert.equal(manualOut.nextErr, null);
    assert.equal(manualCalled, true);
  } finally {
    service.processAutomaticAdjustment = origProcess;
    service.collectManual = origCollectManual;
    Settlement.aggregate = origSettleAgg;
    Settlement.find = origSettleFind;
    Settlement.countDocuments = origSettleCount;
    Settlement.findOne = origSettleFindOne;
    Earning.aggregate = origEarningAgg;
    Driver.findById = origDriverFindById;
    Driver.find = origDriverFind;
  }
});
