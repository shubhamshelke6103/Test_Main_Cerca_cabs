const router = require('express').Router();
const c = require('../../Controllers/Driver/settlement.controller');
const { financialDriverAuth } = require('../../middleware/driverFinancialAuth');
router.use('/:driverId/settlements', financialDriverAuth);
router.get('/:driverId/settlements/summary', c.summary);
router.get('/:driverId/settlements/history', c.history);
router.get('/:driverId/settlements/:settlementId/receipt', c.receipt);
router.get('/:driverId/settlements/:settlementId', c.detail);
module.exports = router;
