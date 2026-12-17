require('dotenv').config()

const mongoose = require('mongoose')
const { connectDB } = require('../db')
const Ride = require('../Models/Driver/ride.model')
const Invoice = require('../Models/User/invoice.model')
const InvoiceCounter = require('../Models/User/invoiceCounter.model')
const { ensureInvoiceForRide, getRideTotal } = require('../utils/invoice.service')

const parseLimit = () => {
  const index = process.argv.indexOf('--limit')
  if (index === -1) return null
  const value = Number(process.argv[index + 1])
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error('--limit must be a positive integer')
  }
  return value
}

const main = async () => {
  const apply = process.argv.includes('--apply')
  const limit = parseLimit()
  await connectDB()
  await Promise.all([
    Invoice.createIndexes(),
    InvoiceCounter.createIndexes(),
    Ride.collection.createIndex({ rider: 1, status: 1, actualEndTime: -1 })
  ])

  const query = Ride.find({ status: 'completed' })
    .select('_id fare fareBreakdown rider')
    .sort({ actualEndTime: 1, _id: 1 })
  if (limit) query.limit(limit)

  let scanned = 0
  let existing = 0
  let generated = 0
  let unavailable = 0
  const cursor = query.cursor()
  for await (const ride of cursor) {
    scanned += 1
    const invoice = await Invoice.findOne({ ride: ride._id }).select('_id')
    if (invoice) {
      existing += 1
      continue
    }
    if (!ride.rider || getRideTotal(ride) === null) {
      unavailable += 1
      continue
    }
    if (apply) {
      const created = await ensureInvoiceForRide(ride._id)
      if (created) generated += 1
      else unavailable += 1
    } else {
      generated += 1
    }
  }

  console.log(JSON.stringify({
    mode: apply ? 'apply' : 'dry-run',
    scanned,
    alreadyInvoiced: existing,
    wouldGenerateOrGenerated: generated,
    insufficientHistoricalData: unavailable
  }, null, 2))
}

main()
  .catch(error => {
    console.error(`Invoice backfill failed: ${error.message}`)
    process.exitCode = 1
  })
  .finally(async () => {
    if (mongoose.connection.readyState) await mongoose.disconnect()
  })
