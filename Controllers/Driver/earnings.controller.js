const Driver = require('../../Models/Driver/driver.model');
const AdminEarnings = require('../../Models/Admin/adminEarnings.model');
const Ride = require('../../Models/Driver/ride.model');
const logger = require('../../utils/logger');
const { fetchDriverNetSettlement } = require('../../utils/driverNetSettlementBalance');
const {
  createDriverDuesOrder,
  verifyAndSettleDriverDues,
} = require('../../utils/driverCashSettlement.service');

const roundMoney = (value) => Math.round(Number(value) * 100) / 100;

const positiveNumber = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/**
 * Surface existing GPS/fare fields for driver earnings UI.
 * Does not change commission or payout math.
 */
const buildRideDistanceEarnings = (ride) => {
  if (!ride || typeof ride !== 'object') {
    return {
      actualDistanceInKm: null,
      estimatedDistanceInKm: null,
      tripDistanceInKm: null,
      actualDistanceSource: null,
      usedEstimatedDistance: true,
      perKmRate: null,
      distanceFare: null,
      bookingDistanceFare: null,
      distanceFareAdjustment: null,
    };
  }

  const actualDistanceInKm = positiveNumber(ride.actualDistanceInKm);
  const estimatedDistanceInKm =
    positiveNumber(ride.estimatedDistanceInKm) ||
    positiveNumber(ride.distanceInKm);
  const usedEstimatedDistance = actualDistanceInKm == null;
  const tripDistanceInKm = actualDistanceInKm || estimatedDistanceInKm;
  const fareBreakdown = ride.fareBreakdown || {};
  const distanceFare =
    fareBreakdown.distanceFare != null && Number.isFinite(Number(fareBreakdown.distanceFare))
      ? roundMoney(fareBreakdown.distanceFare)
      : null;

  const tiers = Array.isArray(fareBreakdown.distanceTierBreakdown)
    ? fareBreakdown.distanceTierBreakdown
    : [];
  let perKmRate = null;
  if (tiers.length === 1 && positiveNumber(tiers[0].ratePerKm)) {
    perKmRate = roundMoney(tiers[0].ratePerKm);
  } else if (distanceFare != null && tripDistanceInKm) {
    perKmRate = roundMoney(distanceFare / tripDistanceInKm);
  }

  let bookingDistanceFare = null;
  if (perKmRate != null && estimatedDistanceInKm) {
    bookingDistanceFare = roundMoney(estimatedDistanceInKm * perKmRate);
  } else if (
    fareBreakdown.rawDistanceFare != null &&
    Number.isFinite(Number(fareBreakdown.rawDistanceFare)) &&
    usedEstimatedDistance
  ) {
    bookingDistanceFare = roundMoney(fareBreakdown.rawDistanceFare);
  }

  const distanceFareAdjustment =
    distanceFare != null && bookingDistanceFare != null
      ? roundMoney(distanceFare - bookingDistanceFare)
      : null;

  return {
    actualDistanceInKm,
    estimatedDistanceInKm,
    tripDistanceInKm,
    actualDistanceSource: ride.actualDistanceSource || (usedEstimatedDistance ? 'estimated_fallback' : null),
    usedEstimatedDistance,
    perKmRate,
    distanceFare,
    bookingDistanceFare,
    distanceFareAdjustment,
  };
};

/**
 * @desc    Get driver earnings dashboard
 * @route   GET /api/drivers/:driverId/earnings
 */
