/**
 * Cerca Hourly Rental Pricing, Scheduling, Cancellation & Payout Engine.
 *
 * Canonical vehicle tier keys strictly follow the project standard:
 *   - cercaZip   (Hatchback)
 *   - cercaGlide (Sedan)
 *   - cercaTitan (SUV / MUV)
 *
 * All rates, package prices, commission percentages, grace period, surge cap,
 * cancellation fees, and scheduling windows are admin-configurable via
 * MongoDB `Settings.rentalPricingConfigurations`.
 */

const {
  VEHICLE_SERVICE_KEYS,
  resolveCanonicalVehicleTier,
} = require('./vehicleServicesKeys')
const { paise } = require('./driverSettlementMath')
const { roundMoney } = require('./rideEarningsSplit')

const RENTAL_PACKAGE_CODES = [
  '1H_10KM',
  '2H_20KM',
  '4H_40KM',
  '8H_80KM',
  '12H_120KM',
]

const DEFAULT_RENTAL_PACKAGES = [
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
]

const DEFAULT_RENTAL_CONFIG = {
  enabled: true,
  allowInstantRental: false,
  gracePeriodMinutes: 10,
  maxTrustedContactsPerRide: 5,
  surgeCap: {
    minMultiplier: 1.0,
    maxMultiplier: 1.25,
  },
  commission: {
    baseCommissionPercent: 12,
    overageCommissionPercent: 12,
  },
  cancellationFeeDriverSharePercent: 100,
  cancellationFees: {
    cercaZip: 80,
    cercaGlide: 100,
    cercaTitan: 150,
  },
  overageRates: {
    cercaZip: { extraKmRate: 11, extraMinuteRate: 2 },
    cercaGlide: { extraKmRate: 16, extraMinuteRate: 2.5 },
    cercaTitan: { extraKmRate: 20, extraMinuteRate: 3.5 },
  },
  scheduling: {
    minLeadMinutes: 120,
    maxLeadDays: 30,
    dispatchLeadMinutes: 60,
    dispatchMinLeadMinutes: 45,
    driverConfirmWindowMinutes: 7,
    reminder1Minutes: 30,
    reminder2Minutes: 15,
    freeCancelCutoffMinutes: 120,
    assignmentGraceMinutes: 5,
    slotBufferMinutes: 30,
    matchRadiusMeters: 15000,
    batchSize: 5,
  },
  passThroughPolicy: {
    tollsAndStateTaxes: 'direct',
    parking: 'direct',
    note: 'Riders pay actual tolls, state taxes, and parking charges directly in cash or UPI.',
  },
  packages: DEFAULT_RENTAL_PACKAGES,
}

const PASS_THROUGH_FEES_INFO = {
  tollsAndStateTaxes: {
    paidDirectly: true,
    includedInRideFare: false,
    commissionApplicable: false,
    note: 'Riders pay actual tolls and state taxes directly at the booth or to the driver in cash/UPI.',
  },
  parking: {
    paidDirectly: true,
    includedInRideFare: false,
    commissionApplicable: false,
    note: 'Riders pay parking slips directly to the driver in cash or UPI.',
  },
}

const toPlainObject = (docOrObj) => {
  if (!docOrObj) return {}
  if (typeof docOrObj.toObject === 'function') {
    return docOrObj.toObject({ flattenMaps: true })
  }
  return docOrObj
}

const normalizeTierKey = (rawTier, { allowDefault = false } = {}) => {
  const resolved = resolveCanonicalVehicleTier(rawTier)
  if (resolved === false) return null
  if (resolved === null) return allowDefault ? 'cercaZip' : null
  return VEHICLE_SERVICE_KEYS.includes(resolved) ? resolved : null
}

