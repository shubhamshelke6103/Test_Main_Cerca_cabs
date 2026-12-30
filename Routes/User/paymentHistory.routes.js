const express = require('express')
const { authenticateUser } = require('../../utils/userAuth')
const {
  downloadRideInvoice,
  getPaymentHistory,
  getRideInvoice
} = require('../../Controllers/User/paymentHistory.controller')

const router = express.Router()

router.use(authenticateUser)
const business = require('../../Controllers/User/businessProfile.controller')
const rateLimit = require('express-rate-limit')
router.get('/business-profile', business.get)
router.put('/business-profile', business.put)
router.patch('/business-profile/status', business.status)
router.post('/business-profile/verify-gstin', rateLimit({ windowMs: 3600000, max: 10, keyGenerator: req => req.userId }), business.verify)
router.get('/payments/history', getPaymentHistory)
router.get('/rides/:rideId/invoice/download', downloadRideInvoice)
router.get('/rides/:rideId/invoice', getRideInvoice)
router.get('/rides/:rideId/invoice/notes/:noteId/download', require('../../utils/errors/asyncHandler')(async (req, res) => {
  const { invoice } = await require('../../Controllers/User/paymentHistory.controller').getOwnedRideAndInvoice(req.params.rideId, req.userId)
  const mongoose = require('mongoose')
  const AppError = require('../../utils/errors/AppError')
  if (!mongoose.isValidObjectId(req.params.noteId)) throw new AppError('Note not found', 404)
  const note = await require('../../Models/User/invoiceNote.model').findOne({ _id: req.params.noteId, invoice: invoice._id })
  if (!note) throw new AppError('Note not found', 404)
  const pdf = await require('../../utils/invoiceNotePdf').generateNotePdf(invoice, note)
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${note.number.replace(/\//g, '-')}.pdf"`, 'Cache-Control': 'private, no-store' }).send(pdf)
}))
router.post('/rides/:rideId/invoice/resend', rateLimit({ windowMs: 3600000, max: 5, keyGenerator: req => req.userId }), require('../../utils/errors/asyncHandler')(async (req, res) => {
  const { invoice } = await require('../../Controllers/User/paymentHistory.controller').getOwnedRideAndInvoice(req.params.rideId, req.userId)
  await require('../../utils/invoiceEmail.service').requestResend(invoice._id)
  res.status(202).json({ success: true, data: { status: 'pending' } })
}))

module.exports = router
