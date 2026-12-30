const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const { paise, paymentPaise, allocateSettlementFIFO } = require('../utils/driverSettlementMath');
const Earning = require('../Models/Admin/adminEarnings.model');
const Driver = require('../Models/Driver/driver.model');
const Ride = require('../Models/Driver/ride.model');
const Payout = require('../Models/Driver/payout.model');
const Settlement = require('../Models/Driver/driverSettlement.model');
const Settings = require('../Models/Admin/settings.modal');
const svc = require('../utils/driverAutoSettlement.service');

// All gateway requests are in-memory mocks. Never load .env in this test.
process.env.RAZORPAY_ID = 'rzp_test_settlement_fixture';
process.env.RAZORPAY_SECRET = 'settlement-fixture-secret';
const orders = new Map(), payments = new Map(), refunds = new Map();
let orderCount = 0;
const mockGateway = {
  orders: { create: async data => { const o = { ...data, id: 'order_' + (++orderCount) }; orders.set(o.id, o); return o; }, all: async ({ receipt }) => ({ items: [...orders.values()].filter(o => o.receipt === receipt) }), fetchPayments: async id => ({ items: [...payments.values()].filter(p => p.order_id === id) }) },
  payments: { fetch: async id => { if (!payments.has(id)) throw Error('Unknown mock payment'); return payments.get(id); }, fetchMultipleRefund: async id => ({ items: [...refunds.values()].filter(r => r.payment_id === id) }) },
  refunds: { fetch: async id => refunds.get(id) },
};
require.cache[require.resolve('razorpay')] = { id: require.resolve('razorpay'), filename: require.resolve('razorpay'), loaded: true, exports: function () { return mockGateway; } };
const cash = require('../utils/driverCashSettlement.service');
let mongod;
let exitPromise;
const bankAccount = { accountNumber: '0000012345', ifscCode: 'TEST0000001', accountHolderName: 'Fixture Driver', bankName: 'Test Bank', accountType: 'SAVINGS' };

before(async () => {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const root = path.resolve('.settlement-test');
  fs.mkdirSync(root, { recursive: true });
  const dbpath = fs.mkdtempSync(path.join(root, 'db-'));
  const binary = process.env.MONGOD_BINARY || (process.platform === 'win32' ? 'C:/Program Files/MongoDB/Server/8.0/bin/mongod.exe' : 'mongod');
  mongod = spawn(binary, ['--dbpath', dbpath, '--port', String(port), '--bind_ip', '127.0.0.1', '--replSet', 'settlementTest', '--logpath', path.join(dbpath, 'mongod.log')], { windowsHide: true, stdio: 'ignore' });
  let spawnError;
  mongod.on('error', e => { spawnError = e; });
  exitPromise = new Promise(resolve => mongod.once('exit', resolve));
  let client;
  for (let attempt = 0; attempt < 80; attempt++) {
    if (spawnError) throw spawnError;
    client = new mongoose.mongo.MongoClient(`mongodb://127.0.0.1:${port}/?directConnection=true`, { serverSelectionTimeoutMS: 300 });
    try { await client.connect(); break; } catch (e) { await client.close(); if (attempt === 79) throw e; await new Promise(r => setTimeout(r, 100)); }
  }
  await client.db('admin').command({ replSetInitiate: { _id: 'settlementTest', members: [{ _id: 0, host: `127.0.0.1:${port}` }] } });
  for (let attempt = 0; attempt < 100; attempt++) {
    if ((await client.db('admin').command({ hello: 1 })).isWritablePrimary) break;
    await new Promise(r => setTimeout(r, 100));
  }
  await client.close();
  await mongoose.connect(`mongodb://127.0.0.1:${port}/settlement_test?replicaSet=settlementTest`);
  await Promise.all([Driver.init(), Ride.init(), Earning.init(), Payout.init(), Settlement.init(), Settings.init()]);
  await Settings.collection.insertOne({ pricingConfigurations: { platformFees: 20, driverCommissions: 80 }, payoutConfigurations: { minPayoutThreshold: 1 } });
}, { timeout: 60000 });
after(async () => {
  await mongoose.disconnect();
  if (mongod?.pid) { mongod.kill(); await exitPromise; }
});
async function driver() {
  const _id = new mongoose.Types.ObjectId();
  await Driver.collection.insertOne({ _id, name: 'Test Driver' });
  return _id;
}
let rideSequence = 0;
async function earning(driverId, method, amount, overrides = {}) {
  const _id = new mongoose.Types.ObjectId(), riderId = new mongoose.Types.ObjectId();
  const isCash = method === 'CASH';
  const grossFare = isCash ? amount * 5 : amount / 0.8;
  await Ride.collection.insertOne({ _id, rider: riderId, driver: driverId, paymentMethod: method, paymentStatus: 'completed', status: 'completed', fare: grossFare, tips: 0, ...overrides.ride });
  return Earning.create({ driverId, rideId: _id, riderId, grossFare, platformFee: isCash ? amount : grossFare - amount, driverEarning: isCash ? grossFare - amount : amount, rideDate: new Date(1700000000000 + rideSequence++ * 1000), paymentMethodSnapshot: method, paymentStatus: 'completed', riderFundsStatus: 'captured', driverPayoutEligible: !isCash, ...(isCash ? { cashPlatformReceivable: { amount, status: 'outstanding' } } : {}), ...overrides.earning });
}
async function capturedOrder(driverId, amount) {
  const order = await cash.createDriverDuesOrder({ driverId, amount });
  const payment = { id: 'pay_' + order.orderId, order_id: order.orderId, status: 'captured', amount: order.amountInPaise, currency: 'INR' };
  payments.set(payment.id, payment);
  const verify = { driverId: String(driverId), razorpayOrderId: order.orderId, razorpayPaymentId: payment.id, razorpaySignature: crypto.createHmac('sha256', process.env.RAZORPAY_SECRET).update(order.orderId + '|' + payment.id).digest('hex') };
  return { order, payment, verify };
}