const mergePackages = (storedPackages) => {
  if (!Array.isArray(storedPackages) || storedPackages.length === 0) {
    return DEFAULT_RENTAL_PACKAGES.map((pkg) => ({
      ...pkg,
      prices: { ...pkg.prices },
      priceRanges: {
        cercaZip: [...pkg.priceRanges.cercaZip],
        cercaGlide: [...pkg.priceRanges.cercaGlide],
        cercaTitan: [...pkg.priceRanges.cercaTitan],
      },
    }))
  }

  return storedPackages.map((rawPkg) => {
    const pkg = toPlainObject(rawPkg)
    const code = String(pkg.code || '').trim().toUpperCase()
    const base = DEFAULT_RENTAL_PACKAGES.find((d) => d.code === code) || {
      code,
      label: pkg.label || code,
      durationHours: Number(pkg.durationHours) || 1,
      durationMinutes: Number(pkg.durationMinutes) || (Number(pkg.durationHours) || 1) * 60,
      includedKm: Number(pkg.includedKm) || 10,
      bestUseCase: pkg.bestUseCase || '',
      enabled: true,
      prices: { cercaZip: 0, cercaGlide: 0, cercaTitan: 0 },
      priceRanges: { cercaZip: [0, 0], cercaGlide: [0, 0], cercaTitan: [0, 0] },
    }

    const durationHours = Number.isFinite(Number(pkg.durationHours))
      ? Number(pkg.durationHours)
      : base.durationHours
    const durationMinutes = Number.isFinite(Number(pkg.durationMinutes))
      ? Number(pkg.durationMinutes)
      : durationHours * 60

    const prices = {}
    const priceRanges = {}
    for (const key of VEHICLE_SERVICE_KEYS) {
      const p = Number(pkg.prices?.[key])
      prices[key] = Number.isFinite(p) && p >= 0 ? roundMoney(p) : base.prices[key]
      const r = pkg.priceRanges?.[key]
      priceRanges[key] = Array.isArray(r) && r.length === 2
        ? [Number(r[0]), Number(r[1])]
        : [...base.priceRanges[key]]
    }

    return {
      code: base.code,
      label: pkg.label || base.label,
      durationHours,
      durationMinutes,
      includedKm: Number.isFinite(Number(pkg.includedKm))
        ? Number(pkg.includedKm)
        : base.includedKm,
      bestUseCase: pkg.bestUseCase !== undefined ? pkg.bestUseCase : base.bestUseCase,
      enabled: pkg.enabled !== undefined ? Boolean(pkg.enabled) : base.enabled,
      prices,
      priceRanges,
    }
  })
}

/**
 * Merge stored Settings.rentalPricingConfigurations with safe PDF defaults.
 * Accepts either the full Settings document or the nested rental config object.
 */
