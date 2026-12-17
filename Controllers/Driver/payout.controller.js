const Driver = require('../../Models/Driver/driver.model');
const Payout = require('../../Models/Driver/payout.model');
const Settings = require('../../Models/Admin/settings.modal');
const logger = require('../../utils/logger');
const {
  fetchDriverNetSettlement,
  listUnpaidOnlineEarningsSortedForPayout,
} = require('../../utils/driverNetSettlementBalance');

/**
 * @desc    Get driver's available balance for payout
 * @route   GET /api/drivers/:driverId/payout/available-balance
 */
const getAvailableBalance = async (req, res) => {
  try {
    const { driverId } = req.params;
    
    const driver = await Driver.findById(driverId);
    if (!driver) {
      return res.status(404).json({
        success: false,
        message: 'Driver not found',
      });
    }
    
    // Get settings for minimum payout threshold
    const settings = await Settings.findOne();
    const minPayoutThreshold = settings?.payoutConfigurations?.minPayoutThreshold || 500;

    const ledger = await fetchDriverNetSettlement(driverId);

    res.status(200).json({
      success: true,
      data: {
        netSettlementBalance: ledger.netSettlementBalance,
        payoutableAmount: ledger.payoutableAmount,
        cashOwedToPlatformTotal: ledger.cashOwedToPlatformTotal,
        /** Signed ledger (negative = driver owes platform cash commission). */
        availableBalance: ledger.netSettlementBalance,
        /** Tips included in non-cash (online) credit toward net only. */
        totalTips: ledger.tipsIncludedInNet,
        /** Amount driver may request to bank (non-negative). */
        totalAvailable: ledger.payoutableAmount,
        minPayoutThreshold,
        canRequestPayout: ledger.payoutableAmount >= minPayoutThreshold,
        unpaidRidesCount: ledger.unpaidOnlineEarningsCount,
      },
    });
  } catch (error) {
    logger.error('Error fetching available balance:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching available balance',
      error: error.message,
    });
  }
};

/**
 * @desc    Request payout
 * @route   POST /api/drivers/:driverId/payout/request
 */
const requestPayout = async (req, res, next) => {
  try {
    const payout = await require('../../utils/driverAutoSettlement.service').reservePayout({ driverId: req.params.driverId, amount: req.body.amount, bankAccount: req.body.bankAccount, notes: req.body.notes, idempotencyKey: req.headers['idempotency-key'] });
    res.json({ success: true, message: 'Payout request submitted successfully', data: { payout: { id: payout._id, amount: payout.amount, status: payout.status, requestedAt: payout.requestedAt, transactionReference: payout.transactionReference }, earningsBreakdown: { selectedEarnings: payout.allocations, totalSelected: payout.amount } } });
  } catch (error) { next(error); }
};

/**
 * @desc    Get payout history
 * @route   GET /api/drivers/:driverId/payout/history
 */
const getPayoutHistory = async (req, res) => {
  try {
    const { driverId } = req.params;
    const { page = 1, limit = 20, status } = req.query;
    
    const driver = await Driver.findById(driverId);
    if (!driver) {
      return res.status(404).json({
        success: false,
        message: 'Driver not found',
      });
    }
    
    const query = { driver: driverId };
    if (status) {
      query.status = status;
    }
    
    const skip = (parseInt(page) - 1) * parseInt(limit);
    
    const payouts = await Payout.find(query)
      .populate('processedBy', 'fullName email')
      .sort({ requestedAt: -1 })
      .skip(skip)
      .limit(parseInt(limit));
    
    const totalPayouts = await Payout.countDocuments(query);
    
    // Calculate statistics
    const allPayouts = await Payout.find({ driver: driverId });
    const totalPayoutAmount = allPayouts
      .filter(p => p.status === 'COMPLETED')
      .reduce((sum, p) => sum + (p.amount || 0), 0);
    
    const pendingPayouts = allPayouts.filter(p => p.status === 'PENDING' || p.status === 'PROCESSING');
    const pendingAmount = pendingPayouts.reduce((sum, p) => sum + (p.amount || 0), 0);
    
    res.status(200).json({
      success: true,
      data: {
        payouts,
        pagination: {
          currentPage: parseInt(page),
          totalPages: Math.ceil(totalPayouts / parseInt(limit)),
          totalPayouts,
          limit: parseInt(limit),
        },
        statistics: {
          totalPayoutAmount: Math.round(totalPayoutAmount * 100) / 100,
          totalPayouts: allPayouts.filter(p => p.status === 'COMPLETED').length,
          pendingAmount: Math.round(pendingAmount * 100) / 100,
          pendingCount: pendingPayouts.length,
        },
      },
    });
  } catch (error) {
    logger.error('Error fetching payout history:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching payout history',
      error: error.message,
    });
  }
};

/**
 * @desc    Get payout by ID
 * @route   GET /api/drivers/:driverId/payout/:payoutId
 */
const getPayoutById = async (req, res) => {
  try {
    const { driverId, payoutId } = req.params;
    
    const payout = await Payout.findOne({
      _id: payoutId,
      driver: driverId,
    })
      .populate('processedBy', 'fullName email')
      .populate('relatedEarnings');
    
    if (!payout) {
      return res.status(404).json({
        success: false,
        message: 'Payout not found',
      });
    }
    
    res.status(200).json({
      success: true,
      data: { payout },
    });
  } catch (error) {
    logger.error('Error fetching payout:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching payout',
      error: error.message,
    });
  }
};

/**
 * @desc    Update bank account
 * @route   PUT /api/drivers/:driverId/payout/bank-account
 */
const updateBankAccount = async (req, res) => {
  try {
    const { driverId } = req.params;
    const { bankAccount } = req.body;
    
    if (!bankAccount || !bankAccount.accountNumber || !bankAccount.ifscCode || 
        !bankAccount.accountHolderName || !bankAccount.bankName) {
      return res.status(400).json({
        success: false,
        message: 'All bank account fields are required',
      });
    }
    
    const driver = await Driver.findById(driverId);
    if (!driver) {
      return res.status(404).json({
        success: false,
        message: 'Driver not found',
      });
    }
    
    driver.bankAccount = bankAccount;
    await driver.save();
    
    logger.info(`Bank account updated for driver: ${driverId}`);
    
    res.status(200).json({
      success: true,
      message: 'Bank account updated successfully',
      data: {
        bankAccount: driver.bankAccount,
      },
    });
  } catch (error) {
    logger.error('Error updating bank account:', error);
    res.status(500).json({
      success: false,
      message: 'Error updating bank account',
      error: error.message,
    });
  }
};

/**
 * @desc    Get bank account
 * @route   GET /api/drivers/:driverId/payout/bank-account
 */
const getBankAccount = async (req, res) => {
  try {
    const { driverId } = req.params;
    
    const driver = await Driver.findById(driverId).select('bankAccount');
    if (!driver) {
      return res.status(404).json({
        success: false,
        message: 'Driver not found',
      });
    }
    
    res.status(200).json({
      success: true,
      data: {
        bankAccount: driver.bankAccount || null,
      },
    });
  } catch (error) {
    logger.error('Error fetching bank account:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching bank account',
      error: error.message,
    });
  }
};

module.exports = {
  getAvailableBalance,
  requestPayout,
  getPayoutHistory,
  getPayoutById,
  updateBankAccount,
  getBankAccount,
};

