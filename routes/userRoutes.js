const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');
const User = require('../models/User');

const KNOWN_CAMPUSES = {
  'chitkara.edu.in': 'Chitkara University',
  'chitkarauniversity.edu.in': 'Chitkara University'
};

const getJwtSecret = () => process.env.JWT_SECRET || 'fallback_super_secret_key';

const getGoogleClient = () => {
  if (!process.env.GOOGLE_CLIENT_ID) return null;
  return new OAuth2Client(process.env.GOOGLE_CLIENT_ID);
};

const inferCampusFromEmail = (email = '') => {
  const parts = email.toLowerCase().trim().split('@');
  if (parts.length !== 2) return { campusDomain: '', campusName: '' };

  const domain = parts[1];
  if (KNOWN_CAMPUSES[domain]) {
    return { campusDomain: domain, campusName: KNOWN_CAMPUSES[domain] };
  }

  // Handle subdomains like student.chitkara.edu.in
  const matchedKey = Object.keys(KNOWN_CAMPUSES).find(
    (known) => domain === known || domain.endsWith(`.${known}`)
  );
  if (matchedKey) {
    return { campusDomain: matchedKey, campusName: KNOWN_CAMPUSES[matchedKey] };
  }

  const isAcademic = domain.endsWith('.edu') || domain.includes('.edu.') || domain.endsWith('.ac.in');
  return {
    campusDomain: isAcademic ? domain : '',
    campusName: ''
  };
};

const signToken = (user) =>
  jwt.sign(
    { id: user._id, username: user.username },
    getJwtSecret(),
    { expiresIn: '7d' }
  );

const formatUser = (user) => ({
  id: user._id,
  username: user.username,
  email: user.email,
  displayName: user.displayName || user.username,
  avatarUrl: user.avatarUrl || '',
  campusDomain: user.campusDomain || '',
  campusName: user.campusName || '',
  emailVerified: Boolean(user.emailVerified),
  authProvider: user.authProvider || 'local',
  studyGoals: user.studyGoals || []
});

const generateUniqueUsername = async (email, name) => {
  const rawBase = (name || email.split('@')[0] || 'student')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 16) || 'student';

  let candidate = rawBase;
  let exists = await User.exists({ username: candidate });
  let attempts = 0;

  while (exists && attempts < 10) {
    const suffix = Math.floor(100 + Math.random() * 900);
    candidate = `${rawBase}_${suffix}`.slice(0, 22);
    exists = await User.exists({ username: candidate });
    attempts += 1;
  }

  if (exists) {
    candidate = `${rawBase}_${Date.now().toString().slice(-5)}`;
  }

  return candidate;
};

