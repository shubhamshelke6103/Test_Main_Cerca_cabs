const AppError = require('../errors/AppError')
// GST jurisdiction identifiers, including historical merged jurisdictions.
const STATE_CODES = new Set(Array.from({ length: 38 }, (_, i) => String(i + 1).padStart(2, '0')).concat('97', '99'))
const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'
const invalid = message => { throw new AppError(message, 400, { code: 'INVALID_GSTIN' }) }

function checksum(first14) {
  let sum = 0
  for (let i = 0; i < 14; i++) {
    const product = alphabet.indexOf(first14[i]) * (i % 2 === 0 ? 1 : 2)
    sum += Math.floor(product / 36) + product % 36
  }
  return alphabet[(36 - sum % 36) % 36]
}
function validateGstin(input, stateCode) {
  const gstin = typeof input === 'string' ? input.trim().toUpperCase() : ''
  if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin)) invalid('Invalid GSTIN format')
  if (!STATE_CODES.has(gstin.slice(0, 2))) invalid('Invalid GSTIN state code')
  if (stateCode !== undefined && gstin.slice(0, 2) !== stateCode) invalid('GSTIN and billing state code differ')
  if (checksum(gstin.slice(0, 14)) !== gstin[14]) invalid('Invalid GSTIN checksum')
  return gstin
}
module.exports = { validateGstin, checksum, STATE_CODES }
