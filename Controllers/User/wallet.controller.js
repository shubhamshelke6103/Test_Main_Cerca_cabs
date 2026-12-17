const User = require('../../Models/User/user.model');
const WalletTransaction = require('../../Models/User/walletTransaction.model');
const logger = require('../../utils/logger');
const AppError = require('../../utils/errors/AppError');
const asyncHandler = require('../../utils/errors/asyncHandler');

const getUserOrThrow = async (userId) => {
  const user = await User.findById(userId);
  if (!user) {
    throw new AppError('User not found', 404, {
      code: 'USER_NOT_FOUND',
    });
  }
  return user;
};

const getUserWallet = asyncHandler(async (req, res) => {
  const { userId } = req.params;

  const user = await User.findById(userId).select('walletBalance fullName email phoneNumber');
  if (!user) {
    throw new AppError('User not found', 404, {
      code: 'USER_NOT_FOUND',
    });
  }

  res.status(200).json({
    success: true,
    data: {
      userId: user._id,
      walletBalance: user.walletBalance || 0,
      currency: 'INR',
      user: {
        name: user.fullName,
        email: user.email,
        phone: user.phoneNumber,
      },
    },
  });
});

const getWalletTransactions = asyncHandler(async (req, res) => {
  const { userId } = req.params;
  const {
    page = 1,
    limit = 20,
    transactionType,
    status,
    startDate,
    endDate,
  } = req.query;

  const user = await getUserOrThrow(userId);

  const query = { user: userId };
  if (transactionType) {
    query.transactionType = transactionType;
  }
  if (status) {
    query.status = status;
  }
  if (startDate || endDate) {
    query.createdAt = {};
    if (startDate) {
      query.createdAt.$gte = new Date(startDate);
    }
    if (endDate) {
      query.createdAt.$lte = new Date(endDate);
    }
  }

  const parsedPage = parseInt(page, 10);
  const parsedLimit = parseInt(limit, 10);
  const skip = (parsedPage - 1) * parsedLimit;

  const transactions = await WalletTransaction.find(query)
    .populate('relatedRide', 'pickupAddress dropoffAddress fare status')
    .populate('adjustedBy', 'fullName email')
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(parsedLimit);

  const totalTransactions = await WalletTransaction.countDocuments(query);

  const summary = await WalletTransaction.aggregate([
    { $match: query },
    {
      $group: {
        _id: null,
        totalCredits: {
          $sum: {
            $cond: [
              { $in: ['$transactionType', ['TOP_UP', 'REFUND', 'BONUS', 'REFERRAL_REWARD', 'PROMO_CREDIT', 'ADMIN_ADJUSTMENT']] },
              '$amount',
              0,
            ],
          },
        },
        totalDebits: {
          $sum: {
            $cond: [
              { $in: ['$transactionType', ['RIDE_PAYMENT', 'WITHDRAWAL', 'CANCELLATION_FEE']] },
              '$amount',
              0,
            ],
          },
        },
      },
    },
  ]);

  res.status(200).json({
    success: true,
    data: {
      transactions,
      pagination: {
        currentPage: parsedPage,
        totalPages: Math.ceil(totalTransactions / parsedLimit),
        totalTransactions,
        limit: parsedLimit,
      },
      summary: summary[0] || { totalCredits: 0, totalDebits: 0 },
      currentBalance: user.walletBalance || 0,
    },
  });
});

const topUpWallet = asyncHandler(async (req, res) => {
  const { userId } = req.params;
  const { amount, paymentGatewayTransactionId, description } = req.body;
  if (!Number.isFinite(Number(amount)) || Number(amount) < 10 || Number(amount) > 50000) throw new AppError('Top-up must be between Rs10 and Rs50000', 400, { code: 'INVALID_TOPUP_AMOUNT' });
  const service = require('../../utils/customerPaymentPurpose');
  const payment = await service.verifyCustomerPayment(paymentGatewayTransactionId, amount);
  const data = await service.creditCapturedWalletTopup(userId, payment, description);
  res.json({ success: true, message: 'Wallet topped up successfully', data });
});

