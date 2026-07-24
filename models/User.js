const mongoose = require('mongoose');

const userSchema = new mongoose.Schema({
  // --- Required Registration Fields ---
  username: { 
    type: String, 
    required: true, 
    unique: true 
  },
  email: { 
    type: String, 
    required: true, 
    unique: true 
  },
  password: { 
    type: String, 
    required: true 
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

  // --- Phase 3 System Fields ---
  karma: {
    type: Number,
    default: 10
  },
  friends: [{ type: String }],
  sentRequests: [{ type: String }],
  receivedRequests: [{ type: String }]
}, { timestamps: true });

module.exports = mongoose.model('User', userSchema);