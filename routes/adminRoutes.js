const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Resource = require('../models/Resource');
const PdfFile = require('../models/PdfFile');
const Message = require('../models/Message');
const PulsePost = require('../models/PulsePost');
const Report = require('../models/Report');
const { getEffectiveRole, isOwnerEmail, isStaff } = require('../utils/moderation');
const { isAiModerationEnabled } = require('../utils/aiModeration');

const getJwtSecret = () => process.env.JWT_SECRET || 'fallback_super_secret_key';
const AUTO_HIDE_THRESHOLD = 3;

const verifyToken = async (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ message: 'Access Denied' });
  try {
    const decoded = jwt.verify(token, getJwtSecret());
    const user = await User.findById(decoded.id).select('-password');
    if (!user) return res.status(401).json({ message: 'Account not found.' });
    if (user.isBanned) return res.status(403).json({ message: 'This account has been suspended.' });

    // Ensure the permanent owner email always holds owner role
    if (isOwnerEmail(user.email) && user.role !== 'owner') {
      user.role = 'owner';
      await user.save();
    }

    req.user = decoded;
    req.currentUser = user;
    req.effectiveRole = getEffectiveRole(user);
    return next();
  } catch {
    return res.status(401).json({ message: 'Session expired or invalid token. Please log in again.' });
  }
};

const requireStaff = (req, res, next) => {
  if (!isStaff(req.currentUser)) {
    return res.status(403).json({ message: 'Admin access required.' });
  }
  return next();
};

const requireOwner = (req, res, next) => {
  if (req.effectiveRole !== 'owner') {
    return res.status(403).json({ message: 'Only the Main Admin can perform this action.' });
  }
  return next();
};

