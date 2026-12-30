const { authenticateUser } = require('../utils/userAuth')
const AppError = require('../utils/errors/AppError')
// Preserve anonymous legacy personal quotes/bookings. Business always requires a real rider token.
exports.authenticateBusiness = (req, res, next) => {
  if (req.body?.billingType !== undefined && !['personal', 'business'].includes(req.body.billingType)) return next(new AppError('Invalid billingType', 400))
  if (req.body?.billingType === 'business') return authenticateUser(req, res, next)
  next()
}
exports.rejectProtectedBilling = (req, res, next) => {
  const forbidden = /^(businessProfile|businessBillingSnapshot|gstConfigSnapshot|gstPlaceOfSupply|taxSnapshot|fareBeforeGst|gstInvoicing)(\.|$)/
  const hasProtected = obj => obj && typeof obj === 'object' && Object.entries(obj).some(([key, value]) => forbidden.test(key) || key.startsWith('$') || hasProtected(value))
  if (hasProtected(req.body)) return next(new AppError('Billing fields must be changed through the authorized billing APIs', 400, { code: 'PROTECTED_BILLING_FIELDS' }))
  next()
}
