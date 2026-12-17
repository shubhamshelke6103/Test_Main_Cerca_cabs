const express = require('express');
const router = express.Router();
const { financialDriverAuth } = require('../../middleware/driverFinancialAuth');
router.use('/:driverId/payout', financialDriverAuth);
const {
  getAvailableBalance,
  requestPayout,
  getPayoutHistory,
  getPayoutById,
  updateBankAccount,
  getBankAccount,
} = require('../../Controllers/Driver/payout.controller');

/**
 * @route   GET /api/drivers/:driverId/payout/available-balance
 * @desc    Get available balance for payout
 */
router.get('/:driverId/payout/available-balance', getAvailableBalance);

/**
 * @route   POST /api/drivers/:driverId/payout/request
 * @desc    Request payout
 */
router.post('/:driverId/payout/request', requestPayout);
router.post('/:driverId/payout/:payoutId/cancel', async (req, res, next) => {
  try {
    const payout = await require('../../utils/driverAutoSettlement.service').transitionPayout(req.params.payoutId, 'CANCELLED', {}, req.driverId);
    res.json({ success: true, data: { payout } });
  } catch (error) { next(error); }
});

/**
 * @route   GET /api/drivers/:driverId/payout/history
 * @desc    Get payout history
 */
router.get('/:driverId/payout/history', getPayoutHistory);

/**
 * @route   GET /api/drivers/:driverId/payout/bank-account
 * @desc    Get bank account
 */
router.get('/:driverId/payout/bank-account', getBankAccount);

/**
 * @route   PUT /api/drivers/:driverId/payout/bank-account
 * @desc    Update bank account
 */
router.put('/:driverId/payout/bank-account', updateBankAccount);

/**
 * @route   GET /api/drivers/:driverId/payout/:payoutId
 * @desc    Get payout by ID
 */
router.get('/:driverId/payout/:payoutId', getPayoutById);

module.exports = router;

