const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const User = require('../models/User');

// POST /api/users/register
router.post('/register', async (req, res) => {
  try {
    // 1. Extract email along with the rest of the data
    const { username, email, password, studyGoals } = req.body;

    // 2. BACKEND SECURITY: Validate Email and Password
    const emailRegex = /^\S+@\S+\.\S+$/;
    if (!email || !emailRegex.test(email)) {
      return res.status(400).json({ message: "Please provide a valid email address." });
    }

    const strongPasswordRegex = /^(?=.*\d).{8,}$/;
    if (!strongPasswordRegex.test(password)) {
      return res.status(400).json({ 
        message: "Password must be at least 8 characters long and contain at least one number." 
      });
    }

    // 3. Check if username or email already exists
    const existingUser = await User.findOne({ username });
    if (existingUser) {
      return res.status(400).json({ message: "Username already taken" });
    }

    const existingEmail = await User.findOne({ email });
    if (existingEmail) {
      return res.status(400).json({ message: "Email is already registered" });
    }

    // 4. Hash the password
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    // 5. Create and save the new user
    const newUser = new User({
      username,
      email, // <-- Passed the email to MongoDB
      password: hashedPassword,
      studyGoals
    });
    const savedUser = await newUser.save();

    // 6. Generate a JWT token
    const token = jwt.sign(
      { id: savedUser._id, username: savedUser.username }, 
      process.env.JWT_SECRET || 'fallback_super_secret_key', 
      { expiresIn: '1d' }
    );

    res.status(201).json({
      token,
      user: {
        id: savedUser._id,
        username: savedUser.username,
        email: savedUser.email, // <-- Added email to the response payload
        studyGoals: savedUser.studyGoals
      }
    });

  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
});

// POST /api/users/login
router.post('/login', async (req, res) => {
  try {
    const { username, password } = req.body;

    // 1. Find the user in the database
    const user = await User.findOne({ username });
    if (!user) {
      return res.status(400).json({ message: "Invalid username or password" });
    }

    // 2. Compare the entered password with the hashed password in the database
    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(400).json({ message: "Invalid username or password" });
    }

    // 3. Generate a new JWT token
    const token = jwt.sign(
      { id: user._id, username: user.username }, 
      process.env.JWT_SECRET || 'fallback_super_secret_key', 
      { expiresIn: '1d' }
    );

    // 4. Send back the token and user data
    res.status(200).json({
      token,
      user: {
        id: user._id,
        username: user.username,
        campus: user.campus,
        studyGoals: user.studyGoals
      }
    });

  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
});

// Middleware to verify token (add this near the top of userRoutes.js if you don't have it)
const verifyToken = (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ message: 'Access Denied' });

  try {
    const verified = jwt.verify(token, process.env.JWT_SECRET || 'fallback_super_secret_key');
    req.user = verified;
    next();
  } catch (err) {
    res.status(400).json({ message: 'Invalid Token' });
  }
};