test('approved cash GST remains a separate liability while online net earnings auto-settle once', async () => {
  const id = await driver()
  const cashRow = await earning(id, 'CASH', 20, {
    ride: { fare: 105 },
    earning: { customerGstPaise: 500, customerTotalPaise: 10500, gstLiabilityModel: 'company_collects', cashPlatformReceivable: { amount: 25, status: 'outstanding' } }
  })
  await earning(id, 'RAZORPAY', 80, {
    ride: { fare: 105 },
    earning: { customerGstPaise: 500, customerTotalPaise: 10500, gstLiabilityModel: 'company_collects' }
  })
  const results = await Promise.all(Array.from({ length: 3 }, () => svc.withDriverTransaction(id, ctx => svc.prepare(id, ctx))))
  const updated = await Earning.findById(cashRow._id).lean()
  assert.equal(updated.platformFee, 20)
  assert.equal(updated.driverEarning, 80)
  assert.equal(updated.customerGstPaise, 500)
  assert.equal(updated.settlement.originalDuesPaise, 2500)
  assert.equal(updated.settlement.duesPaise, 0)
  assert.equal(updated.settlement.reviewReason, undefined)
  const rows = await Earning.find({ driverId: id }).lean()
  assert.equal(rows.reduce((sum, row) => sum + (row.settlement.availablePaise || 0), 0), 5500)
  assert.ok(results.length === 3)
})

