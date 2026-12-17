const express = require('express')
const { authenticateUser } = require('../../utils/userAuth')
const {
  downloadRideInvoice,
  getPaymentHistory,
  getRideInvoice
} = require('../../Controllers/User/paymentHistory.controller')

const router = express.Router()

router.use(authenticateUser)
router.get('/payments/history', getPaymentHistory)
router.get('/rides/:rideId/invoice/download', downloadRideInvoice)
router.get('/rides/:rideId/invoice', getRideInvoice)

module.exports = router
