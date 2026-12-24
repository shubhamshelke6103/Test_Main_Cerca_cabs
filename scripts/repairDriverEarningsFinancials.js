/*
 * Safe historical AdminEarnings repair.
 *
 * Dry-run by default:
 *   SETTLEMENT_MIGRATION_URI='mongodb://...' node scripts/repairDriverEarningsFinancials.js
 * Apply only the deterministic repairs:
 *   ... node scripts/repairDriverEarningsFinancials.js --apply
 *
 * This script never creates DriverSettlement transactions and never changes a
 * commission percentage. Ambiguous rows are marked for review when --apply is
 * used and are included in the report in both modes.
 */

const fs = require('fs')
const mongoose = require('mongoose')
const Earning = require('../Models/Admin/adminEarnings.model')
const { normalizeEarningFinancials } = require('../utils/driverEarningsFinancials')
const { sourceAmounts } = require('../utils/driverAutoSettlement.service')

function compatibilityPatch (row, normalized) {
  const patch = { ...(normalized.patch || {}) }
  const src = sourceAmounts(row, normalized)
  const ride = row.rideId
  const method = String(row.paymentMethodSnapshot || ride?.paymentMethod || '').toUpperCase()
  const paid = row.paymentStatus === 'completed' && row.riderFundsStatus === 'captured' &&
    ride?.status === 'completed' && method === 'CASH'
  if (src.valid && paid && !row.cashPlatformReceivable?.status) {
    patch.cashPlatformReceivable = {
      ...(row.cashPlatformReceivable || {}),
      amount: src.due / 100,
      status: 'outstanding',
      collectedAt: null,
      collectedBy: null,
      notes: 'reconstructed by repairDriverEarningsFinancials',
    }
  }
  return { patch, src }
}

async function run ({ apply = false, reportFile = 'driver-earnings-financial-repair-report.json' } = {}) {
  const uri = process.env.SETTLEMENT_MIGRATION_URI
  if (!uri) throw new Error('SETTLEMENT_MIGRATION_URI is required; no default database is used')
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false })

  const report = { dryRun: !apply, createdAt: new Date(), repaired: [], review: [], unchanged: 0 }
  const cursor = Earning.find({}).populate('rideId', 'paymentMethod paymentStatus status tips fare').lean().cursor()
  for await (const row of cursor) {
    const normalized = normalizeEarningFinancials(row)
    const { patch, src } = compatibilityPatch(row, normalized)
    const fields = Object.keys(patch)
    const item = {
      earningId: String(row._id),
      rideId: String(row.rideId?._id || row.rideId || ''),
      fields,
      issues: normalized.issues,
      sourceValid: src.valid,
    }
    if (normalized.issues.length) report.review.push(item)
    if (!fields.length) {
      report.unchanged++
      if (apply && normalized.issues.length) {
        await Earning.updateOne(
          { _id: row._id },
          { $set: { settlementDirty: true, 'settlement.reviewReason': `FINANCIAL_DATA_REQUIRES_REVIEW:${normalized.issues.join(',')}` } }
        )
      }
      continue
    }
    report.repaired.push(item)
    if (apply) {
      await Earning.updateOne(
        { _id: row._id },
        { $set: { ...patch, settlementDirty: true, ...(normalized.issues.length ? { 'settlement.reviewReason': `FINANCIAL_DATA_REQUIRES_REVIEW:${normalized.issues.join(',')}` } : {}) } }
      )
    }
  }
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2))
  await mongoose.disconnect()
  return report
}

if (require.main === module) {
  run({ apply: process.argv.includes('--apply'), reportFile: process.argv.find(a => a.startsWith('--report='))?.slice(9) || undefined })
    .then(report => console.log(JSON.stringify({ dryRun: report.dryRun, repaired: report.repaired.length, review: report.review.length })))
    .catch(async error => {
      console.error(`Driver earnings financial repair failed: ${error.message}`)
      await mongoose.disconnect()
      process.exitCode = 1
    })
}

module.exports = { compatibilityPatch, run }
