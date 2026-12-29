const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const PulsePost = require('../models/PulsePost');
const { checkPublicText, isOwnerEmail, isStaff, isUserMuted } = require('../utils/moderation');
const { getIsoWeekKey, logCompletedSprint } = require('../utils/focusLogger');

const getJwtSecret = () => process.env.JWT_SECRET || 'fallback_super_secret_key';

const verifyToken = async (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ message: 'Access Denied' });
  try {
    const decoded = jwt.verify(token, getJwtSecret());
    const user = await User.findById(decoded.id).select('-password');
    if (!user) return res.status(401).json({ message: 'Account not found.' });
    if (user.isBanned) return res.status(403).json({ message: 'This account has been suspended.' });
    if (isOwnerEmail(user.email) && user.role !== 'owner') {
      user.role = 'owner';
      await user.save();
    }
    req.currentUser = user;
    return next();
  } catch {
    return res.status(401).json({ message: 'Session expired or invalid token.' });
  }
};

function serializePost(doc, currentUser) {
  const obj = doc.toObject ? doc.toObject() : doc;
  const username = currentUser.username;
  const respects = Array.isArray(obj.respects) ? obj.respects : [];
  const pollOptions = (obj.pollOptions || []).map((opt) => ({
    _id: opt._id,
    text: opt.text,
    voteCount: (opt.votes || []).length,
    hasVoted: (opt.votes || []).includes(username)
  }));
  const totalVotes = pollOptions.reduce((sum, o) => sum + o.voteCount, 0);

  return {
    _id: obj._id,
    type: obj.type,
    authorUsername: obj.authorUsername,
    authorDisplayName: obj.authorDisplayName || obj.authorUsername,
    authorAvatarUrl: obj.authorAvatarUrl || '',
    campusDomain: obj.campusDomain || '',
    campusName: obj.campusName || '',
    subject: obj.subject || '',
    text: obj.text,
    sessionMeta: obj.sessionMeta || null,
    pollOptions,
    totalVotes,
    respectCount: respects.length,
    hasRespected: respects.includes(username),
    replies: (obj.replies || []).slice(-30),
    replyCount: (obj.replies || []).length,
    isOwner: obj.authorUsername === username || isStaff(currentUser),
    isAuthor: obj.authorUsername === username,
    createdAt: obj.createdAt
  };
}