// POST /api/admin/report - Any logged-in user can report a public resource or channel message (never DMs)
router.post('/report', verifyToken, async (req, res) => {
  try {
    const { targetType, targetId, reason, details = '' } = req.body;
    const allowedReasons = ['Fake / Misleading', 'Spam / Scam', 'Broken / Unsafe Link', 'Abusive / Inappropriate'];

    if (targetType !== 'resource' && targetType !== 'message' && targetType !== 'pulse') {
      return res.status(400).json({ message: 'Invalid report target type.' });
    }
    if (!targetId || !allowedReasons.includes(reason)) {
      return res.status(400).json({ message: 'Target and valid reason are required.' });
    }

    let targetDoc = null;
    let targetAuthorUsername = '';
    let targetPreview = '';
    let roomName = '';

    if (targetType === 'resource') {
      targetDoc = await Resource.findById(targetId);
      if (!targetDoc) return res.status(404).json({ message: 'Post not found.' });
      targetAuthorUsername = targetDoc.authorUsername;
      targetPreview = targetDoc.title.slice(0, 200);
    } else if (targetType === 'pulse') {
      targetDoc = await PulsePost.findById(targetId);
      if (!targetDoc) return res.status(404).json({ message: 'Pulse post not found.' });
      targetAuthorUsername = targetDoc.authorUsername;
      targetPreview = targetDoc.text.slice(0, 200);
    } else {
      targetDoc = await Message.findById(targetId);
      if (!targetDoc) return res.status(404).json({ message: 'Message not found.' });
      if (targetDoc.roomType === 'dm') {
        return res.status(400).json({ message: 'Private DMs cannot be reported to the public moderation queue.' });
      }
      targetAuthorUsername = targetDoc.sender;
      targetPreview = targetDoc.text.slice(0, 200);
      roomName = targetDoc.roomName;
    }

    if (targetAuthorUsername === req.currentUser.username) {
      return res.status(400).json({ message: 'You cannot report your own content.' });
    }

    const existing = await Report.findOne({
      targetType,
      targetId,
      reporterUsername: req.currentUser.username
    });
    if (existing) {
      return res.status(400).json({ message: 'You already reported this item.' });
    }

    await Report.create({
      targetType,
      targetId,
      targetAuthorUsername,
      targetPreview,
      roomName,
      reporterUsername: req.currentUser.username,
      reason,
      details: typeof details === 'string' ? details.trim().slice(0, 300) : ''
    });

    const openReportsCount = await Report.countDocuments({
      targetType,
      targetId,
      status: 'open'
    });

    targetDoc.reportCount = openReportsCount;
    let autoHidden = false;
    if (openReportsCount >= AUTO_HIDE_THRESHOLD && targetDoc.status === 'active') {
      targetDoc.status = 'hidden';
      autoHidden = true;
    }
    await targetDoc.save();

    return res.status(201).json({
      message: autoHidden
        ? 'Reported. Item reached the threshold and has been auto-hidden for admin review.'
        : 'Report submitted for admin review.',
      reportCount: openReportsCount,
      autoHidden
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(400).json({ message: 'You already reported this item.' });
    }
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// GET /api/admin/overview - Staff stats snapshot
router.get('/overview', verifyToken, requireStaff, async (req, res) => {
  try {
    const now = new Date();
    const [totalUsers, coAdmins, mutedUsers, totalResources, hiddenResources, openReports] = await Promise.all([
      User.countDocuments({}),
      User.countDocuments({ role: 'coadmin' }),
      User.countDocuments({ mutedUntil: { $gt: now } }),
      Resource.countDocuments({ status: 'active' }),
      Resource.countDocuments({ status: 'hidden' }),
      Report.countDocuments({ status: 'open' })
    ]);

    return res.status(200).json({
      myRole: req.effectiveRole,
      aiModerationConfigured: isAiModerationEnabled(),
      stats: {
        totalUsers,
        coAdmins,
        mutedUsers,
        totalResources,
        hiddenResources,
        openReports
      }
    });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// GET /api/admin/users - Staff directory of all users
router.get('/users', verifyToken, requireStaff, async (req, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const roleFilter = req.query.role;

    const filter = {};
    if (q) {
      const safe = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.$or = [
        { username: { $regex: safe, $options: 'i' } },
        { displayName: { $regex: safe, $options: 'i' } },
        { email: { $regex: safe, $options: 'i' } },
        { campusName: { $regex: safe, $options: 'i' } }
      ];
    }
    if (roleFilter === 'coadmin' || roleFilter === 'user') {
      filter.role = roleFilter;
    }

    const docs = await User.find(filter)
      .select('username email displayName avatarUrl role campusName karma friends mutedUntil isBanned authProvider createdAt')
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();

    const users = docs.map((u) => {
      const role = getEffectiveRole(u);
      return {
        _id: u._id,
        username: u.username,
        email: u.email,
        displayName: u.displayName || u.username,
        avatarUrl: u.avatarUrl || '',
        role,
        campusName: u.campusName || '',
        karma: u.karma ?? 10,
        friendsCount: Array.isArray(u.friends) ? u.friends.length : 0,
        mutedUntil: u.mutedUntil,
        isMuted: Boolean(u.mutedUntil && new Date(u.mutedUntil).getTime() > Date.now()),
        isBanned: Boolean(u.isBanned),
        authProvider: u.authProvider || 'local',
        createdAt: u.createdAt
      };
    });

    return res.status(200).json({ users, myRole: req.effectiveRole });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/admin/users/:id/mute - Mute or unmute a user from public spaces (DMs remain open)
router.post('/users/:id/mute', verifyToken, requireStaff, async (req, res) => {
  try {
    const { duration } = req.body; // '30m' | '6h' | '24h' | '7d' | 'unmute'
    const target = await User.findById(req.params.id);
    if (!target) return res.status(404).json({ message: 'User not found.' });

    const targetRole = getEffectiveRole(target);
    if (targetRole === 'owner') {
      return res.status(403).json({ message: 'The Main Admin cannot be muted.' });
    }
    if (req.effectiveRole === 'coadmin' && targetRole === 'coadmin') {
      return res.status(403).json({ message: 'Co-Admins cannot mute other Co-Admins.' });
    }

    const durationMap = {
      '30m': 30 * 60 * 1000,
      '6h': 6 * 60 * 60 * 1000,
      '24h': 24 * 60 * 60 * 1000,
      '7d': 7 * 24 * 60 * 60 * 1000
    };

    if (duration === 'unmute') {
      target.mutedUntil = null;
    } else if (durationMap[duration]) {
      target.mutedUntil = new Date(Date.now() + durationMap[duration]);
    } else {
      return res.status(400).json({ message: 'Invalid mute duration.' });
    }

    await target.save();
    return res.status(200).json({
      message: duration === 'unmute'
        ? `@${target.username} has been unmuted.`
        : `@${target.username} muted from public spaces for ${duration}.`,
      mutedUntil: target.mutedUntil,
      isMuted: Boolean(target.mutedUntil && new Date(target.mutedUntil).getTime() > Date.now())
    });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/admin/users/:id/role - OWNER ONLY: appoint or demote Co-Admin (never Main Admin)
router.post('/users/:id/role', verifyToken, requireOwner, async (req, res) => {
  try {
    const { role } = req.body;
    if (role !== 'coadmin' && role !== 'user') {
      return res.status(400).json({ message: 'Role can only be set to "coadmin" or "user".' });
    }

    const target = await User.findById(req.params.id);
    if (!target) return res.status(404).json({ message: 'User not found.' });

    if (isOwnerEmail(target.email)) {
      return res.status(403).json({ message: 'The Main Admin role cannot be changed.' });
    }

    target.role = role;
    await target.save();

    return res.status(200).json({
      message: role === 'coadmin'
        ? `@${target.username} appointed as Co-Admin.`
        : `@${target.username} removed as Co-Admin.`,
      role: target.role
    });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// DELETE /api/admin/users/:id - OWNER ONLY: permanently remove a user and scrub references
router.delete('/users/:id', verifyToken, requireOwner, async (req, res) => {
  try {
    const target = await User.findById(req.params.id);
    if (!target) return res.status(404).json({ message: 'User not found.' });

    if (isOwnerEmail(target.email)) {
      return res.status(403).json({ message: 'The Main Admin cannot be removed.' });
    }

    const removedUsername = target.username;
    await Promise.all([
      User.updateMany(
        {},
        {
          $pull: {
            friends: removedUsername,
            sentRequests: removedUsername,
            receivedRequests: removedUsername
          }
        }
      ),
      Resource.deleteMany({ authorId: target._id }),
      PdfFile.deleteMany({ uploadedBy: target._id }),
      Report.deleteMany({
        $or: [
          { targetAuthorUsername: removedUsername },
          { reporterUsername: removedUsername }
        ]
      }),
      target.deleteOne()
    ]);

    return res.status(200).json({ message: `Removed @${removedUsername} and cleaned up their data.` });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// GET /api/admin/reports - Staff moderation queue
router.get('/reports', verifyToken, requireStaff, async (req, res) => {
  try {
    const status = req.query.status === 'all' ? undefined : (req.query.status || 'open');
    const filter = status ? { status } : {};
    const reports = await Report.find(filter)
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();

    return res.status(200).json({ reports });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/admin/reports/:id/action - Restore item or Remove item + penalize author (-15 Karma)
router.post('/reports/:id/action', verifyToken, requireStaff, async (req, res) => {
  try {
    const { action } = req.body; // 'restore' | 'remove'
    if (action !== 'restore' && action !== 'remove') {
      return res.status(400).json({ message: 'Action must be "restore" or "remove".' });
    }

    const report = await Report.findById(req.params.id);
    if (!report) return res.status(404).json({ message: 'Report not found.' });

    const Model = report.targetType === 'resource'
      ? Resource
      : report.targetType === 'pulse'
        ? PulsePost
        : Message;
    const targetDoc = await Model.findById(report.targetId);

    if (action === 'restore') {
      if (targetDoc) {
        targetDoc.status = 'active';
        targetDoc.reportCount = 0;
        await targetDoc.save();
      }
      await Report.updateMany(
        { targetType: report.targetType, targetId: report.targetId, status: 'open' },
        { status: 'dismissed' }
      );
      return res.status(200).json({ message: 'Item restored and reports dismissed.' });
    }

    // Hard-delete target from MongoDB & penalize (-15 Karma on author, never penalize Owner)
    if (targetDoc) {
      if (report.targetType === 'resource' && targetDoc.pdfFileId) {
        await PdfFile.findByIdAndDelete(targetDoc.pdfFileId);
      }
      await targetDoc.deleteOne();
    }
    if (report.targetAuthorUsername) {
      const author = await User.findOne({ username: report.targetAuthorUsername });
      if (author && !isOwnerEmail(author.email)) {
        author.karma = Math.max(0, (author.karma || 0) - 15);
        await author.save();
      }
    }
    await Report.updateMany(
      { targetType: report.targetType, targetId: report.targetId, status: 'open' },
      { status: 'resolved' }
    );
    return res.status(200).json({ message: 'Item deleted from database and author penalized (-15 Karma).' });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

module.exports = router;
