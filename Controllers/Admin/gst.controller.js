const mongoose = require('mongoose')
const Settings = require('../../Models/Admin/settings.modal')
const Invoice = require('../../Models/User/invoice.model')
const Note = require('../../Models/User/invoiceNote.model')
const AppError = require('../../utils/errors/AppError')
const asyncHandler = require('../../utils/errors/asyncHandler')
const { validateConfiguration } = require('../../utils/gst/configuration')
const { calculateGst } = require('../../utils/gst/calculation')
const { allocateInvoiceNumber } = require('../../utils/invoice.service')
const { requestResend } = require('../../utils/invoiceEmail.service')

exports.config = asyncHandler(async (req, res) => {
  const settings = await Settings.findOne().select('gstInvoicing').lean()
  res.json({ success: true, data: settings?.gstInvoicing || { revision: 0, versions: [] }, runtimeEnabled: process.env.GST_CALCULATIONS_ENABLED === 'true' })
})
exports.publish = asyncHandler(async (req, res) => {
  const config = validateConfiguration(req.body.config)
  const effectiveFrom = new Date(req.body.effectiveFrom)
  if (!Number.isFinite(effectiveFrom.getTime()) || effectiveFrom.getTime() < Date.now()) throw new AppError('Use a future effectiveFrom; retroactive GST changes are forbidden', 400)
  if (!Number.isInteger(req.body.expectedRevision) || req.body.expectedRevision < 0) throw new AppError('expectedRevision is required', 400)
  const settings = await Settings.findOne().select('gstInvoicing')
  if (!settings) throw new AppError('Configure base Settings first', 409)
  if (settings.gstInvoicing?.versions?.some(c => new Date(c.effectiveFrom) >= effectiveFrom)) throw new AppError('Effective dates must increase monotonically', 409)
  const revision = req.body.expectedRevision
  const version = { ...config, version: revision + 1, effectiveFrom, approvedBy: String(req.adminId), createdAt: new Date() }
  const match = revision === 0 ? { $or: [{ 'gstInvoicing.revision': 0 }, { 'gstInvoicing.revision': { $exists: false } }] } : { 'gstInvoicing.revision': revision }
  const result = await Settings.updateOne({ _id: settings._id, ...match }, { $push: { 'gstInvoicing.versions': version }, $inc: { 'gstInvoicing.revision': 1 } })
  if (!result.modifiedCount) throw new AppError('Settings version changed; reload', 409)
  res.status(201).json({ success: true, data: version })
})
function filterFrom(query) {
  const filter = {}
  if (query.billingType !== undefined) {
    if (!['personal', 'business'].includes(query.billingType)) throw new AppError('Invalid billingType', 400)
    filter.billingType = query.billingType === 'personal' ? { $in: ['personal', null] } : 'business'
  }
  if (query.emailStatus !== undefined) {
    if (!['pending', 'sending', 'sent', 'failed', 'ambiguous', 'disabled'].includes(query.emailStatus)) throw new AppError('Invalid emailStatus', 400)
    filter['email.status'] = query.emailStatus
  }
  for (const [name, op] of [['from', '$gte'], ['to', '$lt']]) if (query[name] !== undefined) {
    const date = typeof query[name] === 'string' ? new Date(query[name]) : new Date(NaN)
    if (!Number.isFinite(date.getTime())) throw new AppError(`Invalid ${name} date`, 400)
    filter.issuedAt = { ...filter.issuedAt, [op]: date }
  }
  if (filter.issuedAt?.$gte >= filter.issuedAt?.$lt) throw new AppError('Invalid date range', 400)
  return filter
}
exports.list = asyncHandler(async (req, res) => {
  const filter = filterFrom(req.query)
  const page = Number(req.query.page || 1), limit = Number(req.query.limit || 50)
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new AppError('Invalid pagination', 400)
  const [data, total] = await Promise.all([Invoice.find(filter).sort({ issuedAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(), Invoice.countDocuments(filter)])
  res.json({ success: true, data, pagination: { page, limit, total } })
})
exports.report = asyncHandler(async (req, res) => {
  const filter = { ...filterFrom(req.query), 'taxSnapshot.version': { $exists: true } }
  const sums = Object.fromEntries(['taxablePaise', 'nonTaxablePaise', 'cgstPaise', 'sgstPaise', 'utgstPaise', 'igstPaise', 'taxPaise', 'totalPaise'].map(k => [k, { $sum: `$taxSnapshot.${k}` }]))
  const data = await Invoice.aggregate([{ $match: filter }, { $lookup: { from: 'rides', localField: 'ride', foreignField: '_id', as: 'paymentRide' } }, { $group: { _id: { version: '$taxSnapshot.version', placeOfSupply: '$taxSnapshot.placeOfSupply' }, count: { $sum: 1 }, ...sums, collectedTaxPaise: { $sum: { $cond: [{ $eq: [{ $arrayElemAt: ['$paymentRide.paymentStatus', 0] }, 'completed'] }, '$taxSnapshot.taxPaise', 0] } } } }])
  // Report notes separately by issue date; never silently rewrite original tax liability.
  const notes = await Note.aggregate([{ $match: filter.issuedAt ? { issuedAt: filter.issuedAt } : {} }, { $group: { _id: '$kind', count: { $sum: 1 }, ...sums } }])
  res.json({ success: true, basis: 'issued_invoices_with_fully_paid_tax_separately', data, notes, noteFilterScope: 'issue_date_only', collectionScope: 'Current completed payment status only; partial collections/refunds and note reconciliation require accounting review' })
})
const csv = value => `"${String(value ?? '').replace(/^[=+@\-\t\r]/, "'$&").replace(/"/g, '""')}"`
exports.csv = asyncHandler(async (req, res) => {
  const rows = await Invoice.find(filterFrom(req.query)).sort({ issuedAt: 1 }).limit(10001).lean()
  if (rows.length > 10000) throw new AppError('Narrow date range; export limit is 10000 invoices', 400)
  const keys = ['taxablePaise', 'cgstPaise', 'sgstPaise', 'utgstPaise', 'igstPaise', 'taxPaise', 'totalPaise']
  const lines = [['invoiceNumber', 'issuedAt', 'billingType', 'recipientGstin', ...keys].join(',')]
  for (const row of rows) lines.push([row.invoiceNumber, row.issuedAt.toISOString(), row.billingType, row.businessSnapshot?.gstin, ...keys.map(k => row.taxSnapshot?.[k] ?? '')].map(csv).join(','))
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="gst-invoices.csv"', 'Cache-Control': 'private, no-store' }).send(lines.join('\r\n'))
})
exports.retry = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.invoiceId)) throw new AppError('Invalid invoice ID', 400)
  const invoice = await requestResend(req.params.invoiceId, { allowAmbiguous: req.body.confirmDeliveryUnsent === true })
  res.status(202).json({ success: true, data: { invoiceId: invoice._id, status: 'pending' } })
})
exports.notes = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.invoiceId)) throw new AppError('Invalid invoice ID', 400)
  res.json({ success: true, data: await Note.find({ invoice: req.params.invoiceId }).sort({ issuedAt: 1 }).lean() })
})
exports.createNote = asyncHandler(async (req, res) => {
  const { kind, reason, lines, idempotencyKey } = req.body
  if (!mongoose.isValidObjectId(req.params.invoiceId) || !['credit', 'debit'].includes(kind) || typeof reason !== 'string' || !reason.trim() || reason.length > 1000 || !/^[a-zA-Z0-9_-]{8,100}$/.test(idempotencyKey || '') || !Array.isArray(lines) || !lines.length || lines.length > 50 || lines.some(l => !Number.isSafeInteger(l.amountPaise) || l.amountPaise <= 0)) throw new AppError('Invalid note; provide kind, reason, positive paise lines and idempotencyKey', 400)
  let result
  await mongoose.connection.transaction(async session => {
    result = await Note.findOne({ idempotencyKey }).session(session)
    if (result) {
      if (String(result.invoice) !== req.params.invoiceId || result.kind !== kind || result.reason !== reason || JSON.stringify(result.taxSnapshot.lines.map(l => ({ code: l.code, amountPaise: l.amountPaise }))) !== JSON.stringify(lines.map(l => ({ code: l.code, amountPaise: l.amountPaise })))) throw new AppError('Idempotency key reused with different note', 409)
      return
    }
    const invoice = await Invoice.findOneAndUpdate({ _id: req.params.invoiceId }, { $inc: { noteRevision: 1 } }, { new: true, session })
    if (!invoice?.taxConfigSnapshot) throw new AppError('Original GST invoice required', 409)
    const tax = calculateGst({ lines: lines.map(l => ({ code: l.code, amountPaise: l.amountPaise })), config: invoice.taxConfigSnapshot, rideType: invoice.rentalSnapshot ? 'rental' : 'normal', placeOfSupply: invoice.taxSnapshot.placeOfSupply })
    const prior = await Note.find({ invoice: invoice._id }).session(session).lean()
    if (kind === 'credit') {
      const available = invoice.taxSnapshot.totalPaise + prior.reduce((sum, note) => sum + (note.kind === 'debit' ? 1 : -1) * note.taxSnapshot.totalPaise, 0)
      if (tax.totalPaise > available) throw new AppError('Credit exceeds remaining invoice value', 409)
      const availableByCode = new Map()
      const accumulate = (snapshot, sign) => { for (const line of snapshot.lines) availableByCode.set(line.code, (availableByCode.get(line.code) || 0) + sign * line.amountPaise) }
      accumulate(invoice.taxSnapshot, 1)
      for (const note of prior) accumulate(note.taxSnapshot, note.kind === 'debit' ? 1 : -1)
      for (const line of tax.lines) {
        const remaining = (availableByCode.get(line.code) || 0) - line.amountPaise
        if (remaining < 0) throw new AppError('Credit exceeds remaining component value', 409)
        availableByCode.set(line.code, remaining)
      }
    }
    const number = await allocateInvoiceNumber(new Date(), invoice.taxConfigSnapshot.numbering, kind === 'credit' ? 'C' : 'D')
    ;[result] = await Note.create([{ invoice: invoice._id, number, idempotencyKey, kind, reason, taxSnapshot: tax, issuedAt: new Date(), issuedBy: req.adminId }], { session })
  })
  res.status(201).json({ success: true, data: result })
})
exports.filterFrom = filterFrom
exports.downloadNote = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.invoiceId) || !mongoose.isValidObjectId(req.params.noteId)) throw new AppError('Invalid note ID', 400)
  const invoice = await Invoice.findById(req.params.invoiceId)
  const note = await Note.findOne({ _id: req.params.noteId, invoice: req.params.invoiceId })
  if (!invoice || !note) throw new AppError('Note not found', 404)
  const pdf = await require('../../utils/invoiceNotePdf').generateNotePdf(invoice, note)
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${note.number.replace(/\//g, '-')}.pdf"`, 'Cache-Control': 'private, no-store' }).send(pdf)
})