const getRentalConfig = (settingsOrConfig) => {
  const plain = toPlainObject(settingsOrConfig)
  const raw = toPlainObject(
    plain.rentalPricingConfigurations !== undefined
      ? plain.rentalPricingConfigurations
      : plain
  )

  const overageRates = {}
  const cancellationFees = {}
  for (const key of VEHICLE_SERVICE_KEYS) {
    const defOverage = DEFAULT_RENTAL_CONFIG.overageRates[key]
    const rawOverage = toPlainObject(raw.overageRates?.[key])
    const kmRate = Number(rawOverage.extraKmRate)
    const minRate = Number(rawOverage.extraMinuteRate)
    overageRates[key] = {
      extraKmRate: Number.isFinite(kmRate) && kmRate >= 0 ? kmRate : defOverage.extraKmRate,
      extraMinuteRate: Number.isFinite(minRate) && minRate >= 0 ? minRate : defOverage.extraMinuteRate,
    }

    const cancelFee = Number(raw.cancellationFees?.[key])
    cancellationFees[key] =
      Number.isFinite(cancelFee) && cancelFee >= 0
        ? roundMoney(cancelFee)
        : DEFAULT_RENTAL_CONFIG.cancellationFees[key]
  }

  const rawSched = toPlainObject(raw.scheduling)
  const scheduling = { ...DEFAULT_RENTAL_CONFIG.scheduling }
  for (const field of Object.keys(DEFAULT_RENTAL_CONFIG.scheduling)) {
    const n = Number(rawSched[field])
    if (Number.isFinite(n) && n >= 0) scheduling[field] = n
  }

  const rawSurge = toPlainObject(raw.surgeCap)
  const minMult = Number(rawSurge.minMultiplier)
  const maxMult = Number(rawSurge.maxMultiplier)
  const surgeCap = {
    minMultiplier: Number.isFinite(minMult) && minMult >= 1 ? minMult : DEFAULT_RENTAL_CONFIG.surgeCap.minMultiplier,
    maxMultiplier: Number.isFinite(maxMult) && maxMult >= 1 ? Math.min(maxMult, 1.25) : DEFAULT_RENTAL_CONFIG.surgeCap.maxMultiplier,
  }

  const rawComm = toPlainObject(raw.commission)
  const baseComm = Number(rawComm.baseCommissionPercent)
  const overageComm = Number(rawComm.overageCommissionPercent)
  const commission = {
    baseCommissionPercent:
      Number.isFinite(baseComm) && baseComm >= 0 && baseComm <= 100
        ? baseComm
        : DEFAULT_RENTAL_CONFIG.commission.baseCommissionPercent,
    overageCommissionPercent:
      Number.isFinite(overageComm) && overageComm >= 0 && overageComm <= 100
        ? overageComm
        : DEFAULT_RENTAL_CONFIG.commission.overageCommissionPercent,
  }

  const graceRaw = Number(raw.gracePeriodMinutes)
  const gracePeriodMinutes = Number.isFinite(graceRaw)
    ? graceRaw
    : DEFAULT_RENTAL_CONFIG.gracePeriodMinutes

  const driverShareRaw = Number(raw.cancellationFeeDriverSharePercent)
  const cancellationFeeDriverSharePercent =
    Number.isFinite(driverShareRaw) && driverShareRaw >= 0 && driverShareRaw <= 100
      ? driverShareRaw
      : DEFAULT_RENTAL_CONFIG.cancellationFeeDriverSharePercent

  const maxContactsRaw = Number(raw.maxTrustedContactsPerRide)
  const maxTrustedContactsPerRide =
    Number.isFinite(maxContactsRaw) && maxContactsRaw >= 1 && maxContactsRaw <= 5
      ? Math.floor(maxContactsRaw)
      : DEFAULT_RENTAL_CONFIG.maxTrustedContactsPerRide

  return {
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : DEFAULT_RENTAL_CONFIG.enabled,
    allowInstantRental:
      raw.allowInstantRental !== undefined
        ? Boolean(raw.allowInstantRental)
        : DEFAULT_RENTAL_CONFIG.allowInstantRental,
    gracePeriodMinutes,
    maxTrustedContactsPerRide,
    surgeCap,
    commission,
    cancellationFeeDriverSharePercent,
    cancellationFees,
    overageRates,
    scheduling,
    passThroughPolicy: {
      ...DEFAULT_RENTAL_CONFIG.passThroughPolicy,
      ...toPlainObject(raw.passThroughPolicy),
    },
    packages: mergePackages(raw.packages),
  }
}

/**
 * Validate admin-supplied rentalPricingConfigurations payload.
 * Throws Error with clear message on invalid bounds.
 */
