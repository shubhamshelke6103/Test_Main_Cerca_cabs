const crypto = require('crypto');
const mongoose = require('mongoose');
const dues = require('./driverCashSettlement.service');
const Webhook = require('../Models/Admin/razorpayWebhook.model');
const AppError = require('./errors/AppError');

async function handleWebhook(req, res, next) {
  try {
    if (!process.env.RAZORPAY_WEBHOOK_SECRET) throw new AppError('Webhook not configured', 503, { code: 'WEBHOOK_UNAVAILABLE' });
    if (!Buffer.isBuffer(req.rawBody) || !dues.verifySignature(req.rawBody, req.headers['x-razorpay-signature'], process.env.RAZORPAY_WEBHOOK_SECRET)) throw new AppError('Invalid webhook signature', 400, { code: 'INVALID_SIGNATURE' });
    const body = req.body;
    const eventId = crypto.createHash('sha256').update(req.rawBody).digest('hex');
    const previous = await Webhook.findOne({ eventId }).lean();
    if (previous?.status === 'SUCCESS') return res.json({ success: true, duplicate: true });
    await Webhook.updateOne({ eventId }, { $set: { event: body.event, entityId: body.payload?.payment?.entity?.id || body.payload?.refund?.entity?.id, status: 'PROCESSING' }, $inc: { attempts: 1 } }, { upsert: true });
    try {
      if (!(await dues.handleDriverDuesWebhook(body))) await handleCustomerEvent(body);
      await Webhook.updateOne({ eventId }, { $set: { status: 'SUCCESS' }, $unset: { errorCode: '' } });
      return res.json({ success: true, message: 'Webhook processed successfully' });
    } catch (error) {
      await Webhook.updateOne({ eventId }, { $set: { status: 'FAILED', errorCode: error.code || 'PROCESSING_FAILED' } });
      throw error;
    }
  } catch (error) { next(error); }
}

async function handleCustomerEvent(body) {
  const payment = body.payload?.payment?.entity;
  const refund = body.payload?.refund?.entity;
  const Ride = require('../Models/Driver/ride.model');
  if (body.event === 'refund.processed' && refund) {
    if (!refund.payment_id) {
      throw new AppError('Refund payment reference is missing', 400, {
        code: 'REFUND_PAYMENT_REFERENCE_MISSING'
      });
    }
    const ride = await Ride.findOne({ razorpayPaymentId: refund.payment_id });
    if (!ride) return;
    const gateway = dues.getRazorpayInstance();
    if (!gateway) throw new AppError('Gateway unavailable', 503);
    const captured = await gateway.payments.fetch(refund.payment_id);
    const refundedAmount = Number(captured.amount_refunded);
    if (
      (captured.status !== 'captured' && captured.status !== 'refunded') ||
      !Number.isFinite(refundedAmount) ||
      refundedAmount <= 0 ||
      refundedAmount > Number(captured.amount)
    ) {
      throw new AppError('Refund verification failed', 400, { code: 'REFUND_VERIFICATION_FAILED' });
    }
    const refundAmount = refundedAmount / 100;
    const rideTotal = Number(
      ride.fare !== null && ride.fare !== undefined
        ? ride.fare
        : ride.fareBreakdown?.finalFare || 0
    );
    const isFullRideRefund = rideTotal > 0 && refundAmount >= rideTotal;
    await Ride.updateOne(
      { _id: ride._id },
      {
        $set: {
          refundAmount,
          paymentStatus: isFullRideRefund ? 'refunded' : 'partial',
          razorpayRefundId: refund.id,
          razorpayRefundStatus: refund.status
        }
      }
    );
    const Earning = require('../Models/Admin/adminEarnings.model');
    // Existing cancellation services already calculate retained earnings. General
    // partial refunds need a reviewed driver-share decision, so withhold credit.
    const earning = await Earning.findOne({ rideId: ride._id });
    if (earning && earning.settlementType === 'completed') {
      const full = captured.amount_refunded === captured.amount;
      await Earning.updateOne({ _id: earning._id }, { $set: { riderFundsStatus: full ? 'refunded' : 'partially_refunded', paymentStatus: full ? 'refunded' : 'completed', driverPayoutEligible: false, 'settlement.reviewReason': full ? null : 'PARTIAL_REFUND_REQUIRES_REVIEW' } });
      await require('./driverAutoSettlement.service').processAutomaticAdjustment(earning.driverId);
    }
    return;
  }
  if (!payment || body.event === 'payment.authorized') return;
  if (body.event === 'payment.failed') {
    if (payment.notes?.rideId) await Ride.updateOne({ _id: payment.notes.rideId, paymentStatus: { $nin: ['completed', 'refunded'] } }, { $set: { paymentStatus: 'failed' } });
    return;
  }
  if (!['payment.captured', 'order.paid'].includes(body.event)) return;
  const gateway = dues.getRazorpayInstance();
  if (!gateway) throw new AppError('Gateway unavailable', 503);
  const captured = await gateway.payments.fetch(payment.id);
  if (captured.status !== 'captured' || captured.currency !== 'INR') return;
  if (captured.notes?.type === 'wallet_topup' && captured.notes.userId) {
    await require('./customerPaymentPurpose').creditCapturedWalletTopup(captured.notes.userId, captured);
  } else if (captured.notes?.rideId) {
    const ride = await Ride.findById(captured.notes.rideId);
    if (!ride || ride.paymentStatus === 'refunded') return;
    const payable = require('./paymentOrchestrator/resolveRidePayableAmount').resolveRidePayableAmount(ride);
    if (!payable.ok || captured.amount !== Math.round(payable.amount * 100) || (captured.notes.userId && String(ride.rider) !== captured.notes.userId)) throw new AppError('Ride payment mismatch', 400, { code: 'PAYMENT_AMOUNT_MISMATCH' });
    if (ride.razorpayPaymentId && ride.razorpayPaymentId !== captured.id) throw new AppError('Ride already has another payment', 409, { code: 'PAYMENT_CONFLICT' });
    await Ride.updateOne({ _id: ride._id, paymentStatus: { $ne: 'refunded' } }, { $set: { paymentStatus: 'completed', razorpayPaymentId: captured.id, transactionId: captured.id } });
    await require('./adminEarningsSettlement').syncAdminEarningsAfterRidePaid(ride._id);
  }
}
module.exports = { handleWebhook, handleCustomerEvent };
