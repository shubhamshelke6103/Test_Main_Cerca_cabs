const { Queue, Worker } = require('bullmq')
const { redis } = require('../../config/redis')
const Invoice = require('../../Models/User/invoice.model')
const Ride = require('../../Models/Driver/ride.model')
const logger = require('../../utils/logger')
const { ensureInvoiceForRide } = require('../../utils/invoice.service')
const { deliverInvoice } = require('../../utils/invoiceEmail.service')
const QUEUE = '{invoice-email}'
let started = false
module.exports.start = () => {
  if (started || process.env.INVOICE_WORKER_ENABLED !== 'true') return
  started = true
  const queue = new Queue(QUEUE, { connection: redis })
  const worker = new Worker(QUEUE, job => deliverInvoice(job.data.invoiceId), { connection: redis, concurrency: 3 })
  worker.on('error', error => logger.warn(`Invoice worker: ${error.message}`))
  let running = false
  const sweep = async () => {
    if (running) return
    running = true
    try {
      // Mongo invoice rows are the durable outbox; Redis outages cannot lose delivery intent.
      await Invoice.updateMany({ 'email.status': 'sending', 'email.claimedAt': { $lt: new Date(Date.now() - 10 * 60000) } }, { $set: { 'email.status': 'ambiguous', 'email.failureReason': 'Worker stopped during delivery; verify acceptance before retry' } })
      const rides = await Ride.find({ status: 'completed', invoiceAutomation: true, invoiceId: null }).select('_id').limit(100).lean()
      for (const ride of rides) {
        try {
          const invoice = await ensureInvoiceForRide(ride._id)
          if (invoice) await Ride.updateOne({ _id: ride._id }, { $set: { invoiceId: invoice._id } })
        } catch (error) { logger.warn(`Invoice recovery ${ride._id}: ${error.message}`) }
      }
      const pending = await Invoice.find({ 'email.status': { $in: ['pending', 'failed'] }, 'email.attempts': { $lt: 5 }, 'email.nextAttemptAt': { $lte: new Date() } }).select('_id email.generation').limit(100).lean()
      for (const invoice of pending) await queue.add('deliver', { invoiceId: String(invoice._id) }, { jobId: `invoice-${invoice._id}-${invoice.email.generation || 0}`, removeOnComplete: true, removeOnFail: true })
    } catch (error) { logger.warn(`Invoice outbox: ${error.message}`) } finally { running = false }
  }
  const timer = setInterval(sweep, 30000)
  timer.unref()
  return { sweep, close: async () => { clearInterval(timer); await worker.close(); await queue.close() } }
}
