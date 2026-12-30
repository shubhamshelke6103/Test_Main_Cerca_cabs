const mongoose = require('mongoose');
const { randomUUID, createHash } = require('crypto');
const Driver = require('../Models/Driver/driver.model');
const Earning = require('../Models/Admin/adminEarnings.model');
const Payout = require('../Models/Driver/payout.model');
const Settlement = require('../Models/Driver/driverSettlement.model');
const Settings = require('../Models/Admin/settings.modal');
const AppError = require('./errors/AppError');
const { paise, paymentPaise, allocateSettlementFIFO, calculateDriverSettlementBalance } = require('./driverSettlementMath');
const logger = require('./logger');
const { normalizeEarningFinancials, applyEarningFinancialPatch } = require('./driverEarningsFinancials');

const fail = (message, code, status = 409) => { throw new AppError(message, status, { code }); };
const defaults = { enabled: true, autoAdjustmentEnabled: true, onlinePaymentEnabled: true, partialPaymentAllowed: true, minimumPaymentAmount: 1, reminderThreshold: 500, outstandingLimit: 1000, gracePeriodDays: 3, reminderIntervalHours: 24, restrictNewRidesOnOverdue: false };

async function assertTransactionSupport() {
  if (mongoose.connection.readyState !== 1) fail('Settlement database unavailable', 'SETTLEMENT_UNAVAILABLE', 503);
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  if ((!hello.setName && hello.msg !== 'isdbgrid') || !hello.logicalSessionTimeoutMinutes) {
    fail('Driver settlement requires a MongoDB replica set or sharded cluster', 'TRANSACTIONS_REQUIRED', 503);
  }
}