const validateRentalConfig = (rawConfig) => {
  if (!rawConfig || typeof rawConfig !== 'object') return

  if (rawConfig.gracePeriodMinutes !== undefined) {
    const g = Number(rawConfig.gracePeriodMinutes)
    if (!Number.isFinite(g) || g < 5 || g > 10) {
      throw new Error('rentalPricingConfigurations.gracePeriodMinutes must be between 5 and 10')
    }
  }

  if (rawConfig.maxTrustedContactsPerRide !== undefined) {
    const c = Number(rawConfig.maxTrustedContactsPerRide)
    if (!Number.isFinite(c) || c < 1 || c > 5) {
      throw new Error('rentalPricingConfigurations.maxTrustedContactsPerRide must be between 1 and 5')
    }
  }

  if (rawConfig.surgeCap) {
    const minM = Number(rawConfig.surgeCap.minMultiplier ?? 1)
    const maxM = Number(rawConfig.surgeCap.maxMultiplier ?? 1.25)
    if (!Number.isFinite(minM) || minM < 1 || !Number.isFinite(maxM) || maxM < minM || maxM > 1.25) {
      throw new Error('rentalPricingConfigurations.surgeCap must satisfy 1.0 <= minMultiplier <= maxMultiplier <= 1.25')
    }
  }

  if (rawConfig.commission) {
    if (rawConfig.commission.baseCommissionPercent !== undefined) {
      const bc = Number(rawConfig.commission.baseCommissionPercent)
      if (!Number.isFinite(bc) || bc < 0 || bc > 100) {
        throw new Error('rentalPricingConfigurations.commission.baseCommissionPercent must be between 0 and 100')
      }
    }
    if (rawConfig.commission.overageCommissionPercent !== undefined) {
      const oc = Number(rawConfig.commission.overageCommissionPercent)
      if (!Number.isFinite(oc) || oc < 10 || oc > 15) {
        throw new Error('rentalPricingConfigurations.commission.overageCommissionPercent must be between 10 and 15 (driver keeps 85%–90%)')
      }
    }
  }

  if (rawConfig.cancellationFeeDriverSharePercent !== undefined) {
    const ds = Number(rawConfig.cancellationFeeDriverSharePercent)
    if (!Number.isFinite(ds) || ds < 0 || ds > 100) {
      throw new Error('rentalPricingConfigurations.cancellationFeeDriverSharePercent must be between 0 and 100')
    }
  }

  if (rawConfig.cancellationFees) {
    for (const key of VEHICLE_SERVICE_KEYS) {
      if (rawConfig.cancellationFees[key] === undefined) continue
      const f = Number(rawConfig.cancellationFees[key])
      if (!Number.isFinite(f) || f < 0) {
        throw new Error(`rentalPricingConfigurations.cancellationFees.${key} must be a non-negative number`)
      }
    }
  }

  if (rawConfig.overageRates) {
    for (const key of VEHICLE_SERVICE_KEYS) {
      const rate = rawConfig.overageRates[key]
      if (!rate) continue
      if (rate.extraKmRate !== undefined && (!Number.isFinite(Number(rate.extraKmRate)) || Number(rate.extraKmRate) < 0)) {
        throw new Error(`rentalPricingConfigurations.overageRates.${key}.extraKmRate must be non-negative`)
      }
      if (rate.extraMinuteRate !== undefined && (!Number.isFinite(Number(rate.extraMinuteRate)) || Number(rate.extraMinuteRate) < 0)) {
        throw new Error(`rentalPricingConfigurations.overageRates.${key}.extraMinuteRate must be non-negative`)
      }
    }
  }

  if (rawConfig.scheduling) {
    const s = rawConfig.scheduling
    if (s.dispatchLeadMinutes !== undefined) {
      const d = Number(s.dispatchLeadMinutes)
      if (!Number.isFinite(d) || d < 45 || d > 60) {
        throw new Error('rentalPricingConfigurations.scheduling.dispatchLeadMinutes must be between 45 and 60')
      }
    }
    if (s.driverConfirmWindowMinutes !== undefined) {
      const w = Number(s.driverConfirmWindowMinutes)
      if (!Number.isFinite(w) || w < 5 || w > 10) {
        throw new Error('rentalPricingConfigurations.scheduling.driverConfirmWindowMinutes must be between 5 and 10')
      }
    }
    if (s.minLeadMinutes !== undefined && (!Number.isFinite(Number(s.minLeadMinutes)) || Number(s.minLeadMinutes) < 0)) {
      throw new Error('rentalPricingConfigurations.scheduling.minLeadMinutes must be non-negative')
    }
    if (s.maxLeadDays !== undefined && (!Number.isFinite(Number(s.maxLeadDays)) || Number(s.maxLeadDays) < 1)) {
      throw new Error('rentalPricingConfigurations.scheduling.maxLeadDays must be at least 1')
    }
  }

  if (rawConfig.packages !== undefined) {
    if (!Array.isArray(rawConfig.packages) || rawConfig.packages.length === 0) {
      throw new Error('rentalPricingConfigurations.packages must be a non-empty array')
    }
    const seen = new Set()
    for (const pkg of rawConfig.packages) {
      const code = String(pkg?.code || '').trim().toUpperCase()
      if (!code) {
        throw new Error('Each rental package must have a non-empty code')
      }
      if (seen.has(code)) {
        throw new Error(`Duplicate rental package code: ${code}`)
      }
      seen.add(code)
      const hrs = Number(pkg.durationHours)
      if (!Number.isFinite(hrs) || hrs <= 0) {
        throw new Error(`Rental package ${code}: durationHours must be positive`)
      }
      const km = Number(pkg.includedKm)
      if (!Number.isFinite(km) || km <= 0) {
        throw new Error(`Rental package ${code}: includedKm must be positive`)
      }
      if (!pkg.prices || typeof pkg.prices !== 'object') {
        throw new Error(`Rental package ${code}: prices object is required`)
      }
      for (const key of VEHICLE_SERVICE_KEYS) {
        const p = Number(pkg.prices[key])
        if (!Number.isFinite(p) || p < 0) {
          throw new Error(`Rental package ${code}: prices.${key} must be a non-negative number`)
        }
      }
    }
  }
}

