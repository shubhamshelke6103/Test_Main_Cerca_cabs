const mongoose = require('mongoose')
const { randomInt } = require('crypto')

// cryptographically-strong 4-digit OTP
const genOtp = () => String(randomInt(1000, 10000))

const rideSchema = new mongoose.Schema(
  {
    billingType: { type: String, enum: ['personal', 'business'], default: 'personal', immutable: true },
    businessBillingSnapshot: { type: mongoose.Schema.Types.Mixed, select: false, immutable: true },
    gstConfigSnapshot: { type: mongoose.Schema.Types.Mixed, select: false, immutable: true },
    gstPlaceOfSupply: { type: String, immutable: true },
    recipientStateCode: { type: String, immutable: true },
    pickupStateCode: { type: String, immutable: true },
    fareBeforeGst: Number,
    invoiceAutomation: { type: Boolean, default: false },
    invoiceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice' },
    taxSnapshot: mongoose.Schema.Types.Mixed,
    rider: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true
    },

    driver: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Driver'
    },

    // =========================
    // Ride Ownership
    // =========================
    rideFor: {
      type: String,
      enum: ['SELF', 'OTHER'],
      default: 'SELF'
    },

    passenger: {
      name: {
        type: String,
        trim: true
      },

      phone: {
        type: String,
        match: /^[6-9]\d{9}$/ // Indian mobile validation
      },

      relation: {
        type: String,
        trim: true
      },

      notes: {
        type: String,
        trim: true
      }
    },

    // ⭐ Future Ready (if passenger has account later)
    passengerUser: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    },

    // ⭐ OTP Receiver (Production Ready)
    otpReceiver: {
      type: String,
      enum: ['RIDER', 'PASSENGER'],
      default: 'RIDER'
    },

    // ⭐ Share Link Token (for rideFor = OTHER)
    shareToken: {
      type: String,
      unique: true,
      sparse: true,
      index: true
    },

    pickupAddress: String,
    dropoffAddress: String,

    pickupLocation: {
      type: {
        type: String,
        enum: ['Point'],
        default: 'Point'
      },
      coordinates: {
        type: [Number],
        required: true
      }
    },

    dropoffLocation: {
      type: {
        type: String,
        enum: ['Point'],
        default: 'Point'
      },
      coordinates: {
        type: [Number],
        required: true
      }
    },

    driverSocketId: String,
    userSocketId: String,

    fare: Number,
    /** Agreed trip fare at booking (INSTANT); completion recalc must not collect below this + additive wait. */
    fareAtBooking: { type: Number, default: null },
    estimatedDistanceInKm: Number,
    actualDistanceInKm: Number,
    /** Where the finalized distance came from; used for audit/debugging. */
    actualDistanceSource: {
      type: String,
      enum: ['gps_route', 'estimated_fallback'],
      default: null
    },
    actualDistanceGpsPoints: { type: Number, default: 0, min: 0 },
    distanceInKm: Number,
    /** Driver GPS at accept (Point A). */
    driverAcceptLocation: {
      type: {
        type: String,
        enum: ['Point'],
        default: 'Point'
      },
      coordinates: {
        type: [Number],
        default: undefined
      }
    },
    driverAcceptAt: { type: Date, default: null },
    /** Polyline km from accept through drop (A → C). */
    driverTravelledKm: { type: Number, default: null },
    driverTravelledKmComputedAt: { type: Date, default: null },
    driverDistanceBreakdown: {
      acceptToPickupKm: { type: Number, default: null },
      pickupToDropKm: { type: Number, default: null },
      acceptToDropKm: { type: Number, default: null },
      source: {
        type: String,
        enum: ['polyline', 'estimated'],
        default: 'polyline'
      }
    },
    routePoints: [
      {
        type: {
          type: String,
          enum: ['Point'],
          default: 'Point'
        },
        coordinates: {
          type: [Number],
          required: true
        },
        recordedAt: {
          type: Date,
          default: Date.now
        }
      }
    ],

    status: {
      type: String,
      enum: ['requested', 'accepted', 'upcoming', 'arrived', 'in_progress', 'completed', 'cancelled'],
      default: 'requested'
    },

    // =========================
    // Booking Types
    // =========================
    rideType: {
      type: String,
      enum: ['normal', 'whole_day', 'custom', 'intercity', 'rental'],
      default: 'normal'
    },

    scheduleType: {
      type: String,
      enum: ['now', 'scheduled'],
      default: 'now'
    },

    scheduledAt: {
      type: Date,
      default: null
    },

    intercityMatchState: {
      batchIndex: { type: Number, default: 0 },
      lastBatchSentAt: { type: Date, default: null },
      firstDispatchedAt: { type: Date, default: null },
      requestExpiresAt: { type: Date, default: null },
      currentBatchDriverIds: {
        type: [mongoose.Schema.Types.ObjectId],
        ref: 'Driver',
        default: []
      },
      userNotifiedAt: { type: Date, default: null },
      driverNotifiedAt: { type: Date, default: null },
      dayReminderSentAt: { type: Date, default: null },
      hourReminderSentAt: { type: Date, default: null },
      nextBatchAt: { type: Date, default: null }
    },

    // =========================
    // Hourly Rental Snapshot & Dispatch State
    // =========================
    rentalPackage: {
      code: { type: String, default: null },
      label: { type: String, default: null },
      durationHours: { type: Number, default: null },
      durationMinutes: { type: Number, default: null },
      includedKm: { type: Number, default: null },
      baseFare: { type: Number, default: null },
      rawBasePrice: { type: Number, default: null },
      peakMultiplier: { type: Number, default: 1 },
      gracePeriodMinutes: { type: Number, default: 10 },
      extraKmRate: { type: Number, default: null },
      extraMinuteRate: { type: Number, default: null },
      cancellationFee: { type: Number, default: null },
      baseCommissionPercent: { type: Number, default: 12 },
      overageCommissionPercent: { type: Number, default: 12 },
      passThroughPolicy: {
        tollsAndStateTaxes: { type: String, enum: ['direct'], default: 'direct' },
        parking: { type: String, enum: ['direct'], default: 'direct' }
      }
    },

    rentalMatchState: {
      slotStartAt: { type: Date, default: null },
      slotEndAt: { type: Date, default: null },
      dispatchedAt: { type: Date, default: null },
      driverAssignedAt: { type: Date, default: null },
      confirmationStatus: {
        type: String,
        enum: ['queued', 'awaiting_confirmation', 'confirmed', 'escalated', 'cancelled'],
        default: 'queued'
      },
      confirmationDeadlineAt: { type: Date, default: null },
      driverConfirmedAt: { type: Date, default: null },
      escalationCount: { type: Number, default: 0 },
      isPriorityRedispatch: { type: Boolean, default: false },
      lastEscalatedAt: { type: Date, default: null },
      reminder30SentAt: { type: Date, default: null },
      reminder15SentAt: { type: Date, default: null },
      currentBatchDriverIds: {
        type: [mongoose.Schema.Types.ObjectId],
        ref: 'Driver',
        default: []
      }
    },

    sosState: {
      active: { type: Boolean, default: false },
      triggeredAt: { type: Date, default: null },
      lastEmergencyId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Emergency',
        default: null
      },
      resolvedAt: { type: Date, default: null }
    },

    bookingType: {
      type: String,
      enum: ['INSTANT', 'FULL_DAY', 'RENTAL', 'INTERCITY', 'DATE_WISE'],
      default: 'INSTANT'
    },

    bookingMeta: {
      startTime: Date,
      endTime: Date,
      days: Number,
      dates: [Date]
    },

    cancelledBy: {
      type: String,
      enum: ['rider', 'driver', 'system'],
      default: null
    },

    /** How the ride reached `completed` (e.g. driver cancel within 1 km of drop → full fare). */
    completionSource: {
      type: String,
      default: null
    },

    customSchedule: {
      startDate: Date,
      endDate: Date,
      startTime: String,
      endTime: String
    },

    startOtp: {
      type: String,
      default: genOtp
    },

    stopOtp: {
      type: String,
      default: genOtp
    },

    paymentMethod: {
      type: String,
      enum: ['CASH', 'RAZORPAY', 'WALLET'],
      default: 'CASH'
    },

    actualStartTime: Date,
    actualEndTime: Date,
    estimatedDuration: Number,
    actualDuration: Number,
    /** Internal atomic guard for duplicate stop-OTP/completion events. */
    completionInProgress: { type: Boolean, default: false, select: false },
    completionClaimedAt: { type: Date, default: null, select: false },
    estimatedArrivalTime: Date,
    driverArrivedAt: Date,
    /** Same instant as actualStartTime when start OTP verified */
    startOtpVerifiedAt: Date,
    /** Same instant as actualEndTime when ride completes (stop OTP / completion) */
    stopOtpVerifiedAt: Date,

    /** Snapshot at ride start; immutable billing record for pickup wait */
    pickupWait: {
      waitStartedAt: { type: Date, default: null },
      waitEndedAt: { type: Date, default: null },
      waitDurationSeconds: { type: Number, default: 0 },
      freeMinutesApplied: { type: Number, default: 5 },
      tier1BillableMinutes: { type: Number, default: 0 },
      tier2BillableMinutes: { type: Number, default: 0 },
      amountTier1: { type: Number, default: 0 },
      amountTier2: { type: Number, default: 0 },
      totalPickupWaitCharge: { type: Number, default: 0 },
      computedAt: { type: Date, default: null },
      policyVersion: { type: String, default: null }
    },

    // =========================
    // Vehicle & Service
    // =========================
    vehicleType: {
      type: String,
      enum: ['cercaGlide', 'cercaTitan', 'cercaZip', 'auto']
    },

    vehicleService: {
      type: String,
      enum: ['cercaZip', 'cercaGlide', 'cercaTitan']
    },

    service: String,

    // =========================
    // Fare Transparency
    // =========================
    fareBreakdown: {
      baseFare: Number,
      distanceFare: Number,
      timeFare: Number,
      subtotal: Number,
      fareAfterMinimum: Number,
      discount: Number,
      finalFare: Number,
      pickupWaitCharge: { type: Number, default: 0 },
      tollCharges: { type: Number, default: 0 },
      parkingCharges: { type: Number, default: 0 },
      driverAllowance: { type: Number, default: 0 },
      distanceTierBreakdown: [
        {
          tier: String,
          km: Number,
          ratePerKm: Number,
          amount: Number,
        },
      ],
      timeBandId: String,
      timeMultiplier: Number,
      pricingComputedAt: String,
      rawDistanceFare: Number,
      rawTimeFare: Number,
      rentalBilling: {
        includedKm: { type: Number, default: null },
        includedMinutes: { type: Number, default: null },
        gracePeriodMinutes: { type: Number, default: null },
        billableExtraKm: { type: Number, default: 0 },
        billableExtraMinutes: { type: Number, default: 0 },
        extraDistanceFare: { type: Number, default: 0 },
        extraTimeFare: { type: Number, default: 0 },
        overageTotal: { type: Number, default: 0 },
        packageFloorApplied: { type: Boolean, default: false },
        baseCommissionPercent: { type: Number, default: null },
        overageCommissionPercent: { type: Number, default: null },
        passThroughPolicy: {
          tollsAndStateTaxes: { type: String, default: 'direct' },
          parking: { type: String, default: 'direct' }
        }
      },
    },

    riderRating: {
      type: Number,
      min: 1,
      max: 5
    },

    driverRating: {
      type: Number,
      min: 1,
      max: 5
    },

    tips: {
      type: Number,
      default: 0
    },

    discount: {
      type: Number,
      default: 0
    },

    promoCode: String,

    cancellationReason: {
      type: String,
      maxlength: 500
    },
    cancellationReasonCode: {
      type: String,
      enum: [
        'GENERAL',
        'DRIVER_WITHDREW_BEFORE_ARRIVAL',
        'DRIVER_ENDED_AT_PICKUP',
        'DRIVER_ENDED_DURING_TRIP',
        'RIDER_PICKUP_SHIFT_TOO_FAR'
      ],
      default: 'GENERAL'
    },
    cancellationContext: {
      requestedPickupShiftMeters: { type: Number, default: null },
      note: { type: String, default: null, maxlength: 500 }
    },

    cancellationFee: {
      type: Number,
      default: 0
    },

    refundAmount: {
      type: Number,
      default: 0
    },

    paymentStatus: {
      type: String,
      enum: ['pending', 'completed', 'failed', 'refunded', 'partial'],
      default: 'pending'
    },

    paymentCollection: {
      status: {
        type: String,
        enum: [
          'pending_collection',
          'disputed',
          'paid',
          'auto_confirmed',
          'company_settled',
        ],
        default: 'pending_collection',
      },
      amountDue: { type: Number, default: 0, min: 0 },
      amountReceived: { type: Number, default: 0, min: 0 },
      amountRemaining: { type: Number, default: 0, min: 0 },
      collectedAt: { type: Date, default: null },
      activeDisputeId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'PaymentDispute',
        default: null,
      },
      autoConfirmAt: { type: Date, default: null },
    },

    transactionId: String,
    razorpayPaymentId: String,
    razorpayRefundId: String,
    razorpayRefundStatus: String,

    walletAmountUsed: {
      type: Number,
      default: 0,
      min: 0
    },

    razorpayAmountPaid: {
      type: Number,
      default: 0,
      min: 0
    },

    rejectedDrivers: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Driver'
      }
    ],

    notifiedDrivers: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Driver'
      }
    ],

    // Subset of notifiedDrivers who received this offer with offerContext
    // 'destination_reach' (i.e. were near their own active-trip drop-off when
    // the offer was dispatched). The accept handler validates against this
    // list before allowing a stacked accept (driver.queuedRideId path).
    destinationReachDrivers: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Driver'
      }
    ],

    // Priority driver discovery phase: 'priority' | 'normal' | null
    discoveryPhase: {
      type: String,
      enum: ['priority', 'normal'],
      default: null
    },

    // =========================
    // Ride Sharing
    // =========================
    shareToken: {
      type: String,
      unique: true,
      sparse: true,
      index: true
    },

    shareTokenExpiresAt: Date,

    isShared: {
      type: Boolean,
      default: false
    },

    shareCreatedAt: Date,

    // Destination edits while ride is active (audit / support)
    destinationRevision: {
      type: Number,
      default: 0,
      min: 0
    },
    destinationChangeLog: [
      {
        at: { type: Date, default: Date.now },
        previousDropoffLocation: { type: mongoose.Schema.Types.Mixed },
        previousDropoffAddress: { type: String, default: null },
        previousFare: { type: Number, default: null },
        newDropoffLocation: { type: mongoose.Schema.Types.Mixed },
        newDropoffAddress: { type: String, default: null },
        newFare: { type: Number, default: null },
        pricingOriginSource: { type: String, default: null },
        requestedBy: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'User'
        }
      }
    ],

    // Driver cancelled during in_progress — settlement + rider payment gate
    driverInProgressCancelSettlement: {
      partialDistanceKm: { type: Number, default: null },
      perKmRateUsed: { type: Number, default: null },
      perKmRateSource: { type: String, default: null },
      driverPartialAmount: { type: Number, default: null },
      riderPenaltyAmount: { type: Number, default: null },
      riderTotalCharge: { type: Number, default: null },
      prepaidTotal: { type: Number, default: null },
      additionalDue: { type: Number, default: null },
      refundDue: { type: Number, default: null },
      fineRecipient: {
        type: String,
        enum: ['platform', 'vendor'],
        default: null
      },
      vendorFineAmount: { type: Number, default: 0 },
      platformFineAmount: { type: Number, default: 0 },
      driverCoordsAtCancel: {
        type: [Number],
        default: null
      },
      riderPaymentStatus: {
        type: String,
        enum: ['pending', 'none_due', 'paid_online', 'cash_acknowledged'],
        default: null
      },
      ledgerFinalizedAt: { type: Date, default: null },
      settlementVersion: { type: Number, default: 1 },
      razorpaySettlementPaymentId: { type: String, default: null }
    },
    // Rider cancellation before start OTP while driver is en-route to pickup.
    beforeStartCancelSettlement: {
      travelledDistanceKm: { type: Number, default: null },
      travelledDistancePolylineKm: { type: Number, default: null },
      travelledDistanceStraightKm: { type: Number, default: null },
      distancePolicy: { type: String, default: null },
      perKmRateUsed: { type: Number, default: null },
      travelledAmount: { type: Number, default: null },
      fixedPenaltyAmount: { type: Number, default: 20 },
      totalCharge: { type: Number, default: null },
      walletDebited: { type: Number, default: 0 },
      outstandingDue: { type: Number, default: 0 },
      prepaidWallet: { type: Number, default: null },
      prepaidRazorpay: { type: Number, default: null },
      razorpayRefundAmount: { type: Number, default: null },
      driverCoordsAtCancel: {
        type: [Number],
        default: null
      },
      riderPaymentStatus: {
        type: String,
        enum: ['pending', 'partially_paid', 'none_due'],
        default: null
      },
      settlementVersion: { type: Number, default: 1 },
      computedAt: { type: Date, default: null },
      computedByFlow: { type: String, default: null },
      idempotencyToken: { type: String, default: null }
    }
  },
  {
    timestamps: true
  }
)

