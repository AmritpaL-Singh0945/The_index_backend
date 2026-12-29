const mongoose = require('mongoose');

const userSchema = new mongoose.Schema({
  // --- Core Identity Fields ---
  username: {
    type: String,
    required: true,
    unique: true,
    trim: true
  },
  email: {
    type: String,
    required: true,
    unique: true,
    trim: true,
    lowercase: true
  },
  password: {
    type: String,
    required: function requiredPassword() {
      return this.authProvider !== 'google';
    },
    default: null
  },
  authProvider: {
    type: String,
    enum: ['local', 'google'],
    default: 'local'
  },
  googleId: {
    type: String,
    unique: true,
    sparse: true
  },
  avatarUrl: {
    type: String,
    default: ''
  },
  emailVerified: {
    type: Boolean,
    default: false
  },

  // --- Multi-College Identity ---
  campusDomain: {
    type: String,
    default: ''
  },
  campusName: {
    type: String,
    default: ''
  },

  studyGoals: {
    type: [String],
    default: []
  },

  // --- Optional Profile Fields (Filled out later) ---
  displayName: {
    type: String,
    default: ''
  },
  degree: {
    type: String,
    default: '' // e.g., B.Sc. Computer Science
  },
  graduationYear: {
    type: Number,
    default: null // e.g., 2028
  },
  techStack: {
    type: [String],
    default: [] // e.g., Java, Python, C++, React, Django
  },
  bio: {
    type: String,
    default: ''
  },
  githubLink: {
    type: String,
    default: ''
  },

  // --- Social & Gamification Fields ---
  karma: {
    type: Number,
    default: 10
  },
  friends: [{ type: String }],
  sentRequests: [{ type: String }],
  receivedRequests: [{ type: String }]
}, { timestamps: true });

module.exports = mongoose.model('User', userSchema);