const getDriverEarnings = async (req, res) => {
  try {
    const { driverId } = req.params;
    const { 
      period = 'all', // 'today', 'week', 'month', 'year', 'all'
      startDate,
      endDate,
      sort = 'rideDate', // 'rideDate', 'grossFare', 'driverEarning'
      order = 'desc', // 'asc', 'desc'
    } = req.query;
    
    logger.info(`getDriverEarnings: Fetching earnings for driverId: ${driverId}`, {
      period,
      startDate,
      endDate
    });
    
    // Verify driver exists
    const driver = await Driver.findById(driverId);
    if (!driver) {
      logger.warn(`getDriverEarnings: Driver not found - driverId: ${driverId}`);
      return res.status(404).json({
        success: false,
        message: 'Driver not found',
      });
    }
    
    logger.info(`getDriverEarnings: Driver found - driverId: ${driverId}, name: ${driver.fullName || 'N/A'}`);
    
    // Build date filter
    const dateFilter = { driverId };
    let periodStart, periodEnd;
    
    if (startDate && endDate) {
      dateFilter.rideDate = {
        $gte: new Date(startDate),
        $lte: new Date(endDate),
      };
      periodStart = new Date(startDate);
      periodEnd = new Date(endDate);
      logger.info(`getDriverEarnings: Custom date range - start: ${periodStart.toISOString()}, end: ${periodEnd.toISOString()}`);
    } else {
      const now = new Date();
      switch (period) {
        case 'today': {
          // Do not mutate now - use explicit constructor for start/end of today
          periodStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
          periodEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
          dateFilter.rideDate = { $gte: periodStart, $lte: periodEnd };
          break;
        }
        case 'week': {
          periodStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7, 0, 0, 0, 0);
          periodEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
          dateFilter.rideDate = { $gte: periodStart, $lte: periodEnd };
          break;
        }
        case 'month':
          periodStart = new Date(now.getFullYear(), now.getMonth(), 1);
          periodStart.setHours(0, 0, 0, 0);
          periodEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0);
          periodEnd.setHours(23, 59, 59, 999);
          dateFilter.rideDate = { $gte: periodStart, $lte: periodEnd };
          break;
        case 'year':
          periodStart = new Date(now.getFullYear(), 0, 1);
          periodStart.setHours(0, 0, 0, 0);
          periodEnd = new Date(now.getFullYear(), 11, 31);
          periodEnd.setHours(23, 59, 59, 999);
          dateFilter.rideDate = { $gte: periodStart, $lte: periodEnd };
          break;
        default:
          // 'all' - no date filter
          logger.info(`getDriverEarnings: No date filter applied (period: ${period})`);
          break;
      }
      if (periodStart && periodEnd) {
        logger.info(`getDriverEarnings: Period filter - start: ${periodStart.toISOString()}, end: ${periodEnd.toISOString()}`);
      }
    }
    
    logger.info(`getDriverEarnings: Query filter:`, JSON.stringify(dateFilter, null, 2));
    
    // Sort: allow rideDate, grossFare, driverEarning; order: asc 1, desc -1
    const sortField = ['rideDate', 'grossFare', 'driverEarning'].includes(sort) ? sort : 'rideDate';
    const sortOrder = order === 'asc' ? 1 : -1;
    const sortObj = { [sortField]: sortOrder };
    
    const ledgerAllTime = await fetchDriverNetSettlement(driverId);
    // Get earnings after reconciliation so dashboard fields share a balance.
    const earnings = await AdminEarnings.find(dateFilter)
      .populate(
        'rideId',
        'fare tips discount distanceInKm estimatedDistanceInKm actualDistanceInKm actualDistanceSource pickupAddress dropoffAddress paymentMethod paymentStatus fareBreakdown'
      )
      .populate('riderId', 'fullName')
      .sort(sortObj);
    
    logger.info(`getDriverEarnings: Found ${earnings.length} earnings records for driverId: ${driverId}`);
    
    // Calculate totals
    const totalGrossEarnings = earnings.reduce((sum, e) => sum + (e.grossFare || 0), 0);
    const totalPlatformFees = earnings.reduce((sum, e) => sum + (e.platformFee || 0), 0);
    const totalDriverEarnings = earnings.reduce((sum, e) => sum + (e.driverEarning || 0), 0);
    const totalRides = earnings.length;
    
    logger.info(`getDriverEarnings: Calculated totals - totalRides: ${totalRides}, totalGrossEarnings: ₹${totalGrossEarnings}, totalDriverEarnings: ₹${totalDriverEarnings}`);
    
    // Calculate payment status totals
    const pendingEarnings = earnings.filter(e => e.paymentStatus === 'pending');
    const completedEarnings = earnings.filter(e => e.paymentStatus === 'completed');
    const totalPendingEarnings = pendingEarnings.reduce((sum, e) => sum + (e.driverEarning || 0), 0);
    const totalCompletedEarnings = completedEarnings.reduce((sum, e) => sum + (e.driverEarning || 0), 0);
    const pendingEarningsCount = pendingEarnings.length;
    const completedEarningsCount = completedEarnings.length;

    const cashOwedToPlatformTotal = earnings
      .filter((e) => e.cashPlatformReceivable?.status === 'outstanding')
      .reduce(
        (sum, e) =>
          sum + (e.cashPlatformReceivable?.amount ?? e.platformFee ?? 0),
        0
      );

    const payoutEligibleDriverTotal = earnings
      .filter(
        (e) =>
          e.paymentStatus === 'completed' &&
          e.driverPayoutEligible !== false &&
          e.cashPlatformReceivable?.status !== 'outstanding'
      )
      .reduce((sum, e) => sum + (e.driverEarning || 0), 0);
    
    logger.info(`getDriverEarnings: Payment status breakdown - pending: ${pendingEarningsCount} (₹${totalPendingEarnings}), completed: ${completedEarningsCount} (₹${totalCompletedEarnings})`);
    
    const getRideIdString = (earning) => {
      // Handle null/undefined earning
      if (!earning) {
        logger.warn('getDriverEarnings: Earning is null or undefined');
        return null;
      }
      
      // Try to get rideId value with multiple fallbacks
      let rideIdValue = null;
      if (earning.rideId) {
        if (earning.rideId._id) {
          rideIdValue = earning.rideId._id;
        } else if (earning.rideId.toString) {
          rideIdValue = earning.rideId;
        }
      }
      
      // If still no rideId, return null
      if (!rideIdValue) {
        logger.debug('getDriverEarnings: No rideId found for earning', {
          earningId: earning._id?.toString() || 'unknown',
        });
        return null;
      }
      
      // Safely convert to string
      try {
        if (typeof rideIdValue === 'string') {
          return rideIdValue;
        }
        if (rideIdValue && typeof rideIdValue.toString === 'function') {
          return rideIdValue.toString();
        }
        logger.warn('getDriverEarnings: rideIdValue is not stringifiable', {
          rideIdValue,
          type: typeof rideIdValue,
        });
        return null;
      } catch (err) {
        logger.warn('getDriverEarnings: Failed to stringify rideId', {
          rideIdValue,
          error: err?.message,
          earningId: earning._id?.toString() || 'unknown',
        });
        return null;
      }
    };

    // Calculate tips (from rides)
    const rideIds = earnings
      .map(getRideIdString)
      .filter(Boolean);
    const rides = rideIds.length > 0 
      ? await Ride.find({ _id: { $in: rideIds } }).select(
          'tips fareBreakdown distanceInKm estimatedDistanceInKm actualDistanceInKm actualDistanceSource'
        )
      : [];
    const totalTips = rides.reduce((sum, ride) => sum + (ride.tips || 0), 0);
    
    // Calculate bonuses (if any - can be added later)
    const totalBonuses = 0; // Placeholder for future bonus system
    
    // Calculate net earnings (driver earnings + tips + bonuses)
    const netEarnings = totalDriverEarnings + totalTips + totalBonuses;
    
    // Calculate averages
    const averageGrossPerRide = totalRides > 0 ? (totalGrossEarnings / totalRides) : 0;
    const averageNetPerRide = totalRides > 0 ? (netEarnings / totalRides) : 0;
    
    // Daily breakdown
    const dailyBreakdown = [];
    const dailyMap = new Map();
    
    earnings.forEach(earning => {
      const date = new Date(earning.rideDate);
      const dateKey = date.toISOString().split('T')[0];
      
      if (!dailyMap.has(dateKey)) {
        dailyMap.set(dateKey, {
          date: dateKey,
          rides: 0,
          grossEarnings: 0,
          driverEarnings: 0,
          tips: 0,
          netEarnings: 0,
        });
      }
      
      const dayData = dailyMap.get(dateKey);
      dayData.rides += 1;
      dayData.grossEarnings += earning.grossFare || 0;
      dayData.driverEarnings += earning.driverEarning || 0;
      
      // Get tips for this ride
      const rideIdString = getRideIdString(earning);
      let ride = null;
      if (rideIdString) {
        try {
          ride = rides.find(r => {
            if (!r || !r._id) return false;
            try {
              return r._id.toString() === rideIdString;
            } catch (err) {
              logger.warn('getDriverEarnings: Failed to compare rideId in daily breakdown', {
                rideId: r._id,
                error: err?.message,
              });
              return false;
            }
          });
        } catch (err) {
          logger.warn('getDriverEarnings: Error finding ride in daily breakdown', {
            rideIdString,
            error: err?.message,
          });
        }
      }
      if (ride) {
        dayData.tips += ride.tips || 0;
      }
      
      dayData.netEarnings = dayData.driverEarnings + dayData.tips;
    });
    
    dailyMap.forEach((value) => {
      dailyBreakdown.push({
        date: value.date,
        rides: value.rides,
        grossEarnings: value.grossEarnings,
        driverEarnings: value.driverEarnings,
        tips: value.tips,
        netEarnings: value.netEarnings,
      });
    });
    
    dailyBreakdown.sort((a, b) => a.date.localeCompare(b.date));
    
    // Weekly breakdown
    const weeklyBreakdown = [];
    const weeklyMap = new Map();
    
    earnings.forEach(earning => {
      const date = new Date(earning.rideDate);
      const weekStart = new Date(date);
      weekStart.setDate(date.getDate() - date.getDay());
      weekStart.setHours(0, 0, 0, 0);
      const weekKey = weekStart.toISOString().split('T')[0];
      
      if (!weeklyMap.has(weekKey)) {
        weeklyMap.set(weekKey, {
          weekStart: weekKey,
          rides: 0,
          grossEarnings: 0,
          driverEarnings: 0,
          tips: 0,
          netEarnings: 0,
        });
      }
      
      const weekData = weeklyMap.get(weekKey);
      weekData.rides += 1;
      weekData.grossEarnings += earning.grossFare || 0;
      weekData.driverEarnings += earning.driverEarning || 0;
      
      const rideIdString = getRideIdString(earning);
      let ride = null;
      if (rideIdString) {
        try {
          ride = rides.find(r => {
            if (!r || !r._id) return false;
            try {
              return r._id.toString() === rideIdString;
            } catch (err) {
              logger.warn('getDriverEarnings: Failed to compare rideId in weekly breakdown', {
                rideId: r._id,
                error: err?.message,
              });
              return false;
            }
          });
        } catch (err) {
          logger.warn('getDriverEarnings: Error finding ride in weekly breakdown', {
            rideIdString,
            error: err?.message,
          });
        }
      }
      if (ride) {
        weekData.tips += ride.tips || 0;
      }
      
      weekData.netEarnings = weekData.driverEarnings + weekData.tips;
    });
    
    weeklyMap.forEach((value) => {
      weeklyBreakdown.push({
        weekStart: value.weekStart,
        rides: value.rides,
        grossEarnings: value.grossEarnings,
        driverEarnings: value.driverEarnings,
        tips: value.tips,
        netEarnings: value.netEarnings,
      });
    });
    
    weeklyBreakdown.sort((a, b) => a.weekStart.localeCompare(b.weekStart));
    
    // Monthly breakdown
    const monthlyBreakdown = [];
    const monthlyMap = new Map();
    
    earnings.forEach(earning => {
      const date = new Date(earning.rideDate);
      const monthKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
      
      if (!monthlyMap.has(monthKey)) {
        monthlyMap.set(monthKey, {
          month: monthKey,
          rides: 0,
          grossEarnings: 0,
          driverEarnings: 0,
          tips: 0,
          netEarnings: 0,
        });
      }
      
      const monthData = monthlyMap.get(monthKey);
      monthData.rides += 1;
      monthData.grossEarnings += earning.grossFare || 0;
      monthData.driverEarnings += earning.driverEarning || 0;
      
      const rideIdString = getRideIdString(earning);
      let ride = null;
      if (rideIdString) {
        try {
          ride = rides.find(r => {
            if (!r || !r._id) return false;
            try {
              return r._id.toString() === rideIdString;
            } catch (err) {
              logger.warn('getDriverEarnings: Failed to compare rideId in monthly breakdown', {
                rideId: r._id,
                error: err?.message,
              });
              return false;
            }
          });
        } catch (err) {
          logger.warn('getDriverEarnings: Error finding ride in monthly breakdown', {
            rideIdString,
            error: err?.message,
          });
        }
      }
      if (ride) {
        monthData.tips += ride.tips || 0;
      }
      
      monthData.netEarnings = monthData.driverEarnings + monthData.tips;
    });
    
    monthlyMap.forEach((value) => {
      monthlyBreakdown.push({
        month: value.month,
        rides: value.rides,
        grossEarnings: value.grossEarnings,
        driverEarnings: value.driverEarnings,
        tips: value.tips,
        netEarnings: value.netEarnings,
      });
    });
    
    monthlyBreakdown.sort((a, b) => a.month.localeCompare(b.month));


    // Recent rides (last 10)
    const recentRides = earnings.slice(0, 10).map(earning => {
      const rideIdString = getRideIdString(earning);
      let ride = null;
      if (rideIdString) {
        try {
          ride = rides.find(r => {
            if (!r || !r._id) return false;
            try {
              return r._id.toString() === rideIdString;
            } catch (err) {
              logger.warn('getDriverEarnings: Failed to compare rideId in recent rides', {
                rideId: r._id,
                error: err?.message,
              });
              return false;
            }
          });
        } catch (err) {
          logger.warn('getDriverEarnings: Error finding ride in recent rides', {
            rideIdString,
            error: err?.message,
          });
        }
      }
      
      const rideDoc =
        ride ||
        (earning.rideId && typeof earning.rideId === 'object' ? earning.rideId : null);
      const distanceFields = buildRideDistanceEarnings(rideDoc);

      return {
        rideId: rideIdString,
        date: earning.rideDate,
        grossFare: earning.grossFare,
        driverEarning: earning.driverEarning,
        platformFee: earning.platformFee,
        tips: ride?.tips || rideDoc?.tips || 0,
        paymentStatus: earning.paymentStatus || 'pending',
        paymentMethod: earning.rideId?.paymentMethod || null,
        settlementType: earning.settlementType || 'completed',
        driverPayoutEligible: earning.driverPayoutEligible !== false,
        cashPlatformReceivable: earning.cashPlatformReceivable || null,
        cancellationFeeSplit: earning.cancellationFeeSplit || null,
        rider: earning.riderId ? {
          name: earning.riderId.fullName,
        } : null,
        pickupAddress: earning.rideId?.pickupAddress,
        dropoffAddress: earning.rideId?.dropoffAddress,
        ...distanceFields,
      };
    });
    
    res.status(200).json({
      success: true,
      data: {
        period: {
          type: period,
          start: periodStart,
          end: periodEnd,
        },
        summary: {
          totalRides,
          totalGrossEarnings,
          totalPlatformFees,
          totalDriverEarnings,
          totalTips,
          totalBonuses,
          netEarnings,
          averageGrossPerRide,
          averageNetPerRide,
          // Payment status summary
          totalPendingEarnings,
          totalCompletedEarnings,
          pendingEarningsCount,
          completedEarningsCount,
          cashOwedToPlatformTotal,
          payoutEligibleDriverTotal,
          /** All-time signed ledger (cash commission owed vs online credit), same as payout API. */
          netSettlementBalance: ledgerAllTime.netSettlementBalance,
          payoutableAmount: ledgerAllTime.payoutableAmount,
          cashOwedToPlatformAllTime:
            ledgerAllTime.cashOwedToPlatformTotal,
          availableOnlineEarnings: ledgerAllTime.availableOnlineEarnings ?? ledgerAllTime.onlineCreditInNet ?? 0,
          reservedPayoutAmount: ledgerAllTime.reservedPayoutAmount ?? 0,
          tipsIncludedInNetAllTime: ledgerAllTime.tipsIncludedInNet,
        },
        commission: {
          platformFeeFormula: 'fare * pricingConfigurations.platformFees / 100',
          driverEarningFormula: 'fare - platformFee',
        },
        breakdown: {
          daily: dailyBreakdown,
          weekly: weeklyBreakdown,
          monthly: monthlyBreakdown,
        },
        recentRides,
      },
    });
    
    logger.info(`getDriverEarnings: Successfully returned earnings data for driverId: ${driverId}`);
  } catch (error) {
    const errorDriverId = req.params?.driverId || 'unknown';
    logger.error(`getDriverEarnings: Error fetching driver earnings for driverId: ${errorDriverId}`, {
      error: error.message,
      stack: error.stack
    });
    res.status(500).json({
      success: false,
      message: 'Error fetching driver earnings',
      error: error.message,
    });
  }
};

