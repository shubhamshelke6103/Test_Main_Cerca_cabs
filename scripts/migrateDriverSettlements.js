// No .env loading or default URI: an operator must explicitly select a database.
const fs = require('fs');
const mongoose = require('mongoose');
const Earning = require('../Models/Admin/adminEarnings.model');
const Payout = require('../Models/Driver/payout.model');
const Settlement = require('../Models/Driver/driverSettlement.model');
require('../Models/Driver/ride.model');
const service = require('../utils/driverAutoSettlement.service');
const { paise } = require('../utils/driverSettlementMath');

function assessLegacyPayout(payout, rows) {
  const selected = (payout.relatedEarnings || []).map(id => rows.find(r => String(r._id) === String(id)));
  if (!selected.length || selected.some(r => !r)) return { reason: 'MISSING_EARNING_REFERENCE' };
  if (new Set(selected.map(r => String(r._id))).size !== selected.length) return { reason: 'DUPLICATE_EARNING_REFERENCE' };
  const allocations = selected.map(row => ({ earningId: row._id, rideId: row.rideId?._id || row.rideId, amountPaise: service.sourceAmounts(row).credit }));
  if (allocations.some(a => !a.amountPaise) || allocations.reduce((n, a) => n + a.amountPaise, 0) !== paise(payout.amount)) return { reason: 'AMBIGUOUS_PARTIAL_OR_NETTED_PAYOUT' };
  return { allocations };
}
async function migrateDriver(driverId, apply = false) {
  const readReport = async (rows, payouts) => {
    const seen = new Set();
    return payouts.filter(p => p.allocationVersion !== 1).map(p => {
      const assessment = assessLegacyPayout(p, rows);
      if (assessment.allocations?.some(a => seen.has(String(a.earningId)))) return { payoutId: p._id, reason: 'OVERLAPPING_HISTORICAL_PAYOUTS' };
      assessment.allocations?.forEach(a => seen.add(String(a.earningId)));
      return { payoutId: p._id, ...assessment };
    });
  };
  if (!apply) {
    const rows = await Earning.find({ driverId }).populate('rideId', 'paymentMethod paymentStatus status tips fare').lean();
    const payouts = await Payout.find({ driver: driverId, status: { $in: ['PENDING', 'PROCESSING', 'COMPLETED'] } }).lean();
    return { driverId, earnings: rows.length, initialized: rows.filter(r => r.settlement?.version === 1).length, payouts: await readReport(rows, payouts), missingRides: rows.filter(r => !r.rideId).map(r => r._id) };
  }
  return service.withDriverTransaction(driverId, async context => {
    const state = await service.loadAndReconcile(driverId, context.session);
    const payouts = await Payout.find({ driver: driverId, status: { $in: ['PENDING', 'PROCESSING', 'COMPLETED'] } }).session(context.session);
    const report = await readReport(state.rows, payouts);
    // If any historical allocation is ambiguous, hold the entire driver for review.
    if (report.some(p => p.reason)) return { driverId, applied: false, payouts: report };
    for (const item of report) {
      const payout = payouts.find(p => String(p._id) === String(item.payoutId));
      payout.allocations = item.allocations;
      payout.allocationVersion = 1;
      for (const a of item.allocations) {
        const row = state.rows.find(r => String(r._id) === String(a.earningId));
        if (row.settlement.adjustedPaise || row.settlement.reservedPaise || row.settlement.paidPaise) throw new Error('Historical allocation overlaps a recognized balance');
        row.settlement.availablePaise = 0;
        row.settlement[payout.status === 'COMPLETED' ? 'paidPaise' : 'reservedPaise'] = a.amountPaise;
        if (row.settlement.reviewReason === 'LEGACY_PAYOUT_ALLOCATION_REQUIRED') delete row.settlement.reviewReason;
        await service.saveRow(row, context.session);
      }
      await payout.save({ session: context.session });
    }
    return { driverId, applied: true, payouts: report };
  });
}
async function main() {
  const uri = process.env.SETTLEMENT_MIGRATION_URI;
  if (!uri) throw new Error('SETTLEMENT_MIGRATION_URI is required; no default database is used');
  const apply = process.argv.includes('--apply');
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  await service.assertTransactionSupport();
  if (apply) {
    await Settlement.createIndexes();
    await Payout.createIndexes();
    await require('../Models/Admin/razorpayWebhook.model').createIndexes();
  }
  const report = { dryRun: !apply, createdAt: new Date(), drivers: [] };
  for (const driverId of await Earning.distinct('driverId')) {
    try { report.drivers.push(await migrateDriver(driverId, apply)); }
    catch (error) { report.drivers.push({ driverId, error: error.code || 'MANUAL_REVIEW_REQUIRED' }); }
  }
  const filename = process.argv.find(a => a.startsWith('--report='))?.slice(9) || 'settlement-migration-report.json';
  fs.writeFileSync(filename, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ dryRun: !apply, driverCount: report.drivers.length, report: filename }));
  await mongoose.disconnect();
}
if (require.main === module) main().catch(async () => { console.error('Settlement migration failed; verify explicit database configuration and transaction support.'); await mongoose.disconnect(); process.exitCode = 1; });
module.exports = { assessLegacyPayout, migrateDriver };
