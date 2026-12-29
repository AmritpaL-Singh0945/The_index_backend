const mongoose = require('mongoose');

const pollOptionSchema = new mongoose.Schema({
  text: {
    type: String,
    required: true,
    trim: true,
    maxlength: 80
  },
  votes: {
    type: [String],
    default: []
  }
}, { _id: true });

const replySchema = new mongoose.Schema({
  username: {
    type: String,
    required: true
  },
  displayName: {
    type: String,
    default: ''
  },
  text: {
    type: String,
    required: true,
    trim: true,
    maxlength: 400
  },
  createdAt: {
    type: Date,
    default: Date.now
  }
}, { _id: true });

const pulsePostSchema = new mongoose.Schema({
  type: {
    type: String,
    enum: ['session', 'poll', 'doubt', 'milestone'],
    required: true,
    index: true
  },
  authorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  authorUsername: {
    type: String,
    required: true,
    index: true
  },
  authorDisplayName: {
    type: String,
    default: ''
  },
  authorAvatarUrl: {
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
  subject: {
    type: String,
    default: '',
    trim: true,
    maxlength: 40
  },
  text: {
    type: String,
    required: true,
    trim: true,
    maxlength: 500
  },
  sessionMeta: {
    durationMinutes: { type: Number, default: 0 },
    xpEarned: { type: Number, default: 0 },
    streakCount: { type: Number, default: 0 },
    bonusLabel: { type: String, default: '' }
  },
  pollOptions: {
    type: [pollOptionSchema],
    default: []
  },
  respects: {
    type: [String],
    default: []
  },
  replies: {
    type: [replySchema],
    default: []
  },
  status: {
    type: String,
    enum: ['active', 'hidden'],
    default: 'active',
    index: true
  },
  reportCount: {
    type: Number,
    default: 0
  }
}, { timestamps: true });

pulsePostSchema.index({ createdAt: -1 });
pulsePostSchema.index({ campusDomain: 1, createdAt: -1 });

module.exports = mongoose.model('PulsePost', pulsePostSchema);