test('integer paise validation and FIFO tie breaking', () => {
  assert.equal(paise(2.2), 220);
  for (const value of [Infinity, NaN, -1, {}, true, 'x']) assert.throws(() => paise(value));
  for (const value of [0, '1.001']) assert.throws(() => paymentPaise(value));
  assert.deepEqual(allocateSettlementFIFO([{ _id: 'b', rideId: 'r', rideDate: new Date(1), settlement: { duesPaise: 50 } }, { _id: 'a', rideId: 'r', rideDate: new Date(1), settlement: { duesPaise: 30 } }], 40, 'duesPaise').allocations.map(a => [a.earningId, a.amountPaise]), [['a', 30], ['b', 10]]);
});
for (const [dues, online, adjusted, remaining, payout] of [[500, 0, 0, 500, 0], [500, 300, 300, 200, 0], [500, 500, 500, 0, 0], [500, 800, 500, 0, 300], [0, 800, 0, 0, 800]]) {
  test(`automatic scenario dues=${dues}, online=${online}`, async () => {
    const d = await driver();
    if (dues) await earning(d, 'CASH', dues);
    if (online) await earning(d, 'RAZORPAY', online);
    const summary = await svc.processAutomaticAdjustment(d);
    assert.equal(summary.outstandingCompanyDues, remaining);
    assert.equal(summary.availableForPayout, payout);
    const tx = await Settlement.find({ driverId: d, settlementType: 'AUTO_ADJUSTMENT' }).lean();
    assert.equal(tx.reduce((n, t) => n + t.amountPaise, 0), adjusted * 100);
    await svc.processAutomaticAdjustment(d);
    assert.equal(await Settlement.countDocuments({ driverId: d, settlementType: 'AUTO_ADJUSTMENT' }), tx.length);
  });
}
test('sequential two-direction allocation and oldest dues first', async () => {
  const d = await driver();
  const first = await earning(d, 'CASH', 100);
  await earning(d, 'CASH', 200);
  await earning(d, 'WALLET', 200);
  assert.equal((await svc.processAutomaticAdjustment(d)).outstandingCompanyDues, 100);
  assert.equal((await Earning.findById(first._id)).settlement.duesPaise, 0);
  await earning(d, 'HYBRID', 400);
  assert.equal((await svc.processAutomaticAdjustment(d)).availableForPayout, 300);
  await earning(d, 'CASH', 200);
  assert.equal((await svc.processAutomaticAdjustment(d)).availableForPayout, 100);
});
test('booked, unpaid, unknown and cash rides never create payout credits', async () => {
  const d = await driver();
  await earning(d, 'RAZORPAY', 800, { ride: { status: 'accepted' } });
  await earning(d, 'WALLET', 800, { ride: { paymentStatus: 'partial' } });
  await earning(d, 'UNKNOWN', 800);
  await earning(d, 'CASH', 100);
  const summary = await svc.processAutomaticAdjustment(d);
  assert.equal(summary.availableForPayout, 0);
  assert.equal(summary.outstandingCompanyDues, 100);
});
test('a pending cash ride recognizes dues once collection is confirmed', async () => {
  const d = await driver();
  const e = await earning(d, 'CASH', 200, { ride: { paymentStatus: 'pending' }, earning: { paymentStatus: 'pending', riderFundsStatus: 'none' } });
  assert.equal((await svc.processAutomaticAdjustment(d)).outstandingCompanyDues, 0);
  await Ride.updateOne({ _id: e.rideId }, { $set: { paymentStatus: 'completed' } });
  await require('../utils/adminEarningsSettlement').syncAdminEarningsAfterRidePaid(e.rideId);
  assert.equal((await svc.processAutomaticAdjustment(d)).outstandingCompanyDues, 200);
});
test('full and partial gateway payments are idempotent across callback and webhook', async () => {
  const d = await driver(); await earning(d, 'CASH', 500);
  const { payment, verify } = await capturedOrder(d, 300);
  assert.equal((await cash.verifyAndSettleDriverDues(verify)).remainingOutstanding, 200);
  await Promise.all([cash.verifyAndSettleDriverDues(verify), cash.handleDriverDuesWebhook({ event: 'payment.captured', payload: { payment: { entity: payment } } })]);
  assert.equal((await svc.processAutomaticAdjustment(d)).outstandingCompanyDues, 200);
  const next = await capturedOrder(d, 200);
  assert.equal((await cash.verifyAndSettleDriverDues(next.verify)).remainingOutstanding, 0);
  assert.equal(await Settlement.countDocuments({ driverId: d, settlementType: 'RAZORPAY_PAYMENT', paymentStatus: 'SUCCESS' }), 2);
});
test('signature, amount, currency, status, ownership, order and target validation', async () => {
  const d = await driver(); const e = await earning(d, 'CASH', 100);
  const { payment, verify } = await capturedOrder(d, 100);
  await assert.rejects(cash.verifyAndSettleDriverDues({ ...verify, razorpaySignature: '0'.repeat(64) }), { code: 'INVALID_SIGNATURE' });
  await assert.rejects(cash.verifyAndSettleDriverDues({ ...verify, driverId: String(await driver()) }), { code: 'ORDER_NOT_FOUND' });
  await assert.rejects(cash.verifyAndSettleDriverDues({ ...verify, earningId: String(e._id) }), { code: 'TARGET_MISMATCH' });
  for (const [patch, code] of [[{ amount: 1 }, 'PAYMENT_AMOUNT_MISMATCH'], [{ currency: 'USD' }, 'PAYMENT_CURRENCY_MISMATCH'], [{ status: 'authorized' }, 'PAYMENT_NOT_CAPTURED'], [{ order_id: 'other' }, 'PAYMENT_ORDER_MISMATCH']]) {
    const original = { ...payment }; Object.assign(payment, patch);
    await assert.rejects(cash.verifyAndSettleDriverDues(verify), { code }); Object.assign(payment, original);
  }
  assert.equal((await svc.processAutomaticAdjustment(d)).outstandingCompanyDues, 100);
});
test('concurrent order creation sends one gateway mutation', async () => {
  const d = await driver(); await earning(d, 'CASH', 100);
  const count = orderCount;
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => cash.createDriverDuesOrder({ driverId: d, amount: 100, idempotencyKey: 'retry-key' })));
  assert.ok(results.some(r => r.status === 'fulfilled'));
  assert.equal(orderCount - count, 1);
});
test('definitive gateway rejection is retryable with the same key and keeps one ledger row', async () => {
  const d = await driver(); await earning(d, 'CASH', 100);
  const originalCreate = mockGateway.orders.create;
  mockGateway.orders.create = async () => {
    const error = new Error('Invalid API credentials');
    error.statusCode = 401;
    error.error = { code: 'BAD_REQUEST_ERROR', description: 'Invalid API credentials' };
    throw error;
  };
  try {
    await assert.rejects(cash.createDriverDuesOrder({ driverId: d, amount: 100, idempotencyKey: 'gateway-retry' }), { code: 'GATEWAY_ORDER_REJECTED' });
  } finally {
    mockGateway.orders.create = originalCreate;
  }
  assert.equal(await Settlement.countDocuments({ driverId: d, settlementType: 'RAZORPAY_PAYMENT' }), 1);
  assert.equal(await Settlement.countDocuments({ driverId: d, paymentStatus: 'FAILED', reconciliationRequired: false }), 1);
  const order = await cash.createDriverDuesOrder({ driverId: d, amount: 100, idempotencyKey: 'gateway-retry' });
  assert.match(order.orderId, /^order_/);
  assert.equal(await Settlement.countDocuments({ driverId: d, settlementType: 'RAZORPAY_PAYMENT' }), 1);
  assert.equal(await Settlement.countDocuments({ driverId: d, paymentStatus: 'PENDING' }), 1);
});
test('legacy reconciliation-only order retries safely after receipt lookup proves no gateway order exists', async () => {
  const d = await driver(); await earning(d, 'CASH', 100);
  await Settlement.create({ driverId: d, settlementNumber: 'legacy-' + d, idempotencyKey: 'order:' + d + ':legacy-retry', settlementType: 'RAZORPAY_PAYMENT', paymentMethod: 'RAZORPAY', paymentStatus: 'PROCESSING', amountPaise: 10000, reconciliationRequired: true, failureReason: 'Gateway order creation requires reconciliation' });
  const order = await cash.createDriverDuesOrder({ driverId: d, amount: 100, idempotencyKey: 'legacy-retry' });
  assert.match(order.orderId, /^order_/);
  assert.equal(await Settlement.countDocuments({ driverId: d, settlementType: 'RAZORPAY_PAYMENT' }), 1);
  assert.equal(await Settlement.countDocuments({ driverId: d, paymentStatus: 'PENDING' }), 1);
});
test('admin collection racing gateway capture preserves excess liability', async () => {
  const d = await driver(); await earning(d, 'CASH', 100);
  const { verify } = await capturedOrder(d, 100);
  await Promise.allSettled([svc.collectManual({ driverId: d, amount: 100, processedBy: new mongoose.Types.ObjectId(), idempotencyKey: 'cash' }), cash.verifyAndSettleDriverDues(verify)]);
  const summary = await svc.processAutomaticAdjustment(d);
  assert.equal(summary.outstandingCompanyDues, 0);
  const records = await Settlement.find({ driverId: d, paymentStatus: 'SUCCESS' }).lean();
  assert.equal(records.reduce((n, r) => n + r.creditAllocations.reduce((a, b) => a + b.amountPaise, 0), 0), 10000);
  assert.equal(records.reduce((n, r) => n + r.amountPaise - r.unallocatedPaise, 0), 10000);
});
test('partial payouts reserve exact amounts, compete safely with adjustment, and release on failure', async () => {
  const d = await driver(); await earning(d, 'RAZORPAY', 800); await earning(d, 'CASH', 200);
  const results = await Promise.allSettled([svc.reservePayout({ driverId: d, amount: 300, bankAccount }), svc.processAutomaticAdjustment(d), svc.reservePayout({ driverId: d, amount: 300, bankAccount })]);
  assert.equal(await Payout.countDocuments({ driver: d }), 1);
  const payout = await Payout.findOne({ driver: d });
  assert.equal(payout.allocations.reduce((n, a) => n + a.amountPaise, 0), 30000);
  assert.equal((await svc.processAutomaticAdjustment(d)).availableForPayout, 300);
  assert.ok(results.some(r => r.status === 'fulfilled'));
  await svc.transitionPayout(payout._id, 'FAILED');
  assert.equal((await svc.processAutomaticAdjustment(d)).availableForPayout, 600);
  assert.equal((await Earning.findOne({ driverId: d, paymentMethodSnapshot: 'RAZORPAY' })).paymentStatus, 'completed');
});
test('payout completion cannot be paid or released twice', async () => {
  const d = await driver(); await earning(d, 'WALLET', 800);
  const p = await svc.reservePayout({ driverId: d, amount: 300, bankAccount });
  await svc.transitionPayout(p._id, 'COMPLETED'); await svc.transitionPayout(p._id, 'COMPLETED');
  await assert.rejects(svc.transitionPayout(p._id, 'FAILED'), { code: 'INVALID_PAYOUT_TRANSITION' });
  assert.equal((await svc.processAutomaticAdjustment(d)).availableForPayout, 500);
});
test('dues refund reopens only refunded allocations and duplicate refunds do nothing', async () => {
  const d = await driver(); await earning(d, 'CASH', 100);
  const { payment, verify } = await capturedOrder(d, 100); await cash.verifyAndSettleDriverDues(verify);
  const record = await Settlement.findOne({ razorpayPaymentId: payment.id });
  const refund = { id: 'rfnd_' + payment.id, payment_id: payment.id, amount: 4000, currency: 'INR', status: 'processed' };
  refunds.set(refund.id, refund);
  await cash.refundDuesPayment(record, refund); await cash.refundDuesPayment(record, refund);
  assert.equal((await svc.processAutomaticAdjustment(d)).outstandingCompanyDues, 40);
});
test('invalidated adjusted online earnings produce compensating entries', async () => {
  const d = await driver(); await earning(d, 'CASH', 100); const online = await earning(d, 'RAZORPAY', 200);
  await svc.processAutomaticAdjustment(d);
  await Ride.updateOne({ _id: online.rideId }, { $set: { paymentStatus: 'refunded' } });
  const summary = await svc.processAutomaticAdjustment(d);
  assert.equal(summary.outstandingCompanyDues, 100); assert.equal(summary.availableForPayout, 0);
  assert.ok(await Settlement.exists({ driverId: d, settlementType: 'REVERSAL' }));
});
test('paid-out earnings invalidation records review balance without auto charging a driver', async () => {
  const d = await driver(); const e = await earning(d, 'WALLET', 100);
  const p = await svc.reservePayout({ driverId: d, amount: 100, bankAccount }); await svc.transitionPayout(p._id, 'COMPLETED');
  await Ride.updateOne({ _id: e.rideId }, { $set: { paymentStatus: 'refunded' } });
  const s = await svc.processAutomaticAdjustment(d);
  assert.equal(s.recoveryReviewPaise, 10000); assert.equal(s.reconciliationRequired, true); assert.equal(s.outstandingCompanyDues, 0);
});
test('historical settled dues are preserved and ambiguous historical payouts block reuse', async () => {
  const d = await driver(); await earning(d, 'CASH', 100, { earning: { cashPlatformReceivable: { amount: 100, status: 'settled' } } });
  const online = await earning(d, 'WALLET', 800);
  await Payout.create({ driver: d, amount: 300, bankAccount, relatedEarnings: [online._id], status: 'COMPLETED' });
  const a = await svc.processAutomaticAdjustment(d), b = await svc.processAutomaticAdjustment(d);
  assert.equal(a.outstandingCompanyDues, 0); assert.equal(a.availableForPayout, 0); assert.equal(b.reconciliationRequired, true);
});
test('transaction abort rolls back allocations and audit rows', async () => {
  const d = await driver(); await earning(d, 'CASH', 100); await earning(d, 'WALLET', 200);
  await assert.rejects(svc.withDriverTransaction(d, async ctx => { await svc.prepare(d, ctx); throw Error('Injected failure'); }), /Injected failure/);
  assert.equal(await Settlement.countDocuments({ driverId: d }), 0);
  assert.equal((await Earning.findOne({ driverId: d })).settlement.version, undefined);
});
test('eligible cancellation credits once and disabled adjustments cannot bypass dues', async () => {
  const d = await driver(); await earning(d, 'CASH', 100);
  await earning(d, 'WALLET', 200, { ride: { status: 'cancelled', paymentStatus: 'refunded' }, earning: { settlementType: 'rider_cancel_before_start_otp' } });
  await Settings.updateOne({}, { $set: { 'driverSettlementConfigurations.autoAdjustmentEnabled': false } });
  const s = await svc.processAutomaticAdjustment(d);
  assert.equal(s.outstandingCompanyDues, 100); assert.equal(s.availableForPayout, 100);
  await Settings.updateOne({}, { $set: { 'driverSettlementConfigurations.autoAdjustmentEnabled': true } });
  assert.equal((await svc.processAutomaticAdjustment(d)).outstandingCompanyDues, 0);
});
test('migration is dry by default and converts only unambiguous full historical payouts', async () => {
  const { migrateDriver } = require('../scripts/migrateDriverSettlements');
  const d = await driver(); const e = await earning(d, 'WALLET', 100);
  const p = await Payout.create({ driver: d, amount: 100, bankAccount, relatedEarnings: [e._id], status: 'COMPLETED' });
  await migrateDriver(d);
  assert.equal((await Payout.findById(p._id)).allocationVersion, undefined);
  await migrateDriver(d, true); await migrateDriver(d, true);
  assert.equal((await Payout.findById(p._id)).allocations[0].amountPaise, 10000);
  const s = await svc.processAutomaticAdjustment(d);
  assert.equal(s.availableForPayout, 0); assert.equal(s.reconciliationRequired, false);
});
test('targeted payments cannot exceed the selected ride dues', async () => {
  const d = await driver(); const e = await earning(d, 'CASH', 100); await earning(d, 'CASH', 500);
  await assert.rejects(cash.createDriverDuesOrder({ driverId: d, earningId: e._id, amount: 150 }), { code: 'AMOUNT_EXCEEDS_DUES' });
});
test('late failed events cannot downgrade success; failed attempts may later capture', async () => {
  const d = await driver(); await earning(d, 'CASH', 100); const { payment, verify } = await capturedOrder(d, 100);
  const failed = { event: 'payment.failed', payload: { payment: { entity: { ...payment, status: 'failed' } } } };
  await cash.handleDriverDuesWebhook(failed);
  await cash.verifyAndSettleDriverDues(verify); await cash.handleDriverDuesWebhook(failed);
  assert.equal((await Settlement.findOne({ razorpayPaymentId: payment.id })).paymentStatus, 'SUCCESS');
});
test('refund before captured webhook is recovered from the persisted order', async () => {
  const d = await driver(); await earning(d, 'CASH', 100); const { payment } = await capturedOrder(d, 100);
  payment.status = 'refunded'; payment.amount_refunded = 10000;
  const refund = { id: 'early_' + payment.id, payment_id: payment.id, status: 'processed', currency: 'INR', amount: 10000 };
  refunds.set(refund.id, refund);
  await cash.handleDriverDuesWebhook({ event: 'refund.processed', payload: { refund: { entity: refund } } });
  assert.equal((await svc.processAutomaticAdjustment(d)).outstandingCompanyDues, 100);
});
test('driver ownership and admin role authorization reject cross-account access', async () => {
  const { requireDriverOwner } = require('../middleware/driverFinancialAuth');
  const { requireRole } = require('../utils/adminAuth');
  let error;
  requireDriverOwner({ driverId: String(await driver()), params: { driverId: String(await driver()) } }, {}, e => { error = e; });
  assert.equal(error.statusCode, 403);
  requireRole(['ADMIN'])({ adminRole: 'SUB_ADMIN' }, {}, e => { error = e; });
  assert.equal(error.statusCode, 403);
  const { authenticateDriver } = require('../utils/driverAuth');
  await authenticateDriver({ headers: {} }, {}, e => { error = e; }); assert.equal(error.statusCode, 401);
});
test('webhook validates exact raw bytes, records attempts and ignores duplicate events', async () => {
  process.env.RAZORPAY_WEBHOOK_SECRET = 'webhook-fixture-secret';
  const { handleWebhook } = require('../utils/razorpayWebhook.service');
  const Webhook = require('../Models/Admin/razorpayWebhook.model'); await Webhook.init();
  const d = await driver(); await earning(d, 'CASH', 100); const { payment } = await capturedOrder(d, 100);
  const body = { event: 'payment.captured', payload: { payment: { entity: payment } } };
  const rawBody = Buffer.from(JSON.stringify(body, null, 2));
  const signature = crypto.createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(rawBody).digest('hex');
  const req = { body, rawBody, headers: { 'x-razorpay-signature': signature } };
  const res = { json(value) { this.body = value; return this; } };
  let error;
  await handleWebhook({ ...req, rawBody: Buffer.from(JSON.stringify(body)) }, res, e => { error = e; }); assert.equal(error.code, 'INVALID_SIGNATURE');
  await handleWebhook(req, res, e => { throw e; }); await handleWebhook(req, res, e => { throw e; });
  assert.equal(res.body.duplicate, true); assert.equal((await svc.processAutomaticAdjustment(d)).outstandingCompanyDues, 0);
});
test('manual collection idempotency rejects changed amount and preserves audit', async () => {
  const d = await driver(); await earning(d, 'CASH', 100);
  const input = { driverId: d, amount: 40, idempotencyKey: 'cash-receipt', processedBy: new mongoose.Types.ObjectId() };
  const a = await svc.collectManual(input), b = await svc.collectManual(input);
  assert.equal(String(a._id), String(b._id));
  await assert.rejects(svc.collectManual({ ...input, amount: 50 }), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.equal((await svc.processAutomaticAdjustment(d)).outstandingCompanyDues, 60);
});
test('failed reservation released against newly created cash dues', async () => {
  const d = await driver(); await earning(d, 'WALLET', 300);
  const p = await svc.reservePayout({ driverId: d, amount: 300, bankAccount });
  await earning(d, 'CASH', 200); await svc.processAutomaticAdjustment(d);
  await svc.transitionPayout(p._id, 'FAILED');
  const s = await svc.processAutomaticAdjustment(d);
  assert.equal(s.outstandingCompanyDues, 0); assert.equal(s.availableForPayout, 100);
});
test('changed final fare blocks transfers until rider funds and final split are reconciled', async () => {
  const d = await driver(); const e = await earning(d, 'WALLET', 200); await svc.processAutomaticAdjustment(d);
  await Ride.updateOne({ _id: e.rideId }, { $set: { fare: 100 } });
  const s = await svc.processAutomaticAdjustment(d);
  assert.equal(s.availableForPayout, 0); assert.equal(s.reconciliationRequired, true);
});
test('customer wallet cannot use a driver settlement payment', async () => {
  const { assertCustomerPayment } = require('../utils/customerPaymentPurpose');
  const d = await driver(); await earning(d, 'CASH', 100); const { payment } = await capturedOrder(d, 100);
  await assert.rejects(assertCustomerPayment(payment), { code: 'PAYMENT_PURPOSE_MISMATCH' });
});
test('customer top-up callback and webhook share an atomic idempotent credit', async () => {
  const User = require('../Models/User/user.model');
  const Transaction = require('../Models/User/walletTransaction.model');
  await User.init(); await Transaction.init();
  const userId = new mongoose.Types.ObjectId();
  await User.collection.insertOne({ _id: userId, walletBalance: 50 });
  const { creditCapturedWalletTopup } = require('../utils/customerPaymentPurpose');
  const payment = { id: 'pay_wallet_unique', order_id: 'order_wallet_unique', amount: 10000, status: 'captured', currency: 'INR', notes: { userId: String(userId), type: 'wallet_topup' } };
  await Promise.all([creditCapturedWalletTopup(userId, payment), creditCapturedWalletTopup(userId, payment)]);
  assert.equal((await User.findById(userId)).walletBalance, 150);
  assert.equal(await Transaction.countDocuments({ paymentGatewayTransactionId: payment.id }), 1);
});
test('legacy invalid split repair caps the fee without creating negative earnings', async () => {
  const d = await driver(); const e = await earning(d, 'CASH', 2, { earning: { grossFare: 2, platformFee: 2, driverEarning: 0, paymentStatus: 'pending', riderFundsStatus: 'none' }, ride: { fare: 2 } });
  // Historical malformed rows bypassed Mongoose validation; reproduce via raw write.
  await Earning.collection.updateOne({ _id: e._id }, { $set: { platformFee: 4.02, driverEarning: -2.02 } });
  await require('../utils/adminEarningsSettlement').syncAdminEarningsAfterRidePaid(e.rideId);
  const repaired = await Earning.findById(e._id);
  assert.equal(repaired.platformFee, 2); assert.equal(repaired.driverEarning, 0);
});
test('driver earnings reconciliation repairs a legacy negative share once without duplicate transactions', async () => {
  const d = await driver(); const e = await earning(d, 'WALLET', 100);
  await Earning.collection.updateOne({ _id: e._id }, { $set: { driverEarning: -5 } });
  const first = await svc.processAutomaticAdjustment(d);
  assert.equal(first.availableForPayout, 100);
  assert.equal((await Earning.findById(e._id)).driverEarning, 100);
  const transactions = await Settlement.countDocuments({ driverId: d });
  const second = await svc.processAutomaticAdjustment(d);
  assert.equal(second.availableForPayout, 100);
  assert.equal(await Settlement.countDocuments({ driverId: d }), transactions);
});
test('standalone MongoDB is rejected rather than falling back to non-atomic updates', async () => {
  const original = mongoose.connection.db.admin;
  mongoose.connection.db.admin = () => ({ command: async () => ({ logicalSessionTimeoutMinutes: 30 }) });
  try { await assert.rejects(svc.assertTransactionSupport(), { code: 'TRANSACTIONS_REQUIRED' }); }
  finally { mongoose.connection.db.admin = original; }
});