const findRentalPackage = (config, packageCode) => {
  const normalized = String(packageCode || '').trim().toUpperCase()
  if (!normalized) return null
  return config.packages.find((p) => String(p.code).toUpperCase() === normalized) || null
}

const clampPeakMultiplier = (rawMultiplier, config) => {
  const minM = config?.surgeCap?.minMultiplier ?? 1.0
  const maxM = Math.min(config?.surgeCap?.maxMultiplier ?? 1.25, 1.25)
  const n = Number(rawMultiplier)
  if (!Number.isFinite(n) || n <= 0) return minM
  return roundMoney(Math.max(minM, Math.min(maxM, n)))
}

/**
 * Validate advance scheduling window (default 2 hours to 30 days ahead).
 */
const validateRentalScheduleWindow = (scheduledAtInput, nowInput = new Date(), config = DEFAULT_RENTAL_CONFIG) => {
  const scheduledAt = scheduledAtInput instanceof Date ? scheduledAtInput : new Date(scheduledAtInput)
  const now = nowInput instanceof Date ? nowInput : new Date(nowInput)
  if (!scheduledAtInput || Number.isNaN(scheduledAt.getTime())) {
    return { valid: false, code: 'RENTAL_SCHEDULE_TIME_REQUIRED', message: 'A valid scheduled pickup date and time is required' }
  }

  const minLeadMs = (config.scheduling?.minLeadMinutes ?? 120) * 60 * 1000
  const maxLeadMs = (config.scheduling?.maxLeadDays ?? 30) * 24 * 60 * 60 * 1000
  const deltaMs = scheduledAt.getTime() - now.getTime()

  if (deltaMs < minLeadMs) {
    return {
      valid: false,
      code: 'RENTAL_LEAD_TIME_TOO_SHORT',
      message: `Rental pickup must be scheduled at least ${config.scheduling?.minLeadMinutes ?? 120} minutes ahead`,
    }
  }

  if (deltaMs > maxLeadMs) {
    return {
      valid: false,
      code: 'RENTAL_LEAD_TIME_EXCEEDED',
      message: `Rental pickup cannot be scheduled more than ${config.scheduling?.maxLeadDays ?? 30} days ahead`,
    }
  }

  return { valid: true, scheduledAt }
}

/**
 * Compute rental driver payout & platform fee split using integer paise math.
 * Base package: flat `baseCommissionPercent` (default 12%).
 * Overage charges: `overageCommissionPercent` (default 12%, bounded 10%–15% so driver keeps 85%–90%).
 */
const computeRentalEarningsSplit = ({
  baseFare = 0,
  overageFare = 0,
  config = DEFAULT_RENTAL_CONFIG,
}) => {
  const baseCommissionPercent = Number(config?.commission?.baseCommissionPercent ?? 12)
  const overageCommissionPercent = Number(config?.commission?.overageCommissionPercent ?? 12)

  const basePaise = paise(Math.max(0, Number(baseFare) || 0), 'baseFare')
  const overagePaise = paise(Math.max(0, Number(overageFare) || 0), 'overageFare')

  const basePlatformPaise = Math.round((basePaise * baseCommissionPercent) / 100)
  const baseDriverPaise = basePaise - basePlatformPaise

  const overagePlatformPaise = Math.round((overagePaise * overageCommissionPercent) / 100)
  const overageDriverPaise = overagePaise - overagePlatformPaise

  const grossPaise = basePaise + overagePaise
  const totalPlatformPaise = basePlatformPaise + overagePlatformPaise
  const totalDriverPaise = grossPaise - totalPlatformPaise

  return {
    grossFare: grossPaise / 100,
    platformFee: totalPlatformPaise / 100,
    driverEarning: totalDriverPaise / 100,
    baseFare: basePaise / 100,
    basePlatformFee: basePlatformPaise / 100,
    baseDriverEarning: baseDriverPaise / 100,
    overageFare: overagePaise / 100,
    overagePlatformFee: overagePlatformPaise / 100,
    overageDriverEarning: overageDriverPaise / 100,
    baseCommissionPercent,
    overageCommissionPercent,
    driverOverageKeepPercent: roundMoney(100 - overageCommissionPercent),
  }
}

