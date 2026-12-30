const { serializeInvoice } = require('../Controllers/User/paymentHistory.controller')
const { generateInvoicePdfBuffer } = require('./invoicePdf')
async function generateNotePdf(invoice, note) {
  const details = serializeInvoice({ _id: invoice.ride }, invoice)
  details.documentType = note.kind === 'credit' ? 'CREDIT NOTE' : 'DEBIT NOTE'
  details.originalInvoiceNumber = invoice.invoiceNumber
  details.noteReason = note.reason
  details.invoiceNumber = note.number
  details.invoiceDate = note.issuedAt
  details.gst = note.taxSnapshot
  details.fareBreakdown = { taxes: note.taxSnapshot.taxPaise / 100, finalPayableAmount: note.taxSnapshot.totalPaise / 100 }
  details.payment = { method: 'Accounting adjustment', status: 'manual_action_required' }
  return generateInvoicePdfBuffer(details, invoice.companySnapshot.logoPath)
}
module.exports = { generateNotePdf }
