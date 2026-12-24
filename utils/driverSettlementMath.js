const AppError = require('./errors/AppError');

function paise(value, field = 'amount', context = {}) {
  if (typeof value !== 'number' && typeof value !== 'string') throw new AppError('Invalid amount', 400, { code: 'INVALID_AMOUNT', details: { field, value, ...context } });
  if (typeof value === 'string' && value.trim() === '') throw new AppError('Invalid amount', 400, { code: 'INVALID_AMOUNT', details: { field, value, ...context } });
  const n = Number(value);
  const result = Math.round(n * 100);
  if (!Number.isFinite(n) || n < 0 || !Number.isSafeInteger(result)) throw new AppError('Invalid amount', 400, { code: 'INVALID_AMOUNT', details: { field, value, ...context } });
  return result;
}

function paymentPaise(value, field = 'payment amount', context = {}) {
  const n = paise(value, field, context);
  if (n <= 0 || Math.abs(Number(value) * 100 - n) > 0.000001) throw new AppError('Use a positive amount with at most two decimals', 400, { code: 'INVALID_AMOUNT', details: { field, value, ...context } });
  return n;
}

function allocateSettlementFIFO(rows, amountPaise, field) {
  if (!Number.isSafeInteger(amountPaise) || amountPaise < 0) throw new Error('Invalid paise allocation');
  let remaining = amountPaise;
  const allocations = [];
  const sorted = [...rows].sort((a, b) => new Date(a.rideDate) - new Date(b.rideDate) || String(a._id).localeCompare(String(b._id)));
  for (const row of sorted) {
    const amount = Math.min(remaining, row.settlement?.[field] || 0);
    if (amount > 0) allocations.push({ earningId: row._id, rideId: row.rideId?._id || row.rideId, amountPaise: amount });
    remaining -= amount;
    if (!remaining) break;
  }
  return { allocations, allocatedPaise: amountPaise - remaining, unallocatedPaise: remaining };
}

function calculateDriverSettlementBalance(rows) {
  const result = { outstandingDuesPaise: 0, availableOnlineEarningsPaise: 0, reservedPayoutPaise: 0, paidOutPaise: 0, recoveryReviewPaise: 0 };
  for (const row of rows) {
    const s = row.settlement || {};
    result.outstandingDuesPaise += s.duesPaise || 0;
    result.availableOnlineEarningsPaise += s.availablePaise || 0;
    result.reservedPayoutPaise += s.reservedPaise || 0;
    result.paidOutPaise += s.paidPaise || 0;
    result.recoveryReviewPaise += s.recoveryReviewPaise || 0;
  }
  result.payoutableAmountPaise = Math.max(0, result.availableOnlineEarningsPaise - result.outstandingDuesPaise);
  return result;
}

module.exports = { paise, paymentPaise, allocateSettlementFIFO, calculateDriverSettlementBalance };
