const mongoose = require('mongoose');

const focusSessionSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  username: {
    type: String,
    required: true,
    index: true
  },
  displayName: {
    type: String,
    default: ''
  },
  avatarUrl: {
    type: String,
    default: ''
  },
  campusDomain: {
    type: String,
    default: '',
    index: true
  },
  campusName: {
    type: String,
    default: ''
  },
  topic: {
    type: String,
    default: 'Deep Focus',
    trim: true,
    maxlength: 60
  },
  durationMinutes: {
    type: Number,
    required: true,
    min: 1,
    max: 180
  },
  xpEarned: {
    type: Number,
    required: true
  },
  bonusLabel: {
    type: String,
    default: ''
  }
}, { timestamps: true });

focusSessionSchema.index({ createdAt: -1 });

module.exports = mongoose.model('FocusSession', focusSessionSchema);
