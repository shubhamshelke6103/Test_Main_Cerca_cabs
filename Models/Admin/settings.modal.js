const mongoose = require('mongoose');

const SettingsSchema = new mongoose.Schema({
    gstInvoicing: {
        revision: { type: Number, default: 0 },
        versions: { type: [mongoose.Schema.Types.Mixed], default: [] },
    },
    gst: {
        enabled: { type: Boolean, default: false },
        percentage: { type: Number, default: 3 },
    },
    pricingConfigurations: {
        baseFare: { type: Number, required: true },
        perKmRate: { type: Number, required: true },
        minimumFare: { type: Number, required: true },
        cancellationFees: { type: Number, required: true },
        platformFees: { type: Number, required: true },
        driverCommissions: { type: Number, required: true },
        pickupWaitFreeMinutes: { type: Number, default: 5 },
        pickupWaitTier1EndMinute: { type: Number, default: 8 },
        pickupWaitTier1RatePerMin: { type: Number, default: 4 },
        pickupWaitTier2RatePerMin: { type: Number, default: 2 },
        pickupWaitDriverCancelAfterMinutes: { type: Number, default: 7 },
        /** Used when client omits estimatedDuration: duration ≈ distance / speed (km/h). */
        estimatedAverageSpeedKmh: { type: Number, default: 35 },
        /**
         * INSTANT completion: fareAtBooking is used as a floor only when the trip is "substantive"
         * (actual time and distance both meet thresholds). Short/no-travel trips bill on actuals
         * with minimumFare only—reduces mis-tap / abuse while keeping quote protection on real trips.
         */
        substantiveTripMinDurationMinutes: { type: Number, default: 2 },
        substantiveTripMinDistanceKm: { type: Number, default: 0.3 },
        /** Required actual km ≥ max(substantiveTripMinDistanceKm, this × estimatedDistanceInKm). */
        substantiveTripEstimateDistanceFraction: { type: Number, default: 0.05 },
        /**
         * Time-of-day multipliers for distance + time fares.
         * Per-km distance slabs (0–5, 5–10, 10+ km) live on vehicleServices.*.distanceTiers.
         * When enabled=false, flat pricingConfigurations.perKmRate is used (legacy).
         */
        farePricing: {
            enabled: { type: Boolean, default: false },
            timezone: { type: String, default: 'Asia/Kolkata' },
            timeBands: [
                {
                    id: { type: String },
                    label: { type: String },
                    start: { type: String },
                    end: { type: String },
                    multiplier: { type: Number },
                },
            ],
            timeMultiplierAppliesTo: {
                type: String,
                enum: ['distanceAndTime', 'subtotalExcludingBase'],
                default: 'distanceAndTime',
            },
        },
    },
    intercityPricingConfigurations: {
        enabled: { type: Boolean, default: true },
        /** When true, intercity distance uses city pricingConfigurations.farePricing tiers. */
        useCityFarePricing: { type: Boolean, default: true },
        baseFare: { type: Number, default: 0 },
        perKmRates: {
            cercaZip: { type: Number, default: 10 },
            cercaGlide: { type: Number, default: 12 },
            cercaTitan: { type: Number, default: 16 },
        },
        tollChargeDefault: { type: Number, default: 0 },
        parkingChargeDefault: { type: Number, default: 0 },
        roundTripAllowance: {
            first24Hours: { type: Number, default: 300 },
            next24Hours: { type: Number, default: 500 },
            subsequent24Hours: { type: Number, default: 500 },
        },
        dailyDistanceAllowance: {
            thresholdKm: { type: Number, default: 300 },
            cercaZipPerKm: { type: Number, default: 10 },
            cercaGlidePerKm: { type: Number, default: 12 },
            cercaTitanPerKm: { type: Number, default: 16 },
        },
        matching: {
            batchSize: { type: Number, default: 5 },
            batchWaitSeconds: { type: Number, default: 45 },
            scheduledMatchLeadMinutes: { type: Number, default: 1440 },
            cronIntervalMinutes: { type: Number, default: 5 },
        },
    },
    rentalPricingConfigurations: {
        enabled: { type: Boolean, default: true },
        allowInstantRental: { type: Boolean, default: false },
        gracePeriodMinutes: { type: Number, default: 10, min: 5, max: 10 },
        maxTrustedContactsPerRide: { type: Number, default: 5, min: 1, max: 5 },
        surgeCap: {
            minMultiplier: { type: Number, default: 1.0, min: 1.0 },
            maxMultiplier: { type: Number, default: 1.25, min: 1.0, max: 1.25 },
        },
        commission: {
            baseCommissionPercent: { type: Number, default: 12, min: 0, max: 100 },
            overageCommissionPercent: { type: Number, default: 12, min: 10, max: 15 },
        },
        cancellationFeeDriverSharePercent: { type: Number, default: 100, min: 0, max: 100 },
        cancellationFees: {
            cercaZip: { type: Number, default: 80, min: 0 },
            cercaGlide: { type: Number, default: 100, min: 0 },
            cercaTitan: { type: Number, default: 150, min: 0 },
        },
        overageRates: {
            cercaZip: {
                extraKmRate: { type: Number, default: 11, min: 0 },
                extraMinuteRate: { type: Number, default: 2, min: 0 },
            },
            cercaGlide: {
                extraKmRate: { type: Number, default: 16, min: 0 },
                extraMinuteRate: { type: Number, default: 2.5, min: 0 },
            },
            cercaTitan: {
                extraKmRate: { type: Number, default: 20, min: 0 },
                extraMinuteRate: { type: Number, default: 3.5, min: 0 },
            },
        },
        scheduling: {
            minLeadMinutes: { type: Number, default: 120, min: 0 },
            maxLeadDays: { type: Number, default: 30, min: 1 },
            dispatchLeadMinutes: { type: Number, default: 60, min: 45, max: 60 },
            dispatchMinLeadMinutes: { type: Number, default: 45, min: 30, max: 60 },
            driverConfirmWindowMinutes: { type: Number, default: 7, min: 5, max: 10 },
            reminder1Minutes: { type: Number, default: 30, min: 1 },
            reminder2Minutes: { type: Number, default: 15, min: 1 },
            freeCancelCutoffMinutes: { type: Number, default: 120, min: 0 },
            assignmentGraceMinutes: { type: Number, default: 5, min: 0 },
            slotBufferMinutes: { type: Number, default: 30, min: 0 },
            matchRadiusMeters: { type: Number, default: 15000, min: 1000 },
            batchSize: { type: Number, default: 5, min: 1 },
        },
        passThroughPolicy: {
            tollsAndStateTaxes: { type: String, enum: ['direct'], default: 'direct' },
            parking: { type: String, enum: ['direct'], default: 'direct' },
            note: {
                type: String,
                default: 'Riders pay actual tolls, state taxes, and parking charges directly in cash or UPI.',
            },
        },
        packages: {
            type: [
                {
                    _id: false,
                    code: { type: String, required: true, trim: true, uppercase: true },
                    label: { type: String, required: true },
                    durationHours: { type: Number, required: true, min: 0.5 },
                    durationMinutes: { type: Number, required: true, min: 30 },
                    includedKm: { type: Number, required: true, min: 1 },
                    bestUseCase: { type: String, default: '' },
                    enabled: { type: Boolean, default: true },
                    prices: {
                        cercaZip: { type: Number, required: true, min: 0 },
                        cercaGlide: { type: Number, required: true, min: 0 },
                        cercaTitan: { type: Number, required: true, min: 0 },
                    },
                    priceRanges: {
                        cercaZip: { type: [Number], default: undefined },
                        cercaGlide: { type: [Number], default: undefined },
                        cercaTitan: { type: [Number], default: undefined },
                    },
                },
            ],
            default: () => [
                {
                    code: '1H_10KM',
                    label: '1 Hr / 10 km',
                    durationHours: 1,
                    durationMinutes: 60,
                    includedKm: 10,
                    bestUseCase: 'Quick 2-stop errands, bank/clinic runs',
                    enabled: true,
                    prices: { cercaZip: 209, cercaGlide: 274, cercaTitan: 374 },
                    priceRanges: { cercaZip: [189, 229], cercaGlide: [249, 299], cercaTitan: [349, 399] },
                },
                {
                    code: '2H_20KM',
                    label: '2 Hr / 20 km',
                    durationHours: 2,
                    durationMinutes: 120,
                    includedKm: 20,
                    bestUseCase: 'Client meetings, mall trips',
                    enabled: true,
                    prices: { cercaZip: 404, cercaGlide: 514, cercaTitan: 739 },
                    priceRanges: { cercaZip: [379, 429], cercaGlide: [479, 549], cercaTitan: [699, 779] },
                },
                {
                    code: '4H_40KM',
                    label: '4 Hr / 40 km',
                    durationHours: 4,
                    durationMinutes: 240,
                    includedKm: 40,
                    bestUseCase: 'Half-day business travel, airport + meeting',
                    enabled: true,
                    prices: { cercaZip: 764, cercaGlide: 974, cercaTitan: 1399 },
                    priceRanges: { cercaZip: [699, 829], cercaGlide: [899, 1049], cercaTitan: [1299, 1499] },
                },
                {
                    code: '8H_80KM',
                    label: '8 Hr / 80 km',
                    durationHours: 8,
                    durationMinutes: 480,
                    includedKm: 80,
                    bestUseCase: 'Full-day corporate, wedding/events, sightseeing',
                    enabled: true,
                    prices: { cercaZip: 1450, cercaGlide: 1800, cercaTitan: 2600 },
                    priceRanges: { cercaZip: [1349, 1599], cercaGlide: [1699, 1999], cercaTitan: [2399, 2799] },
                },
                {
                    code: '12H_120KM',
                    label: '12 Hr / 120 km',
                    durationHours: 12,
                    durationMinutes: 720,
                    includedKm: 120,
                    bestUseCase: 'Full-day executive hire / extended local duty',
                    enabled: true,
                    prices: { cercaZip: 2124, cercaGlide: 2599, cercaTitan: 3649 },
                    priceRanges: { cercaZip: [1949, 2299], cercaGlide: [2399, 2799], cercaTitan: [3399, 3899] },
                },
            ],
        },
    },
    services: [
        {
            name: { type: String, required: true },
            price: { type: Number, required: true },
        },
    ],
    systemSettings: {
        maintenanceMode: { type: Boolean, default: false },
        forceUpdate: { type: Boolean, default: false },
        maintenanceMessage: { type: String, required: false },
    },
    appVersions: {
        driverAppVersion: { type: String, required: false },
        userAppVersion: { type: String, required: false },
    },
    payoutConfigurations: {
        minPayoutThreshold: { type: Number, default: 500 },
        payoutSchedule: {
            type: String,
            enum: ['DAILY', 'WEEKLY', 'MONTHLY'],
            default: 'WEEKLY',
        },
        processingDays: { type: Number, default: 3 }, // Business days
    },
    driverSettlementConfigurations: {
        enabled: { type: Boolean, default: true },
        autoAdjustmentEnabled: { type: Boolean, default: true },
        onlinePaymentEnabled: { type: Boolean, default: true },
        partialPaymentAllowed: { type: Boolean, default: true },
        minimumPaymentAmount: { type: Number, default: 1, min: 1 },
        reminderThreshold: { type: Number, default: 500, min: 0 },
        outstandingLimit: { type: Number, default: 1000, min: 0 },
        gracePeriodDays: { type: Number, default: 3, min: 0 },
        reminderIntervalHours: { type: Number, default: 24, min: 1 },
        restrictNewRidesOnOverdue: { type: Boolean, default: false },
    },
    /** Rider app + socket behaviour for prepaid flows */
    paymentFeatures: {
        prepaidWalletEnabled: { type: Boolean, default: true },
        /** When true, pure RAZORPAY bookings must include razorpayPaymentId at ride creation */
        prepaidRazorpayEnabled: { type: Boolean, default: false },
    },
    paymentDisputePolicy: {
        bookingBlockThresholdInr: { type: Number, default: 1 },
        maxPendingDuesBeforeHardBlock: { type: Number, default: 2000 },
        autoConfirmMinutes: { type: Number, default: 30 },
        disputeReportGraceMinutes: { type: Number, default: 0 },
        reminderIntervalHours: { type: Number, default: 6 },
        maxReminders: { type: Number, default: 10 },
        riderFraudSuspendThreshold: { type: Number, default: 3 },
        driverFalseComplaintSuspendThreshold: { type: Number, default: 3 },
    },
    /** Split of cancellation fee retained from rider (percentages sum to 100) */
    cancellationSettlement: {
        cancellationFeeSplitPlatformPercent: { type: Number, default: 50 },
        cancellationFeeSplitDriverPercent: { type: Number, default: 50 },
    },
    /**
     * Ride matching configuration. Currently controls the destination-reach
     * stacked-offer feature: while a driver is on an active INSTANT trip, they
     * can receive ONE additional offer if their live location is within
     * `destinationReachRadiusMeters` of the active drop-off and they don't
     * already have a queued ride. Setting `stackedAccept.enabled` to false
     * (or `destinationReachRadiusMeters` to 0) disables the feature globally.
     */
    rideMatching: {
        destinationReachRadiusMeters: { type: Number, default: 1500 },
        stackedAccept: {
            enabled: { type: Boolean, default: true },
        },
    },
    vehicleServices: {
        cercaZip: {
            name: { type: String, default: 'Cerca Zip' },
            price: { type: Number, required: true, default: 299 },
            perMinuteRate: { type: Number, required: true, default: 2 },
            seats: { type: Number, default: 4 },
            enabled: { type: Boolean, default: true },
            imagePath: { type: String, default: 'assets/cars/cerca-zip.png' },
            distanceTiers: {
                tier1: { maxKm: { type: Number, default: 5 }, ratePerKm: { type: Number } },
                tier2: { maxKm: { type: Number, default: 10 }, ratePerKm: { type: Number } },
                beyondTier2RatePerKm: { type: Number },
            },
        },
        cercaGlide: {
            name: { type: String, default: 'Cerca Glide' },
            price: { type: Number, required: true, default: 499 },
            perMinuteRate: { type: Number, required: true, default: 3 },
            seats: { type: Number, default: 6 },
            enabled: { type: Boolean, default: true },
            imagePath: { type: String, default: 'assets/cars/cerca-glide.png' },
            distanceTiers: {
                tier1: { maxKm: { type: Number, default: 5 }, ratePerKm: { type: Number } },
                tier2: { maxKm: { type: Number, default: 10 }, ratePerKm: { type: Number } },
                beyondTier2RatePerKm: { type: Number },
            },
        },
        cercaTitan: {
            name: { type: String, default: 'Cerca Titan' },
            price: { type: Number, required: true, default: 699 },
            perMinuteRate: { type: Number, required: true, default: 4 },
            seats: { type: Number, default: 8 },
            enabled: { type: Boolean, default: true },
            imagePath: { type: String, default: 'assets/cars/cerca-titan.png' },
            distanceTiers: {
                tier1: { maxKm: { type: Number, default: 5 }, ratePerKm: { type: Number } },
                tier2: { maxKm: { type: Number, default: 10 }, ratePerKm: { type: Number } },
                beyondTier2RatePerKm: { type: Number },
            },
        }
    },
}, { timestamps: true });

module.exports = mongoose.model('Settings', SettingsSchema);
