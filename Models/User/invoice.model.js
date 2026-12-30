const mongoose = require('mongoose')

const invoiceSchema = new mongoose.Schema(
  {
    billingType: { type: String, enum: ['personal', 'business'], default: 'personal', immutable: true },
    businessSnapshot: { type: mongoose.Schema.Types.Mixed, immutable: true },
    taxSnapshot: { type: mongoose.Schema.Types.Mixed, immutable: true },
    taxConfigSnapshot: { type: mongoose.Schema.Types.Mixed, immutable: true },
    rentalSnapshot: { type: mongoose.Schema.Types.Mixed, immutable: true },
    paymentSnapshot: { type: mongoose.Schema.Types.Mixed, immutable: true },
    financialYear: { type: String, immutable: true },
    email: {
      to: String,
      status: { type: String, enum: ['disabled', 'pending', 'sending', 'sent', 'failed', 'ambiguous'], default: 'disabled' },
      attempts: { type: Number, default: 0 },
      generation: { type: Number, default: 0 },
      nextAttemptAt: Date,
      claimedAt: Date,
      sentAt: Date,
      failureReason: String,
      messageId: String,
      nextResendAt: Date
    },
    noteRevision: { type: Number, default: 0 },
    invoiceNumber: { type: String, required: true, unique: true },
    ride: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Ride',
      required: true,
      unique: true
    },
    customer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true
    },
    driver: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Driver',
      default: null
    },
    paymentReference: { type: String, default: null },
    companySnapshot: {
      name: { type: String, required: true },
      logoPath: { type: String, default: null },
      logoUrl: { type: String, default: null },
      address: { type: String, default: null },
      contact: { type: String, default: null },
      gstin: { type: String, default: null }
    },
    customerSnapshot: {
      name: { type: String, default: null }
    },
    driverSnapshot: {
      name: { type: String, default: null },
      vehicleNumber: { type: String, default: null },
      vehicleType: { type: String, default: null }
    },
    tripSnapshot: {
      rideDate: { type: Date, default: null },
      pickup: { type: String, default: null },
      dropoff: { type: String, default: null },
      startedAt: { type: Date, default: null },
      completedAt: { type: Date, default: null },
      distanceInKm: { type: Number, default: null },
      durationInMinutes: { type: Number, default: null }
    },
    fareBreakdownSnapshot: {
      type: mongoose.Schema.Types.Mixed,
      required: true
    },
    totalAmount: { type: Number, required: true, min: 0 },
    currency: { type: String, required: true, default: 'INR' },
    issuedAt: { type: Date, required: true }
  },
  { timestamps: true }
)

invoiceSchema.index({ customer: 1, issuedAt: -1 })
invoiceSchema.index({ billingType: 1, issuedAt: -1 })
invoiceSchema.index({ 'email.status': 1, 'email.nextAttemptAt': 1 })
// Issued financial particulars are append-only. Only delivery metadata and note lock may change.
const immutableRoots = ['invoiceNumber', 'ride', 'customer', 'driver', 'paymentReference', 'companySnapshot', 'customerSnapshot', 'driverSnapshot', 'tripSnapshot', 'fareBreakdownSnapshot', 'totalAmount', 'currency', 'issuedAt']
invoiceSchema.eachPath((name, path) => { if (immutableRoots.includes(name.split('.')[0])) { path.options.immutable = true; path.immutable(true) } })
for (const op of ['replaceOne', 'findOneAndReplace', 'deleteOne', 'deleteMany', 'findOneAndDelete']) invoiceSchema.pre(op, function () { throw new Error('Issued invoices cannot be replaced or deleted; issue a correction note') })

module.exports = mongoose.model('Invoice', invoiceSchema)
