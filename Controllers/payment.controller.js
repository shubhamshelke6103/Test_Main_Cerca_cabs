const razorpay = require("razorpay");
const crypto = require("crypto");
const logger = require('../utils/logger');
const { syncAdminEarningsAfterRidePaid } = require('../utils/adminEarningsSettlement');

// Live keys (default fallback)
const key = process.env.RAZORPAY_ID;
const secret = process.env.RAZORPAY_SECRET;
// Test keys (commented out for production)
// const key = process.env.RAZORPAY_ID;
// const secret = process.env.RAZORPAY_SECRET;

var instance = key && secret ? new razorpay({ key_id: key, key_secret: secret }) : null;

// Initiate payment request
const initiatePayment = async (req, res) => {
    try {
        const { amount } = req.body;

        // Validate amount
        if (!amount || amount <= 0) {
            return res.status(400).json({
                message: "Invalid amount. Amount must be greater than 0.",
                error: "VALIDATION_ERROR"
            });
        }

        // Razorpay INR amounts are accepted from 100 paise (₹1).
        if (amount < 1) {
            return res.status(400).json({
                message: "Minimum amount is ₹1",
                error: "VALIDATION_ERROR"
            });
        }

        // Validate maximum amount (₹50,000 = 5000000 paise)
        if (amount > 50000) {
            return res.status(400).json({
                message: "Maximum amount is ₹50,000",
                error: "VALIDATION_ERROR"
            });
        }

        const options = {
            // Round after conversion: JavaScript decimals such as 2.20 can
            // otherwise become 220.00000000000003, which Razorpay rejects.
            amount: Math.round(Number(amount) * 100),
            currency: "INR",
        };

        const order = await instance.orders.create(options);
        
        if (order) {
            logger.info(`Payment order created: ${order.id} for amount: ₹${amount}`);
            res.status(200).json({
                message: "Order Created",
                order
            });
        } else {
            logger.error('Failed to create Razorpay order');
            res.status(400).json({
                message: "Order Not Created",
                error: "ORDER_CREATION_FAILED"
            });
        }
    } catch (error) {
        logger.error("Payment initiation error:", error);
        res.status(500).json({
            message: "Failed to initiate payment",
            error: error.message || "INTERNAL_SERVER_ERROR"
        });
    }
};

/**
 * Handle Razorpay webhook events
 * POST /api/v1/payment/webhook
 */
const handleRazorpayWebhook = require('../utils/razorpayWebhook.service').handleWebhook;

/**
 * Create Razorpay order for ride payment (post-ride)
 * POST /api/v1/rides/:rideId/pay-online
 */
const createRidePaymentOrder = async (req, res) => {
  try {
    const { rideId } = req.params;
    const { userId } = req.body; // Get userId from request body (frontend will send it)

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'User ID is required'
      });
    }

    const Ride = require('../Models/Driver/ride.model');
    const ride = await Ride.findById(rideId);

    if (!ride) {
      return res.status(404).json({
        success: false,
        message: 'Ride not found'
      });
    }

    // Verify ride belongs to user
    const riderId = ride.rider._id || ride.rider;
    if (riderId.toString() !== userId.toString()) {
      return res.status(403).json({
        success: false,
        message: 'Unauthorized: This ride does not belong to you'
      });
    }

    // Verify ride status and payment method
    if (ride.status !== 'completed') {
      return res.status(400).json({
        success: false,
        message: 'Ride must be completed before payment'
      });
    }

    if (ride.paymentMethod !== 'RAZORPAY') {
      return res.status(400).json({
        success: false,
        message: 'Ride payment method is not RAZORPAY'
      });
    }

    if (ride.paymentStatus === 'completed') {
      return res.status(400).json({
        success: false,
        message: 'Payment already completed for this ride'
      });
    }

    const {
      resolveRidePayableAmount
    } = require('../utils/paymentOrchestrator/resolveRidePayableAmount');
    const payable = resolveRidePayableAmount(ride);
    if (!payable.ok) {
      return res.status(400).json({
        success: false,
        code: payable.code || 'PAYABLE_AMOUNT_INVALID',
        message: payable.message || 'Invalid ride fare amount'
      });
    }
    const amount = payable.amount;

    // Razorpay accepts INR orders from 100 paise (₹1), so small valid fares
    // such as ₹4.90 must not be rejected by the application.
    if (amount < 1) {
      return res.status(400).json({
        success: false,
        message: 'Minimum payment amount is ₹1'
      });
    }

    // Create Razorpay order with rideId and userId in notes
    const options = {
      // Razorpay requires an integer amount in paise. Do not send a floating
      // point result from the rupee-to-paise conversion (for example ₹2.20).
      amount: Math.round(Number(amount) * 100),
      currency: 'INR',
      notes: {
        rideId: rideId,
        userId: userId.toString(),
        type: 'ride_payment'
      }
    };

    const order = await instance.orders.create(options);

    if (order) {
      logger.info(`Ride payment order created - Ride: ${rideId}, Order: ${order.id}, Amount: ₹${amount}`);
      res.status(200).json({
        success: true,
        message: 'Order created successfully',
        data: {
          orderId: order.id,
          amount: amount,
          key: key // Razorpay key for frontend
        }
      });
    } else {
      logger.error('Failed to create Razorpay order for ride payment');
      res.status(500).json({
        success: false,
        message: 'Failed to create payment order',
        error: 'ORDER_CREATION_FAILED'
      });
    }
  } catch (error) {
    logger.error('Error creating ride payment order:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to create payment order',
      error: error.message || 'INTERNAL_SERVER_ERROR'
    });
  }
};