/**
 * @desc    Get driver payment history
 * @route   GET /api/drivers/:driverId/earnings/payments
 */
const getPaymentHistory = async (req, res) => {
  try {
    const { driverId } = req.params;
    const { page = 1, limit = 20, status, sort = 'rideDate', order = 'desc' } = req.query;
    
    // Verify driver exists
    const driver = await Driver.findById(driverId);
    if (!driver) {
      return res.status(404).json({
        success: false,
        message: 'Driver not found',
      });
    }
    
    const skip = (parseInt(page) - 1) * parseInt(limit);
    
    // Build filter query
    const filter = { driverId };
    
    // Add status filter if provided
    if (status) {
      filter.paymentStatus = status;
    }
    
    // Sort: allow rideDate, grossFare, paymentStatus; order: asc 1, desc -1
    const sortField = ['rideDate', 'grossFare', 'paymentStatus'].includes(sort) ? sort : 'rideDate';
    const sortOrder = order === 'asc' ? 1 : -1;
    const sortObj = { [sortField]: sortOrder };
    
    // Get earnings (payment history) with filter
    const earnings = await AdminEarnings.find(filter)
      .populate('rideId', 'fare tips pickupAddress dropoffAddress paymentMethod paymentStatus')
      .populate('riderId', 'fullName')
      .sort(sortObj)
      .skip(skip)
      .limit(parseInt(limit));
    
    // Use filtered count for pagination
    const totalEarnings = await AdminEarnings.countDocuments(filter);
    
    const paymentHistory = earnings.map(earning => ({
      id: earning._id,
      rideId: earning.rideId?._id || earning.rideId,
      date: earning.rideDate,
      grossFare: earning.grossFare,
      driverEarning: earning.driverEarning,
      platformFee: earning.platformFee,
      tips: earning.rideId?.tips || 0,
      netAmount: earning.driverEarning + (earning.rideId?.tips || 0),
      rider: earning.riderId ? {
        name: earning.riderId.fullName,
      } : null,
      pickupAddress: earning.rideId?.pickupAddress,
      dropoffAddress: earning.rideId?.dropoffAddress,
      paymentStatus: earning.paymentStatus,
      paymentMethod: earning.rideId?.paymentMethod || null,
      settlementType: earning.settlementType,
      cashPlatformReceivable: earning.cashPlatformReceivable,
      cancellationFeeSplit: earning.cancellationFeeSplit,
      driverPayoutEligible: earning.driverPayoutEligible !== false,
    }));
    
    res.status(200).json({
      success: true,
      data: {
        payments: paymentHistory,
        pagination: {
          currentPage: parseInt(page),
          totalPages: Math.ceil(totalEarnings / parseInt(limit)),
          totalPayments: totalEarnings,
          limit: parseInt(limit),
        },
      },
    });
  } catch (error) {
    logger.error('Error fetching payment history:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching payment history',
      error: error.message,
    });
  }
};

