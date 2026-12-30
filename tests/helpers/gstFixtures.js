const { checksum } = require('../../utils/gst/gstin')
const { components } = require('../../utils/gst/calculation')
const profile = { legalName: 'Fixture Company', gstin: '27ABCDE1234F1Z' + checksum('27ABCDE1234F1Z'), billingAddress: '10 Test Road', state: 'Maharashtra', stateCode: '27', pinCode: '400001', email: 'billing@example.test' }
function config(pricing = 'exclusive') {
  const rule = { rateBps: 500, pricing, sac: '996412', placeOfSupplyRule: 'passenger_transport', components: Object.fromEntries(components.map(k => [k, { taxable: true }])) }
  return { version: 1, enabled: true, invoiceDeclaration: 'Test exemption declaration', effectiveFrom: '2020-01-01', supplier: { legalName: 'Fixture CERCA', gstin: profile.gstin, address: 'Registered test address', state: 'Maharashtra', stateCode: '27', pinCode: '400001' }, approvalReference: 'TEST-ONLY-NOT-A-RATE-RECOMMENDATION', liabilityModel: 'company_collects', commissionBasis: 'net_of_gst', cashTaxCollectionApproved: true, irp: { status: 'exempt', reason: 'test only' }, numbering: { prefix: 'CER', digits: 6 }, email: { automatic: true }, utgstStateCodes: ['04', '26', '31', '35', '38'], rules: { normal: structuredClone(rule), rental: structuredClone(rule) } }
}
module.exports = { config, profile }
