const Settlement = require('../Models/Driver/driverSettlement.model');
const AppError = require('./errors/AppError');
// Shared guard: driver remittances cannot be spent as customer ride/wallet money.
async function assertCustomerPayment(payment) {
  if (!payment || typeof payment.id !== 'string') throw new AppError('Payment not found', 400, { code: 'INVALID_PAYMENT' });
  const query = [{ razorpayPaymentId: payment.id }];
  if (payment.order_id) query.push({ razorpayOrderId: payment.order_id });
  if (['DRIVER_DUES_SETTLEMENT', 'driver_cash_platform_fee_settlement'].includes(payment.notes?.type) || await Settlement.exists({ $or: query })) {
    throw new AppError('Driver dues payments cannot fund customer payments', 400, { code: 'PAYMENT_PURPOSE_MISMATCH' });
  }
}
async function verifyCustomerPayment(paymentId, expectedAmount) {
  const instance = require('./driverCashSettlement.service').getRazorpayInstance();
  if (!instance) throw new AppError('Gateway unavailable', 503, { code: 'GATEWAY_UNAVAILABLE' });
  const payment = await instance.payments.fetch(paymentId);
  await assertCustomerPayment(payment);
  if (payment.status !== 'captured' || payment.currency !== 'INR' || payment.amount !== require('./driverSettlementMath').paymentPaise(expectedAmount)) throw new AppError('Captured payment does not match amount and currency', 400, { code: 'PAYMENT_AMOUNT_MISMATCH' });
  return payment;
}
async function creditCapturedWalletTopup(userId, payment, description) {
  const mongoose = require('mongoose');
  const User = require('../Models/User/user.model');
  const Transaction = require('../Models/User/walletTransaction.model');
  await assertCustomerPayment(payment);
  if (payment.status !== 'captured' || payment.currency !== 'INR' || !Number.isSafeInteger(payment.amount) || payment.amount <= 0 || (payment.notes?.userId && String(payment.notes.userId) !== String(userId))) throw new AppError('Invalid wallet payment', 400);
  await require('./driverAutoSettlement.service').assertTransactionSupport();
  return mongoose.connection.transaction(async session => {
    const user = await User.findByIdAndUpdate(userId, { $inc: { walletBalance: payment.amount / 100 } }, { new: true, session });
    if (!user) throw new AppError('Wallet user not found', 404);
    const duplicate = await Transaction.findOne({ paymentGatewayTransactionId: payment.id, transactionType: 'TOP_UP', status: 'COMPLETED' }).session(session);
    if (duplicate) {
      await User.updateOne({ _id: user._id }, { $inc: { walletBalance: -payment.amount / 100 } }, { session });
      if (String(duplicate.user) !== String(userId)) throw new AppError('Payment already used by another wallet', 409);
      return { transaction: duplicate, newBalance: user.walletBalance - payment.amount / 100, previousBalance: duplicate.balanceBefore };
    }
    const [transaction] = await Transaction.create([{ user: userId, transactionType: 'TOP_UP', amount: payment.amount / 100, balanceBefore: user.walletBalance - payment.amount / 100, balanceAfter: user.walletBalance, paymentGatewayTransactionId: payment.id, paymentMethod: 'RAZORPAY', status: 'COMPLETED', description: description || 'Wallet top-up' }], { session });
    return { transaction, newBalance: user.walletBalance, previousBalance: transaction.balanceBefore };
  });
}
module.exports = { assertCustomerPayment, verifyCustomerPayment, creditCapturedWalletTopup };