/**
 * @route GET /api/drivers/:driverId/earnings/cash-owed-summary
 */
const getCashOwedSummary = async (req, res) => {
  try {
    const { driverId } = req.params;

    const driver = await Driver.findById(driverId);
    if (!driver) {
      return res.status(404).json({
        success: false,
        message: 'Driver not found',
      });
    }

    await require('../../utils/driverAutoSettlement.service').processAutomaticAdjustment(driverId);
    const rows = await AdminEarnings.find({
      driverId,
      'cashPlatformReceivable.status': 'outstanding',
    })
      .populate('rideId', 'pickupAddress dropoffAddress fare paymentMethod')
      .sort({ rideDate: -1 });

    const totalOutstanding = rows.reduce(
      (sum, e) => sum + (e.cashPlatformReceivable?.amount || 0),
      0
    );

    res.status(200).json({
      success: true,
      data: {
        totalOutstanding,
        count: rows.length,
        items: rows.map((e) => ({
          earningId: e._id,
          rideId: e.rideId?._id || e.rideId,
          amountDue: e.cashPlatformReceivable?.amount || 0,
          rideDate: e.rideDate,
          pickupAddress: e.rideId?.pickupAddress,
          platformFeePercentApplied:
            e.grossFare > 0
              ? ((e.platformFee || 0) / e.grossFare) * 100
              : null,
        })),
      },
    });
  } catch (error) {
    logger.error('getCashOwedSummary error:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching cash owed summary',
      error: error.message,
    });
  }
};