// The driver document is the common write lock for every financial operation.
// withTransaction retries write conflicts; no network side effects run in its callback.
async function withDriverTransaction(driverId, fn) {
  if (!mongoose.isValidObjectId(driverId)) fail('Invalid driver ID', 'INVALID_DRIVER_ID', 400);
  await assertTransactionSupport();
  return mongoose.connection.transaction(async session => {
    const driver = await Driver.findOneAndUpdate({ _id: driverId }, { $inc: { settlementRevision: 1 } }, { new: true, session });
    if (!driver) fail('Driver not found', 'DRIVER_NOT_FOUND', 404);
    const settings = await Settings.findOne().session(session).lean();
    const config = { ...defaults, ...settings?.driverSettlementConfigurations };
    return fn({ session, driver, settings, config });
  }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' });
}

function sourceAmounts(e, normalized = normalizeEarningFinancials(e)) {
  const ride = e.rideId;
  const method = String(e.paymentMethodSnapshot || ride?.paymentMethod || '').toUpperCase();
  const cancellation = e.settlementType && e.settlementType !== 'completed';
  const terminal = ride && (ride.status === 'completed' || (cancellation && ride.status === 'cancelled'));
  const captured = e.paymentStatus === 'completed' && e.riderFundsStatus === 'captured';
  const paid = cancellation ? captured : captured && ride?.paymentStatus === 'completed';
  const valid = terminal && paid;
  const cash = method === 'CASH';
  const online = ['RAZORPAY', 'WALLET', 'HYBRID', 'ONLINE'].includes(method);
  const sourceValid = valid && normalized.issues.length === 0;
  if (normalized.issues.length > 0) {
    logger.warn('settlement.invalid_financial_source', {
      earningId: String(e?._id || ''),
      rideId: String(ride?._id || e?.rideId || ''),
      fields: normalized.issues,
      values: {
        grossFare: e?.grossFare,
        platformFee: e?.platformFee,
        driverEarning: e?.driverEarning,
        tips: ride?.tips,
        cashReceivable: e?.cashPlatformReceivable?.amount,
      },
    });
  }
  const credit = sourceValid && online && e.driverPayoutEligible === true
    ? paise(normalized.values.driverEarning, 'AdminEarnings.driverEarning', { earningId: String(e?._id || '') }) +
      paise(normalized.values.tips, 'Ride.tips', { rideId: String(ride?._id || e?.rideId || '') })
    : 0;
  const due = sourceValid && cash
    ? paise(normalized.values.platformFee, 'AdminEarnings.platformFee', { earningId: String(e?._id || '') }) + (e.gstLiabilityModel === 'company_collects' ? (e.customerGstPaise || 0) : 0)
    : 0;
  return { credit, due, cash, valid: sourceValid, financialIssues: normalized.issues, fingerprint: createHash('sha256').update(JSON.stringify([credit, due, method, e.grossFare, ride?.fare, e.paymentStatus, e.riderFundsStatus, normalized.issues])).digest('hex') };
}

async function saveRow(row, session) {
  await Earning.updateOne({ _id: row._id }, { $set: { settlement: row.settlement, settlementDirty: false, ...(row.cashPlatformReceivable ? { cashPlatformReceivable: row.cashPlatformReceivable } : {}), ...(row._financialPatch || {}) } }, { session });
}

function syncCash(row) {
  if (String(row.paymentMethodSnapshot || row.rideId?.paymentMethod).toUpperCase() !== 'CASH') return;
  row.cashPlatformReceivable = { ...row.cashPlatformReceivable,
    amount: row.settlement.duesPaise / 100,
    status: row.settlement.duesPaise > 0 ? 'outstanding' : 'settled',
    ...(row.settlement.duesPaise === 0 ? { collectedAt: new Date() } : {}),
  };
}

async function recordSettlementTransaction(data, rows, session, before) {
  const balance = calculateDriverSettlementBalance(rows);
  const [record] = await Settlement.create([{
    settlementNumber: `DS-${randomUUID()}`,
    idempotencyKey: randomUUID(),
    paymentStatus: 'SUCCESS', settledAt: new Date(),
    previousDuesPaise: before?.outstandingDuesPaise || 0,
    previousAvailableEarningsPaise: before?.availableOnlineEarningsPaise || 0,
    remainingDuesPaise: balance.outstandingDuesPaise,
    remainingAvailableEarningsPaise: balance.availableOnlineEarningsPaise,
    ...data,
  }], { session });
  return record;
}

async function reverseInTransaction(original, rows, session, reason) {
  if (original.paymentStatus !== 'SUCCESS') return;
  const before = calculateDriverSettlementBalance(rows);
  for (const a of original.debitAllocations) {
    const row = rows.find(e => String(e._id) === String(a.earningId));
    if (!row) fail('Missing allocation source', 'RECONCILIATION_REQUIRED');
    row.settlement.adjustedPaise -= a.amountPaise;
    row.settlement.availablePaise += a.amountPaise;
  }
  for (const a of original.creditAllocations) {
    const row = rows.find(e => String(e._id) === String(a.earningId));
    if (!row) fail('Missing allocation target', 'RECONCILIATION_REQUIRED');
    row.settlement.duesPaise += a.amountPaise;
    syncCash(row);
  }
  original.paymentStatus = 'REVERSED';
  original.notifiedAt = null;
  await original.save({ session });
  await recordSettlementTransaction({ driverId: original.driverId, settlementType: 'REVERSAL', amountPaise: original.amountPaise, reversalOf: original._id, idempotencyKey: `reverse:${original._id}`, debitAllocations: original.creditAllocations, creditAllocations: original.debitAllocations, notes: reason }, rows, session, before);
}

async function loadAndReconcile(driverId, session) {
  const rows = await Earning.find({ driverId }).populate('rideId', 'paymentMethod paymentStatus status tips fare').sort({ rideDate: 1, _id: 1 }).session(session).lean();
  const payouts = await Payout.find({ driver: driverId, status: { $in: ['PENDING', 'PROCESSING', 'COMPLETED'] } }).session(session);
  const legacy = payouts.filter(p => p.allocationVersion !== 1);
  for (const row of rows) {
    const normalized = normalizeEarningFinancials(row);
    if (normalized.repaired) {
      applyEarningFinancialPatch(row, normalized);
      row._financialPatch = { ...normalized.patch };
      logger.warn('settlement.repaired_historical_financial_source', {
        earningId: String(row._id),
        rideId: String(row.rideId?._id || row.rideId || ''),
        fields: Object.keys(normalized.patch),
      });
    }
    if (normalized.issues.length > 0) {
      row.settlement = { ...row.settlement, reviewReason: row.settlement?.reviewReason || `FINANCIAL_DATA_REQUIRES_REVIEW:${normalized.issues.join(',')}` };
    }
    if ((!row.settlementType || row.settlementType === 'completed') && row.rideId &&
        Math.abs(Number(row.rideId.fare) - Number(row.grossFare) - (row.customerGstPaise || 0) / 100) > 0.005) {
      row.settlement = { ...row.settlement, reviewReason: 'FINAL_FARE_CHANGED_REQUIRES_REVIEW' };
    }
    const src = sourceAmounts(row, normalized);
    // Older completed cash rides predate cashPlatformReceivable. The fee is
    // the recorded company receivable, so reconstruct only this deterministic
    // compatibility field; never invent a value when the fee itself is bad.
    if (src.valid && src.cash && !row.cashPlatformReceivable?.status) {
      row.cashPlatformReceivable = {
        ...(row.cashPlatformReceivable || {}),
        amount: src.due / 100,
        status: 'outstanding',
        collectedAt: null,
        collectedBy: null,
        notes: 'reconstructed by driver settlement compatibility path',
      };
      row._financialPatch = { ...(row._financialPatch || {}), cashPlatformReceivable: row.cashPlatformReceivable };
      logger.warn('settlement.reconstructed_missing_cash_receivable', {
        earningId: String(row._id),
        rideId: String(row.rideId?._id || row.rideId || ''),
        amount: src.due / 100,
      });
    }
    if (row.settlement?.version !== 1) {
      const receivable = row.cashPlatformReceivable;
      // Preserve collected, waived and previously netted historical dues exactly.
      const due = src.valid && src.cash && !['settled', 'waived', 'netted_in_payout'].includes(receivable?.status)
        ? paise(receivable?.amount ?? src.due / 100, 'cashPlatformReceivable.amount', { earningId: String(row._id) })
        : 0;
      row.settlement = { version: 1, recognized: src.valid, creditedPaise: src.credit, availablePaise: src.credit, adjustedPaise: 0, reservedPaise: 0, paidPaise: 0, originalDuesPaise: src.due, duesPaise: due, recoveryReviewPaise: 0, sourceFingerprint: src.fingerprint, reviewReason: row.settlement?.reviewReason };
      if (legacy.some(p => p.relatedEarnings.some(id => String(id) === String(row._id)))) {
        row.settlement.reviewReason = 'LEGACY_PAYOUT_ALLOCATION_REQUIRED';
        row.settlement.availablePaise = 0;
      }
    }
  }
  for (const row of rows) {
    const s = row.settlement;
    const src = sourceAmounts(row);
    if (!s.recognized && src.valid) {
      s.originalDuesPaise = src.due;
      s.duesPaise = src.cash && src.valid && !['settled', 'waived', 'netted_in_payout'].includes(row.cashPlatformReceivable?.status)
        ? paise(row.cashPlatformReceivable?.amount ?? src.due / 100, 'cashPlatformReceivable.amount', { earningId: String(row._id) })
        : 0;
      s.recognized = true;
    }
    if (s.sourceFingerprint !== src.fingerprint && !s.reviewReason?.startsWith('LEGACY')) {
      const before = calculateDriverSettlementBalance(rows);
      const adjustments = await Settlement.find({ driverId, settlementType: 'AUTO_ADJUSTMENT', paymentStatus: 'SUCCESS', $or: [{ 'debitAllocations.earningId': row._id }, { 'creditAllocations.earningId': row._id }] }).session(session);
      for (const adjustment of adjustments) await reverseInTransaction(adjustment, rows, session, 'Source earning or rider payment changed');
      // Release cancellable reservations before reducing a credit. In-flight or paid
      // transfers require a reviewed recovery policy, never an invented driver charge.
      for (const payout of payouts) {
        if (payout.status !== 'PENDING' || payout.allocationVersion !== 1 || !payout.allocations.some(a => String(a.earningId) === String(row._id))) continue;
        payout.status = 'CANCELLED';
        payout.failureReason = 'Source earning changed';
        for (const a of payout.allocations) {
          const r = rows.find(e => String(e._id) === String(a.earningId));
          r.settlement.reservedPaise -= a.amountPaise;
          r.settlement.availablePaise += a.amountPaise;
        }
        await payout.save({ session });
      }
      const consumed = s.paidPaise + s.reservedPaise + s.adjustedPaise;
      s.availablePaise = Math.max(0, src.credit - consumed);
      s.recoveryReviewPaise = Math.max(0, consumed - src.credit);
      const alreadyCollected = s.originalDuesPaise - s.duesPaise;
      // Fare increases on already recognized cash dues require explicit review.
      if (src.due > s.originalDuesPaise) s.reviewReason = 'CASH_FARE_INCREASE_REQUIRES_REVIEW';
      if (alreadyCollected > src.due) s.reviewReason = 'COLLECTED_CASH_FEE_REFUND_REQUIRES_REVIEW';
      s.duesPaise = Math.max(0, Math.min(s.originalDuesPaise, src.due) - alreadyCollected);
      const delta = Math.abs(s.creditedPaise - src.credit);
      s.creditedPaise = src.credit;
      s.sourceFingerprint = src.fingerprint;
      syncCash(row);
      // A source fingerprint can change because a row was quarantined for an
      // invalid field even when no money was previously recognized. Do not
      // create a zero-value audit transaction on every retry.
      if (delta > 0) {
        await recordSettlementTransaction({ driverId, settlementType: 'REVERSAL', amountPaise: delta, notes: 'Source reconciliation; any recovery requires review', reconciliationRequired: !!s.recoveryReviewPaise || !!s.reviewReason }, rows, session, before);
      }
    }
    await saveRow(row, session);
  }
  return { rows, legacyPayouts: legacy.map(p => String(p._id)) };
}

function reviewRequired(state) {
  return state.legacyPayouts.length > 0 || state.rows.some(r => r.settlement.reviewReason || r.settlement.recoveryReviewPaise > 0);
}

async function adjustInTransaction(driverId, state, session, config) {
  if (!config.enabled || !config.autoAdjustmentEnabled || reviewRequired(state)) return null;
  const { rows } = state;
  const before = calculateDriverSettlementBalance(rows);
  const amount = Math.min(before.outstandingDuesPaise, before.availableOnlineEarningsPaise);
  if (!amount) return null;
  const debits = allocateSettlementFIFO(rows, amount, 'availablePaise').allocations;
  const credits = allocateSettlementFIFO(rows, amount, 'duesPaise').allocations;
  for (const a of debits) {
    const r = rows.find(e => String(e._id) === String(a.earningId));
    r.settlement.availablePaise -= a.amountPaise;
    r.settlement.adjustedPaise += a.amountPaise;
  }
  for (const a of credits) {
    const r = rows.find(e => String(e._id) === String(a.earningId));
    r.settlement.duesPaise -= a.amountPaise;
    syncCash(r);
    r.cashPlatformReceivable.paymentMethod = 'ONLINE_NETTED';
  }
  for (const row of rows) await saveRow(row, session);
  return recordSettlementTransaction({ driverId, settlementType: 'AUTO_ADJUSTMENT', paymentMethod: 'ONLINE_NETTED', amountPaise: amount, debitAllocations: debits, creditAllocations: credits }, rows, session, before);
}

async function prepare(driverId, context) {
  const state = await loadAndReconcile(driverId, context.session);
  await adjustInTransaction(driverId, state, context.session, context.config);
  return state;
}

function summaryFromState(state, config, settings) {
  const b = calculateDriverSettlementBalance(state.rows);
  const needsReview = reviewRequired(state);
  return { currency: 'INR', ...b,
    outstandingCompanyDues: b.outstandingDuesPaise / 100,
    availableForPayout: needsReview || !config.enabled ? 0 : b.payoutableAmountPaise / 100,
    reservedPayoutAmount: b.reservedPayoutPaise / 100,
    availableOnlineEarnings: b.availableOnlineEarningsPaise / 100,
    netSettlementBalance: (b.availableOnlineEarningsPaise - b.outstandingDuesPaise) / 100,
    reconciliationRequired: needsReview, legacyPayouts: state.legacyPayouts,
    canPayDues: config.enabled && config.onlinePaymentEnabled && !needsReview && b.outstandingDuesPaise >= paise(config.minimumPaymentAmount, 'driverSettlementConfigurations.minimumPaymentAmount'),
    canRequestPayout: config.enabled && !needsReview && b.payoutableAmountPaise >= paise(settings?.payoutConfigurations?.minPayoutThreshold ?? 500, 'payoutConfigurations.minPayoutThreshold'),
  };
}

async function processAutomaticAdjustment(driverId) {
  return withDriverTransaction(driverId, async context => {
    const state = await prepare(driverId, context);
    return { ...summaryFromState(state, context.config, context.settings), rows: state.rows };
  });
}

async function collectInTransaction({ driverId, amountPaise, earningId, record, processedBy, notes, holdAllocation }, state, context) {
  const before = calculateDriverSettlementBalance(state.rows);
  const target = holdAllocation ? [] : earningId ? state.rows.filter(e => String(e._id) === String(earningId)) : state.rows;
  const allocated = allocateSettlementFIFO(target, amountPaise, 'duesPaise');
  for (const a of allocated.allocations) {
    const row = state.rows.find(e => String(e._id) === String(a.earningId));
    row.settlement.duesPaise -= a.amountPaise;
    syncCash(row);
    row.cashPlatformReceivable.paymentMethod = record ? 'RAZORPAY' : 'MANUAL_CASH';
    if (processedBy) row.cashPlatformReceivable.collectedBy = processedBy;
    await saveRow(row, context.session);
  }
  const after = calculateDriverSettlementBalance(state.rows);
  const data = {
    creditAllocations: allocated.allocations, amountPaise, unallocatedPaise: allocated.unallocatedPaise,
    reconciliationRequired: allocated.unallocatedPaise > 0,
    previousDuesPaise: before.outstandingDuesPaise, remainingDuesPaise: after.outstandingDuesPaise,
    previousAvailableEarningsPaise: before.availableOnlineEarningsPaise, remainingAvailableEarningsPaise: after.availableOnlineEarningsPaise,
    paymentStatus: 'SUCCESS', settledAt: new Date(), notifiedAt: null,
  };
  if (record) {
    Object.assign(record, data);
    await record.save({ session: context.session });
    return record;
  }
  return recordSettlementTransaction({ driverId, settlementType: 'MANUAL_COLLECTION', paymentMethod: 'MANUAL_CASH', processedBy, notes, ...data }, state.rows, context.session, before);
}

async function collectManual({ driverId, amount, earningId, processedBy, notes, idempotencyKey }) {
  if (!idempotencyKey || idempotencyKey.length > 120) fail('Idempotency-Key is required', 'IDEMPOTENCY_KEY_REQUIRED', 400);
  await processAutomaticAdjustment(driverId);
  return withDriverTransaction(driverId, async context => {
    const key = `manual:${driverId}:${idempotencyKey}`;
    const existing = await Settlement.findOne({ idempotencyKey: key }).session(context.session);
    if (existing) {
      if ((amount != null && paymentPaise(amount, 'manual collection amount', { driverId: String(driverId) }) !== existing.amountPaise) || String(existing.targetEarningId || '') !== String(earningId || '')) fail('Idempotency key reused with different request', 'IDEMPOTENCY_CONFLICT');
      return existing;
    }
    const state = await prepare(driverId, context);
    if (!context.config.enabled || reviewRequired(state)) fail('Settlement requires review or is disabled', 'RECONCILIATION_REQUIRED');
    const dues = state.rows.filter(e => !earningId || String(e._id) === String(earningId)).reduce((n, e) => n + e.settlement.duesPaise, 0);
    const value = amount == null ? dues : paymentPaise(amount, 'manual collection amount', { driverId: String(driverId), earningId: String(earningId || '') });
    if (!value || value > dues) fail('Collection exceeds outstanding dues', 'AMOUNT_EXCEEDS_DUES', 400);
    const record = await collectInTransaction({ driverId, amountPaise: value, earningId, processedBy, notes }, state, context);
    record.idempotencyKey = key;
    record.targetEarningId = earningId;
    await record.save({ session: context.session });
    return record;
  });
}

async function reservePayout({ driverId, amount, bankAccount, notes, idempotencyKey }) {
  const value = paymentPaise(amount, 'payout amount', { driverId: String(driverId) });
  if (!bankAccount || ['accountNumber', 'ifscCode', 'accountHolderName', 'bankName'].some(field => typeof bankAccount[field] !== 'string' || !bankAccount[field].trim())) fail('Bank account details are required', 'BANK_ACCOUNT_REQUIRED', 400);
  if (idempotencyKey && (typeof idempotencyKey !== 'string' || idempotencyKey.length > 120)) fail('Invalid idempotency key', 'INVALID_IDEMPOTENCY_KEY', 400);
  await processAutomaticAdjustment(driverId);
  return withDriverTransaction(driverId, async context => {
    const key = idempotencyKey ? `payout:${driverId}:${idempotencyKey}` : undefined;
    if (key) {
      const previous = await Payout.findOne({ idempotencyKey: key }).session(context.session);
      if (previous) {
        if (paise(previous.amount, 'stored payout amount', { payoutId: String(previous._id) }) !== value || ['accountNumber', 'ifscCode', 'accountHolderName', 'bankName'].some(field => previous.bankAccount[field] !== bankAccount?.[field])) fail('Idempotency request differs', 'IDEMPOTENCY_CONFLICT');
        return previous;
      }
    }
    const state = await prepare(driverId, context);
    const summary = summaryFromState(state, context.config, context.settings);
    if (summary.reconciliationRequired || !context.config.enabled) fail('Payout requires reconciliation', 'RECONCILIATION_REQUIRED');
    if (value < paise(context.settings?.payoutConfigurations?.minPayoutThreshold ?? 500, 'payoutConfigurations.minPayoutThreshold')) fail('Amount below payout minimum', 'PAYOUT_BELOW_MINIMUM', 400);
    if (value > paise(summary.availableForPayout, 'settlement summary availableForPayout', { driverId: String(driverId) })) fail('Insufficient payout balance', 'INSUFFICIENT_BALANCE', 400);
    if (await Payout.exists({ driver: driverId, status: { $in: ['PENDING', 'PROCESSING'] } }).session(context.session)) fail('A payout is already pending', 'PAYOUT_PENDING');
    const allocations = allocateSettlementFIFO(state.rows, value, 'availablePaise').allocations;
    for (const a of allocations) {
      const row = state.rows.find(e => String(e._id) === String(a.earningId));
      row.settlement.availablePaise -= a.amountPaise;
      row.settlement.reservedPaise += a.amountPaise;
      await saveRow(row, context.session);
    }
    const [payout] = await Payout.create([{ driver: driverId, amount: value / 100, bankAccount, notes, idempotencyKey: key, allocationVersion: 1, allocations, relatedEarnings: allocations.map(a => a.earningId), transactionReference: `PAY-${randomUUID()}` }], { session: context.session });
    return payout;
  });
}

async function transitionPayout(payoutId, status, fields = {}, driverId) {
  const found = await Payout.findById(payoutId).lean();
  if (!found || (driverId && String(found.driver) !== String(driverId))) fail('Payout not found', 'PAYOUT_NOT_FOUND', 404);
  return withDriverTransaction(found.driver, async context => {
    const state = await loadAndReconcile(found.driver, context.session);
    const payout = await Payout.findById(payoutId).session(context.session);
    if (payout.status === status) return payout;
    const allowed = { PENDING: ['PROCESSING', 'COMPLETED', 'FAILED', 'CANCELLED'], PROCESSING: ['COMPLETED', 'FAILED'] };
    if (!allowed[payout.status]?.includes(status) || (driverId && (payout.status !== 'PENDING' || status !== 'CANCELLED'))) fail('Invalid payout transition', 'INVALID_PAYOUT_TRANSITION');
    if (payout.allocationVersion !== 1) fail('Historical payout needs allocation review', 'RECONCILIATION_REQUIRED');
    if (['PROCESSING', 'COMPLETED'].includes(status) && reviewRequired(state)) fail('Source earnings require review', 'RECONCILIATION_REQUIRED');
    if (status !== 'PROCESSING') {
      for (const a of payout.allocations) {
        const row = state.rows.find(e => String(e._id) === String(a.earningId));
        if (!row || row.settlement.reservedPaise < a.amountPaise) fail('Invalid payout reservation', 'RECONCILIATION_REQUIRED');
        row.settlement.reservedPaise -= a.amountPaise;
        if (status === 'COMPLETED') row.settlement.paidPaise += a.amountPaise;
        else row.settlement.availablePaise += a.amountPaise;
        await saveRow(row, context.session);
      }
    }
    for (const key of ['processedBy', 'transactionId', 'transactionReference', 'failureReason', 'notes']) if (fields[key] != null) payout[key] = fields[key];
    payout.status = status;
    payout.processedAt = new Date();
    await payout.save({ session: context.session });
    await adjustInTransaction(found.driver, state, context.session, context.config);
    return payout;
  });
}

module.exports = { defaults, fail, assertTransactionSupport, withDriverTransaction, sourceAmounts, loadAndReconcile, prepare, reviewRequired, summaryFromState, processAutomaticAdjustment, reconcileDriverSettlement: processAutomaticAdjustment, collectInTransaction, collectManual, reservePayout, transitionPayout, reverseInTransaction, saveRow, syncCash, recordSettlementTransaction, adjustInTransaction, calculateDriverSettlementBalance, allocateSettlementFIFO };
