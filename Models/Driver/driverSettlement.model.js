const mongoose = require('mongoose');
const { Schema } = mongoose;
const money = { type: Number, min: 0, default: 0, validate: Number.isSafeInteger };
const allocation = new Schema({
  earningId: { type: Schema.Types.ObjectId, ref: 'AdminEarnings', required: true },
  rideId: { type: Schema.Types.ObjectId, ref: 'Ride', required: true },
  amountPaise: { ...money, required: true, min: 1 },
}, { _id: false });
const schema = new Schema({
  driverId: { type: Schema.Types.ObjectId, ref: 'Driver', required: true },
  settlementNumber: { type: String, required: true, unique: true },
  idempotencyKey: { type: String, required: true, unique: true },
  settlementType: { type: String, required: true, enum: ['AUTO_ADJUSTMENT', 'RAZORPAY_PAYMENT', 'MANUAL_COLLECTION', 'REVERSAL', 'REFUND'] },
  amountPaise: money,
  currency: { type: String, enum: ['INR'], default: 'INR' },
  previousDuesPaise: money,
  remainingDuesPaise: money,
  previousAvailableEarningsPaise: money,
  remainingAvailableEarningsPaise: money,
  unallocatedPaise: money,
  refundedPaise: money,
  paymentMethod: String,
  paymentStatus: { type: String, enum: ['PENDING', 'PROCESSING', 'SUCCESS', 'FAILED', 'CANCELLED', 'REFUNDED', 'REVERSED'], default: 'PENDING' },
  razorpayOrderId: String,
  razorpayPaymentId: String,
  gatewayRefundId: String,
  targetEarningId: { type: Schema.Types.ObjectId, ref: 'AdminEarnings' },
  debitAllocations: [allocation],
  creditAllocations: [allocation],
  processedBy: { type: Schema.Types.ObjectId, ref: 'Admin' },
  reversalOf: { type: Schema.Types.ObjectId, ref: 'DriverSettlement' },
  failureReason: String,
  notes: { type: String, maxlength: 1000 },
  reconciliationRequired: { type: Boolean, default: false },
  settledAt: Date,
  notifiedAt: Date,
}, { timestamps: true });
for (const field of ['razorpayOrderId', 'razorpayPaymentId', 'gatewayRefundId']) {
  schema.index({ [field]: 1 }, { unique: true, partialFilterExpression: { [field]: { $type: 'string' } } });
}
schema.index({ driverId: 1, createdAt: -1 });
schema.index({ paymentStatus: 1, settlementType: 1, createdAt: -1 });
module.exports = mongoose.model('DriverSettlement', schema);