/**
 * Verify Razorpay payment for ride
 * POST /api/v1/rides/:rideId/verify-payment
 */
const verifyRidePayment = async (req, res) => {
  try {
    const { rideId } = req.params;
    const { razorpay_payment_id, razorpay_order_id, userId } = req.body;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'User ID is required'
      });
    }

    if (!razorpay_payment_id || !razorpay_order_id) {
      return res.status(400).json({
        success: false,
        message: 'Payment ID and Order ID are required'
      });
    }

    const Ride = require('../Models/Driver/ride.model');
    const ride = await Ride.findById(rideId);

    if (!ride) {
      return res.status(404).json({
        success: false,
        message: 'Ride not found'
      });
    }

    // Verify ride belongs to user
    const riderId = ride.rider._id || ride.rider;
    if (riderId.toString() !== userId.toString()) {
      return res.status(403).json({
        success: false,
        message: 'Unauthorized: This ride does not belong to you'
      });
    }

    // Fetch payment from Razorpay
    const payment = await instance.payments.fetch(razorpay_payment_id);

    // Verify payment status
    if (payment.status !== 'captured') {
      return res.status(400).json({
        success: false,
        message: `Payment not completed. Status: ${payment.status}`
      });
    }

    // Verify payment amount matches the same payable amount used to create the
    // order. This also handles rides whose final fare is in a fare-breakdown
    // fallback rather than `ride.fare`.
    const paymentAmount = payment.amount / 100; // Convert from paise
    const { resolveRidePayableAmount } = require('../utils/paymentOrchestrator/resolveRidePayableAmount');
    const payable = resolveRidePayableAmount(ride);
    if (!payable.ok) {
      return res.status(400).json({
        success: false,
        code: payable.code || 'PAYABLE_AMOUNT_INVALID',
        message: payable.message || 'Invalid ride fare amount'
      });
    }
    const rideFare = payable.amount;

    if (payment.currency !== 'INR' || payment.order_id !== razorpay_order_id || payment.amount !== Math.round(rideFare * 100) || (await require('../Models/Driver/driverSettlement.model').exists({ razorpayOrderId: payment.order_id }))) {
      logger.warn(`Payment amount mismatch - Payment: ₹${paymentAmount}, Ride Fare: ₹${rideFare}`);
      return res.status(400).json({
        success: false,
        message: 'Payment amount mismatch'
      });
    }

    // Update ride payment status
    ride.paymentStatus = 'completed';
    ride.razorpayPaymentId = razorpay_payment_id;
    ride.transactionId = razorpay_payment_id;
    await ride.save();

    await syncAdminEarningsAfterRidePaid(rideId).catch((err) =>
      logger.warn(`syncAdminEarningsAfterRidePaid verify ${rideId}: ${err.message}`)
    );

    logger.info(`Ride payment verified - Ride: ${rideId}, Payment ID: ${razorpay_payment_id}`);

    // Emit socket event for real-time update
    try {
      const { getSocketIO } = require('../utils/socket');
      const io = getSocketIO();
      
      if (io) {
        // Populate ride with driver and rider info for complete event payload
        const populatedRide = await Ride.findById(rideId)
          .populate('driver', 'name phone rating totalTrips profilePic vehicleInfo')
          .populate('rider', 'name email phoneNumber fullName');
        
        // Emit to driver socket
        if (ride.driverSocketId) {
          io.to(ride.driverSocketId).emit('paymentCompleted', {
            rideId: rideId,
            paymentId: razorpay_payment_id,
            amount: paymentAmount,
            status: 'completed',
            ride: populatedRide
          });
          logger.info(`✅ Emitted paymentCompleted to driver socket: ${ride.driverSocketId}`);
        }
        
        // Also emit to ride room for reliability
        io.to(`ride_${rideId}`).emit('paymentCompleted', {
          rideId: rideId,
          paymentId: razorpay_payment_id,
          amount: paymentAmount,
          status: 'completed',
          ride: populatedRide
        });
        logger.info(`✅ Emitted paymentCompleted to ride room: ride_${rideId}`);
      }
    } catch (socketError) {
      logger.warn('Failed to emit paymentCompleted socket event:', socketError);
      // Don't fail the request if socket emit fails
    }

    res.status(200).json({
      success: true,
      message: 'Payment verified successfully',
      data: {
        rideId: rideId,
        paymentId: razorpay_payment_id,
        amount: paymentAmount,
        status: 'completed'
      }
    });
  } catch (error) {
    logger.error('Error verifying ride payment:', error);
    
    // Emit paymentFailed event
    try {
      const { getSocketIO } = require('../utils/socket');
      const io = getSocketIO();
      const Ride = require('../Models/Driver/ride.model');
      const failedRide = await Ride.findById(req.params.rideId);
      
      if (io && failedRide) {
        // Emit to driver socket
        if (failedRide.driverSocketId) {
          io.to(failedRide.driverSocketId).emit('paymentFailed', {
            rideId: req.params.rideId,
            reason: error.message || 'Payment verification failed',
            status: 'failed'
          });
          logger.info(`✅ Emitted paymentFailed to driver socket: ${failedRide.driverSocketId}`);
        }
        
        // Also emit to ride room
        io.to(`ride_${req.params.rideId}`).emit('paymentFailed', {
          rideId: req.params.rideId,
          reason: error.message || 'Payment verification failed',
          status: 'failed'
        });
        logger.info(`✅ Emitted paymentFailed to ride room: ride_${req.params.rideId}`);
      }
    } catch (socketError) {
      logger.warn('Failed to emit paymentFailed socket event:', socketError);
    }
    
    res.status(500).json({
      success: false,
      message: 'Failed to verify payment',
      error: error.message || 'INTERNAL_SERVER_ERROR'
    });
  }
};