// GET /api/pulse - Campus Pulse feed
router.get('/', verifyToken, async (req, res) => {
  try {
    const { type, campus, subject, sort } = req.query;
    const filter = { status: 'active' };

    if (['session', 'poll', 'doubt', 'milestone'].includes(type)) {
      filter.type = type;
    }
    if (campus === 'mine' && req.currentUser.campusDomain) {
      filter.campusDomain = req.currentUser.campusDomain;
    }
    if (subject && subject.trim()) {
      filter.subject = { $regex: subject.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    }

    const docs = await PulsePost.find(filter)
      .sort({ createdAt: -1 })
      .limit(80);

    const posts = docs.map((d) => serializePost(d, req.currentUser));
    if (sort === 'top') {
      posts.sort((a, b) => {
        if (b.respectCount !== a.respectCount) return b.respectCount - a.respectCount;
        return new Date(b.createdAt) - new Date(a.createdAt);
      });
    }

    return res.status(200).json({
      posts,
      hasCampus: Boolean(req.currentUser.campusDomain)
    });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/pulse - Create a Doubt or Poll post (+3 Karma)
router.post('/', verifyToken, async (req, res) => {
  try {
    if (isUserMuted(req.currentUser)) {
      return res.status(403).json({
        message: `You are muted from public posting until ${new Date(req.currentUser.mutedUntil).toLocaleString()}.`
      });
    }

    const { type, text, subject = '', options } = req.body;
    if (type !== 'doubt' && type !== 'poll') {
      return res.status(400).json({ message: 'Type must be "doubt" or "poll".' });
    }

    const cleanText = typeof text === 'string' ? text.trim().slice(0, 500) : '';
    if (cleanText.length < 5) {
      return res.status(400).json({ message: 'Post must be at least 5 characters.' });
    }

    const textCheck = checkPublicText(cleanText);
    if (!textCheck.allowed) return res.status(400).json({ message: textCheck.reason });

    let pollOptions = [];
    if (type === 'poll') {
      const cleaned = Array.isArray(options)
        ? [...new Set(options.map((o) => (typeof o === 'string' ? o.trim().slice(0, 80) : '')).filter(Boolean))]
        : [];
      if (cleaned.length < 2 || cleaned.length > 4) {
        return res.status(400).json({ message: 'Polls need between 2 and 4 unique options.' });
      }
      for (const opt of cleaned) {
        const optCheck = checkPublicText(opt);
        if (!optCheck.allowed) return res.status(400).json({ message: optCheck.reason });
      }
      pollOptions = cleaned.map((optText) => ({ text: optText, votes: [] }));
    }

    const created = await PulsePost.create({
      type,
      authorId: req.currentUser._id,
      authorUsername: req.currentUser.username,
      authorDisplayName: req.currentUser.displayName || req.currentUser.username,
      authorAvatarUrl: req.currentUser.avatarUrl || '',
      campusDomain: req.currentUser.campusDomain || '',
      campusName: req.currentUser.campusName || '',
      subject: typeof subject === 'string' ? subject.trim().slice(0, 40) : '',
      text: cleanText,
      pollOptions
    });

    req.currentUser.karma = (req.currentUser.karma || 0) + 3;
    await req.currentUser.save();

    if (req.app.get('io')) {
      req.app.get('io').emit('pulse_updated');
    }

    return res.status(201).json({
      post: serializePost(created, req.currentUser),
      newKarma: req.currentUser.karma
    });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/pulse/sessions/log - Log a completed Pomodoro sprint, update streak + variable XP, auto-post win
router.post('/sessions/log', verifyToken, async (req, res) => {
  try {
    const result = await logCompletedSprint({
      userId: req.currentUser._id,
      topic: req.body.topic,
      durationMinutes: req.body.durationMinutes,
      shareToFeed: req.body.shareToFeed !== false,
      io: req.app.get('io')
    });

    if (!result) {
      return res.status(404).json({ message: 'User not found or suspended.' });
    }

    return res.status(201).json(result);
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// GET /api/pulse/leaderboard - Weekly Focus & LeetCode Campus Leaderboard
router.get('/leaderboard', verifyToken, async (req, res) => {
  try {
    const weekKey = getIsoWeekKey();
    const boardMode = req.query.mode === 'leetcode' ? 'leetcode' : 'focus';
    const campusOnly = req.query.campus === 'mine' && Boolean(req.currentUser.campusDomain);

    const filter = { isBanned: { $ne: true } };
    if (campusOnly) {
      filter.campusDomain = req.currentUser.campusDomain;
    }

    const users = await User.find(filter)
      .select('username displayName avatarUrl campusName karma streakCount weeklyFocusMinutes weeklyResetKey totalFocusMinutes leetcodeUsername leetcodeStats')
      .lean();

    const ranked = users
      .map((u) => {
        const weeklyMins = u.weeklyResetKey === weekKey ? (u.weeklyFocusMinutes || 0) : 0;
        return {
          username: u.username,
          displayName: u.displayName || u.username,
          avatarUrl: u.avatarUrl || '',
          campusName: u.campusName || '',
          karma: u.karma ?? 10,
          streakCount: u.streakCount || 0,
          weeklyFocusMinutes: weeklyMins,
          totalFocusMinutes: u.totalFocusMinutes || 0,
          leetcodeUsername: u.leetcodeUsername || '',
          leetcodeSolved: u.leetcodeStats?.totalSolved || 0
        };
      })
      .sort((a, b) => {
        if (boardMode === 'leetcode') {
          if (b.leetcodeSolved !== a.leetcodeSolved) return b.leetcodeSolved - a.leetcodeSolved;
          return b.karma - a.karma;
        }
        if (b.weeklyFocusMinutes !== a.weeklyFocusMinutes) return b.weeklyFocusMinutes - a.weeklyFocusMinutes;
        if (b.streakCount !== a.streakCount) return b.streakCount - a.streakCount;
        return b.karma - a.karma;
      });

    const filteredRanked = boardMode === 'leetcode'
      ? ranked.filter((u) => u.leetcodeSolved > 0)
      : ranked;

    const myIndex = ranked.findIndex((u) => u.username === req.currentUser.username);
    const myWeekMins = req.currentUser.weeklyResetKey === weekKey ? (req.currentUser.weeklyFocusMinutes || 0) : 0;

    return res.status(200).json({
      weekKey,
      mode: boardMode,
      leaderboard: filteredRanked.slice(0, 10).map((u, idx) => ({ ...u, rank: idx + 1 })),
      me: {
        rank: myIndex >= 0 ? myIndex + 1 : ranked.length + 1,
        streakCount: req.currentUser.streakCount || 0,
        longestStreak: req.currentUser.longestStreak || 0,
        weeklyFocusMinutes: myWeekMins,
        totalFocusMinutes: req.currentUser.totalFocusMinutes || 0,
        karma: req.currentUser.karma ?? 10,
        leetcodeSolved: req.currentUser.leetcodeStats?.totalSolved || 0
      }
    });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/pulse/:id/respect - Toggle Respect (+1 / -1 Karma to author)
router.post('/:id/respect', verifyToken, async (req, res) => {
  try {
    const post = await PulsePost.findById(req.params.id);
    if (!post) return res.status(404).json({ message: 'Post not found.' });

    const username = req.currentUser.username;
    if (post.authorUsername === username) {
      return res.status(400).json({ message: 'You cannot respect your own post.' });
    }

    const already = post.respects.includes(username);
    if (already) {
      post.respects = post.respects.filter((u) => u !== username);
      await User.findByIdAndUpdate(post.authorId, { $inc: { karma: -1 } });
    } else {
      post.respects.push(username);
      await User.findByIdAndUpdate(post.authorId, { $inc: { karma: 1 } });
    }
    await post.save();

    return res.status(200).json({
      respectCount: post.respects.length,
      hasRespected: !already
    });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/pulse/:id/vote - Vote on a poll option
router.post('/:id/vote', verifyToken, async (req, res) => {
  try {
    const { optionId } = req.body;
    const post = await PulsePost.findById(req.params.id);
    if (!post || post.type !== 'poll') {
      return res.status(404).json({ message: 'Poll not found.' });
    }

    const target = post.pollOptions.id(optionId);
    if (!target) return res.status(400).json({ message: 'Invalid poll option.' });

    const username = req.currentUser.username;
    post.pollOptions.forEach((opt) => {
      opt.votes = opt.votes.filter((u) => u !== username);
    });
    target.votes.push(username);
    await post.save();

    const pollOptions = post.pollOptions.map((opt) => ({
      _id: opt._id,
      text: opt.text,
      voteCount: opt.votes.length,
      hasVoted: opt.votes.includes(username)
    }));
    const totalVotes = pollOptions.reduce((s, o) => s + o.voteCount, 0);

    return res.status(200).json({ pollOptions, totalVotes });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/pulse/:id/reply - Reply to a post (+1 Karma for helping on doubts)
router.post('/:id/reply', verifyToken, async (req, res) => {
  try {
    if (isUserMuted(req.currentUser)) {
      return res.status(403).json({
        message: `You are muted until ${new Date(req.currentUser.mutedUntil).toLocaleString()}.`
      });
    }

    const text = typeof req.body.text === 'string' ? req.body.text.trim().slice(0, 400) : '';
    if (!text) return res.status(400).json({ message: 'Reply cannot be empty.' });

    const check = checkPublicText(text);
    if (!check.allowed) return res.status(400).json({ message: check.reason });

    const post = await PulsePost.findById(req.params.id);
    if (!post) return res.status(404).json({ message: 'Post not found.' });

    post.replies.push({
      username: req.currentUser.username,
      displayName: req.currentUser.displayName || req.currentUser.username,
      text,
      createdAt: new Date()
    });
    await post.save();

    // Reward helpful answers on doubts (not self-replies)
    let awardedKarma = 0;
    if (post.type === 'doubt' && post.authorUsername !== req.currentUser.username) {
      req.currentUser.karma = (req.currentUser.karma || 0) + 1;
      await req.currentUser.save();
      awardedKarma = 1;
    }

    return res.status(201).json({
      replies: post.replies.slice(-30),
      replyCount: post.replies.length,
      awardedKarma
    });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// DELETE /api/pulse/:id - Hard-delete own post (or any post as admin) from MongoDB
router.delete('/:id', verifyToken, async (req, res) => {
  try {
    const post = await PulsePost.findById(req.params.id);
    if (!post) return res.status(404).json({ message: 'Post not found.' });

    if (post.authorUsername !== req.currentUser.username && !isStaff(req.currentUser)) {
      return res.status(403).json({ message: 'You can only delete your own posts.' });
    }

    await post.deleteOne();
    if (req.app.get('io')) {
      req.app.get('io').emit('pulse_updated');
    }
    return res.status(200).json({ message: 'Post deleted from database.' });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

module.exports = router;
