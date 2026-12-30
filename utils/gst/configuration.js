const { validateGstin, STATE_CODES } = require('./gstin')
const { components, fail } = require('./calculation')
function validateConfiguration(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('A configuration object is required')
  const c = JSON.parse(JSON.stringify(input))
  if (!c || typeof c.enabled !== 'boolean') fail('enabled must be boolean')
  if (!c.enabled) return { enabled: false }
  if (!c.approvalReference || typeof c.approvalReference !== 'string' || c.approvalReference.length > 200) fail('CA/accounting approval reference required')
  if (c.liabilityModel !== 'company_collects' || c.cashTaxCollectionApproved !== true || c.commissionBasis !== 'net_of_gst') fail('Only approved company collection with net-of-GST commissions and cash tax remittance is supported')
  if (!['exempt', 'not_applicable'].includes(c.irp?.status) || !c.irp?.reason) fail('Resolve IRP applicability first; IRP-required supplies are unsupported')
  if (!c.supplier?.legalName || !c.supplier?.address || !c.supplier?.state || !/^[1-9]\d{5}$/.test(c.supplier?.pinCode)) fail('Complete supplier legal address, state and PIN required')
  c.supplier.gstin = validateGstin(c.supplier.gstin, c.supplier.stateCode)
  if (!Array.isArray(c.utgstStateCodes) || c.utgstStateCodes.some(code => !STATE_CODES.has(code))) fail('Explicit UTGST jurisdiction list required')
  for (const type of ['normal', 'rental']) {
    const rule = c.rules?.[type]
    if (!rule || !Number.isInteger(rule.rateBps) || rule.rateBps < 0 || rule.rateBps > 10000 || !/^\d{6}$/.test(rule.sac)) fail(`${type}: explicit rateBps and six-digit SAC required`)
    if (!['inclusive', 'exclusive'].includes(rule.pricing) || !['passenger_transport', 'recipient_or_supplier'].includes(rule.placeOfSupplyRule)) fail(`${type}: pricing and place-of-supply rule required`)
    for (const component of components) {
      const value = rule.components?.[component]
      if (typeof value?.taxable !== 'boolean') fail(`${type}: treatment for ${component} required`)
      if (value.rateBps !== undefined && (!Number.isInteger(value.rateBps) || value.rateBps < 0 || value.rateBps > 10000)) fail('Invalid component rate')
      if (value.sac !== undefined && !/^\d{6}$/.test(value.sac)) fail('Invalid component SAC')
    }
  }
  if (!/^[A-Z0-9]{1,3}$/.test(c.numbering?.prefix) || !Number.isInteger(c.numbering?.digits) || c.numbering.digits < 4 || c.numbering.digits > 6) fail('Invoice prefix 1-3 uppercase alphanumerics and digits 4-6 required (max 16 characters)')
  if (typeof c.email?.automatic !== 'boolean') fail('Explicit automatic email setting required')
  if (c.irp.status === 'exempt' && !c.invoiceDeclaration) fail('CA-approved invoice exemption declaration required')
  // Normalize and whitelist; no provider secrets or client version identifiers in Settings.
  return { enabled: true, supplier: c.supplier, rules: c.rules, utgstStateCodes: c.utgstStateCodes, numbering: c.numbering, email: c.email, liabilityModel: c.liabilityModel, commissionBasis: c.commissionBasis, cashTaxCollectionApproved: true, approvalReference: c.approvalReference, irp: c.irp, invoiceDeclaration: String(c.invoiceDeclaration || '').slice(0, 2000) }
}
function effectiveConfiguration(settings, date = new Date()) {
  if (process.env.GST_CALCULATIONS_ENABLED !== 'true') return null
  const at = new Date(date).getTime()
  if (!Number.isFinite(at)) fail('Invalid tax effective date')
  const version = [...(settings?.gstInvoicing?.versions || [])].filter(c => new Date(c.effectiveFrom).getTime() <= at).sort((a, b) => b.version - a.version)[0]
  if (!version) fail('No approved GST version is effective for this booking date')
  if (!version.enabled) return null
  return { ...validateConfiguration(version), version: version.version, effectiveFrom: version.effectiveFrom }
}
function placeOfSupply(config, { rideType, business, pickupStateCode, recipientStateCode }) {
  const rule = config.rules[rideType === 'rental' ? 'rental' : 'normal'].placeOfSupplyRule
  const code = business?.stateCode || (rule === 'passenger_transport' ? pickupStateCode : (recipientStateCode || config.supplier.stateCode))
  if (!STATE_CODES.has(code)) fail('Valid pickupStateCode/recipientStateCode required by the approved place-of-supply rule')
  return code
}
module.exports = { validateConfiguration, effectiveConfiguration, placeOfSupply }