const deductFromWallet = asyncHandler(async (req, res) => {
  const { userId } = req.params;
  const { amount, rideId, description } = req.body;

  if (!amount || amount <= 0) {
    throw new AppError('Invalid amount', 400, {
      code: 'INVALID_DEDUCTION_AMOUNT',
    });
  }

  const user = await getUserOrThrow(userId);
  const balanceBefore = user.walletBalance || 0;

  if (balanceBefore < amount) {
    throw new AppError('Insufficient wallet balance', 400, {
      code: 'INSUFFICIENT_WALLET_BALANCE',
      details: {
        required: amount,
        available: balanceBefore,
        shortfall: amount - balanceBefore,
      },
    });
  }

  const balanceAfter = balanceBefore - amount;

  const transaction = await WalletTransaction.create({
    user: userId,
    transactionType: 'RIDE_PAYMENT',
    amount,
    balanceBefore,
    balanceAfter,
    relatedRide: rideId,
    paymentMethod: 'WALLET',
    status: 'COMPLETED',
    description: description || `Ride payment of Rs${amount}`,
  });

  user.walletBalance = balanceAfter;
  await user.save();

  logger.info(`Wallet deduction successful - User: ${userId}, Amount: Rs${amount}, New Balance: Rs${balanceAfter}`);

  res.status(200).json({
    success: true,
    message: 'Amount deducted successfully',
    data: {
      transaction,
      newBalance: balanceAfter,
      previousBalance: balanceBefore,
    },
  });
});

const refundToWallet = asyncHandler(async (req, res) => {
  const { userId } = req.params;
  const { amount, rideId, reason, description } = req.body;

  if (!amount || amount <= 0) {
    throw new AppError('Invalid refund amount', 400, {
      code: 'INVALID_REFUND_AMOUNT',
    });
  }

  const user = await getUserOrThrow(userId);
  const balanceBefore = user.walletBalance || 0;
  const balanceAfter = balanceBefore + amount;

  const transaction = await WalletTransaction.create({
    user: userId,
    transactionType: 'REFUND',
    amount,
    balanceBefore,
    balanceAfter,
    relatedRide: rideId,
    paymentMethod: 'WALLET',
    status: 'COMPLETED',
    description: description || `Refund of Rs${amount}${reason ? ` - ${reason}` : ''}`,
    metadata: {
      refundReason: reason,
    },
  });

  user.walletBalance = balanceAfter;
  await user.save();

  logger.info(`Wallet refund successful - User: ${userId}, Amount: Rs${amount}, New Balance: Rs${balanceAfter}`);

  res.status(200).json({
    success: true,
    message: 'Refund processed successfully',
    data: {
      transaction,
      newBalance: balanceAfter,
      previousBalance: balanceBefore,
    },
  });
});

const requestWithdrawal = asyncHandler(async (req, res) => {
  const { userId } = req.params;
  const {
    amount,
    bankAccountNumber,
    ifscCode,
    accountHolderName,
    bankName,
    description,
  } = req.body;

  if (!amount || amount <= 0) {
    throw new AppError('Invalid withdrawal amount', 400, {
      code: 'INVALID_WITHDRAWAL_AMOUNT',
    });
  }
  if (amount < 100) {
    throw new AppError('Minimum withdrawal amount is Rs100', 400, {
      code: 'MIN_WITHDRAWAL_NOT_MET',
    });
  }
  if (!bankAccountNumber || !ifscCode || !accountHolderName || !bankName) {
    throw new AppError('Bank account details are required', 400, {
      code: 'BANK_DETAILS_REQUIRED',
    });
  }

  const user = await getUserOrThrow(userId);
  const balanceBefore = user.walletBalance || 0;

  if (balanceBefore < amount) {
    throw new AppError('Insufficient wallet balance', 400, {
      code: 'INSUFFICIENT_WALLET_BALANCE',
      details: {
        required: amount,
        available: balanceBefore,
      },
    });
  }

  const balanceAfter = balanceBefore - amount;

  const transaction = await WalletTransaction.create({
    user: userId,
    transactionType: 'WITHDRAWAL',
    amount,
    balanceBefore,
    balanceAfter,
    paymentMethod: 'NETBANKING',
    status: 'PENDING',
    description: description || `Withdrawal request of Rs${amount}`,
    withdrawalRequest: {
      bankAccountNumber,
      ifscCode,
      accountHolderName,
      bankName,
      requestedAt: new Date(),
    },
  });

  user.walletBalance = balanceAfter;
  await user.save();

  logger.info(`Withdrawal request created - User: ${userId}, Amount: Rs${amount}, Transaction: ${transaction._id}`);

  res.status(200).json({
    success: true,
    message: 'Withdrawal request submitted successfully. It will be processed within 3-5 business days.',
    data: {
      transaction,
      newBalance: balanceAfter,
      previousBalance: balanceBefore,
    },
  });
});

