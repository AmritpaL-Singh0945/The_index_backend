const mongoose = require('mongoose');

const reportSchema = new mongoose.Schema({
  targetType: {
    type: String,
    enum: ['resource', 'message', 'pulse'],
    required: true,
    index: true
  },
  targetId: {
    type: mongoose.Schema.Types.ObjectId,
    required: true,
    index: true
  },
  targetAuthorUsername: {
    type: String,
    default: ''
  },
  targetPreview: {
    type: String,
    default: '',
    maxlength: 240
  },
  roomName: {
    type: String,
    default: ''
  },
  reporterUsername: {
    type: String,
    required: true
  },
  reason: {
    type: String,
    enum: ['Fake / Misleading', 'Spam / Scam', 'Broken / Unsafe Link', 'Abusive / Inappropriate'],
    required: true
  },
  details: {
    type: String,
    default: '',
    trim: true,
    maxlength: 300
  },
  status: {
    type: String,
    enum: ['open', 'resolved', 'dismissed'],
    default: 'open',
    index: true
  }
}, { timestamps: true });

// One report per user per target item
reportSchema.index({ targetType: 1, targetId: 1, reporterUsername: 1 }, { unique: true });

module.exports = mongoose.model('Report', reportSchema);
