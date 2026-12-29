const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const FocusSession = require('../models/FocusSession');
const PulsePost = require('../models/PulsePost');
const { checkPublicText, isOwnerEmail, isStaff, isUserMuted } = require('../utils/moderation');

const getJwtSecret = () => process.env.JWT_SECRET || 'fallback_super_secret_key';
const STREAK_MILESTONES = [3, 7, 14, 30, 60, 100];

// Compute YYYY-MM-DD in IST (+05:30) so streaks match Indian college days cleanly
function getTodayKey(offsetDays = 0) {
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const d = new Date(Date.now() + istOffsetMs + offsetDays * 86400000);
  return d.toISOString().slice(0, 10);
}

function getIsoWeekKey() {
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const d = new Date(Date.now() + istOffsetMs);
  const utc = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((utc - yearStart) / 86400000) + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function getIstHour() {
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  return new Date(Date.now() + istOffsetMs).getUTCHours();
}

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
    const durationMinutes = Math.min(180, Math.max(1, Number(req.body.durationMinutes) || 25));
    const topic = typeof req.body.topic === 'string' && req.body.topic.trim()
      ? req.body.topic.trim().slice(0, 60)
      : 'Deep Focus';
    const shareToFeed = req.body.shareToFeed !== false;

    const user = req.currentUser;
    const today = getTodayKey(0);
    const yesterday = getTodayKey(-1);
    const weekKey = getIsoWeekKey();

    // Update weekly counter cleanly on new week
    if (user.weeklyResetKey !== weekKey) {
      user.weeklyFocusMinutes = 0;
      user.weeklyResetKey = weekKey;
    }
    user.weeklyFocusMinutes = (user.weeklyFocusMinutes || 0) + durationMinutes;
    user.totalFocusMinutes = (user.totalFocusMinutes || 0) + durationMinutes;

    // Update daily streak
    let streakExtended = false;
    if (user.lastFocusDate === today) {
      // Already kept streak alive today
    } else if (user.lastFocusDate === yesterday) {
      user.streakCount = (user.streakCount || 0) + 1;
      user.lastFocusDate = today;
      streakExtended = true;
    } else {
      user.streakCount = 1;
      user.lastFocusDate = today;
      streakExtended = true;
    }
    if ((user.streakCount || 0) > (user.longestStreak || 0)) {
      user.longestStreak = user.streakCount;
    }

    // Variable XP / Karma reward calculation
    let xpEarned = Math.max(5, Math.round(durationMinutes));
    const bonuses = [];
    const hour = getIstHour();
    if (hour >= 22 || hour < 5) {
      xpEarned += 5;
      bonuses.push('Night Owl +5');
    }
    if ((user.streakCount || 0) >= 3) {
      xpEarned += 5;
      bonuses.push('Streak Surge +5');
    }
    // Surprise ~15% double XP drop
    if (Math.random() < 0.15) {
      xpEarned *= 2;
      bonuses.push('2x Mystery Drop');
    }
    const bonusLabel = bonuses.join(' • ');

    user.karma = (user.karma || 0) + xpEarned;
    await user.save();

    const session = await FocusSession.create({
      userId: user._id,
      username: user.username,
      displayName: user.displayName || user.username,
      avatarUrl: user.avatarUrl || '',
      campusDomain: user.campusDomain || '',
      campusName: user.campusName || '',
      topic,
      durationMinutes,
      xpEarned,
      bonusLabel
    });

    if (shareToFeed && !isUserMuted(user)) {
      await PulsePost.create({
        type: 'session',
        authorId: user._id,
        authorUsername: user.username,
        authorDisplayName: user.displayName || user.username,
        authorAvatarUrl: user.avatarUrl || '',
        campusDomain: user.campusDomain || '',
        campusName: user.campusName || '',
        subject: topic,
        text: `Completed a ${durationMinutes}m sprint on ${topic}.`,
        sessionMeta: {
          durationMinutes,
          xpEarned,
          streakCount: user.streakCount,
          bonusLabel
        }
      });

      if (streakExtended && STREAK_MILESTONES.includes(user.streakCount)) {
        await PulsePost.create({
          type: 'milestone',
          authorId: user._id,
          authorUsername: user.username,
          authorDisplayName: user.displayName || user.username,
          authorAvatarUrl: user.avatarUrl || '',
          campusDomain: user.campusDomain || '',
          campusName: user.campusName || '',
          text: `Hit a ${user.streakCount}-day focus streak on The Index.`,
          sessionMeta: {
            durationMinutes,
            xpEarned,
            streakCount: user.streakCount,
            bonusLabel: `${user.streakCount}-Day Streak`
          }
        });
      }

      if (req.app.get('io')) {
        req.app.get('io').emit('pulse_updated');
      }
    }

    return res.status(201).json({
      session,
      stats: {
        karma: user.karma,
        xpEarned,
        bonusLabel,
        streakCount: user.streakCount,
        longestStreak: user.longestStreak,
        totalFocusMinutes: user.totalFocusMinutes,
        weeklyFocusMinutes: user.weeklyFocusMinutes
      }
    });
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
      leaderboard: filteredRanked.slice(0, 15).map((u, idx) => ({ ...u, rank: idx + 1 })),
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
