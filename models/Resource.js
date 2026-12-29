const mongoose = require('mongoose');

const commentSchema = new mongoose.Schema({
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

const resourceSchema = new mongoose.Schema({
  type: {
    type: String,
    enum: ['project', 'note'],
    required: true,
    index: true
  },
  title: {
    type: String,
    required: true,
    trim: true,
    maxlength: 100
  },
  description: {
    type: String,
    required: true,
    trim: true,
    maxlength: 800
  },
  link: {
    type: String,
    default: '',
    trim: true,
    maxlength: 500
  },
  pdfFileId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'PdfFile',
    default: null
  },
  pdfName: {
    type: String,
    default: '',
    maxlength: 160
  },
  pdfSize: {
    type: Number,
    default: 0
  },
  repoLink: {
    type: String,
    default: '',
    trim: true,
    maxlength: 500
  },
  subject: {
    type: String,
    default: '',
    trim: true,
    maxlength: 60
  },
  noteCategory: {
    type: String,
    enum: ['Notes', 'PYQs', 'Cheat Sheet', 'Guide', 'Slides', 'Other', ''],
    default: ''
  },
  tags: {
    type: [String],
    default: []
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
  upvotes: {
    type: [String],
    default: []
  },
  bookmarks: {
    type: [String],
    default: []
  },
  comments: {
    type: [commentSchema],
    default: []
  },
  trustedDomain: {
    type: String,
    default: ''
  },
  status: {
    type: String,
    enum: ['active', 'hidden', 'removed'],
    default: 'active',
    index: true
  },
  reportCount: {
    type: Number,
    default: 0
  }
}, { timestamps: true });

resourceSchema.index({ createdAt: -1 });
resourceSchema.index({ type: 1, createdAt: -1 });

module.exports = mongoose.model('Resource', resourceSchema);
