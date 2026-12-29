const mongoose = require('mongoose');

const messageSchema = new mongoose.Schema({
  roomName: {
    type: String,
    required: true,
    index: true
  },
  roomType: {
    type: String,
    enum: ['channel', 'dm'],
    default: 'channel'
  },
  sender: {
    type: String,
    required: true
  },
  text: {
    type: String,
    required: true,
    trim: true,
    maxlength: 1000
  },
  time: {
    type: String,
    default: ''
  },
  replyTo: {
    id: { type: String, default: '' },
    sender: { type: String, default: '' },
    text: { type: String, default: '', maxlength: 160 }
  },
  status: {
    type: String,
    enum: ['active', 'hidden', 'removed'],
    default: 'active'
  },
  reportCount: {
    type: Number,
    default: 0
  }
}, { timestamps: true });

messageSchema.index({ roomName: 1, createdAt: -1 });

module.exports = mongoose.model('Message', messageSchema);
