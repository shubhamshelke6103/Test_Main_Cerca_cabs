const User = require('../../Models/User/user.model')
const AppError = require('../../utils/errors/AppError')
const asyncHandler = require('../../utils/errors/asyncHandler')
const { normalizeProfile } = require('../../utils/gst/businessProfile')
const load = async id => {
  const user = await User.findById(id).select('+businessProfile')
  if (!user) throw new AppError('User not found', 404)
  return user
}
exports.get = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'private, no-store')
  const user = await load(req.userId)
  res.json({ success: true, data: user.businessProfile || null })
})
exports.put = asyncHandler(async (req, res) => {
  const user = await load(req.userId)
  const profile = normalizeProfile(req.body)
  const old = user.businessProfile
  // A changed legal identity/address needs verification again. Client verification fields are ignored.
  const same = old && Object.keys(profile).every(key => profile[key] === old[key])
  const value = { ...profile, enabled: old?.enabled || false, verification: same ? old.verification : { status: 'unverified' } }
  await User.updateOne({ _id: req.userId }, { $set: { businessProfile: value } })
  res.json({ success: true, data: value })
})
exports.status = asyncHandler(async (req, res) => {
  if (typeof req.body.enabled !== 'boolean') throw new AppError('enabled must be boolean', 400)
  const user = await load(req.userId)
  if (!user.businessProfile) throw new AppError('Create business profile first', 409)
  if (req.body.enabled) normalizeProfile(user.businessProfile)
  await User.updateOne({ _id: req.userId }, { $set: { 'businessProfile.enabled': req.body.enabled } })
  res.json({ success: true, data: { enabled: req.body.enabled } })
})
exports.verify = asyncHandler(async (req, res) => {
  const user = await load(req.userId)
  const profile = normalizeProfile(user.businessProfile)
  const endpoint = process.env.GSTIN_VERIFICATION_URL
  if (!endpoint || !process.env.GSTIN_VERIFICATION_TOKEN) throw new AppError('GSTIN provider is not configured; format validation is not verification', 503, { code: 'GSTIN_PROVIDER_UNAVAILABLE' })
  if (new URL(endpoint).protocol !== 'https:') throw new AppError('GSTIN provider requires HTTPS', 503)
  let result
  try {
    const response = await fetch(endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000), headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.GSTIN_VERIFICATION_TOKEN}` }, body: JSON.stringify({ gstin: profile.gstin }) })
    if (!response.ok) throw new Error('Provider unavailable')
    result = await response.json()
    if (result.gstin !== profile.gstin || typeof result.active !== 'boolean' || !result.reference) throw new Error('Invalid provider contract')
  } catch (_) { throw new AppError('GSTIN verification provider failed', 502, { code: 'GSTIN_PROVIDER_FAILED' }) }
  const verification = { status: result.active ? 'verified' : 'rejected', checkedAt: new Date(), provider: process.env.GSTIN_VERIFICATION_PROVIDER || 'configured', reference: String(result.reference).slice(0, 200) }
  const match = Object.fromEntries(Object.entries(profile).map(([k, v]) => [`businessProfile.${k}`, v]))
  const updated = await User.updateOne({ _id: req.userId, ...match }, { $set: { 'businessProfile.verification': verification } })
  if (!updated.matchedCount) throw new AppError('Profile changed during verification; retry', 409)
  res.json({ success: true, data: { formatValid: true, verification } })
})
