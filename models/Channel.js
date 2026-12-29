const mongoose = require('mongoose');

const channelSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true,
    maxlength: 40
  },
  slug: {
    type: String,
    required: true,
    unique: true,
    trim: true,
    lowercase: true
  },
  description: {
    type: String,
    default: '',
    trim: true,
    maxlength: 120
  },
  department: {
    type: String,
    enum: ['', 'CSE', 'BBA'],
    default: ''
  },
  color: {
    type: String,
    default: 'bg-[#A3E635]'
  },
  isDefault: {
    type: Boolean,
    default: false
  },
  status: {
    type: String,
    enum: ['pending', 'approved', 'rejected'],
    default: 'pending',
    index: true
  },
  requestedBy: {
    type: String,
    required: true
  },
  approvedBy: {
    type: String,
    default: ''
  }
}, { timestamps: true });

module.exports = mongoose.model('Channel', channelSchema);
