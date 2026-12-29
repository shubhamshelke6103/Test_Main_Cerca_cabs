const { validateShareToken } = require('../utils/shareToken.service')
const Ride = require('../Models/Driver/ride.model')
const logger = require('../utils/logger')
const { createRateLimiter, createRedisStore } = require('./rateLimiter')
const AppError = require('../utils/errors/AppError')

// Create Redis store for shared ride rate limiter
const sharedRideStore = createRedisStore('rl:sharedRide:', 60 * 1000) // 1 minute window
const sharedLiveLocationStore = createRedisStore('rl:sharedLiveLocation:', 60 * 1000)

// Rate limiter for public shared ride endpoint
// 10 requests per minute per IP
const sharedRideRateLimiter = createRateLimiter(
  {
    windowMs: 60 * 1000, // 1 minute
    max: 10, // 10 requests per minute
    message: 'Too many requests. Please try again later.',
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.ip, // Use IP address for rate limiting
    handler: (req, res) => {
      logger.warn(`Rate limit exceeded for shared ride access from IP: ${req.ip}`)
      res.status(429).json({
        success: false,
        message: 'Too many requests. Please try again later.',
        retryAfter: req.rateLimit?.resetTime ? Math.ceil(req.rateLimit.resetTime / 1000) : 60
      })
    }
  },
  sharedRideStore,
  'sharedRideRateLimiter'
)

// Rate limiter for public shared live-location endpoint
// 20 requests per minute per IP
const sharedLiveLocationRateLimiter = createRateLimiter(
  {
    windowMs: 60 * 1000,
    max: 20,
    message: 'Too many live location requests. Please try again later.',
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: req => req.ip,
    handler: (req, res) => {
      logger.warn(
        `Rate limit exceeded for shared live location access from IP: ${req.ip}`
      )
      res.status(429).json({
        success: false,
        message: 'Too many live location requests. Please try again later.',
        retryAfter: req.rateLimit?.resetTime
          ? Math.ceil(req.rateLimit.resetTime / 1000)
          : 60
      })
    }
  },
  sharedLiveLocationStore,
  'sharedLiveLocationRateLimiter'
)

/**
 * Middleware to validate share token and check expiration
 * Attaches ride to req.ride if valid
 */
const validateShareTokenMiddleware = async (req, res, next) => {
  try {
    const { shareToken } = req.params

    if (!shareToken) {
      return next(
        new AppError('Share token is required', 400, {
          code: 'SHARE_TOKEN_REQUIRED',
        })
      )
    }

    // Find ride by share token
    const ride = await Ride.findOne({ shareToken })
      .populate('driver', 'name rating profilePic vehicleInfo location')
      .populate('rider', 'fullName')

    if (!ride) {
      return next(
        new AppError('Ride not found or link is invalid', 404, {
          code: 'SHARED_RIDE_NOT_FOUND',
        })
      )
    }

    // Validate token
    const validation = validateShareToken(shareToken, ride.shareTokenExpiresAt)
    if (!validation.isValid) {
      // If expired, update ride status
      if (validation.reason === 'EXPIRED') {
        ride.isShared = false
        await ride.save()
      }

      return next(
        new AppError(validation.message, 400, {
          code: validation.reason || 'SHARE_TOKEN_INVALID',
          details: { reason: validation.reason },
        })
      )
    }

    // Check if ride is completed or cancelled (expire share)
    if (ride.status === 'completed' || ride.status === 'cancelled') {
      ride.isShared = false
      ride.shareTokenExpiresAt = new Date()
      await ride.save()

      return next(
        new AppError('This ride has ended', 400, {
          code: 'RIDE_ENDED',
          details: { reason: 'RIDE_ENDED' },
        })
      )
    }

    // Attach ride to request (will be sanitized in controller)
    req.ride = ride
    next()
  } catch (error) {
    logger.error('Error validating share token:', error)
    next(
      new AppError('Error validating share token', 500, {
        code: 'SHARE_TOKEN_VALIDATION_ERROR',
        details: { originalMessage: error.message },
        isOperational: false,
      })
    )
  }
}

/**
 * Sanitize ride data for public sharing
 * Removes sensitive information
 */
function sanitizeRideData(ride) {
  const isRental =
    String(ride.rideType || '').toLowerCase() === 'rental' ||
    String(ride.bookingType || '').toUpperCase() === 'RENTAL'
  const rentalStatus = isRental ? {
    packageCode: ride.rentalPackage?.code || null,
    packageLabel: ride.rentalPackage?.label || null,
    durationHours: ride.rentalPackage?.durationHours || null,
    includedKm: ride.rentalPackage?.includedKm || null,
    scheduledAt: ride.scheduledAt || null,
    startedAt: ride.actualStartTime || null,
    expectedEndAt: ride.actualStartTime && ride.rentalPackage?.durationMinutes
      ? new Date(new Date(ride.actualStartTime).getTime() + ride.rentalPackage.durationMinutes * 60000)
      : (ride.rentalMatchState?.slotEndAt || null),
    elapsedMinutes: ride.actualStartTime
      ? Math.max(0, Math.floor((Date.now() - new Date(ride.actualStartTime).getTime()) / 60000))
      : 0,
    confirmationStatus: ride.rentalMatchState?.confirmationStatus || null,
  } : null

  const sanitized = {
    _id: ride._id,
    status: ride.status,
    rideType: ride.rideType || 'normal',
    bookingType: ride.bookingType || 'INSTANT',
    pickupLocation: ride.pickupLocation,
    dropoffLocation: ride.dropoffLocation,
    pickupAddress: ride.pickupAddress,
    dropoffAddress: ride.dropoffAddress,
    fare: ride.fare,
    distanceInKm: ride.distanceInKm,
    service: ride.service,
    vehicleType: ride.vehicleType,
    estimatedDuration: ride.estimatedDuration,
    estimatedArrivalTime: ride.estimatedArrivalTime,
    driverArrivedAt: ride.driverArrivedAt,
    actualStartTime: ride.actualStartTime,
    rentalStatus,
    createdAt: ride.createdAt,
    updatedAt: ride.updatedAt,
    // Ride sharing info
    rideFor: ride.rideFor,
    passenger: ride.passenger ? {
      name: ride.passenger.name,
      relation: ride.passenger.relation || null
    } : null,
    // Driver info (sanitized - no personal contact info)
    driver: ride.driver ? {
      name: ride.driver.name,
      rating: ride.driver.rating,
      profilePic: ride.driver.profilePic || null,
      location: ride.driver.location || null, // Include driver location for tracking
      vehicleInfo: ride.driver.vehicleInfo ? {
        make: ride.driver.vehicleInfo.make,
        model: ride.driver.vehicleInfo.model,
        color: ride.driver.vehicleInfo.color,
        licensePlate: ride.driver.vehicleInfo.licensePlate,
        vehicleType: ride.driver.vehicleInfo.vehicleType || null
      } : null
    } : null,
    // Rider info (minimal - no personal details)
    rider: null
  }

  return sanitized
}

module.exports = {
  validateShareTokenMiddleware,
  sanitizeRideData,
  sharedRideRateLimiter,
  sharedLiveLocationRateLimiter
}