const getWalletTransactionById = asyncHandler(async (req, res) => {
  const { userId, transactionId } = req.params;

  const transaction = await WalletTransaction.findOne({
    _id: transactionId,
    user: userId,
  })
    .populate('relatedRide', 'pickupAddress dropoffAddress fare status')
    .populate('adjustedBy', 'fullName email')
    .populate('withdrawalRequest.processedBy', 'fullName email');

  if (!transaction) {
    throw new AppError('Transaction not found', 404, {
      code: 'TRANSACTION_NOT_FOUND',
    });
  }

  res.status(200).json({
    success: true,
    data: {
      transaction,
    },
  });
});

const getWalletStatistics = asyncHandler(async (req, res) => {
  const { userId } = req.params;
  const { startDate, endDate } = req.query;

  const user = await getUserOrThrow(userId);

  const dateFilter = { user: userId };
  if (startDate || endDate) {
    dateFilter.createdAt = {};
    if (startDate) {
      dateFilter.createdAt.$gte = new Date(startDate);
    }
    if (endDate) {
      dateFilter.createdAt.$lte = new Date(endDate);
    }
  }

  const stats = await WalletTransaction.aggregate([
    { $match: dateFilter },
    {
      $group: {
        _id: null,
        totalTopUps: {
          $sum: {
            $cond: [{ $eq: ['$transactionType', 'TOP_UP'] }, '$amount', 0],
          },
        },
        totalRidePayments: {
          $sum: {
            $cond: [{ $eq: ['$transactionType', 'RIDE_PAYMENT'] }, '$amount', 0],
          },
        },
        totalRefunds: {
          $sum: {
            $cond: [{ $eq: ['$transactionType', 'REFUND'] }, '$amount', 0],
          },
        },
        totalBonuses: {
          $sum: {
            $cond: [{ $eq: ['$transactionType', 'BONUS'] }, '$amount', 0],
          },
        },
        totalWithdrawals: {
          $sum: {
            $cond: [{ $eq: ['$transactionType', 'WITHDRAWAL'] }, '$amount', 0],
          },
        },
        transactionCount: { $sum: 1 },
      },
    },
  ]);

  const transactionsByType = await WalletTransaction.aggregate([
    { $match: dateFilter },
    {
      $group: {
        _id: '$transactionType',
        count: { $sum: 1 },
        totalAmount: { $sum: '$amount' },
      },
    },
  ]);

  const monthlyBreakdown = await WalletTransaction.aggregate([
    { $match: dateFilter },
    {
      $group: {
        _id: {
          year: { $year: '$createdAt' },
          month: { $month: '$createdAt' },
        },
        credits: {
          $sum: {
            $cond: [
              { $in: ['$transactionType', ['TOP_UP', 'REFUND', 'BONUS', 'REFERRAL_REWARD', 'PROMO_CREDIT']] },
              '$amount',
              0,
            ],
          },
        },
        debits: {
          $sum: {
            $cond: [
              { $in: ['$transactionType', ['RIDE_PAYMENT', 'WITHDRAWAL', 'CANCELLATION_FEE']] },
              '$amount',
              0,
            ],
          },
        },
      },
    },
    { $sort: { '_id.year': -1, '_id.month': -1 } },
  ]);

  res.status(200).json({
    success: true,
    data: {
      currentBalance: user.walletBalance || 0,
      statistics: stats[0] || {
        totalTopUps: 0,
        totalRidePayments: 0,
        totalRefunds: 0,
        totalBonuses: 0,
        totalWithdrawals: 0,
        transactionCount: 0,
      },
      transactionsByType,
      monthlyBreakdown,
    },
  });
});

