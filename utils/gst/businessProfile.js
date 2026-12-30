const AppError = require('../errors/AppError')
const { validateGstin } = require('./gstin')
const fields = ['legalName', 'gstin', 'billingAddress', 'state', 'stateCode', 'pinCode', 'email']
function normalizeProfile(input) {
  const result = {}
  for (const field of fields) {
    if (typeof input?.[field] !== 'string' || !input[field].trim() || input[field].length > (field === 'billingAddress' ? 1000 : 254)) {
      throw new AppError(`Valid ${field} is required`, 400, { code: 'INVALID_BUSINESS_PROFILE' })
    }
    result[field] = input[field].trim()
  }
  result.gstin = validateGstin(result.gstin, result.stateCode)
  if (!/^[1-9]\d{5}$/.test(result.pinCode) || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(result.email)) {
    throw new AppError('Invalid PIN code or business email', 400, { code: 'INVALID_BUSINESS_PROFILE' })
  }
  result.email = result.email.toLowerCase()
  return result
}
async function billingSnapshot(userId, billingType = 'personal') {
  if (!['personal', 'business'].includes(billingType)) throw new AppError('Invalid billingType', 400, { code: 'INVALID_BILLING_TYPE' })
  if (billingType === 'personal') return null
  const user = await require('../../Models/User/user.model').findById(userId).select('+businessProfile')
  if (!user || user.isActive === false || !user.businessProfile?.enabled) throw new AppError('Enable a complete business profile first', 409, { code: 'BUSINESS_PROFILE_REQUIRED' })
  return { ...normalizeProfile(user.businessProfile), verification: user.businessProfile.verification, capturedAt: new Date() }
}
module.exports = { normalizeProfile, billingSnapshot }
