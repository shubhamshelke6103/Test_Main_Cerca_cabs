const crypto = require('crypto');
const Razorpay = require('razorpay');
const Settlement = require('../Models/Driver/driverSettlement.model');
const svc = require('./driverAutoSettlement.service');
const logger = require('./logger');
const { paise, paymentPaise, calculateDriverSettlementBalance } = require('./driverSettlementMath');
function getRazorpayConfig() { return { key: process.env.RAZORPAY_ID, secret: process.env.RAZORPAY_SECRET }; }
function getRazorpayInstance() {
  const { key, secret } = getRazorpayConfig();
  return key && secret ? new Razorpay({ key_id: key, key_secret: secret }) : null;
}
function gateway() {
  const instance = getRazorpayInstance();
  if (!instance) svc.fail('Payment gateway unavailable', 'GATEWAY_UNAVAILABLE', 503);
  return instance;
}
function verifySignature(body, signature, secret) {
  if (!secret || typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  return crypto.timingSafeEqual(crypto.createHmac('sha256', secret).update(body).digest(), Buffer.from(signature, 'hex'));
}
function checkout(r) {
  return { settlementId: r._id, orderId: r.razorpayOrderId, amount: r.amountPaise / 100, amountInPaise: r.amountPaise, currency: 'INR', key: getRazorpayConfig().key, receipt: String(r._id), earningId: r.targetEarningId || null, targetEarningIds: r.targetEarningId ? [String(r.targetEarningId)] : [] };
}
function gatewayFailureDetails(error) {
  return {
    statusCode: Number(error?.statusCode || error?.status || error?.response?.statusCode || error?.response?.status) || null,
    code: error?.error?.code || error?.code || null,
    description: String(error?.error?.description || error?.description || error?.message || 'Unknown gateway error').slice(0, 500),
  };
}
function isDefinitiveGatewayRejection(error) {
  const statusCode = gatewayFailureDetails(error).statusCode;
  // These statuses can still represent a request whose outcome is unknown.
  return statusCode >= 400 && statusCode < 500 && ![408, 409, 429].includes(statusCode);
}
function isMatchingGatewayOrder(order, record) {
  if (!order || order.amount !== record.amountPaise || String(order.currency || '').toUpperCase() !== 'INR') return false;
  return String(order.receipt || '') === String(record._id) || String(order.notes?.settlementId || '') === String(record._id);
}
async function findExistingGatewayOrder(instance, record) {
  if (!instance?.orders?.all) return null;
  const response = await instance.orders.all({ receipt: String(record._id), count: 10 });
  return (response?.items || []).find(order => isMatchingGatewayOrder(order, record)) || null;
}
async function persistGatewayOrder(driverId, record, order) {
  await svc.withDriverTransaction(driverId, async ({ session }) => {
    const current = await Settlement.findById(record._id).session(session);
    if (!current) svc.fail('Settlement order not found', 'ORDER_NOT_FOUND', 404);
    if (current.razorpayOrderId && current.razorpayOrderId !== order.id) svc.fail('Multiple gateway orders require reconciliation', 'ORDER_RECONCILIATION_REQUIRED', 503);
    if (!current.razorpayOrderId && !['PROCESSING', 'PENDING'].includes(current.paymentStatus)) svc.fail('Settlement is no longer payable', 'ORDER_RECONCILIATION_REQUIRED', 503);
    await Settlement.updateOne({ _id: current._id, paymentStatus: { $in: ['PROCESSING', 'PENDING'] } }, { $set: { razorpayOrderId: order.id, paymentStatus: 'PENDING', reconciliationRequired: false, failureReason: null } }, { session });
  });
  record.razorpayOrderId = order.id;
  record.paymentStatus = 'PENDING';
  record.reconciliationRequired = false;
  record.failureReason = null;
  return record;
}
async function markGatewayOrderFailed(driverId, record, details, prefix = 'Razorpay rejected order') {
  const reason = `${prefix}${details.code ? ` (${details.code})` : ''}: ${details.description}`.slice(0, 1000);
  return svc.withDriverTransaction(driverId, async ({ session }) => {
    const update = await Settlement.updateOne({ _id: record._id, paymentStatus: 'PROCESSING', razorpayOrderId: { $exists: false } }, { $set: { paymentStatus: 'FAILED', reconciliationRequired: false, failureReason: reason, settledAt: null } }, { session });
    return update.modifiedCount === 1;
  });
}
async function recoverGatewayOrder(instance, driverId, record) {
  if (!instance?.orders?.all) return { order: null, lookupSucceeded: false };
  let existingOrder = null;
  try {
    existingOrder = await findExistingGatewayOrder(instance, record);
  } catch (lookupError) {
    logger.error('driver_dues.gateway_order_lookup_failed', { driverId: String(driverId), settlementId: String(record._id), lookupError: gatewayFailureDetails(lookupError) });
    return { order: null, lookupSucceeded: false };
  }
  if (!existingOrder) {
    logger.warn('driver_dues.gateway_order_not_found_after_lookup', { driverId: String(driverId), settlementId: String(record._id) });
    return { order: null, lookupSucceeded: true };
  }
  logger.warn('driver_dues.gateway_order_recovered', { driverId: String(driverId), settlementId: String(record._id), orderId: existingOrder.id });
  return { order: await persistGatewayOrder(driverId, record, existingOrder), lookupSucceeded: true };
}
async function createDriverDuesOrder({ driverId, amount, earningId, idempotencyKey }) {
  const instance = gateway();
  // Commit automatic adjustment even when no manual payment is subsequently needed.
  await svc.processAutomaticAdjustment(driverId);
  if (idempotencyKey && (typeof idempotencyKey !== 'string' || idempotencyKey.length > 120)) svc.fail('Invalid idempotency key', 'INVALID_IDEMPOTENCY_KEY', 400);
  const requested = amount == null ? null : paymentPaise(amount, 'driver dues payment amount', { driverId: String(driverId) });
  const key = idempotencyKey ? 'order:' + driverId + ':' + idempotencyKey : null;
  const result = await svc.withDriverTransaction(driverId, async ctx => {
    const state = await svc.prepare(driverId, ctx);
    if (!ctx.config.enabled || !ctx.config.onlinePaymentEnabled) svc.fail('Online settlement disabled', 'SETTLEMENT_DISABLED');
    if (svc.reviewRequired(state)) svc.fail('Driver balance requires review', 'RECONCILIATION_REQUIRED');
    const previous = key ? await Settlement.findOne({ idempotencyKey: key }).session(ctx.session) : null;
    if (previous && previous.paymentStatus === 'FAILED' && !previous.razorpayOrderId && !previous.reconciliationRequired) {
      if ((requested != null && requested !== previous.amountPaise) || String(earningId || '') !== String(previous.targetEarningId || '')) svc.fail('An order with a different amount or target exists', 'ORDER_PENDING');
      previous.paymentStatus = 'PROCESSING';
      previous.failureReason = null;
      previous.settledAt = null;
      await previous.save({ session: ctx.session });
      return { record: previous, created: true };
    }
    const active = previous || await Settlement.findOne({ driverId, settlementType: 'RAZORPAY_PAYMENT', paymentStatus: { $in: ['PENDING', 'PROCESSING'] } }).session(ctx.session);
    if (active) {
      if ((requested != null && requested !== active.amountPaise) || String(earningId || '') !== String(active.targetEarningId || '')) svc.fail('An order with a different amount or target exists', 'ORDER_PENDING');
      if (!active.razorpayOrderId) return { record: active, created: false, reconcile: true };
      return { record: active, created: false };
    }
    const dues = state.rows.filter(e => !earningId || String(e._id) === String(earningId)).reduce((n, e) => n + e.settlement.duesPaise, 0);
    const value = requested ?? dues;
    if (!dues) svc.fail('No outstanding company dues', 'NO_OUTSTANDING_DUES', 400);
    if (value > dues) svc.fail('Amount exceeds dues', 'AMOUNT_EXCEEDS_DUES', 400);
    if (value < paise(ctx.config.minimumPaymentAmount, 'driverSettlementConfigurations.minimumPaymentAmount', { driverId: String(driverId) })) svc.fail('Amount below minimum', 'AMOUNT_BELOW_MINIMUM', 400);
    if (!ctx.config.partialPaymentAllowed && value !== dues) svc.fail('Partial payment disabled', 'PARTIAL_PAYMENT_DISABLED', 400);
    const record = await svc.recordSettlementTransaction({ driverId, settlementType: 'RAZORPAY_PAYMENT', paymentMethod: 'RAZORPAY', paymentStatus: 'PROCESSING', settledAt: null, amountPaise: value, targetEarningId: earningId, ...(key ? { idempotencyKey: key } : {}) }, state.rows, ctx.session, calculateDriverSettlementBalance(state.rows));
    return { record, created: true };
  });
  if (!result.created) {
    if (!result.reconcile) return checkout(result.record);
    const recovered = await recoverGatewayOrder(instance, driverId, result.record);
    if (recovered.order) return checkout(recovered.order);
    // The old implementation stored this exact generic reason for both gateway
    // rejections and timeouts. Only retry that legacy shape after a successful
    // receipt lookup proved that Razorpay has no matching order.
    if (key && recovered.lookupSucceeded && result.record.failureReason === 'Gateway order creation requires reconciliation') {
      const markedFailed = await markGatewayOrderFailed(driverId, result.record, { code: 'LEGACY_RECEIPT_NOT_FOUND', description: 'No Razorpay order exists for the settlement receipt' }, 'Gateway order was not found after reconciliation');
      if (!markedFailed) svc.fail('Settlement changed during gateway reconciliation', 'ORDER_RECONCILIATION_REQUIRED', 503);
      return createDriverDuesOrder({ driverId, amount, earningId, idempotencyKey });
    }
    svc.fail('Order awaiting reconciliation', 'ORDER_RECONCILIATION_REQUIRED', 503);
  }
  const r = result.record;
  try {
    const order = await instance.orders.create({ amount: r.amountPaise, currency: 'INR', receipt: String(r._id), notes: { type: 'DRIVER_DUES_SETTLEMENT', driverId: String(driverId), settlementId: String(r._id) } });
    if (order.amount !== r.amountPaise || order.currency !== 'INR') throw new Error('Gateway order mismatch');
    return checkout(await persistGatewayOrder(driverId, r, order));
  } catch (error) {
    // A timeout or a post-create database error may mean Razorpay accepted the order.
    // Resolve the receipt before deciding whether another create call is safe.
    const recovered = await recoverGatewayOrder(instance, driverId, r);
    if (recovered.order) return checkout(recovered.order);
    const details = gatewayFailureDetails(error);
    logger.error('driver_dues.gateway_order_create_failed', { driverId: String(driverId), settlementId: String(r._id), amountPaise: r.amountPaise, ...details });
    if (isDefinitiveGatewayRejection(error)) {
      const markedFailed = await markGatewayOrderFailed(driverId, r, details);
      if (!markedFailed) svc.fail('Settlement changed during gateway rejection handling', 'ORDER_RECONCILIATION_REQUIRED', 503);
      svc.fail(`Razorpay rejected the order: ${details.description}`, 'GATEWAY_ORDER_REJECTED', 502);
    }
    await Settlement.updateOne({ _id: r._id, paymentStatus: 'PROCESSING' }, { $set: { reconciliationRequired: true, failureReason: `Gateway order creation requires reconciliation: ${details.description}`.slice(0, 1000) } });
    svc.fail('Order creation requires reconciliation; retry with the same key', 'ORDER_RECONCILIATION_REQUIRED', 503);
  }
}
function validateCapturedPayment(r, p, driverId) {
  if (String(r.driverId) !== String(driverId)) svc.fail('Order does not belong to driver', 'ORDER_NOT_FOUND', 404);
  if (p.order_id !== r.razorpayOrderId || typeof p.id !== 'string') svc.fail('Payment order mismatch', 'PAYMENT_ORDER_MISMATCH', 400);
  if (!['captured', 'refunded'].includes(p.status)) svc.fail('Payment is not captured', 'PAYMENT_NOT_CAPTURED', 400);
  if (p.amount !== r.amountPaise || !Number.isSafeInteger(p.amount)) svc.fail('Payment amount mismatch', 'PAYMENT_AMOUNT_MISMATCH', 400);
  if (p.currency !== 'INR') svc.fail('Payment currency mismatch', 'PAYMENT_CURRENCY_MISMATCH', 400);
}
async function settleCapturedPayment({ driverId, razorpayOrderId, payment }) {
  return svc.withDriverTransaction(driverId, async ctx => {
    const r = await Settlement.findOne({ driverId, razorpayOrderId }).session(ctx.session);
    if (!r) svc.fail('Settlement order not found', 'ORDER_NOT_FOUND', 404);
    validateCapturedPayment(r, payment, driverId);
    if (r.razorpayPaymentId && r.razorpayPaymentId !== payment.id) svc.fail('Order already has another payment', 'PAYMENT_CONFLICT');
    const state = await svc.prepare(driverId, ctx);
    if (['SUCCESS', 'REFUNDED'].includes(r.paymentStatus)) return r;
    r.razorpayPaymentId = payment.id;
    return svc.collectInTransaction({ driverId, amountPaise: r.amountPaise, earningId: r.targetEarningId, record: r, holdAllocation: svc.reviewRequired(state) }, state, ctx);
  });
}
async function verifyAndSettleDriverDues({ driverId, razorpayOrderId, razorpayPaymentId, razorpaySignature, earningId }) {
  if (![driverId, razorpayOrderId, razorpayPaymentId, razorpaySignature].every(v => typeof v === 'string' && v.length)) svc.fail('Missing payment parameters', 'MISSING_PAYMENT_PARAMS', 400);
  const instance = gateway();
  const r = await Settlement.findOne({ driverId, razorpayOrderId });
  if (!r) svc.fail('Settlement order not found', 'ORDER_NOT_FOUND', 404);
  if (earningId && String(r.targetEarningId) !== String(earningId)) svc.fail('Settlement target mismatch', 'TARGET_MISMATCH', 400);
  if (!verifySignature(razorpayOrderId + '|' + razorpayPaymentId, razorpaySignature, getRazorpayConfig().secret)) svc.fail('Invalid payment signature', 'INVALID_SIGNATURE', 400);
  const payment = await instance.payments.fetch(razorpayPaymentId);
  const settled = await settleCapturedPayment({ driverId, razorpayOrderId, payment });
  if (payment.amount_refunded > 0) await reconcilePaymentRefunds(settled, instance);
  const current = await Settlement.findById(settled._id);
  const summary = await svc.processAutomaticAdjustment(driverId);
  return { success: true, message: 'Driver dues payment recorded', settlementId: current._id, paymentId: current.razorpayPaymentId, orderId: current.razorpayOrderId, totalSettled: current.creditAllocations.reduce((n, a) => n + a.amountPaise, 0) / 100, unallocatedAmount: current.unallocatedPaise / 100, refundedAmount: current.refundedPaise / 100, remainingOutstanding: summary.outstandingCompanyDues, settledEarnings: current.creditAllocations.map(a => ({ earningId: a.earningId, settledAmount: a.amountPaise / 100 })), paymentStatus: current.paymentStatus };
}
async function refundDuesPayment(record, refund) {
  if (refund.status !== 'processed') return;
  if (refund.payment_id !== record.razorpayPaymentId || refund.currency !== 'INR' || !Number.isSafeInteger(refund.amount) || refund.amount <= 0) svc.fail('Invalid refund', 'REFUND_MISMATCH', 400);
  return svc.withDriverTransaction(record.driverId, async ctx => {
    const existing = await Settlement.findOne({ gatewayRefundId: refund.id }).session(ctx.session);
    if (existing) return existing;
    const original = await Settlement.findById(record._id).session(ctx.session);
    if (original.refundedPaise + refund.amount > original.amountPaise) svc.fail('Refund exceeds payment', 'REFUND_MISMATCH');
    const state = await svc.loadAndReconcile(original.driverId, ctx.session);
    const before = calculateDriverSettlementBalance(state.rows);
    const prior = await Settlement.find({ reversalOf: original._id, settlementType: 'REFUND' }).session(ctx.session).lean();
    let remaining = refund.amount;
    const excess = Math.min(remaining, original.unallocatedPaise);
    original.unallocatedPaise -= excess;
    remaining -= excess;
    const allocations = [];
    for (const a of original.creditAllocations) {
      const used = prior.reduce((sum, r) => sum + r.debitAllocations.filter(x => String(x.earningId) === String(a.earningId)).reduce((n, x) => n + x.amountPaise, 0), 0);
      const amount = Math.min(remaining, a.amountPaise - used);
      if (!amount) continue;
      const row = state.rows.find(r => String(r._id) === String(a.earningId));
      if (!row) svc.fail('Refund source missing', 'RECONCILIATION_REQUIRED');
      row.settlement.duesPaise += amount;
      svc.syncCash(row);
      await svc.saveRow(row, ctx.session);
      allocations.push({ earningId: a.earningId, rideId: a.rideId, amountPaise: amount });
      remaining -= amount;
      if (!remaining) break;
    }
    if (remaining) svc.fail('Refund cannot be reconciled', 'RECONCILIATION_REQUIRED');
    original.refundedPaise += refund.amount;
    original.notifiedAt = null;
    original.paymentStatus = original.refundedPaise === original.amountPaise ? 'REFUNDED' : 'SUCCESS';
    original.reconciliationRequired = original.unallocatedPaise > 0;
    await original.save({ session: ctx.session });
    const tx = await svc.recordSettlementTransaction({ driverId: original.driverId, settlementType: 'REFUND', amountPaise: refund.amount, reversalOf: original._id, gatewayRefundId: refund.id, idempotencyKey: 'refund:' + refund.id, debitAllocations: allocations, notes: 'Gateway processed refund' }, state.rows, ctx.session, before);
    await svc.adjustInTransaction(original.driverId, state, ctx.session, ctx.config);
    return tx;
  });
}
async function reconcilePaymentRefunds(record, instance = gateway()) {
  for (let skip = 0; ; skip += 100) {
    const page = await instance.payments.fetchMultipleRefund(record.razorpayPaymentId, { count: 100, skip });
    for (const refund of page.items || []) await refundDuesPayment(record, refund);
    if ((page.items || []).length < 100) break;
  }
}
async function handleDriverDuesWebhook(body) {
  const payment = body.payload?.payment?.entity, refund = body.payload?.refund?.entity, order = body.payload?.order?.entity;
  const orderId = payment?.order_id || order?.id;
  let r = orderId ? await Settlement.findOne({ razorpayOrderId: orderId }) : null;
  if (!r && refund?.payment_id) {
    r = await Settlement.findOne({ razorpayPaymentId: refund.payment_id });
    if (!r) {
      const p = await gateway().payments.fetch(refund.payment_id);
      r = await Settlement.findOne({ razorpayOrderId: p.order_id });
      if (r) r = await settleCapturedPayment({ driverId: r.driverId, razorpayOrderId: r.razorpayOrderId, payment: p });
    }
  }
  if (!r) {
    if (['DRIVER_DUES_SETTLEMENT', 'driver_cash_platform_fee_settlement'].includes(payment?.notes?.type || order?.notes?.type)) svc.fail('Order awaiting reconciliation', 'ORDER_RECONCILIATION_REQUIRED', 503);
    return false;
  }
  if (['payment.captured', 'order.paid'].includes(body.event)) {
    let captured = payment;
    if (!captured) captured = (await gateway().orders.fetchPayments(r.razorpayOrderId)).items.find(p => ['captured', 'refunded'].includes(p.status));
    if (!captured) svc.fail('Captured payment unavailable', 'PAYMENT_NOT_CAPTURED', 503);
    captured = await gateway().payments.fetch(captured.id);
    r = await settleCapturedPayment({ driverId: r.driverId, razorpayOrderId: r.razorpayOrderId, payment: captured });
    if (captured.amount_refunded > 0) await reconcilePaymentRefunds(r);
  } else if (body.event === 'payment.failed') {
    await svc.withDriverTransaction(r.driverId, async ({ session }) => {
      await Settlement.updateOne({ _id: r._id, paymentStatus: { $in: ['PENDING', 'PROCESSING'] } }, { $set: { paymentStatus: 'FAILED', failureReason: 'Gateway payment failed' } }, { session });
    });
  } else if (body.event === 'refund.processed') await refundDuesPayment(r, await gateway().refunds.fetch(refund.id));
  return true;
}
module.exports = { getRazorpayConfig, getRazorpayInstance, verifySignature, validateCapturedPayment, createDriverDuesOrder, verifyAndSettleDriverDues, settleCapturedPayment, refundDuesPayment, reconcilePaymentRefunds, handleDriverDuesWebhook };

