/**
 * Validate and, where the historical data makes it unambiguous, repair the
 * rupee-valued fields used by the driver settlement ledger.
 *
 * This module deliberately does not calculate a new commission.  It only
 * restores the existing accounting invariant when one side of a split is
 * missing, or applies the legacy invalid-split repair already used by cash
 * collection (fee is capped at gross and driver share is the remainder).
 */

const ROUNDING_EPSILON = 0.000001

function isMissing (value) {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
}

function inspectMoney (value, field, { required = true } = {}) {
  if (isMissing(value)) {
    return required
      ? { ok: false, missing: true, reason: `${field}:missing` }
      : { ok: true, missing: true, value: 0 }
  }

  if (typeof value !== 'number' && typeof value !== 'string') {
    return { ok: false, reason: `${field}:type` }
  }
  if (typeof value === 'string' && value.trim() === '') {
    return { ok: false, reason: `${field}:empty` }
  }

  const number = Number(value)
  const paise = Math.round(number * 100)
  if (!Number.isFinite(number) || number < 0) {
    return { ok: false, reason: `${field}:${number < 0 ? 'negative' : 'non_finite'}` }
  }
  if (!Number.isSafeInteger(paise)) {
    return { ok: false, reason: `${field}:unsafe` }
  }

  return { ok: true, value: Math.round(number * 100) / 100 }
}

function normalizeEarningFinancials (earning) {
  const patch = {}
  const issues = []
  if (earning?.customerGstPaise) {
    if (!Number.isSafeInteger(earning.customerGstPaise) || earning.customerGstPaise < 0 || earning.gstLiabilityModel !== 'company_collects') issues.push('customerGstPaise:unapproved_or_invalid')
    if (!Number.isSafeInteger(earning.customerTotalPaise) || Math.round(Number(earning.grossFare) * 100) + earning.customerGstPaise !== earning.customerTotalPaise) issues.push('customerTotalPaise:inconsistent')
  }
  const gross = inspectMoney(earning?.grossFare, 'grossFare')
  let fee = inspectMoney(earning?.platformFee, 'platformFee')
  let driver = inspectMoney(earning?.driverEarning, 'driverEarning')

  if (!gross.ok) issues.push(gross.reason)

  if (gross.ok) {
    // This is the same compatibility repair historically applied by
    // syncAdminEarningsAfterRidePaid. It does not select a new commission;
    // it caps the already stored fee and preserves gross = fee + driver.
    if (fee.ok && (fee.value > gross.value + ROUNDING_EPSILON || !driver.ok && driver.reason === 'driverEarning:negative')) {
      const repairedFee = Math.min(Math.max(0, fee.value), gross.value)
      const repairedDriver = Math.round((gross.value - repairedFee) * 100) / 100
      patch.platformFee = repairedFee
      patch.driverEarning = repairedDriver
      fee = { ok: true, value: repairedFee }
      driver = { ok: true, value: repairedDriver }
    } else if (fee.missing && driver.ok && driver.value <= gross.value + ROUNDING_EPSILON) {
      const repairedFee = Math.round((gross.value - driver.value) * 100) / 100
      patch.platformFee = repairedFee
      fee = { ok: true, value: repairedFee }
    } else if (driver.missing && fee.ok && fee.value <= gross.value + ROUNDING_EPSILON) {
      const repairedDriver = Math.round((gross.value - fee.value) * 100) / 100
      patch.driverEarning = repairedDriver
      driver = { ok: true, value: repairedDriver }
    }
  }

  if (!fee.ok) issues.push(fee.reason)
  if (!driver.ok) issues.push(driver.reason)
  if (gross.ok && fee.ok && fee.value > gross.value + ROUNDING_EPSILON) issues.push('platformFee:greater_than_grossFare')
  if (gross.ok && driver.ok && driver.value > gross.value + ROUNDING_EPSILON) issues.push('driverEarning:greater_than_grossFare')

  // tips were not present on all historical Ride documents. Missing tips are
  // the one intentional compatibility default; malformed/negative tips are
  // reviewable data errors and are never silently treated as zero.
  const tips = inspectMoney(earning?.rideId?.tips, 'ride.tips', { required: false })
  if (!tips.ok) issues.push(tips.reason)

  const cashStatus = earning?.cashPlatformReceivable?.status
  let receivable = inspectMoney(earning?.cashPlatformReceivable?.amount, 'cashPlatformReceivable.amount', { required: false })
  if (cashStatus === 'outstanding') {
    if (!receivable.ok || receivable.missing) {
      if (fee.ok) {
        const amount = fee.value + (earning.gstLiabilityModel === 'company_collects' ? (earning.customerGstPaise || 0) / 100 : 0)
        patch.cashPlatformReceivable = {
          ...(earning.cashPlatformReceivable || {}),
          amount,
        }
        receivable = { ok: true, value: amount }
      } else {
        issues.push(receivable.missing ? 'cashPlatformReceivable.amount:missing' : receivable.reason)
      }
    }
  } else if (cashStatus != null && !['settled', 'waived', 'netted_in_payout'].includes(cashStatus)) {
    issues.push(`cashPlatformReceivable.status:unknown`)
  }

  return {
    values: {
      grossFare: gross.ok ? gross.value : undefined,
      platformFee: fee.ok ? fee.value : undefined,
      driverEarning: driver.ok ? driver.value : undefined,
      tips: tips.ok ? tips.value : undefined,
      receivable: receivable.ok ? receivable.value : undefined,
    },
    patch,
    issues: [...new Set(issues.filter(Boolean))],
    repaired: Object.keys(patch).length > 0,
  }
}

function applyEarningFinancialPatch (row, normalized) {
  if (!normalized?.patch) return row
  for (const field of ['grossFare', 'platformFee', 'driverEarning']) {
    if (Object.prototype.hasOwnProperty.call(normalized.patch, field)) row[field] = normalized.patch[field]
  }
  if (normalized.patch.cashPlatformReceivable) {
    row.cashPlatformReceivable = normalized.patch.cashPlatformReceivable
  }
  return row
}

module.exports = {
  inspectMoney,
  normalizeEarningFinancials,
  applyEarningFinancialPatch,
}