/**
 * @desc    Create Razorpay order for driver to pay outstanding cash platform fees
 * @route   POST /api/drivers/:driverId/earnings/pay-cash-dues/create-order
 */
const createPayCashDuesOrder = async (req, res) => {
  try {
    const { driverId } = req.params;
    const { amount, earningId } = req.body || {};

    const orderData = await createDriverDuesOrder({
      driverId,
      amount,
      earningId,
      idempotencyKey: req.headers['idempotency-key'],
    });

    res.status(200).json({
      success: true,
      message: 'Razorpay order created successfully',
      data: orderData,
    });
  } catch (error) {
    logger.error('createPayCashDuesOrder error:', error);
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({
      success: false,
      message: error.message || 'Error creating payment order',
      code: error.code || 'PAYMENT_ORDER_ERROR',
    });
  }
};

/**
 * @desc    Verify Razorpay payment and settle driver cash platform fee dues
 * @route   POST /api/drivers/:driverId/earnings/pay-cash-dues/verify
 */
const verifyPayCashDues = async (req, res) => {
  try {
    const { driverId } = req.params;
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      earningId,
    } = req.body || {};

    const settlementResult = await verifyAndSettleDriverDues({
      driverId,
      razorpayOrderId: razorpay_order_id,
      razorpayPaymentId: razorpay_payment_id,
      razorpaySignature: razorpay_signature,
      earningId,
    });

    res.status(200).json({
      success: true,
      message: settlementResult.message,
      data: settlementResult,
    });
  } catch (error) {
    logger.error('verifyPayCashDues error:', error);
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({
      success: false,
      message: error.message || 'Error verifying payment',
      code: error.code || 'PAYMENT_VERIFY_ERROR',
    });
  }
};

module.exports = {
  getDriverEarnings,
  getPaymentHistory,
  getCashOwedSummary,
  createPayCashDuesOrder,
  verifyPayCashDues,
};
