const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');
const User = require('../models/User');
const { checkPublicText, getEffectiveRole, isOwnerEmail } = require('../utils/moderation');
const { checkUsernameWithAI } = require('../utils/aiModeration');
const { extractLeetCodeUsername, fetchLeetCodeStats } = require('../utils/leetcode');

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
  role: getEffectiveRole(user),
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

// POST /api/users/register - Disabled (Google Auth only)
router.post('/register', (req, res) => {
  return res.status(403).json({
    message: 'Email/password registration is disabled. Please continue with Google Sign-In.'
  });
});

// POST /api/users/login - Disabled (Google Auth only)
router.post('/login', (req, res) => {
  return res.status(403).json({
    message: 'Password login is disabled. Please continue with Google Sign-In.'
  });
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
      if (user.isBanned) {
        return res.status(403).json({ message: 'This account has been suspended.' });
      }
      // Link Google identity to an existing account seamlessly
      let changed = false;
      if (isOwnerEmail(user.email) && user.role !== 'owner') {
        user.role = 'owner';
        changed = true;
      }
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
        role: isOwnerEmail(email) ? 'owner' : 'user',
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
    if (user.isBanned) return res.status(403).json({ message: 'This account has been suspended.' });
    if (isOwnerEmail(user.email) && user.role !== 'owner') {
      user.role = 'owner';
      await user.save();
    }
    const obj = user.toObject();
    obj.role = getEffectiveRole(user);
    return res.status(200).json(obj);
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// PUT /api/users/profile - Update user profile
router.put('/profile', verifyToken, async (req, res) => {
  try {
    const cleanString = (val, maxLen = 200) =>
      typeof val === 'string' ? val.trim().slice(0, maxLen) : '';
    const cleanList = (val) =>
      Array.isArray(val)
        ? [...new Set(val.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean))].slice(0, 20)
        : [];

    const rawYear = req.body.graduationYear;
    let graduationYear = null;
    if (rawYear !== '' && rawYear !== null && rawYear !== undefined) {
      const parsed = Number(rawYear);
      if (!Number.isInteger(parsed) || parsed < 1990 || parsed > 2040) {
        return res.status(400).json({ message: 'Please enter a valid graduation year.' });
      }
      graduationYear = parsed;
    }

    const githubLink = cleanString(req.body.githubLink, 300);
    if (githubLink && !/^https?:\/\//i.test(githubLink)) {
      return res.status(400).json({ message: 'GitHub link must start with http:// or https://.' });
    }

    const leetcodeUsername = req.body.leetcodeUsername !== undefined
      ? extractLeetCodeUsername(req.body.leetcodeUsername)
      : undefined;

    const displayName = cleanString(req.body.displayName, 60);
    const bio = cleanString(req.body.bio, 240);

    if (displayName) {
      const nameCheck = await checkUsernameWithAI(displayName, { allowDisplayName: true });
      if (!nameCheck.allowed) {
        return res.status(400).json({ message: nameCheck.reason });
      }
    }
    if (bio) {
      const bioCheck = checkPublicText(bio);
      if (!bioCheck.allowed) {
        return res.status(400).json({ message: bioCheck.reason });
      }
    }

    const update = {
      displayName,
      degree: cleanString(req.body.degree, 80),
      graduationYear,
      techStack: cleanList(req.body.techStack),
      bio,
      githubLink,
      studyGoals: cleanList(req.body.studyGoals)
    };
    if (leetcodeUsername !== undefined) {
      update.leetcodeUsername = leetcodeUsername;
    }

    const updatedUser = await User.findByIdAndUpdate(
      req.user.id,
      update,
      { returnDocument: 'after', runValidators: true }
    ).select('-password');

    if (!updatedUser) return res.status(404).json({ message: 'User not found' });
    return res.status(200).json(updatedUser);
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/users/leetcode/sync - Fetch and cache public LeetCode stats (10-min cooldown)
router.post('/leetcode/sync', verifyToken, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });

    const requested = req.body?.leetcodeUsername !== undefined
      ? extractLeetCodeUsername(req.body.leetcodeUsername)
      : extractLeetCodeUsername(user.leetcodeUsername);

    if (!requested) {
      return res.status(400).json({ message: 'Enter your LeetCode username first.' });
    }

    const sameHandle = user.leetcodeUsername?.toLowerCase() === requested.toLowerCase();
    const lastSyncMs = user.leetcodeStats?.updatedAt ? new Date(user.leetcodeStats.updatedAt).getTime() : 0;
    const cooldownMs = 10 * 60 * 1000;

    if (sameHandle && lastSyncMs && Date.now() - lastSyncMs < cooldownMs) {
      const waitMin = Math.ceil((cooldownMs - (Date.now() - lastSyncMs)) / 60000);
      return res.status(200).json({
        message: `Showing cached stats (refresh available in ${waitMin}m).`,
        leetcodeUsername: user.leetcodeUsername,
        leetcodeStats: user.leetcodeStats,
        cached: true
      });
    }

    const { username: verifiedUsername, stats } = await fetchLeetCodeStats(requested);
    user.leetcodeUsername = verifiedUsername;
    user.leetcodeStats = stats;
    await user.save();

    return res.status(200).json({
      message: `Synced ${stats.totalSolved} solved problems from LeetCode.`,
      leetcodeUsername: verifiedUsername,
      leetcodeStats: stats,
      cached: false
    });
  } catch (error) {
    return res.status(400).json({ message: error.message || 'Could not sync LeetCode stats.' });
  }
});