/**
 * Quote a rental package for a canonical vehicle tier.
 */
const calculateRentalQuote = ({
  packageCode,
  vehicleType,
  peakMultiplier = 1,
  settings,
  config: providedConfig,
}) => {
  const config = providedConfig || getRentalConfig(settings)
  const tierKey = normalizeTierKey(vehicleType)
  if (!tierKey) {
    throw new Error(`Invalid vehicle type for rental: ${vehicleType}. Use cercaZip, cercaGlide, or cercaTitan.`)
  }

  const pkg = findRentalPackage(config, packageCode)
  if (!pkg || !pkg.enabled) {
    throw new Error(`Invalid or disabled rental package: ${packageCode}`)
  }

  const multiplier = clampPeakMultiplier(peakMultiplier, config)
  const rawBasePrice = Number(pkg.prices[tierKey]) || 0
  const baseFare = roundMoney(rawBasePrice * multiplier)
  const overage = config.overageRates[tierKey]
  const cancellationFee = config.cancellationFees[tierKey]
  const earnings = computeRentalEarningsSplit({ baseFare, overageFare: 0, config })

  return {
    packageCode: pkg.code,
    label: pkg.label,
    durationHours: pkg.durationHours,
    durationMinutes: pkg.durationMinutes,
    includedKm: pkg.includedKm,
    bestUseCase: pkg.bestUseCase,
    vehicleType: tierKey,
    rawBasePrice: roundMoney(rawBasePrice),
    peakMultiplier: multiplier,
    maxPeakMultiplier: config.surgeCap.maxMultiplier,
    baseFare,
    gracePeriodMinutes: config.gracePeriodMinutes,
    overageRates: {
      extraKmRate: overage.extraKmRate,
      extraMinuteRate: overage.extraMinuteRate,
    },
    cancellationFee,
    passThroughFees: PASS_THROUGH_FEES_INFO,
    earningsBreakdown: earnings,
    scheduling: {
      minLeadMinutes: config.scheduling.minLeadMinutes,
      maxLeadDays: config.scheduling.maxLeadDays,
      dispatchLeadMinutes: config.scheduling.dispatchLeadMinutes,
      driverConfirmWindowMinutes: config.scheduling.driverConfirmWindowMinutes,
      freeCancelCutoffMinutes: config.scheduling.freeCancelCutoffMinutes,
      assignmentGraceMinutes: config.scheduling.assignmentGraceMinutes,
    },
  }
}

/**
 * Calculate final rental fare at trip completion using the immutable booking snapshot.
 * Enforces strict base package floor and grace period before overage kicks in.
 */