// GET /api/users/profile - Fetch logged-in user's profile
router.get('/profile', verifyToken, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('-password');
    if (!user) return res.status(404).json({ message: 'User not found' });
    res.status(200).json(user);
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// PUT /api/users/profile - Update user profile
router.put('/profile', verifyToken, async (req, res) => {
  try {
    const { displayName, degree, graduationYear, techStack, bio, githubLink, studyGoals } = req.body;
    
    const updatedUser = await User.findByIdAndUpdate(
      req.user.id,
      { displayName, degree, graduationYear, techStack, bio, githubLink, studyGoals },
      // Update the line below:
      { returnDocument: 'after', runValidators: true } 
    ).select('-password');

    res.status(200).json(updatedUser);
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});
// GET /api/users/public/:username - Fetch a user's public profile stats
router.get('/public/:username', verifyToken, async (req, res) => {
  try {
    // NEW: Added 'karma' and 'friends' to the .select()
    const user = await User.findOne({ username: req.params.username })
      .select('username displayName degree graduationYear techStack studyGoals bio githubLink karma friends -_id')
      .lean(); // .lean() lets us modify the object before sending
      
    if (!user) return res.status(404).json({ message: 'User not found' });
    
    // NEW: Calculate the friend count and remove the private array
    const friendsCount = user.friends ? user.friends.length : 0;
    delete user.friends;
    
    res.status(200).json({ ...user, friendsCount });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});
router.get('/find', verifyToken, async (req, res) => {
  try {
    // 1. Get the current logged-in user's data
    const currentUser = await User.findById(req.user.id);
    if (!currentUser) return res.status(404).json({ message: 'User not found' });

    // 2. DATABASE PRE-FILTER (The Optimization)
    // Only pull users into memory if they share AT LEAST ONE trait with the current user.
    const potentialMatches = await User.find({
      _id: { $ne: currentUser._id },
      $or: [
        { studyGoals: { $in: currentUser.studyGoals } },
        { techStack: { $in: currentUser.techStack } },
        { degree: currentUser.degree },
        { graduationYear: currentUser.graduationYear }
      ]
    }).select('-password');

    // 3. JAVASCRIPT SCORING (Your exact logic)
    const matchedUsers = potentialMatches.map(buddy => {
      let score = 0;

      // Rule A: +2 Points for every shared Study Goal
      if (buddy.studyGoals && currentUser.studyGoals) {
        buddy.studyGoals.forEach(goal => {
          if (currentUser.studyGoals.map(g => g.toLowerCase()).includes(goal.toLowerCase())) {
            score += 2;
          }
        });
      }

      // Rule B: +1 Point for the exact same Degree Program
      if (buddy.degree && currentUser.degree && buddy.degree.toLowerCase() === currentUser.degree.toLowerCase()) {
        score += 1;
      }

      // Rule C: +1 Point for the same Graduation Year
      if (buddy.graduationYear && currentUser.graduationYear && buddy.graduationYear === currentUser.graduationYear) {
        score += 1;
      }

      return { ...buddy.toObject(), matchScore: score };
    });

    // 4. Sort the array so the highest scores are at the top
    matchedUsers.sort((a, b) => b.matchScore - a.matchScore);

    // 5. Send the sorted roster back to React
    res.status(200).json(matchedUsers);

  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/users/friend-request - Send a request and earn Karma
router.post('/friend-request', verifyToken, async (req, res) => {
  try {
    const { targetUsername } = req.body;
    
    const currentUser = await User.findById(req.user.id);
    const targetUser = await User.findOne({ username: targetUsername });

    if (!targetUser) return res.status(404).json({ message: 'Target user not found' });

    // 1. Add to current user's sent requests
    if (!currentUser.sentRequests.includes(targetUser.username)) {
      currentUser.sentRequests.push(targetUser.username);
      
      // GAMIFICATION: Reward +2 Karma for being social
      currentUser.karma += 2; 
      await currentUser.save();
    }

    // 2. Add to target user's received requests
    if (!targetUser.receivedRequests.includes(currentUser.username)) {
      targetUser.receivedRequests.push(currentUser.username);
      await targetUser.save();
    }

    res.status(200).json({ 
      message: 'Request sent!', 
      newKarma: currentUser.karma,
      sentRequests: currentUser.sentRequests
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/users/accept-friend - Accept a friend request
router.post('/accept-friend', verifyToken, async (req, res) => {
  try {
    const { targetUsername } = req.body;
    
    const currentUser = await User.findById(req.user.id);
    const targetUser = await User.findOne({ username: targetUsername });

    if (!targetUser) return res.status(404).json({ message: 'User not found' });

    // 1. Remove from current user's pending requests
    currentUser.receivedRequests = currentUser.receivedRequests.filter(u => u !== targetUsername);
    
    // 2. Add to both users' friends lists
    if (!currentUser.friends.includes(targetUsername)) currentUser.friends.push(targetUsername);
    if (!targetUser.friends.includes(currentUser.username)) targetUser.friends.push(currentUser.username);

    // 3. Clean up the target user's sent requests list
    targetUser.sentRequests = targetUser.sentRequests.filter(u => u !== currentUser.username);

    await currentUser.save();
    await targetUser.save();

    res.status(200).json({ 
      message: 'Friend accepted!', 
      friends: currentUser.friends, 
      receivedRequests: currentUser.receivedRequests 
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/users/reject-friend - Decline a friend request
router.post('/reject-friend', verifyToken, async (req, res) => {
  try {
    const { targetUsername } = req.body;
    const currentUser = await User.findById(req.user.id);
    
    // Just remove them from the received array
    currentUser.receivedRequests = currentUser.receivedRequests.filter(u => u !== targetUsername);
    await currentUser.save();

    res.status(200).json({ 
      message: 'Request declined.', 
      receivedRequests: currentUser.receivedRequests 
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/users/remove-friend - Remove a friend from network
router.post('/remove-friend', verifyToken, async (req, res) => {
  try {
    const { targetUsername } = req.body;
    
    const currentUser = await User.findById(req.user.id);
    if (!currentUser) {
      return res.status(404).json({ message: 'Current user not found' });
    }

    // 1. Scrub the target user from ALL of your arrays
    await User.findByIdAndUpdate(
      req.user.id, 
      { 
        $pull: { 
          friends: targetUsername,
          sentRequests: targetUsername,
          receivedRequests: targetUsername
        } 
      }
    );

    // 2. Scrub your username from ALL of the target user's arrays
    await User.findOneAndUpdate(
      { username: targetUsername }, 
      { 
        $pull: { 
          friends: currentUser.username,
          sentRequests: currentUser.username,
          receivedRequests: currentUser.username
        } 
      }
    );

    res.status(200).json({ 
      message: `Removed @${targetUsername} from your network.`
    });
    
  } catch (error) {
    console.error("Remove Friend Error:", error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

module.exports = router;