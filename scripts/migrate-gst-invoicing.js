// No implicit .env loading and no historical financial rewrite.
const mongoose = require('mongoose')
const Invoice = require('../Models/User/invoice.model')
const Counter = require('../Models/User/invoiceCounter.model')
const Note = require('../Models/User/invoiceNote.model')
const Ride = require('../Models/Driver/ride.model')
const Settings = require('../Models/Admin/settings.modal')
async function main() {
  if (!process.env.GST_MIGRATION_URI) throw new Error('Set GST_MIGRATION_URI explicitly; no default database is used')
  await mongoose.connect(process.env.GST_MIGRATION_URI, { autoIndex: false, autoCreate: false })
  const duplicates = {}
  for (const [model, fields] of [[Invoice, ['ride', 'invoiceNumber']], [Counter, ['key']], [Note, ['number', 'idempotencyKey']]]) {
    for (const field of fields) duplicates[`${model.modelName}.${field}`] = await model.aggregate([{ $group: { _id: `$${field}`, count: { $sum: 1 } } }, { $match: { count: { $gt: 1 } } }, { $limit: 10 }])
  }
  const settingsCount = await Settings.countDocuments()
  const report = { apply: process.argv.includes('--apply'), settingsCount, duplicates, historicalRecordsModified: 0 }
  console.log(JSON.stringify(report, null, 2))
  if (settingsCount !== 1 || Object.values(duplicates).some(rows => rows.length)) throw new Error('Resolve settings cardinality/duplicate keys before applying indexes')
  if (!report.apply) return
  // createIndexes is additive. Do not use syncIndexes (which can drop unrelated indexes).
  for (const model of [Invoice, Counter, Note, Ride]) await model.createIndexes()
  await Settings.updateOne({ 'gstInvoicing.revision': { $exists: false } }, { $set: { gstInvoicing: { revision: 0, versions: [] } } })
  console.log('Indexes ready. GST remains disabled until explicitly configured and enabled.')
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1 }).finally(() => mongoose.disconnect())
module.exports = { main }
