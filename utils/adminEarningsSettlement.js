/**
 * Derive AdminEarnings settlement fields from Ride payment state.
 * @param {object} ride - Ride doc or lean object (paymentMethod, paymentStatus)
 * @param {number} platformFee - rounded platform fee for this earning row
 */
function deriveAdminEarningsSettlementFields (ride, platformFee) {
  const customerGst = ride?.taxSnapshot?.liabilityModel === 'company_collects' ? ride.taxSnapshot.taxPaise / 100 : 0
  const method = String(ride?.paymentMethod || '').toUpperCase()
  const riderPaid = ride?.paymentStatus === 'completed'
  const isCash = method === 'CASH'

  let paymentStatus = 'pending'
  let riderFundsStatus = 'none'
  let driverPayoutEligible = false
  let cashPlatformReceivable

  if (isCash) {
    paymentStatus = ride?.paymentStatus === 'refunded' ? 'refunded' : riderPaid ? 'completed' : 'pending'
    riderFundsStatus = riderPaid ? 'captured' : 'none'
    if (riderPaid && platformFee + customerGst > 0) {
      cashPlatformReceivable = {
        amount: Math.round((platformFee + customerGst) * 100) / 100,
        status: 'outstanding',
        collectedAt: null,
        collectedBy: null,
        notes: null
      }
      driverPayoutEligible = false
    }
  } else {
    paymentStatus = ride?.paymentStatus === 'refunded' ? 'refunded' : riderPaid ? 'completed' : 'pending'
    if (riderPaid) {
      riderFundsStatus = 'captured'
      driverPayoutEligible = true
    } else if (method === 'RAZORPAY') {
      riderFundsStatus = 'authorized'
    } else if (ride?.paymentStatus === 'refunded') {
      riderFundsStatus = 'refunded'
    } else {
      riderFundsStatus = 'none'
    }
  }

  return {
    paymentStatus,
    riderFundsStatus,
    driverPayoutEligible,
    cashPlatformReceivable
  }
}

/**
 * After ride.paymentStatus becomes completed (wallet / Razorpay / webhook), sync existing AdminEarnings row.
 */
async function syncAdminEarningsAfterRidePaid (rideId) {
  const Earning = require('../Models/Admin/adminEarnings.model')
  const Ride = require('../Models/Driver/ride.model')
  const service = require('./driverAutoSettlement.service')
  const original = await Earning.findOne({ rideId }).lean()
  if (!original) return null
  return service.withDriverTransaction(original.driverId, async context => {
    const ride = await Ride.findById(rideId).session(context.session).lean()
    const earning = await Earning.findById(original._id).session(context.session)
    if (!ride || !earning) return null
    if (earning.settlementType && earning.settlementType !== 'completed') {
      await service.prepare(original.driverId, context)
      return earning._id
    }
    const { normalizeEarningFinancials } = require('./driverEarningsFinancials')
    const logger = require('./logger')
    const financials = normalizeEarningFinancials(earning)
    if (financials.repaired) logger.warn('settlement.repaired_historical_financial_source', { earningId: String(earning._id), rideId: String(rideId), fields: Object.keys(financials.patch) })
    if (financials.issues.length) logger.warn('settlement.financial_source_requires_review', { earningId: String(earning._id), rideId: String(rideId), fields: financials.issues })
    const fields = deriveAdminEarningsSettlementFields(ride, financials.values.platformFee ?? earning.platformFee)
    const update = { paymentStatus: fields.paymentStatus, riderFundsStatus: fields.riderFundsStatus, driverPayoutEligible: fields.driverPayoutEligible, paymentMethodSnapshot: String(ride.paymentMethod || '').toUpperCase() }
    if (fields.cashPlatformReceivable && !earning.settlement?.recognized && earning.riderFundsStatus !== 'captured' &&
        !['settled', 'waived', 'netted_in_payout'].includes(earning.cashPlatformReceivable?.status)) update.cashPlatformReceivable = fields.cashPlatformReceivable
    await Earning.updateOne({ _id: earning._id }, { $set: { ...update, ...financials.patch, ...(financials.issues.length ? { 'settlement.reviewReason': `FINANCIAL_DATA_REQUIRES_REVIEW:${financials.issues.join(',')}` } : {}) } }, { session: context.session })
    await service.prepare(original.driverId, context)
    return earning._id
  })
}

module.exports = {
  deriveAdminEarningsSettlementFields,
  syncAdminEarningsAfterRidePaid
}
