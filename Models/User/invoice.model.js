const mongoose = require('mongoose')

const invoiceSchema = new mongoose.Schema(
  {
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

module.exports = mongoose.model('Invoice', invoiceSchema)
