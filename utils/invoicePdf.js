const fs = require('fs')
const PDFDocument = require('pdfkit')
const logger = require('./logger')

const printable = value => value === null || value === undefined || value === '' ? 'Not available' : String(value)
const money = (value, currency) => value === null || value === undefined
  ? 'Not available'
  : `${currency} ${Number(value).toFixed(2)}`
const dateTime = value => value ? new Date(value).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : 'Not available'

const generateInvoicePdfBuffer = (invoice, logoPath) => new Promise((resolve, reject) => {
  const document = new PDFDocument({ size: 'A4', margin: 48, info: { Title: invoice.invoiceNumber, Author: invoice.company.name } })
  const chunks = []
  document.on('data', chunk => chunks.push(chunk))
  document.on('end', () => resolve(Buffer.concat(chunks)))
  document.on('error', reject)

  const left = 48
  const right = 547
  const currency = invoice.currency || 'INR'
  const company = invoice.company || {}
  const trip = invoice.trip || {}
  const fare = invoice.fareBreakdown || {}
  const payment = invoice.payment || {}

  document.fillColor('#17324d').fontSize(23).font('Helvetica-Bold').text(company.name || 'CERCA', left, 42)
  document.fillColor('#425466').fontSize(9).font('Helvetica')
  if (company.registeredAddress) document.text(company.registeredAddress, left, 74, { width: 280 })
  if (company.contact) document.text(company.contact, left, document.y + 2, { width: 280 })
  if (company.gstin) document.text(`GSTIN: ${company.gstin}`, left, document.y + 2, { width: 280 })
  if (logoPath && fs.existsSync(logoPath)) {
    document.image(logoPath, 440, 42, { fit: [100, 54], align: 'right', valign: 'center' })
  } else {
    logger.warn(`Invoice logo unavailable: ${logoPath || 'INVOICE_COMPANY_LOGO_PATH is not configured'}`)
  }

  document.fillColor('#17324d').fontSize(18).font('Helvetica-Bold').text(invoice.documentType || (invoice.gst ? 'TAX INVOICE' : 'RIDE INVOICE'), right - 145, 112, { width: 145, align: 'right' })
  document.moveTo(left, 145).lineTo(right, 145).lineWidth(1).strokeColor('#d6e0e8').stroke()

  const metaY = 162
  document.fillColor('#425466').fontSize(9).font('Helvetica-Bold').text('INVOICE NUMBER', left, metaY)
  document.text('INVOICE DATE', 250, metaY)
  document.text('BOOKING / RIDE ID', 390, metaY)
  document.fillColor('#172b3a').font('Helvetica').fontSize(10)
    .text(printable(invoice.invoiceNumber), left, metaY + 15)
    .text(dateTime(invoice.invoiceDate), 250, metaY + 15)
    .text(printable(invoice.bookingId), 390, metaY + 15, { width: 157 })

  document.fillColor('#425466').font('Helvetica-Bold').fontSize(9).text('BILLED TO', left, 218)
  document.fillColor('#172b3a').font('Helvetica').fontSize(11).text(printable(invoice.customer?.name), left, 233)
  document.fillColor('#425466').font('Helvetica-Bold').fontSize(9).text('DRIVER', 310, 218)
  document.fillColor('#172b3a').font('Helvetica').fontSize(10).text(printable(invoice.driver?.name), 310, 233)
  document.text(`Vehicle: ${printable(invoice.driver?.vehicleNumber)}`, 310, 248)
  document.text(`Type: ${printable(invoice.driver?.vehicleType)}`, 310, 263)

  document.moveTo(left, 290).lineTo(right, 290).strokeColor('#d6e0e8').stroke()
  document.fillColor('#17324d').font('Helvetica-Bold').fontSize(11).text('TRIP DETAILS', left, 306)
  document.fillColor('#425466').font('Helvetica-Bold').fontSize(9).text('PICKUP', left, 327)
  document.text('DROP-OFF', 310, 327)
  document.fillColor('#172b3a').font('Helvetica').fontSize(10)
    .text(printable(trip.pickup), left, 342, { width: 225 })
    .text(printable(trip.dropoff), 310, 342, { width: 235 })
  document.fillColor('#425466').fontSize(9)
    .text(`Started: ${dateTime(trip.startedAt)}`, left, 383)
    .text(`Completed: ${dateTime(trip.completedAt)}`, 310, 383)
    .text(`Distance: ${trip.distanceInKm == null ? 'Not available' : `${trip.distanceInKm} km`}`, left, 400)
    .text(`Duration: ${trip.durationInMinutes == null ? 'Not available' : `${trip.durationInMinutes} min`}`, 310, 400)

  document.moveTo(left, 426).lineTo(right, 426).strokeColor('#d6e0e8').stroke()
  document.fillColor('#17324d').font('Helvetica-Bold').fontSize(11).text('FARE BREAKDOWN', left, 442)
  const rows = [
    ['Base fare', fare.baseFare],
    ['Distance charges', fare.distanceCharges],
    ['Time charges', fare.timeCharges],
    ['Waiting charges', fare.waitingCharges],
    ['Toll charges', fare.tollCharges],
    ['Parking charges', fare.parkingCharges],
    ['Additional charges', fare.additionalCharges],
    ['Booking / platform fees', fare.bookingPlatformFees],
    ['Discount / coupon', fare.discount == null ? null : -Math.abs(Number(fare.discount))],
    ['Applicable taxes', fare.taxes]
  ].filter(([, amount]) => amount !== null && amount !== undefined)
  let rowY = 464
  document.font('Helvetica').fontSize(9).fillColor('#172b3a')
  for (const [label, amount] of rows) {
    document.text(label, left, rowY)
    document.text(money(amount, currency), 400, rowY, { width: 147, align: 'right' })
    rowY += 16
  }
  document.moveTo(left, rowY + 4).lineTo(right, rowY + 4).strokeColor('#d6e0e8').stroke()
  rowY += 15
  document.font('Helvetica-Bold').fontSize(12).fillColor('#17324d')
    .text('FINAL PAYABLE AMOUNT', left, rowY)
    .text(money(fare.finalPayableAmount, currency), 380, rowY, { width: 167, align: 'right' })

  rowY += 35
  document.font('Helvetica-Bold').fontSize(10).text('PAYMENT DETAILS', left, rowY)
  rowY += 18
  document.font('Helvetica').fontSize(9).fillColor('#172b3a')
    .text(`Method: ${printable(payment.method)}`, left, rowY)
    .text(`Status: ${printable(payment.status)}`, 250, rowY)
  rowY += 16
  document.text(`Paid: ${money(payment.amountPaid, currency)}`, left, rowY)
  document.text(`Outstanding: ${money(payment.outstandingAmount, currency)}`, 250, rowY)
  if (payment.transactionReference) {
    rowY += 16
    document.text(`Transaction reference: ${payment.transactionReference}`, left, rowY, { width: 490 })
  }
  if (payment.refundAmount > 0) {
    rowY += 16
    document.text(`Refund: ${money(payment.refundAmount, currency)} (${printable(payment.refundReference)})`, left, rowY, { width: 490 })
  }

  document.font('Helvetica').fontSize(8).fillColor('#617383')
    .text('This invoice reflects the final fare and trip details recorded for this ride.', left, 770, { width: 499, align: 'center' })
  if (invoice.gst || invoice.business || invoice.rental) {
    document.addPage()
    document.fillColor('#17324d').font('Helvetica-Bold').fontSize(18).text(`CERCA | ${invoice.invoiceNumber}`)
    document.moveDown().font('Helvetica').fontSize(10).fillColor('#172b3a')
    const text = value => { document.text(String(value), { width: 499 }); document.moveDown(0.4) }
    if (invoice.originalInvoiceNumber) text(`Original invoice: ${invoice.originalInvoiceNumber}; correction reason: ${invoice.noteReason}`)
    text(`Supplier: ${company.name} | GSTIN: ${company.gstin || 'Not recorded'}`)
    text(`${company.registeredAddress || ''} | ${invoice.supplierState || ''} (${invoice.supplierStateCode || ''}) ${invoice.supplierPinCode || ''}`)
    if (invoice.business) {
      const b = invoice.business
      text(`Recipient: ${b.legalName} | GSTIN: ${b.gstin}`)
      text(`${b.billingAddress}, ${b.state} (${b.stateCode}), PIN ${b.pinCode}`)
      text(`Billing email: ${b.email}`)
    }
    if (invoice.rental) {
      const r = invoice.rental
      text(`Rental: ${r.package?.label || r.package?.code}`)
      text(`Included: ${r.package?.includedKm} km / ${r.package?.durationMinutes} min; actual: ${r.actualKm} km / ${r.actualMinutes} min`)
      text(`Overage: ${r.billing?.billableExtraKm || 0} km / ${r.billing?.billableExtraMinutes || 0} min; charges: ${money(r.billing?.extraDistanceFare || 0, currency)} / ${money(r.billing?.extraTimeFare || 0, currency)}`)
    }
    if (invoice.gst) {
      const g = invoice.gst
      text(`Place of supply (state code): ${g.placeOfSupply} | SAC: ${g.sac}`)
      text(`Reverse charge: ${g.reverseCharge ? 'Yes' : 'No'} | Configuration version: ${g.version} | Prices: tax ${g.pricing}`)
      text('Component | SAC | GST rate | Net value | GST | Total (INR)')
      for (const line of g.lines) text(`${line.code} | ${line.sac} | ${(line.rateBps / 100).toFixed(2)}% | ${(line.netPaise / 100).toFixed(2)} | ${(line.taxPaise / 100).toFixed(2)} | ${(line.totalPaise / 100).toFixed(2)}`)
      text(`Taxable: ${money(g.taxablePaise / 100, currency)}; non-taxable: ${money(g.nonTaxablePaise / 100, currency)}`)
      for (const key of ['cgst', 'sgst', 'utgst', 'igst']) if (g[`${key}Paise`]) text(`${key.toUpperCase()}: ${money(g[`${key}Paise`] / 100, currency)}`)
      text(`Final payable: ${money(g.totalPaise / 100, currency)}`)
      text('This PDF is not an IRP-registered e-invoice. No IRN has been generated.')
    }
    if (invoice.declaration) text(invoice.declaration)
  }
  document.end()
})

module.exports = { generateInvoicePdfBuffer }