/* =====================================================
   ⭐ ENTERPRISE VALIDATION HOOK
===================================================== */
rideSchema.pre('validate', function (next) {

  // Capture booking values once at creation so completion can safely update
  // legacy distanceInKm/fare without losing the original quote.
  if (this.fareAtBooking == null && Number.isFinite(Number(this.fare)) && Number(this.fare) >= 0) {
    this.fareAtBooking = Number(this.fare)
  }
  if (
    this.estimatedDistanceInKm == null &&
    Number.isFinite(Number(this.distanceInKm)) &&
    Number(this.distanceInKm) >= 0
  ) {
    this.estimatedDistanceInKm = Number(this.distanceInKm)
  }

  // Remove passenger data if ride is SELF
  if (this.rideFor === 'SELF') {
    this.passenger = undefined
    this.passengerUser = undefined
    this.otpReceiver = 'RIDER'
  }

  // Validate passenger if OTHER
  if (this.rideFor === 'OTHER') {
    if (!this.passenger?.name || !this.passenger?.phone) {
      return next(new Error('Passenger name and phone are required for OTHER ride'))
    }

    this.otpReceiver = 'PASSENGER'
  }

  next()
})

/* =====================================================
   ⭐ INDEXES
===================================================== */

rideSchema.index({ status: 1, createdAt: -1 })
rideSchema.index({ rider: 1, status: 1, actualEndTime: -1 })
rideSchema.index({ rideType: 1, scheduleType: 1, status: 1, scheduledAt: 1 })
rideSchema.index({ rideType: 1, status: 1, 'rentalMatchState.slotStartAt': 1, 'rentalMatchState.slotEndAt': 1 })
rideSchema.index({ rideType: 1, 'rentalMatchState.confirmationStatus': 1, 'rentalMatchState.confirmationDeadlineAt': 1 })
rideSchema.index({
  rider: 1,
  status: 1,
  cancelledBy: 1,
  'driverInProgressCancelSettlement.riderPaymentStatus': 1
})
rideSchema.index({ pickupLocation: '2dsphere' })
rideSchema.index({ dropoffLocation: '2dsphere' })
rideSchema.index({ 'passenger.phone': 1 })
rideSchema.index({ driver: 1, actualEndTime: -1, status: 1 })

/* =====================================================
   ⭐ Keep updatedAt synced
===================================================== */

rideSchema.pre('save', function (next) {
  this.updatedAt = Date.now()
  next()
})

// Business recipient data is never included in generic ride/socket serialization.
const redactBilling = (doc, ret) => {
  delete ret.businessBillingSnapshot
  delete ret.gstConfigSnapshot
  return ret
}
rideSchema.set('toJSON', { transform: redactBilling })
rideSchema.set('toObject', { transform: redactBilling })
rideSchema.index({ rider: 1, billingType: 1, actualEndTime: -1 })
rideSchema.index({ status: 1, invoiceAutomation: 1, invoiceId: 1 })
const Ride = mongoose.model('Ride', rideSchema)

module.exports = Ride