// POST /api/users/register
router.post('/register', async (req, res) => {
  try {
    const username = (req.body.username || '').trim();
    const email = (req.body.email || '').trim().toLowerCase();
    const password = req.body.password || '';
    const studyGoals = Array.isArray(req.body.studyGoals) ? req.body.studyGoals : [];

    if (!username || username.length < 3) {
      return res.status(400).json({ message: 'Username must be at least 3 characters long.' });
    }

    const emailRegex = /^\S+@\S+\.\S+$/;
    if (!email || !emailRegex.test(email)) {
      return res.status(400).json({ message: 'Please provide a valid email address.' });
    }

    const strongPasswordRegex = /^(?=.*\d).{8,}$/;
    if (!strongPasswordRegex.test(password)) {
      return res.status(400).json({
        message: 'Password must be at least 8 characters long and contain at least one number.'
      });
    }

    const existingUser = await User.findOne({ username });
    if (existingUser) {
      return res.status(400).json({ message: 'Username already taken' });
    }

    const existingEmail = await User.findOne({ email });
    if (existingEmail) {
      return res.status(400).json({
        message: existingEmail.authProvider === 'google'
          ? 'This email is linked with Google. Please continue with Google.'
          : 'Email is already registered'
      });
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);
    const { campusDomain, campusName } = inferCampusFromEmail(email);

    const newUser = new User({
      username,
      email,
      password: hashedPassword,
      authProvider: 'local',
      campusDomain,
      campusName,
      studyGoals
    });
    const savedUser = await newUser.save();

    const token = signToken(savedUser);
    return res.status(201).json({
      token,
      user: formatUser(savedUser)
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(400).json({ message: 'Username or email is already registered.' });
    }
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/users/login (supports username OR email)
router.post('/login', async (req, res) => {
  try {
    const identifier = (req.body.username || req.body.identifier || req.body.email || '').trim();
    const password = req.body.password || '';

    if (!identifier || !password) {
      return res.status(400).json({ message: 'Please enter your username/email and password.' });
    }

    const user = await User.findOne({
      $or: [
        { username: identifier },
        { email: identifier.toLowerCase() }
      ]
    });

    if (!user) {
      return res.status(400).json({ message: 'Invalid username/email or password' });
    }

    if (!user.password) {
      return res.status(400).json({
        message: 'This account uses Google Sign-In. Please click "Continue with Google".'
      });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(400).json({ message: 'Invalid username/email or password' });
    }

    const token = signToken(user);
    return res.status(200).json({
      token,
      user: formatUser(user)
    });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/users/google
router.post('/google', async (req, res) => {
  try {
    const googleClient = getGoogleClient();
    if (!googleClient) {
      return res.status(503).json({
        message: 'Google Sign-In is not configured on the server yet. Add GOOGLE_CLIENT_ID to your backend env.'
      });
    }

    const { credential } = req.body;
    if (!credential) {
      return res.status(400).json({ message: 'Missing Google credential token.' });
    }

    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: process.env.GOOGLE_CLIENT_ID
    });

    const payload = ticket.getPayload();
    if (!payload || !payload.email || !payload.sub) {
      return res.status(400).json({ message: 'Invalid Google account payload.' });
    }

    if (!payload.email_verified) {
      return res.status(400).json({ message: 'Please verify your Google email address before signing in.' });
    }

    const email = payload.email.toLowerCase().trim();
    const googleId = payload.sub;
    const { campusDomain, campusName } = inferCampusFromEmail(email);

    let user = await User.findOne({ $or: [{ googleId }, { email }] });
    let isNewUser = false;

    if (user) {
      // Link Google identity to an existing account seamlessly
      let changed = false;
      if (!user.googleId) {
        user.googleId = googleId;
        changed = true;
      }
      if (!user.emailVerified) {
        user.emailVerified = true;
        changed = true;
      }
      if (!user.avatarUrl && payload.picture) {
        user.avatarUrl = payload.picture;
        changed = true;
      }
      if (!user.displayName && payload.name) {
        user.displayName = payload.name;
        changed = true;
      }
      if (!user.campusDomain && campusDomain) {
        user.campusDomain = campusDomain;
        user.campusName = campusName;
        changed = true;
      }
      if (changed) {
        await user.save();
      }
    } else {
      isNewUser = true;
      const username = await generateUniqueUsername(email, payload.given_name || payload.name);
      user = await User.create({
        username,
        email,
        displayName: payload.name || username,
        avatarUrl: payload.picture || '',
        googleId,
        authProvider: 'google',
        emailVerified: true,
        campusDomain,
        campusName,
        studyGoals: []
      });
    }

    const token = signToken(user);
    return res.status(isNewUser ? 201 : 200).json({
      token,
      user: formatUser(user),
      isNewUser
    });
  } catch (error) {
    console.error('Google Auth Error:', error.message);
    return res.status(401).json({
      message: 'Google Sign-In verification failed. Please try again.'
    });
  }
});

// Middleware to verify JWT token
const verifyToken = (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ message: 'Access Denied' });

  try {
    const verified = jwt.verify(token, getJwtSecret());
    req.user = verified;
    return next();
  } catch (err) {
    return res.status(401).json({ message: 'Session expired or invalid token. Please log in again.' });
  }
};

// GET /api/users/profile - Fetch logged-in user's profile
router.get('/profile', verifyToken, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('-password');
    if (!user) return res.status(404).json({ message: 'User not found' });
    return res.status(200).json(user);
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// PUT /api/users/profile - Update user profile
router.put('/profile', verifyToken, async (req, res) => {
  try {
    const { displayName, degree, graduationYear, techStack, bio, githubLink, studyGoals } = req.body;

    const updatedUser = await User.findByIdAndUpdate(
      req.user.id,
      { displayName, degree, graduationYear, techStack, bio, githubLink, studyGoals },
      { returnDocument: 'after', runValidators: true }
    ).select('-password');

    return res.status(200).json(updatedUser);
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// GET /api/users/public/:username - Fetch a user's public profile stats
router.get('/public/:username', verifyToken, async (req, res) => {
  try {
    const user = await User.findOne({ username: req.params.username })
      .select('username displayName avatarUrl campusName degree graduationYear techStack studyGoals bio githubLink karma friends -_id')
      .lean();

    if (!user) return res.status(404).json({ message: 'User not found' });

    const friendsCount = user.friends ? user.friends.length : 0;
    delete user.friends;

    return res.status(200).json({ ...user, friendsCount });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// GET /api/users/find - Ranked study buddy matching
router.get('/find', verifyToken, async (req, res) => {
  try {
    const currentUser = await User.findById(req.user.id);
    if (!currentUser) return res.status(404).json({ message: 'User not found' });

    const myGoals = (currentUser.studyGoals || []).filter(Boolean);
    const myTech = (currentUser.techStack || []).filter(Boolean);
    const myGoalsLower = myGoals.map((g) => g.toLowerCase());
    const myTechLower = myTech.map((t) => t.toLowerCase());

    // Build pre-filter only with non-empty traits so blank users don't pollute matches
    const orConditions = [];
    if (myGoals.length > 0) orConditions.push({ studyGoals: { $in: myGoals } });
    if (myTech.length > 0) orConditions.push({ techStack: { $in: myTech } });
    if (currentUser.degree && currentUser.degree.trim()) {
      orConditions.push({ degree: currentUser.degree.trim() });
    }
    if (currentUser.graduationYear) {
      orConditions.push({ graduationYear: currentUser.graduationYear });
    }

    const query = orConditions.length > 0
      ? { _id: { $ne: currentUser._id }, $or: orConditions }
      : { _id: { $ne: currentUser._id } };

    const potentialMatches = await User.find(query)
      .select('-password')
      .limit(50);

    const matchedUsers = potentialMatches.map((buddy) => {
      let score = 0;

      if (buddy.studyGoals && myGoalsLower.length > 0) {
        buddy.studyGoals.forEach((goal) => {
          if (myGoalsLower.includes(goal.toLowerCase())) score += 2;
        });
      }

      if (buddy.techStack && myTechLower.length > 0) {
        buddy.techStack.forEach((tech) => {
          if (myTechLower.includes(tech.toLowerCase())) score += 1;
        });
      }

      if (
        buddy.degree &&
        currentUser.degree &&
        buddy.degree.trim().toLowerCase() === currentUser.degree.trim().toLowerCase()
      ) {
        score += 1;
      }

      if (
        buddy.graduationYear &&
        currentUser.graduationYear &&
        buddy.graduationYear === currentUser.graduationYear
      ) {
        score += 1;
      }

      return { ...buddy.toObject(), matchScore: score };
    });

    matchedUsers.sort((a, b) => b.matchScore - a.matchScore);
    return res.status(200).json(matchedUsers);
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/users/friend-request - Send a request
router.post('/friend-request', verifyToken, async (req, res) => {
  try {
    const { targetUsername } = req.body;
    if (!targetUsername) {
      return res.status(400).json({ message: 'Target username is required.' });
    }

    const currentUser = await User.findById(req.user.id);
    if (!currentUser) return res.status(404).json({ message: 'Current user not found' });

    if (currentUser.username === targetUsername) {
      return res.status(400).json({ message: 'You cannot send a friend request to yourself.' });
    }

    const targetUser = await User.findOne({ username: targetUsername });
    if (!targetUser) return res.status(404).json({ message: 'Target user not found' });

    if (currentUser.friends.includes(targetUser.username)) {
      return res.status(400).json({ message: 'You are already friends.' });
    }

    if (!currentUser.sentRequests.includes(targetUser.username)) {
      currentUser.sentRequests.push(targetUser.username);
      currentUser.karma += 2;
      await currentUser.save();
    }

    if (!targetUser.receivedRequests.includes(currentUser.username)) {
      targetUser.receivedRequests.push(currentUser.username);
      await targetUser.save();
    }

    return res.status(200).json({
      message: 'Request sent!',
      newKarma: currentUser.karma,
      sentRequests: currentUser.sentRequests
    });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/users/accept-friend - Accept a friend request
router.post('/accept-friend', verifyToken, async (req, res) => {
  try {
    const { targetUsername } = req.body;

    const currentUser = await User.findById(req.user.id);
    const targetUser = await User.findOne({ username: targetUsername });

    if (!targetUser) return res.status(404).json({ message: 'User not found' });

    currentUser.receivedRequests = currentUser.receivedRequests.filter((u) => u !== targetUsername);

    if (!currentUser.friends.includes(targetUsername)) currentUser.friends.push(targetUsername);
    if (!targetUser.friends.includes(currentUser.username)) targetUser.friends.push(currentUser.username);

    targetUser.sentRequests = targetUser.sentRequests.filter((u) => u !== currentUser.username);

    await currentUser.save();
    await targetUser.save();

    return res.status(200).json({
      message: 'Friend accepted!',
      friends: currentUser.friends,
      receivedRequests: currentUser.receivedRequests
    });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/users/reject-friend - Decline a friend request
router.post('/reject-friend', verifyToken, async (req, res) => {
  try {
    const { targetUsername } = req.body;
    const currentUser = await User.findById(req.user.id);

    currentUser.receivedRequests = currentUser.receivedRequests.filter((u) => u !== targetUsername);
    await currentUser.save();

    return res.status(200).json({
      message: 'Request declined.',
      receivedRequests: currentUser.receivedRequests
    });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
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

    await User.findByIdAndUpdate(req.user.id, {
      $pull: {
        friends: targetUsername,
        sentRequests: targetUsername,
        receivedRequests: targetUsername
      }
    });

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

    return res.status(200).json({
      message: `Removed @${targetUsername} from your network.`
    });
  } catch (error) {
    console.error('Remove Friend Error:', error);
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

module.exports = router;