const processHybridPayment = asyncHandler(async (req, res) => {
  const { userId } = req.params;
  const { rideId, totalAmount, walletAmount, razorpayPaymentId } = req.body;
  const { paise, paymentPaise } = require('../../utils/driverSettlementMath');
  const total = paymentPaise(totalAmount), wallet = paise(walletAmount);
  if (wallet >= total || !rideId || !razorpayPaymentId) throw new AppError('Invalid hybrid payment', 400);
  const gatewayAmount = total - wallet;
  const payment = await require('../../utils/customerPaymentPurpose').verifyCustomerPayment(razorpayPaymentId, gatewayAmount / 100);
  if (payment.notes?.userId && payment.notes.userId !== String(userId)) throw new AppError('Payment owner mismatch', 403);
  const mongoose = require('mongoose');
  const Ride = require('../../Models/Driver/ride.model');
  await require('../../utils/driverAutoSettlement.service').assertTransactionSupport();
  const data = await mongoose.connection.transaction(async session => {
    const ride = await Ride.findById(rideId).session(session);
    if (!ride || String(ride.rider) !== String(userId)) throw new AppError('Ride access denied', 403);
    if (paise(ride.fare) !== total) throw new AppError('Total does not match ride fare', 400);
    if (ride.paymentStatus === 'completed' && ride.razorpayPaymentId === razorpayPaymentId) {
      const user = await User.findById(userId).session(session);
      return { newBalance: user.walletBalance, razorpayAmount: gatewayAmount / 100, walletAmount: wallet / 100, totalAmount: total / 100, idempotent: true };
    }
    if (ride.paymentStatus === 'completed') throw new AppError('Ride is already paid', 409);
    if (await Ride.exists({ _id: { $ne: ride._id }, razorpayPaymentId }).session(session)) throw new AppError('Payment already used', 409);
    const user = await User.findOneAndUpdate({ _id: userId, walletBalance: { $gte: wallet / 100 } }, { $inc: { walletBalance: -wallet / 100 } }, { new: true, session });
    if (!user) throw new AppError('Insufficient wallet balance', 400, { code: 'INSUFFICIENT_WALLET_BALANCE' });
    let walletTransaction = null;
    if (wallet) [walletTransaction] = await WalletTransaction.create([{ user: userId, transactionType: 'RIDE_PAYMENT', amount: wallet / 100, balanceBefore: user.walletBalance + wallet / 100, balanceAfter: user.walletBalance, relatedRide: rideId, paymentMethod: 'WALLET', status: 'COMPLETED', description: 'Hybrid ride payment', metadata: { hybridPayment: true, razorpayPaymentId, totalAmount: total / 100 } }], { session });
    Object.assign(ride, { walletAmountUsed: wallet / 100, razorpayAmountPaid: gatewayAmount / 100, razorpayPaymentId, paymentStatus: 'completed', transactionId: razorpayPaymentId });
    await ride.save({ session });
    return { walletTransaction, newBalance: user.walletBalance, previousBalance: user.walletBalance + wallet / 100, razorpayAmount: gatewayAmount / 100, walletAmount: wallet / 100, totalAmount: total / 100 };
  });
  await require('../../utils/adminEarningsSettlement').syncAdminEarningsAfterRidePaid(rideId);
  res.json({ success: true, message: 'Hybrid payment processed successfully', data });
});

module.exports = {
  getUserWallet,
  getWalletTransactions,
  topUpWallet,
  deductFromWallet,
  refundToWallet,
  requestWithdrawal,
  getWalletTransactionById,
  getWalletStatistics,
  processHybridPayment,
};
