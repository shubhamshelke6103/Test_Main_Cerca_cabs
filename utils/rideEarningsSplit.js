function roundMoney (n) {
  return Math.round(Number(n) * 100) / 100
}

function computeRideEarningsSplit (grossFare, pricingConfigurations) {
  if (pricingConfigurations !== undefined) {
    const { paise } = require('./driverSettlementMath')
    const platform = Number(pricingConfigurations?.platformFees)
    const driver = Number(pricingConfigurations?.driverCommissions)
    if (!Number.isFinite(platform) || !Number.isFinite(driver) || platform < 0 || driver < 0 || Math.abs(platform + driver - 100) > 0.000001) {
      throw new Error('Commission settings must be percentages summing to 100')
    }
    const gross = paise(grossFare)
    const fee = Math.round(gross * platform / 100)
    return { grossFare: gross / 100, platformFee: fee / 100, driverEarning: (gross - fee) / 100 }
  }
  // Legacy report compatibility only. Financial writes supply Settings.
  const g = Math.max(0, Number(grossFare) || 0)
  if (g <= 0) {
    return { platformFee: 0, driverEarning: 0, grossFare: 0 }
  }

  // The platform cannot take more than the fare on very short rides.
  const platformFee = Math.min(g, 5 + ((g - 100) / 100))
  const driverEarning = g - platformFee

  return {
    platformFee,
    driverEarning,
    grossFare: g
  }
}

module.exports = {
  roundMoney,
  computeRideEarningsSplit
}
