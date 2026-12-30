const mongoose = require('mongoose')
const schema = new mongoose.Schema({
  invoice: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice', required: true, immutable: true },
  number: { type: String, required: true, unique: true, immutable: true },
  idempotencyKey: { type: String, required: true, unique: true, immutable: true },
  kind: { type: String, enum: ['credit', 'debit'], required: true, immutable: true },
  reason: { type: String, required: true, immutable: true },
  taxSnapshot: { type: mongoose.Schema.Types.Mixed, required: true, immutable: true },
  issuedAt: { type: Date, required: true, immutable: true },
  issuedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', immutable: true },
  reconciliationStatus: { type: String, default: 'manual_action_required', immutable: true }
}, { timestamps: true })
schema.index({ invoice: 1, issuedAt: 1 })
for (const op of ['replaceOne', 'findOneAndReplace', 'deleteOne', 'deleteMany', 'findOneAndDelete']) schema.pre(op, function () { throw new Error('Issued notes cannot be replaced or deleted') })
module.exports = mongoose.model('InvoiceNote', schema)
