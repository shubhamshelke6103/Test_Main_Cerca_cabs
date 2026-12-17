const Earning = require('../../Models/Admin/adminEarnings.model');
const Driver = require('../../Models/Driver/driver.model');
const Settlement = require('../../Models/Driver/driverSettlement.model');
const Settings = require('../../Models/Admin/settings.modal');
const svc = require('../../utils/driverAutoSettlement.service');
const dues = require('../../utils/driverCashSettlement.service');
const logger = require('../../utils/logger');
let running = false;
let driverCursor = null;
let orderCursor = null;

async function reconcileOrders() {
  const gateway = dues.getRazorpayInstance();
  if (!gateway) return;
  const query = { settlementType: 'RAZORPAY_PAYMENT', paymentStatus: { $ne: 'CANCELLED' }, ...(orderCursor ? { _id: { $gt: orderCursor } } : {}) };
  const orders = await Settlement.find(query).sort({ _id: 1 }).limit(50);
  for (let record of orders) {
    orderCursor = record._id;
    try {
      if (!record.razorpayOrderId) {
        const found = await gateway.orders.all({ receipt: String(record._id), count: 100 });
        const matches = found.items.filter(o => o.receipt === String(record._id) && o.amount === record.amountPaise && o.currency === 'INR');
        if (matches.length !== 1) continue;
        await svc.withDriverTransaction(record.driverId, async ({ session }) => {
          await Settlement.updateOne({ _id: record._id, razorpayOrderId: { $exists: false } }, { $set: { razorpayOrderId: matches[0].id, paymentStatus: 'PENDING', reconciliationRequired: false } }, { session });
        });
        record.razorpayOrderId = matches[0].id;
      }
      const payments = await gateway.orders.fetchPayments(record.razorpayOrderId);
      const captured = payments.items.find(p => ['captured', 'refunded'].includes(p.status));
      if (!captured) continue;
      record = await dues.settleCapturedPayment({ driverId: record.driverId, razorpayOrderId: record.razorpayOrderId, payment: captured });
      if (captured.amount_refunded > 0) await dues.reconcilePaymentRefunds(record, gateway);
    } catch (error) { logger.warn('Driver settlement gateway reconciliation failed', { settlementId: String(record._id), code: error.code || 'RECONCILIATION_FAILED' }); }
  }
  if (orders.length < 50) orderCursor = null;
}

async function runSettlementWorker() {
  if (running) return;
  running = true;
  try {
    await svc.assertTransactionSupport();
    const settings = await Settings.findOne().lean();
    const config = { ...svc.defaults, ...settings?.driverSettlementConfigurations };
    const drivers = await Earning.aggregate([{ $match: driverCursor ? { driverId: { $gt: driverCursor } } : {} }, { $group: { _id: '$driverId' } }, { $sort: { _id: 1 } }, { $limit: 50 }]);
    const io = require('../../utils/socket').getSocketIO();
    for (const driver of drivers) {
      driverCursor = driver._id;
      try {
        const summary = await svc.processAutomaticAdjustment(driver._id);
        const oldest = summary.rows.filter(r => r.settlement.duesPaise > 0).reduce((date, r) => Math.min(date, new Date(r.rideDate).getTime()), Infinity);
        if (config.enabled && io && summary.outstandingCompanyDues >= config.reminderThreshold && Date.now() - oldest >= config.gracePeriodDays * 86400000) {
          const cutoff = new Date(Date.now() - config.reminderIntervalHours * 3600000);
          const claimed = await Driver.findOneAndUpdate({ _id: driver._id, $or: [{ settlementReminderAt: null }, { settlementReminderAt: { $lt: cutoff } }] }, { $set: { settlementReminderAt: new Date() } });
          if (claimed) {
            const payload = { driverId: String(driver._id), remainingDues: summary.outstandingCompanyDues, currency: 'INR' };
            io.to(`financial:driver:${driver._id}`).emit('driverSettlementReminder', payload);
            if (claimed.fcmToken) await require('../../firebase.notify').sendPushNotification({ token: claimed.fcmToken, title: 'Company dues reminder', body: 'You have outstanding company dues. Open earnings to review your balance.', data: payload });
          }
        }
      } catch (error) { logger.warn('Driver settlement reconciliation failed', { driverId: String(driver._id), code: error.code || 'RECONCILIATION_FAILED' }); }
    }
    if (drivers.length < 50) driverCursor = null;
    await reconcileOrders();
    await require('../../utils/driverSettlementNotifications').deliverSettlementNotifications(io);
  } finally { running = false; }
}
function startWorker() {
  if (process.env.DRIVER_SETTLEMENT_WORKER_ENABLED === 'false') return;
  const run = () => runSettlementWorker().catch(error => logger.error('Driver settlement worker unavailable', { code: error.code || 'SETTLEMENT_UNAVAILABLE' }));
  const timer = setInterval(run, 60000);
  timer.unref();
  return timer;
}
module.exports = { startWorker, runSettlementWorker, reconcileOrders };
