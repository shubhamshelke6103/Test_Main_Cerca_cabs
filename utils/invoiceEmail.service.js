const Invoice = require('../Models/User/invoice.model')
const AppError = require('./errors/AppError')
const nodemailer = require('nodemailer')
const { generateInvoicePdfBuffer } = require('./invoicePdf')
const { serializeInvoice } = require('../Controllers/User/paymentHistory.controller')

async function requestResend(invoiceId, { allowAmbiguous = false } = {}) {
  const now = new Date()
  const invoice = await Invoice.findOneAndUpdate({
    _id: invoiceId, 'email.to': { $type: 'string', $ne: '' },
    'email.status': { $nin: allowAmbiguous ? ['sending', 'pending'] : ['sending', 'pending', 'ambiguous'] },
    $or: [{ 'email.nextResendAt': { $exists: false } }, { 'email.nextResendAt': { $lte: now } }]
  }, { $set: { 'email.status': 'pending', 'email.nextAttemptAt': now, 'email.nextResendAt': new Date(Date.now() + 15 * 60000), 'email.failureReason': null, 'email.attempts': 0 }, $inc: { 'email.generation': 1 } }, { new: true })
  if (!invoice) throw new AppError('Email unavailable, already queued, delivery uncertain, or resend cooldown active', 429, { code: 'INVOICE_RESEND_UNAVAILABLE' })
  return invoice
}
async function deliverInvoice(invoiceId, dependencies = {}) {
  const invoice = await Invoice.findOneAndUpdate({ _id: invoiceId, 'email.status': { $in: ['pending', 'failed'] }, 'email.attempts': { $lt: 5 }, 'email.nextAttemptAt': { $lte: new Date() } }, {
    $set: { 'email.status': 'sending', 'email.claimedAt': new Date() }, $inc: { 'email.attempts': 1 }
  }, { new: true })
  if (!invoice) return { skipped: true }
  let sending = false
  try {
    const host = process.env.SMTP_HOST
    if (!host || !process.env.SMTP_USER || !process.env.SMTP_PASS || !process.env.SMTP_FROM_EMAIL) throw new Error('SMTP configuration incomplete')
    const details = serializeInvoice({ _id: invoice.ride, paymentMethod: invoice.paymentSnapshot?.method, paymentStatus: invoice.paymentSnapshot?.status === 'paid' ? 'completed' : 'pending' }, invoice)
    details.payment = invoice.paymentSnapshot || details.payment
    const pdf = await (dependencies.generatePdf || generateInvoicePdfBuffer)(details, invoice.companySnapshot.logoPath)
    const transport = dependencies.transport || nodemailer.createTransport({ host, port: Number(process.env.SMTP_PORT || 587), secure: process.env.SMTP_SECURE === 'true', requireTLS: process.env.SMTP_SECURE !== 'true', auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }, connectionTimeout: 10000, socketTimeout: 30000, greetingTimeout: 10000 })
    const domain = process.env.SMTP_FROM_EMAIL.split('@').pop().replace(/[^a-zA-Z0-9.-]/g, '')
    const messageId = `<invoice-${invoice._id}-${invoice.email.generation || 0}@${domain}>`
    sending = true
    await transport.sendMail({ from: process.env.SMTP_FROM_EMAIL, to: invoice.email.to, messageId, subject: `CERCA invoice ${invoice.invoiceNumber}`, text: 'Your CERCA ride invoice is attached.', attachments: [{ filename: `${invoice.invoiceNumber.replace(/\//g, '-')}.pdf`, content: pdf, contentType: 'application/pdf' }] })
    await Invoice.updateOne({ _id: invoice._id, 'email.status': 'sending' }, { $set: { 'email.status': 'sent', 'email.sentAt': new Date(), 'email.messageId': messageId, 'email.failureReason': null } })
    return { sent: true }
  } catch (error) {
    // SMTP cannot guarantee exactly-once delivery after an ambiguous network failure.
    // Quarantine uncertain acceptance instead of automatically sending duplicate PDFs.
    const ambiguous = sending && !(error.responseCode >= 400 && error.responseCode < 600)
    const status = ambiguous ? 'ambiguous' : 'failed'
    await Invoice.updateOne({ _id: invoice._id, 'email.status': 'sending' }, { $set: { 'email.status': status, 'email.failureReason': ambiguous ? 'SMTP acceptance uncertain; operator review required' : (sending ? `SMTP rejected: ${error.responseCode}` : 'PDF or SMTP setup failed'), 'email.nextAttemptAt': new Date(Date.now() + Math.min(3600000, 60000 * 2 ** invoice.email.attempts)) } })
    return { sent: false, status }
  }
}
module.exports = { requestResend, deliverInvoice }