const calculateRentalCompletionFare = ({
  packageSnapshot,
  actualDurationMinutes = 0,
  actualDistanceKm = 0,
  config: providedConfig,
}) => {
  if (!packageSnapshot) {
    throw new Error('Missing rentalPackage snapshot for rental completion fare calculation')
  }

  const durationMinutes = Math.max(0, Number(actualDurationMinutes) || 0)
  const distanceKm = Math.max(0, roundMoney(actualDistanceKm))

  const includedMinutes = Math.max(
    0,
    Number(packageSnapshot.durationMinutes) || (Number(packageSnapshot.durationHours) || 0) * 60
  )
  const includedKm = Math.max(0, Number(packageSnapshot.includedKm) || 0)
  const gracePeriodMinutes = Math.max(
    0,
    Number(packageSnapshot.gracePeriodMinutes ?? providedConfig?.gracePeriodMinutes ?? 10)
  )

  const baseFare = roundMoney(Math.max(0, Number(packageSnapshot.baseFare) || 0))
  const extraKmRate = Math.max(0, Number(packageSnapshot.extraKmRate) || 0)
  const extraMinuteRate = Math.max(0, Number(packageSnapshot.extraMinuteRate) || 0)

  const billableExtraKm = Math.max(0, roundMoney(distanceKm - includedKm))
  const billableExtraMinutes = Math.max(
    0,
    Math.ceil(durationMinutes - (includedMinutes + gracePeriodMinutes))
  )

  const extraDistanceFare = roundMoney(billableExtraKm * extraKmRate)
  const extraTimeFare = roundMoney(billableExtraMinutes * extraMinuteRate)
  const overageTotal = roundMoney(extraDistanceFare + extraTimeFare)
  const finalFare = roundMoney(Math.max(baseFare, baseFare + overageTotal))

  const effectiveConfig = {
    commission: {
      baseCommissionPercent:
        packageSnapshot.baseCommissionPercent ??
        providedConfig?.commission?.baseCommissionPercent ??
        12,
      overageCommissionPercent:
        packageSnapshot.overageCommissionPercent ??
        providedConfig?.commission?.overageCommissionPercent ??
        12,
    },
  }
  const earnings = computeRentalEarningsSplit({
    baseFare,
    overageFare: overageTotal,
    config: effectiveConfig,
  })

  return {
    baseFare,
    distanceFare: extraDistanceFare,
    timeFare: extraTimeFare,
    subtotal: finalFare,
    fareAfterMinimum: finalFare,
    finalFare,
    packageFloorApplied: overageTotal === 0,
    includedKm,
    includedMinutes,
    gracePeriodMinutes,
    actualDistanceKm: distanceKm,
    actualDurationMinutes: durationMinutes,
    billableExtraKm,
    billableExtraMinutes,
    extraDistanceFare,
    extraTimeFare,
    overageTotal,
    extraKmRate,
    extraMinuteRate,
    baseCommissionPercent: earnings.baseCommissionPercent,
    overageCommissionPercent: earnings.overageCommissionPercent,
    earningsBreakdown: earnings,
    passThroughPolicy: {
      tollsAndStateTaxes: 'direct',
      parking: 'direct',
    },
  }
}

/**
 * Determine flat rental cancellation fee per unified policy:
 *  - Free if cancelled by driver or system.
 *  - Free if no driver is assigned yet.
 *  - Free if cancelled >= freeCancelCutoffMinutes before scheduled pickup (default 120 min).
 *  - Free if cancelled within assignmentGraceMinutes of driver assignment (default 5 min).
 *  - Flat tier fee (₹80 cercaZip / ₹100 cercaGlide / ₹150 cercaTitan) otherwise.
 */
const evaluateRentalCancellationFee = ({
  ride,
  cancelledBy,
  now = new Date(),
  config: providedConfig,
}) => {
  const actor = String(cancelledBy || 'system').toLowerCase()
  const config = providedConfig || DEFAULT_RENTAL_CONFIG
  const tierKey = normalizeTierKey(ride?.vehicleType || ride?.vehicleService, { allowDefault: true })
  const flatFee = Number.isFinite(Number(ride?.rentalPackage?.cancellationFee))
    ? Number(ride.rentalPackage.cancellationFee)
    : Number(config.cancellationFees?.[tierKey] ?? 0)

  const driverSharePercent = Number(config.cancellationFeeDriverSharePercent ?? 100)
  const makeSplit = (fee) => {
    const feePaise = paise(Math.max(0, fee))
    const driverPaise = Math.round((feePaise * driverSharePercent) / 100)
    const platformPaise = feePaise - driverPaise
    return {
      feeAmount: feePaise / 100,
      driverShare: driverPaise / 100,
      platformShare: platformPaise / 100,
      driverSharePercent,
      platformSharePercent: roundMoney(100 - driverSharePercent),
    }
  }

  if (actor !== 'rider') {
    return { isFree: true, feeReason: 'CANCELLED_BY_NON_RIDER', ...makeSplit(0) }
  }

  if (!ride?.driver) {
    return { isFree: true, feeReason: 'FREE_BEFORE_DRIVER_ASSIGNMENT', ...makeSplit(0) }
  }

  const nowMs = (now instanceof Date ? now : new Date(now)).getTime()
  const freeCutoffMs = (config.scheduling?.freeCancelCutoffMinutes ?? 120) * 60 * 1000
  if (ride.scheduledAt) {
    const scheduledMs = new Date(ride.scheduledAt).getTime()
    if (Number.isFinite(scheduledMs) && scheduledMs - nowMs >= freeCutoffMs) {
      return { isFree: true, feeReason: 'FREE_BEFORE_PICKUP_CUTOFF', ...makeSplit(0) }
    }
  }

  const assignmentGraceMs = (config.scheduling?.assignmentGraceMinutes ?? 5) * 60 * 1000
  const assignedAt = ride.rentalMatchState?.driverAssignedAt || ride.driverAcceptAt
  if (assignedAt) {
    const assignedMs = new Date(assignedAt).getTime()
    if (Number.isFinite(assignedMs) && nowMs - assignedMs <= assignmentGraceMs) {
      return { isFree: true, feeReason: 'FREE_WITHIN_ASSIGNMENT_GRACE', ...makeSplit(0) }
    }
  }

  return {
    isFree: false,
    feeReason: 'POST_DISPATCH_FLAT_FEE',
    ...makeSplit(flatFee),
  }
}

