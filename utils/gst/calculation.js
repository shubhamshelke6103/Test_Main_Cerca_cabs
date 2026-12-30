const AppError = require('../errors/AppError')
const { STATE_CODES } = require('./gstin')
const fail = message => { throw new AppError(message, 409, { code: 'GST_CONFIGURATION_REQUIRED' }) }
const components = ['baseFare', 'distanceFare', 'timeFare', 'rentalBase', 'extraKm', 'extraMinutes', 'pickupWaitCharge', 'tollCharges', 'parkingCharges', 'driverAllowance', 'otherCharges', 'adjustment', 'discount']
function paise(value) {
  if (value === null || value === '' || !['number', 'string'].includes(typeof value) || !Number.isFinite(Number(value))) fail('Invalid monetary value')
  // Decimal conversion is done with integers; e.g. 1.005 must become 101, not 100.
  const decimal = String(value).includes('e') ? Number(value).toFixed(8) : String(value).trim()
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(decimal)
  if (!match) fail('Invalid monetary decimal')
  const fraction = (match[3] || '').padEnd(3, '0')
  const magnitude = BigInt(match[2]) * 100n + BigInt(fraction.slice(0, 2)) + (fraction[2] >= '5' ? 1n : 0n)
  const n = Number(match[1] ? -magnitude : magnitude)
  if (!Number.isSafeInteger(n)) fail('Unsafe monetary value')
  return n
}
function roundedRatio(value, numerator, denominator) {
  const sign = value < 0 ? -1n : 1n
  const result = sign * ((BigInt(Math.abs(value)) * BigInt(numerator) + BigInt(Math.floor(denominator / 2))) / BigInt(denominator))
  const n = Number(result)
  if (!Number.isSafeInteger(n)) fail('Unsafe tax result')
  return n
}
function calculateGst({ lines, config, rideType = 'normal', placeOfSupply }) {
  if (!STATE_CODES.has(placeOfSupply)) fail('A valid place of supply is required')
  const rule = config.rules[rideType === 'rental' ? 'rental' : 'normal']
  const intra = placeOfSupply === config.supplier.stateCode
  const localTax = config.utgstStateCodes.includes(placeOfSupply) ? 'utgstPaise' : 'sgstPaise'
  const totals = { taxablePaise: 0, nonTaxablePaise: 0, cgstPaise: 0, sgstPaise: 0, utgstPaise: 0, igstPaise: 0, taxPaise: 0, totalPaise: 0, netFarePaise: 0 }
  const calculated = lines.map(line => {
    if (!Number.isSafeInteger(line.amountPaise)) fail('Amounts must be integer paise')
    const treatment = rule.components[line.code]
    if (!treatment) fail(`Missing tax treatment for ${line.code}`)
    const rateBps = treatment.taxable ? (treatment.rateBps ?? rule.rateBps) : 0
    const tax = rule.pricing === 'inclusive' ? roundedRatio(line.amountPaise, rateBps, 10000 + rateBps) : roundedRatio(line.amountPaise, rateBps, 10000)
    const net = rule.pricing === 'inclusive' ? line.amountPaise - tax : line.amountPaise
    const row = { ...line, sac: treatment.sac || rule.sac, rateBps, treatment: treatment.taxable ? 'taxable' : 'non_taxable', netPaise: net, taxPaise: tax, totalPaise: net + tax, cgstPaise: 0, sgstPaise: 0, utgstPaise: 0, igstPaise: 0 }
    if (intra) { row.cgstPaise = Math.trunc(tax / 2); row[localTax] = tax - row.cgstPaise } else row.igstPaise = tax
    totals[treatment.taxable ? 'taxablePaise' : 'nonTaxablePaise'] += net
    totals.netFarePaise += net
    for (const key of ['cgstPaise', 'sgstPaise', 'utgstPaise', 'igstPaise', 'taxPaise', 'totalPaise']) totals[key] += row[key]
    return row
  })
  if (Object.values(totals).some(n => !Number.isSafeInteger(n) || n < 0)) fail('Discount exceeds its tax base or invalid total')
  return { version: config.version, placeOfSupply, supplierStateCode: config.supplier.stateCode, pricing: rule.pricing, liabilityModel: config.liabilityModel, reverseCharge: false, sac: rule.sac, lines: calculated, ...totals }
}
// Bridge existing fare modules to paise without recomputing their fares/commissions.
function fareLines(fare, breakdown = {}, rideType = 'normal') {
  const rental = rideType === 'rental'
  const mapping = rental ? { rentalBase: 'baseFare', extraKm: 'distanceFare', extraMinutes: 'timeFare' } : { baseFare: 'baseFare', distanceFare: 'distanceFare', timeFare: 'timeFare' }
  for (const name of ['pickupWaitCharge', 'tollCharges', 'parkingCharges', 'driverAllowance', 'otherCharges']) mapping[name] = name
  const lines = Object.entries(mapping).map(([code, field]) => ({ code, amountPaise: paise(breakdown[field] ?? 0) })).filter(line => line.amountPaise !== 0)
  if (lines.some(line => line.amountPaise < 0)) fail('Fare components must not be negative')
  if (breakdown.discount) lines.push({ code: 'discount', amountPaise: -Math.abs(paise(breakdown.discount)) })
  const residual = paise(fare) - lines.reduce((sum, line) => sum + line.amountPaise, 0)
  if (residual) lines.push({ code: 'adjustment', amountPaise: residual })
  return lines
}
module.exports = { calculateGst, fareLines, paise, roundedRatio, components, fail }
