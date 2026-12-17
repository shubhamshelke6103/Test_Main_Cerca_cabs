const mongoose = require('mongoose');
const Settlement = require('../../Models/Driver/driverSettlement.model');
const Earning = require('../../Models/Admin/adminEarnings.model');
const Driver = require('../../Models/Driver/driver.model');
const service = require('../../utils/driverAutoSettlement.service');
const AppError = require('../../utils/errors/AppError');
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const id = value => {
  if (!mongoose.isValidObjectId(value)) throw new AppError('Invalid ID', 400, { code: 'INVALID_ID' });
  return new mongoose.Types.ObjectId(value);
};

function csvCell(value) {
  const str = value == null ? '' : String(value);
  const safe = /^[=+\-@]/.test(str) ? `'${str}` : str;
  return `"${safe.replace(/"/g, '""')}"`;
}

function sendCsv(res, filename, headers, rows) {
  const lines = [headers.map(csvCell).join(','), ...rows.map(row => row.map(csvCell).join(','))];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.status(200).send(lines.join('\n'));
}

function filters(req) {
  const query = {};
  const driverId = req.params.driverId || req.query.driverId;
  if (driverId) query.driverId = id(driverId);
  for (const field of ['settlementType', 'paymentStatus']) {
    if (req.query[field]) {
      if (!Settlement.schema.path(field).enumValues.includes(req.query[field])) throw new AppError('Invalid ' + field, 400, { code: 'INVALID_FILTER' });
      query[field] = req.query[field];
    }
  }
  for (const [input, op] of [['startDate', '$gte'], ['endDate', '$lte']]) {
    if (req.query[input]) {
      const date = new Date(req.query[input]);
      if (isNaN(date.getTime())) throw new AppError('Invalid date', 400, { code: 'INVALID_DATE' });
      query.createdAt = { ...query.createdAt, [op]: date };
    }
  }
  if (query.createdAt?.$gte > query.createdAt?.$lte) throw new AppError('Invalid date range', 400, { code: 'INVALID_DATE' });
  return query;
}
function pagination(req) {
  const page = Number(req.query.page ?? 1), limit = Number(req.query.limit ?? 20);
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new AppError('Use page >= 1 and limit 1..100', 400, { code: 'INVALID_PAGINATION' });
  return { page, limit, skip: (page - 1) * limit };
}
const history = wrap(async (req, res) => {
  const filter = filters(req), { page, limit, skip } = pagination(req);
  const isExport = req.query.format === 'csv';
  const query = Settlement.find(filter)
    .populate('driverId', 'name phone email')
    .sort({ createdAt: -1, _id: -1 });
  if (!isExport) query.skip(skip).limit(limit);
  else query.limit(5000);
  const [items, total] = await Promise.all([query.lean(), Settlement.countDocuments(filter)]);
  if (isExport) {
    return sendCsv(
      res,
      'driver-settlements.csv',
      ['SettlementId', 'SettlementNumber', 'DriverId', 'DriverName', 'Type', 'Status', 'Method', 'AmountINR', 'UnallocatedINR', 'RefundedINR', 'PreviousDuesINR', 'RemainingDuesINR', 'RazorpayOrderId', 'RazorpayPaymentId', 'SettledAt', 'CreatedAt'],
      items.map(s => [
        s._id,
        s.settlementNumber,
        s.driverId?._id || s.driverId,
        s.driverId?.name || '',
        s.settlementType,
        s.paymentStatus,
        s.paymentMethod || '',
        (s.amountPaise || 0) / 100,
        (s.unallocatedPaise || 0) / 100,
        (s.refundedPaise || 0) / 100,
        (s.previousDuesPaise || 0) / 100,
        (s.remainingDuesPaise || 0) / 100,
        s.razorpayOrderId || '',
        s.razorpayPaymentId || '',
        s.settledAt ? new Date(s.settledAt).toISOString() : '',
        s.createdAt ? new Date(s.createdAt).toISOString() : '',
      ])
    );
  }
  res.json({ success: true, data: { items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } } });
});
const detail = wrap(async (req, res) => {
  const filter = { _id: id(req.params.settlementId) };
  if (req.params.driverId) filter.driverId = id(req.params.driverId);
  const item = await Settlement.findOne(filter).lean();
  if (!item) throw new AppError('Settlement not found', 404, { code: 'SETTLEMENT_NOT_FOUND' });
  res.json({ success: true, data: { ...item, amount: item.amountPaise / 100, receiptAvailable: ['SUCCESS', 'REFUNDED', 'REVERSED'].includes(item.paymentStatus) } });
});
const receipt = wrap(async (req, res) => {
  const filter = { _id: id(req.params.settlementId) };
  if (req.params.driverId) filter.driverId = id(req.params.driverId);
  const [item, driver] = await Promise.all([
    Settlement.findOne(filter).lean(),
    req.params.driverId ? Driver.findById(id(req.params.driverId)).select('name phone email').lean() : null,
  ]);
  if (!item) throw new AppError('Settlement not found', 404, { code: 'SETTLEMENT_NOT_FOUND' });
  const receiptAvailable = ['SUCCESS', 'REFUNDED', 'REVERSED'].includes(item.paymentStatus);
  res.json({
    success: true,
    data: {
      ...item,
      amount: item.amountPaise / 100,
      receiptAvailable,
      receipt: receiptAvailable ? {
        receiptNumber: item.settlementNumber,
        settlementId: item._id,
        driver: driver ? { id: driver._id, name: driver.name, phone: driver.phone, email: driver.email } : { id: item.driverId },
        settlementType: item.settlementType,
        paymentMethod: item.paymentMethod || null,
        paymentStatus: item.paymentStatus,
        currency: item.currency || 'INR',
        amountPaid: item.amountPaise / 100,
        allocatedToDues: Math.max(0, item.amountPaise - (item.unallocatedPaise || 0)) / 100,
        unallocatedAmount: (item.unallocatedPaise || 0) / 100,
        refundedAmount: (item.refundedPaise || 0) / 100,
        previousDues: (item.previousDuesPaise || 0) / 100,
        remainingDues: (item.remainingDuesPaise || 0) / 100,
        razorpayOrderId: item.razorpayOrderId || null,
        razorpayPaymentId: item.razorpayPaymentId || null,
        issuedAt: item.settledAt || item.updatedAt || item.createdAt,
        creditAllocations: item.creditAllocations || [],
        debitAllocations: item.debitAllocations || [],
      } : null,
    },
  });
});
const summary = wrap(async (req, res) => {
  const { rows, ...balance } = await service.processAutomaticAdjustment(req.params.driverId);
  const totals = await Settlement.aggregate([{ $match: { driverId: id(req.params.driverId) } }, { $group: { _id: { type: '$settlementType', status: '$paymentStatus' }, amountPaise: { $sum: '$amountPaise' }, unallocatedPaise: { $sum: '$unallocatedPaise' }, refundedPaise: { $sum: '$refundedPaise' }, count: { $sum: 1 } } }]);
  const totalCashCollected = Math.round(rows.filter(e => e.paymentMethodSnapshot === 'CASH' && e.paymentStatus === 'completed').reduce((n, e) => n + (e.grossFare || 0), 0) * 100) / 100;
  const totalPlatformFees = Math.round(rows.reduce((n, e) => n + (e.platformFee || 0), 0) * 100) / 100;
  const totalOnlineEarnings = rows.reduce((n, e) => n + (e.settlement?.creditedPaise || 0), 0) / 100;
  const totalAutoAdjusted = rows.reduce((n, e) => n + (e.settlement?.adjustedPaise || 0), 0) / 100;
  const totalManualPayments = totals
    .filter(t => ['RAZORPAY_PAYMENT', 'MANUAL_COLLECTION'].includes(t._id.type) && ['SUCCESS', 'REFUNDED'].includes(t._id.status))
    .reduce((n, t) => n + Math.max(0, (t.amountPaise || 0) - (t.refundedPaise || 0)), 0) / 100;
  res.json({ success: true, data: { ...balance,
    totalCashCollected,
    totalPlatformFees,
    totalOnlineEarnings,
    totalAutoAdjusted,
    totalManualPayments,
    lifetime: { totalCashCollected, totalPlatformFees, totalOnlineEarnings, totalAutoAdjusted, totalManualPayments, transactions: totals },
    rides: rows.map(e => ({ earningId: e._id, rideId: e.rideId?._id, platformFee: e.platformFee, outstandingCompanyDues: e.settlement.duesPaise / 100, reviewReason: e.settlement.reviewReason })),
  } });
});
const manual = wrap(async (req, res) => {
  const { driverId, amount, earningId, notes } = req.body || {};
  id(driverId);
  if (earningId) id(earningId);
  const data = await service.collectManual({ driverId, amount, earningId, notes, processedBy: req.adminId, idempotencyKey: req.headers['idempotency-key'] });
  res.json({ success: true, data });
});
const adminSummary = wrap(async (req, res) => {
  const filter = filters(req);
  const transactions = await Settlement.aggregate([{ $match: filter }, { $group: { _id: { type: '$settlementType', status: '$paymentStatus' }, amountPaise: { $sum: '$amountPaise' }, unallocatedPaise: { $sum: '$unallocatedPaise' }, refundedPaise: { $sum: '$refundedPaise' }, count: { $sum: 1 } } }]);
  const sumBy = (type, status) => transactions
    .filter(t => (!type || t._id.type === type) && (!status || t._id.status === status))
    .reduce((n, t) => n + (t.amountPaise || 0), 0) / 100;
  res.json({
    success: true,
    data: {
      currency: 'INR',
      transactions,
      totals: {
        totalAutoAdjusted: sumBy('AUTO_ADJUSTMENT', 'SUCCESS'),
        totalRazorpayCollected: sumBy('RAZORPAY_PAYMENT', 'SUCCESS'),
        totalManualCollected: sumBy('MANUAL_COLLECTION', 'SUCCESS'),
        totalRefunded: sumBy('REFUND', 'SUCCESS'),
        totalReversed: sumBy('REVERSAL', 'SUCCESS'),
        totalPending: sumBy(null, 'PENDING') + sumBy(null, 'PROCESSING'),
        totalFailed: sumBy(null, 'FAILED'),
        totalUnallocated: transactions.reduce((n, t) => n + (t.unallocatedPaise || 0), 0) / 100,
      },
      amountsUnit: 'paise',
      scope: 'Transactions in requested date range; use outstanding for current balances',
    },
  });
});
const outstanding = wrap(async (req, res) => {
  const { page, limit, skip } = pagination(req);
  const filter = filters(req);
  const isExport = req.query.format === 'csv';
  const match = filter.driverId ? { driverId: filter.driverId } : {};
  const facet = isExport ? [{ $limit: 5000 }] : [{ $skip: skip }, { $limit: limit }];
  const grouped = await Earning.aggregate([{ $match: match }, { $group: { _id: '$driverId' } }, { $sort: { _id: 1 } }, { $facet: { items: facet, count: [{ $count: 'total' }] } }]);
  const driverIds = grouped[0].items.map(d => d._id);
  const drivers = driverIds.length ? await Driver.find({ _id: { $in: driverIds } }).select('name phone email').lean() : [];
  const driverMap = new Map(drivers.map(d => [String(d._id), d]));
  const items = [];
  for (const driver of grouped[0].items) {
    const { rows, ...balance } = await service.processAutomaticAdjustment(driver._id);
    const profile = driverMap.get(String(driver._id));
    items.push({
      driverId: driver._id,
      driver: profile ? { id: profile._id, name: profile.name, phone: profile.phone, email: profile.email } : null,
      ...balance,
      rides: rows.filter(e => e.settlement.duesPaise > 0).map(e => ({ earningId: e._id, rideId: e.rideId?._id, rideDate: e.rideDate, platformFee: e.platformFee, amountDue: e.settlement.duesPaise / 100 })),
    });
  }
  if (isExport) {
    return sendCsv(
      res,
      'driver-outstanding-dues.csv',
      ['DriverId', 'DriverName', 'DriverPhone', 'OutstandingDuesINR', 'AvailableOnlineEarningsINR', 'AvailableForPayoutINR', 'ReservedPayoutINR', 'ReconciliationRequired', 'OutstandingRidesCount'],
      items.map(item => [
        item.driverId,
        item.driver?.name || '',
        item.driver?.phone || '',
        item.outstandingCompanyDues,
        item.availableOnlineEarnings,
        item.availableForPayout,
        item.reservedPayoutAmount,
        item.reconciliationRequired,
        item.rides.length,
      ])
    );
  }
  res.json({ success: true, data: { items, pagination: { page, limit, total: grouped[0].count[0]?.total || 0 }, scope: 'Current balances; date filters apply only to transaction history' } });
});
module.exports = { history, detail, receipt, summary, manual, adminSummary, outstanding, filters, pagination };