// GET /api/users/public/:username - Fetch a user's public profile stats + relationship
router.get('/public/:username', verifyToken, async (req, res) => {
  try {
    const [targetUser, currentUser] = await Promise.all([
      User.findOne({ username: req.params.username })
        .select('username displayName avatarUrl campusName emailVerified degree graduationYear techStack studyGoals bio githubLink leetcodeUsername leetcodeStats karma streakCount friends -_id')
        .lean(),
      User.findById(req.user.id).select('username friends sentRequests receivedRequests').lean()
    ]);

    if (!targetUser) return res.status(404).json({ message: 'User not found' });

    const friendsCount = targetUser.friends ? targetUser.friends.length : 0;
    delete targetUser.friends;

    let relationship = 'none';
    if (currentUser) {
      if (currentUser.username === targetUser.username) relationship = 'self';
      else if (currentUser.friends?.includes(targetUser.username)) relationship = 'friend';
      else if (currentUser.sentRequests?.includes(targetUser.username)) relationship = 'sent';
      else if (currentUser.receivedRequests?.includes(targetUser.username)) relationship = 'received';
    }

    return res.status(200).json({ ...targetUser, friendsCount, relationship });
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
    if (!targetUsername) {
      return res.status(400).json({ message: 'Target username is required.' });
    }

    const [currentUser, targetUser] = await Promise.all([
      User.findById(req.user.id),
      User.findOne({ username: targetUsername })
    ]);

    if (!currentUser) return res.status(404).json({ message: 'Current user not found' });
    if (!targetUser) return res.status(404).json({ message: 'User not found' });

    if (!currentUser.receivedRequests.includes(targetUsername)) {
      return res.status(400).json({ message: 'No pending request from this user.' });
    }

    currentUser.receivedRequests = currentUser.receivedRequests.filter((u) => u !== targetUsername);

    if (!currentUser.friends.includes(targetUsername)) currentUser.friends.push(targetUsername);
    if (!targetUser.friends.includes(currentUser.username)) targetUser.friends.push(currentUser.username);

    targetUser.sentRequests = targetUser.sentRequests.filter((u) => u !== currentUser.username);

    await Promise.all([currentUser.save(), targetUser.save()]);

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
    if (!targetUsername) {
      return res.status(400).json({ message: 'Target username is required.' });
    }

    const [currentUser, targetUser] = await Promise.all([
      User.findById(req.user.id),
      User.findOne({ username: targetUsername })
    ]);

    if (!currentUser) return res.status(404).json({ message: 'Current user not found' });

    currentUser.receivedRequests = currentUser.receivedRequests.filter((u) => u !== targetUsername);
    await currentUser.save();

    // Clean up sender's sentRequests list so they aren't stuck showing "Request Sent"
    if (targetUser) {
      targetUser.sentRequests = targetUser.sentRequests.filter((u) => u !== currentUser.username);
      await targetUser.save();
    }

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
