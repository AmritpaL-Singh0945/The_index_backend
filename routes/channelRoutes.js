const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Channel = require('../models/Channel');
const {
  canUserAccessDepartment,
  checkPublicText,
  isOwnerEmail,
  isStaff,
  isUserMuted
} = require('../utils/moderation');

const getJwtSecret = () => process.env.JWT_SECRET || 'fallback_super_secret_key';

const DEFAULT_CHANNELS = [
  {
    name: 'General Chat',
    slug: 'general-chat',
    description: 'Campus banter',
    department: '',
    color: 'bg-[#FFE600]',
    isDefault: true,
    status: 'approved',
    requestedBy: 'system',
    approvedBy: 'system'
  },
  {
    name: 'CSE Help',
    slug: 'cse-help',
    description: 'DBMS, OS, DSA (CSE only)',
    department: 'CSE',
    color: 'bg-[#00E5FF]',
    isDefault: true,
    status: 'approved',
    requestedBy: 'system',
    approvedBy: 'system'
  },
  {
    name: 'BBA Help',
    slug: 'bba-help',
    description: 'Cases & notes (BBA only)',
    department: 'BBA',
    color: 'bg-[#FF90E8]',
    isDefault: true,
    status: 'approved',
    requestedBy: 'system',
    approvedBy: 'system'
  }
];

const CHANNEL_COLORS = ['bg-[#A3E635]', 'bg-[#00E5FF]', 'bg-[#FF90E8]', 'bg-[#FFE600]'];

async function ensureDefaultChannels() {
  for (const ch of DEFAULT_CHANNELS) {
    await Channel.updateOne(
      { slug: ch.slug },
      { $setOnInsert: ch },
      { upsert: true }
    );
  }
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

const requireStaff = (req, res, next) => {
  if (!isStaff(req.currentUser)) {
    return res.status(403).json({ message: 'Admin access required.' });
  }
  return next();
};

const toSlug = (name = '') =>
  name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);

// GET /api/channels - List approved channels with access flag for the current user
router.get('/', verifyToken, async (req, res) => {
  try {
    await ensureDefaultChannels();
    const docs = await Channel.find({ status: 'approved' }).sort({ isDefault: -1, createdAt: 1 }).lean();
    const channels = docs.map((ch) => ({
      _id: ch._id,
      name: ch.name,
      slug: ch.slug,
      description: ch.description,
      department: ch.department || '',
      color: ch.color || 'bg-[#A3E635]',
      isDefault: Boolean(ch.isDefault),
      canAccess: canUserAccessDepartment(req.currentUser, ch.department)
    }));

    return res.status(200).json({ channels });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/channels/request - Any user can request a new channel (pending admin approval)
router.post('/request', verifyToken, async (req, res) => {
  try {
    if (isUserMuted(req.currentUser)) {
      return res.status(403).json({
        message: `You are muted until ${new Date(req.currentUser.mutedUntil).toLocaleString()}.`
      });
    }

    const name = typeof req.body.name === 'string' ? req.body.name.trim().slice(0, 40) : '';
    const description = typeof req.body.description === 'string' ? req.body.description.trim().slice(0, 120) : '';
    const department = ['CSE', 'BBA'].includes(req.body.department) ? req.body.department : '';

    if (name.length < 3) {
      return res.status(400).json({ message: 'Channel name must be at least 3 characters.' });
    }

    const nameCheck = checkPublicText(name);
    if (!nameCheck.allowed) return res.status(400).json({ message: nameCheck.reason });
    if (description) {
      const descCheck = checkPublicText(description);
      if (!descCheck.allowed) return res.status(400).json({ message: descCheck.reason });
    }

    const slug = toSlug(name);
    if (!slug) {
      return res.status(400).json({ message: 'Please use letters or numbers in the channel name.' });
    }

    const existing = await Channel.findOne({ slug });
    if (existing) {
      if (existing.status === 'approved') {
        return res.status(400).json({ message: 'A channel with that name already exists.' });
      }
      if (existing.status === 'pending') {
        return res.status(400).json({ message: 'This channel is already waiting for admin approval.' });
      }
      // Allow re-requesting a previously rejected channel
      existing.description = description;
      existing.department = department;
      existing.status = 'pending';
      existing.requestedBy = req.currentUser.username;
      await existing.save();
      return res.status(201).json({
        message: 'Channel request resubmitted for admin approval.',
        channel: existing
      });
    }

    const color = CHANNEL_COLORS[Math.floor(Math.random() * CHANNEL_COLORS.length)];
    const created = await Channel.create({
      name,
      slug,
      description: description || (department ? `${department} students channel` : 'Community channel'),
      department,
      color,
      isDefault: false,
      status: isStaff(req.currentUser) ? 'approved' : 'pending',
      requestedBy: req.currentUser.username,
      approvedBy: isStaff(req.currentUser) ? req.currentUser.username : ''
    });

    if (created.status === 'approved' && req.app.get('io')) {
      req.app.get('io').emit('channels_updated');
    }

    return res.status(201).json({
      message: created.status === 'approved'
        ? `Channel "${created.name}" created and live.`
        : `Channel "${created.name}" requested. Waiting for admin approval.`,
      channel: created
    });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// GET /api/channels/admin/all - Staff view of pending + approved + rejected channels
router.get('/admin/all', verifyToken, requireStaff, async (req, res) => {
  try {
    await ensureDefaultChannels();
    const channels = await Channel.find({}).sort({ status: -1, isDefault: -1, createdAt: -1 }).lean();
    return res.status(200).json({ channels });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/channels/admin/:id/decision - Staff approves or rejects a requested channel
router.post('/admin/:id/decision', verifyToken, requireStaff, async (req, res) => {
  try {
    const { decision } = req.body; // 'approve' | 'reject'
    if (decision !== 'approve' && decision !== 'reject') {
      return res.status(400).json({ message: 'Decision must be "approve" or "reject".' });
    }

    const channel = await Channel.findById(req.params.id);
    if (!channel) return res.status(404).json({ message: 'Channel not found.' });

    channel.status = decision === 'approve' ? 'approved' : 'rejected';
    channel.approvedBy = req.currentUser.username;
    await channel.save();

    if (req.app.get('io')) {
      req.app.get('io').emit('channels_updated');
    }

    return res.status(200).json({
      message: decision === 'approve'
        ? `Approved #${channel.name}. It is now live in Chat.`
        : `Rejected #${channel.name}.`,
      channel
    });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// DELETE /api/channels/admin/:id - Staff deletes a non-default channel
router.delete('/admin/:id', verifyToken, requireStaff, async (req, res) => {
  try {
    const channel = await Channel.findById(req.params.id);
    if (!channel) return res.status(404).json({ message: 'Channel not found.' });
    if (channel.isDefault) {
      return res.status(400).json({ message: 'Default channels cannot be deleted.' });
    }

    await channel.deleteOne();
    if (req.app.get('io')) {
      req.app.get('io').emit('channels_updated');
    }
    return res.status(200).json({ message: `Deleted #${channel.name}.` });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

module.exports = { router, ensureDefaultChannels };
