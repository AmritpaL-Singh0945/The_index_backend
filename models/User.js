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

  // --- Role & Moderation Fields ---
  role: {
    type: String,
    enum: ['user', 'coadmin', 'owner'],
    default: 'user'
  },
  mutedUntil: {
    type: Date,
    default: null
  },
  isBanned: {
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
    default: ''
  },
  graduationYear: {
    type: Number,
    default: null
  },
  techStack: {
    type: [String],
    default: []
  },
  bio: {
    type: String,
    default: ''
  },
  githubLink: {
    type: String,
    default: ''
  },
  leetcodeUsername: {
    type: String,
    default: '',
    trim: true,
    maxlength: 60
  },
  leetcodeStats: {
    totalSolved: { type: Number, default: 0 },
    easySolved: { type: Number, default: 0 },
    mediumSolved: { type: Number, default: 0 },
    hardSolved: { type: Number, default: 0 },
    ranking: { type: Number, default: 0 },
    contestRating: { type: Number, default: 0 },
    recentSolved: {
      type: [{
        title: { type: String, default: '' },
        titleSlug: { type: String, default: '' },
        timestamp: { type: String, default: '' }
      }],
      default: []
    },
    updatedAt: { type: Date, default: null }
  },

  // --- Social & Gamification Fields ---
  karma: {
    type: Number,
    default: 10
  },
  streakCount: {
    type: Number,
    default: 0
  },
  longestStreak: {
    type: Number,
    default: 0
  },
  lastFocusDate: {
    type: String,
    default: ''
  },
  totalFocusMinutes: {
    type: Number,
    default: 0
  },
  weeklyFocusMinutes: {
    type: Number,
    default: 0
  },
  weeklyResetKey: {
    type: String,
    default: ''
  },
  friends: [{ type: String }],
  sentRequests: [{ type: String }],
  receivedRequests: [{ type: String }]
}, { timestamps: true });

module.exports = mongoose.model('User', userSchema);