/**
 * Helper to check whether two time intervals [aStart, aEnd) and [bStart, bEnd) overlap.
 */
const doTimeSlotsOverlap = (aStart, aEnd, bStart, bEnd) => {
  const as = new Date(aStart).getTime()
  const ae = new Date(aEnd).getTime()
  const bs = new Date(bStart).getTime()
  const be = new Date(bEnd).getTime()
  if (![as, ae, bs, be].every(Number.isFinite)) return false
  return as < be && bs < ae
}

/**
 * Build public-safe rental packages payload for rider/web apps.
 */
const formatPublicRentalCatalog = (settingsOrConfig) => {
  const config = getRentalConfig(settingsOrConfig)
  return {
    enabled: config.enabled,
    allowInstantRental: config.allowInstantRental,
    vehicleTiers: VEHICLE_SERVICE_KEYS,
    gracePeriodMinutes: config.gracePeriodMinutes,
    maxTrustedContactsPerRide: config.maxTrustedContactsPerRide,
    surgeCap: config.surgeCap,
    overageRates: config.overageRates,
    cancellationFees: config.cancellationFees,
    scheduling: config.scheduling,
    passThroughFees: PASS_THROUGH_FEES_INFO,
    packages: config.packages
      .filter((p) => p.enabled)
      .map((pkg) => ({
        code: pkg.code,
        label: pkg.label,
        durationHours: pkg.durationHours,
        durationMinutes: pkg.durationMinutes,
        includedKm: pkg.includedKm,
        bestUseCase: pkg.bestUseCase,
        prices: pkg.prices,
      })),
  }
}

/**
 * Strip sensitive OTP fields from a rental ride object before emitting to drivers.
 */
const stripOtpForDriverPayload = (rideObj) => {
  if (!rideObj || typeof rideObj !== 'object') return rideObj
  const plain = typeof rideObj.toObject === 'function' ? rideObj.toObject() : { ...rideObj }
  if (String(plain.rideType || '').toLowerCase() === 'rental' || String(plain.bookingType || '').toUpperCase() === 'RENTAL') {
    delete plain.startOtp
    delete plain.stopOtp
  }
  return plain
}

module.exports = {
  RENTAL_PACKAGE_CODES,
  DEFAULT_RENTAL_PACKAGES,
  DEFAULT_RENTAL_CONFIG,
  PASS_THROUGH_FEES_INFO,
  normalizeTierKey,
  getRentalConfig,
  validateRentalConfig,
  findRentalPackage,
  clampPeakMultiplier,
  validateRentalScheduleWindow,
  computeRentalEarningsSplit,
  calculateRentalQuote,
  calculateRentalCompletionFare,
  evaluateRentalCancellationFee,
  doTimeSlotsOverlap,
  formatPublicRentalCatalog,
  stripOtpForDriverPayload,
}