/**
 * Razorpay order for additional amount after driver cancels in_progress
 * POST /rides/:rideId/driver-cancel-settlement/pay-order
 */
const createDriverCancelSettlementOrder = async (req, res) => {
  try {
    const { rideId } = req.params;
    const { userId } = req.body;

    if (!userId) {
      return res.status(400).json({
        success: false,
        message: 'userId is required'
      });
    }

    const Ride = require('../Models/Driver/ride.model');
    const ride = await Ride.findById(rideId);
    if (!ride) {
      return res.status(404).json({ success: false, message: 'Ride not found' });
    }

    const riderId = ride.rider?._id || ride.rider;
    if (!riderId || riderId.toString() !== userId.toString()) {
      return res.status(403).json({
        success: false,
        message: 'Unauthorized: This ride does not belong to you'
      });
    }

    const st = ride.driverInProgressCancelSettlement;
    if (!st || ride.cancelledBy !== 'driver') {
      return res.status(400).json({
        success: false,
        message: 'No driver in-progress cancellation settlement for this ride'
      });
    }

    const amount = Math.round((st.additionalDue || 0) * 100) / 100;
    if (amount <= 0) {
      return res.status(400).json({
        success: false,
        message: 'No additional payment required for this ride'
      });
    }

    if (amount < 10) {
      return res.status(400).json({
        success: false,
        message: 'Use wallet payment for amounts below ₹10'
      });
    }

    const options = {
      amount: Math.round(amount * 100),
      currency: 'INR',
      notes: {
        rideId: rideId.toString(),
        userId: userId.toString(),
        type: 'driver_in_progress_cancel_settlement'
      }
    };

    const order = await instance.orders.create(options);
    logger.info(
      `Driver cancel settlement order ${order.id} ride=${rideId} amount=₹${amount}`
    );

    return res.status(200).json({
      success: true,
      message: 'Order created',
      data: {
        orderId: order.id,
        amount,
        key
      }
    });
  } catch (error) {
    logger.error('createDriverCancelSettlementOrder:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Failed to create order'
    });
  }
};

module.exports = { 
  initiatePayment, 
  handleRazorpayWebhook,
  createRidePaymentOrder,
  verifyRidePayment,
  createDriverCancelSettlementOrder
};
