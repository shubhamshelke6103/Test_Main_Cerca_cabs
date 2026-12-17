const express = require('express');
const {
  listPayments,
  refundPayment,
  listPayouts,
  processPayout,
  listVendorPayouts,
  processVendorPayout,
} = require('../../Controllers/Admin/payments.controller');
const { authenticateAdmin, requireRole } = require('../../utils/adminAuth');

const router = express.Router();

router.use(authenticateAdmin);
router.get('/payments', listPayments);
router.post('/payments/refund', refundPayment);
router.get('/payments/payouts', listPayouts);
router.patch('/payments/payouts/:id/process', requireRole(['ADMIN']), processPayout);
router.get('/payments/vendor-payouts', listVendorPayouts);
router.patch('/payments/vendor-payouts/:id/process', processVendorPayout);

module.exports = router;

