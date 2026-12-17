const jwt = require('jsonwebtoken');
const Driver = require('../Models/Driver/driver.model');
const Admin = require('../Models/User/admin.model');
const Settlement = require('../Models/Driver/driverSettlement.model');

function registerFinancialSocket(socket) {
  socket.on('driverSettlementConnect', async data => {
    try {
      const claims = jwt.verify(data?.token || socket.handshake.auth?.token, process.env.JWT_SECRET);
      const driver = await Driver.findById(claims.id).select('_id');
      if (!driver) throw new Error('Driver not found');
      if (socket.data.financialDriverId) await socket.leave(`financial:driver:${socket.data.financialDriverId}`);
      socket.data.financialDriverId = String(driver._id);
      await socket.join(`financial:driver:${driver._id}`);
      socket.emit('driverSettlementConnected', { driverId: String(driver._id) });
    } catch (_) { socket.emit('driverSettlementAuthFailed', { code: 'INVALID_OR_EXPIRED_TOKEN' }); }
  });
  socket.on('adminSettlementConnect', async data => {
    try {
      const claims = jwt.verify(data?.token || socket.handshake.auth?.token, process.env.JWT_SECRET);
      const admin = await Admin.findById(claims.id).select('role isActive');
      if (!admin || admin.isActive === false || admin.role !== 'ADMIN') throw new Error('Admin denied');
      await socket.join('financial:admin');
      socket.emit('adminSettlementConnected', { success: true });
    } catch (_) { socket.emit('driverSettlementAuthFailed', { code: 'ADMIN_ACCESS_DENIED' }); }
  });
}

async function deliverSettlementNotifications(io) {
  if (!io) return;
  const rows = await Settlement.find({ notifiedAt: null, paymentStatus: { $in: ['SUCCESS', 'FAILED', 'REFUNDED', 'REVERSED'] } }).sort({ createdAt: 1 }).limit(100);
  for (const r of rows) {
    const payload = { driverId: String(r.driverId), settlementId: String(r._id), settlementType: r.settlementType, adjustedAmount: r.amountPaise / 100, remainingDues: r.remainingDuesPaise / 100, availableForPayout: Math.max(0, r.remainingAvailableEarningsPaise - r.remainingDuesPaise) / 100, currency: 'INR', paymentStatus: r.paymentStatus, timestamp: r.updatedAt };
    const room = `financial:driver:${r.driverId}`;
    const event = r.paymentStatus === 'FAILED' ? 'driverSettlementPaymentFailed' : r.settlementType === 'AUTO_ADJUSTMENT' ? 'driverAutoSettlementCompleted' : 'driverSettlementPaymentSuccess';
    io.to(room).emit(event, payload);
    io.to(room).emit('companyDuesUpdated', payload);
    io.to(room).emit('driverPayoutBalanceUpdated', payload);
    io.to('financial:admin').emit(event, payload);
    if (r.paymentStatus === 'SUCCESS' && ['RAZORPAY_PAYMENT', 'MANUAL_COLLECTION'].includes(r.settlementType)) {
      io.to(room).emit('cashDuesSettled', { ...payload, totalSettled: (r.amountPaise - r.unallocatedPaise) / 100, remainingOutstanding: payload.remainingDues });
      io.to('financial:admin').emit('driverCashDuesSettled', payload);
    }
    const driver = await Driver.findById(r.driverId).select('fcmToken').lean();
    if (driver?.fcmToken) await require('../firebase.notify').sendPushNotification({ token: driver.fcmToken, title: 'Company dues updated', body: 'Your settlement balance has been updated.', data: { ...payload, event } });
    await Settlement.updateOne({ _id: r._id, updatedAt: r.updatedAt }, { $set: { notifiedAt: new Date() } });
  }
}
module.exports = { registerFinancialSocket, deliverSettlementNotifications };
