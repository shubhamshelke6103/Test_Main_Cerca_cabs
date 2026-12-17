const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  eventId: { type: String, required: true, unique: true },
  event: String,
  entityId: String,
  status: { type: String, enum: ['PROCESSING', 'SUCCESS', 'FAILED'], default: 'PROCESSING' },
  attempts: { type: Number, default: 0 },
  errorCode: String,
}, { timestamps: true });
module.exports = mongoose.model('RazorpayWebhook', schema);
