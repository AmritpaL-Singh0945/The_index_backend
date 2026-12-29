const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const multer = require('multer');
const User = require('../models/User');
const Resource = require('../models/Resource');
const PdfFile = require('../models/PdfFile');
const {
  checkPublicText,
  getTrustedDomainLabel,
  isBlockedUrl,
  isUserMuted
} = require('../utils/moderation');

const MAX_PDF_BYTES = 4 * 1024 * 1024; // 4 MB

const pdfUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PDF_BYTES },
  fileFilter: (req, file, cb) => {
    const isPdfMime = file.mimetype === 'application/pdf';
    const isPdfExt = (file.originalname || '').toLowerCase().endsWith('.pdf');
    if (isPdfMime && isPdfExt) {
      return cb(null, true);
    }
    return cb(new Error('Only valid PDF files (.pdf) are allowed.'));
  }
});

// Run multer only when multipart/form-data is sent so JSON requests keep working cleanly
const optionalPdfUpload = (req, res, next) => {
  if (!req.is('multipart/form-data')) return next();
  return pdfUpload.single('pdf')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ message: 'PDF file must be 4 MB or smaller.' });
    }
    return res.status(400).json({ message: err.message || 'Invalid PDF upload.' });
  });
};

const isPdfBuffer = (buffer) =>
  Buffer.isBuffer(buffer) && buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-';

const getJwtSecret = () => process.env.JWT_SECRET || 'fallback_super_secret_key';

const verifyToken = (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ message: 'Access Denied' });
  try {
    req.user = jwt.verify(token, getJwtSecret());
    return next();
  } catch {
    return res.status(401).json({ message: 'Session expired or invalid token. Please log in again.' });
  }
};

const isSafeUrl = (value) => {
  if (!value) return true;
  return /^https?:\/\/\S+$/i.test(value.trim());
};

const serializeResource = (doc, username) => {
  const obj = doc.toObject ? doc.toObject() : doc;
  const upvotes = Array.isArray(obj.upvotes) ? obj.upvotes : [];
  const bookmarks = Array.isArray(obj.bookmarks) ? obj.bookmarks : [];
  return {
    _id: obj._id,
    type: obj.type,
    title: obj.title,
    description: obj.description,
    link: obj.link || '',
    pdfFileId: obj.pdfFileId || null,
    pdfName: obj.pdfName || '',
    pdfSize: obj.pdfSize || 0,
    repoLink: obj.repoLink || '',
    subject: obj.subject || '',
    noteCategory: obj.noteCategory || '',
    tags: obj.tags || [],
    authorUsername: obj.authorUsername,
    authorDisplayName: obj.authorDisplayName || obj.authorUsername,
    authorAvatarUrl: obj.authorAvatarUrl || '',
    campusDomain: obj.campusDomain || '',
    campusName: obj.campusName || '',
    trustedDomain: obj.trustedDomain || '',
    reportCount: obj.reportCount || 0,
    upvoteCount: upvotes.length,
    hasUpvoted: upvotes.includes(username),
    hasBookmarked: bookmarks.includes(username),
    comments: (obj.comments || []).slice(-30),
    commentCount: (obj.comments || []).length,
    isOwner: obj.authorUsername === username,
    createdAt: obj.createdAt
  };
};

// GET /api/resources - List projects & notes with filters
router.get('/', verifyToken, async (req, res) => {
  try {
    const { type, q, subject, campus, savedOnly, sort } = req.query;
    const currentUser = await User.findById(req.user.id).select('username campusDomain').lean();
    if (!currentUser) return res.status(404).json({ message: 'User not found' });

    const filter = { status: 'active' };
    if (type === 'project' || type === 'note') {
      filter.type = type;
    }
    if (subject && subject.trim()) {
      filter.subject = { $regex: subject.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    }
    if (campus === 'mine' && currentUser.campusDomain) {
      filter.campusDomain = currentUser.campusDomain;
    }
    if (savedOnly === 'true') {
      filter.bookmarks = currentUser.username;
    }
    if (q && q.trim()) {
      const safe = q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.$or = [
        { title: { $regex: safe, $options: 'i' } },
        { description: { $regex: safe, $options: 'i' } },
        { subject: { $regex: safe, $options: 'i' } },
        { tags: { $regex: safe, $options: 'i' } },
        { authorUsername: { $regex: safe, $options: 'i' } }
      ];
    }

    const docs = await Resource.find(filter)
      .sort({ createdAt: -1 })
      .limit(100);

    const items = docs.map((doc) => serializeResource(doc, currentUser.username));

    if (sort === 'trending') {
      items.sort((a, b) => {
        if (b.upvoteCount !== a.upvoteCount) return b.upvoteCount - a.upvoteCount;
        return new Date(b.createdAt) - new Date(a.createdAt);
      });
    }

    return res.status(200).json({
      items,
      hasCampus: Boolean(currentUser.campusDomain)
    });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// GET /api/resources/files/:fileId - Serve uploaded PDF inline safely
router.get('/files/:fileId', async (req, res) => {
  try {
    const file = await PdfFile.findById(req.params.fileId);
    if (!file) return res.status(404).json({ message: 'PDF file not found.' });

    const safeName = (file.filename || 'notes.pdf').replace(/["\r\n]/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${safeName}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.send(file.data);
  } catch {
    return res.status(404).json({ message: 'PDF file not found.' });
  }
});

// POST /api/resources - Share a project or useful note (supports link and/or PDF upload, +5 Karma)
router.post('/', verifyToken, optionalPdfUpload, async (req, res) => {
  try {
    const { type, title, description, link, repoLink, subject, noteCategory } = req.body;
    let rawTags = req.body.tags;
    if (typeof rawTags === 'string') {
      try {
        const parsed = JSON.parse(rawTags);
        rawTags = Array.isArray(parsed) ? parsed : rawTags.split(',');
      } catch {
        rawTags = rawTags.split(',');
      }
    }
    const tags = Array.isArray(rawTags) ? rawTags : [];
    const uploadedFile = req.file || null;

    if (type !== 'project' && type !== 'note') {
      return res.status(400).json({ message: 'Type must be either "project" or "note".' });
    }

    const cleanTitle = typeof title === 'string' ? title.trim().slice(0, 100) : '';
    const cleanDesc = typeof description === 'string' ? description.trim().slice(0, 800) : '';
    const cleanLink = typeof link === 'string' ? link.trim().slice(0, 500) : '';
    const cleanRepo = typeof repoLink === 'string' ? repoLink.trim().slice(0, 500) : '';
    const cleanSubject = typeof subject === 'string' ? subject.trim().slice(0, 60) : '';

    if (cleanTitle.length < 3) {
      return res.status(400).json({ message: 'Title must be at least 3 characters.' });
    }
    if (cleanDesc.length < 10) {
      return res.status(400).json({ message: 'Add a short description (at least 10 characters).' });
    }
    if (!isSafeUrl(cleanLink) || !isSafeUrl(cleanRepo)) {
      return res.status(400).json({ message: 'Links must start with http:// or https://.' });
    }
    if (isBlockedUrl(cleanLink) || isBlockedUrl(cleanRepo)) {
      return res.status(400).json({
        message: 'Shortened or external invite-spam links are blocked. Please share direct links (GitHub, Drive, Notion, etc.).'
      });
    }
    if (type === 'note' && !cleanLink && !uploadedFile) {
      return res.status(400).json({ message: 'Notes must include a resource link or an uploaded PDF file.' });
    }
    if (uploadedFile) {
      if (type !== 'note') {
        return res.status(400).json({ message: 'PDF uploads are supported for Notes only.' });
      }
      if (!isPdfBuffer(uploadedFile.buffer)) {
        return res.status(400).json({ message: 'Uploaded file is not a valid PDF document.' });
      }
    }

    const titleCheck = checkPublicText(cleanTitle);
    if (!titleCheck.allowed) return res.status(400).json({ message: titleCheck.reason });
    const descCheck = checkPublicText(cleanDesc);
    if (!descCheck.allowed) return res.status(400).json({ message: descCheck.reason });

    const allowedCategories = ['Notes', 'PYQs', 'Cheat Sheet', 'Guide', 'Slides', 'Other'];
    const safeCategory = type === 'note' && allowedCategories.includes(noteCategory) ? noteCategory : (type === 'note' ? 'Notes' : '');

    const cleanTags = Array.isArray(tags)
      ? [...new Set(tags.map((t) => (typeof t === 'string' ? t.trim() : '')).filter(Boolean))].slice(0, 6)
      : [];

    const author = await User.findById(req.user.id);
    if (!author) return res.status(404).json({ message: 'User not found' });
    if (author.isBanned) return res.status(403).json({ message: 'This account is suspended.' });
    if (isUserMuted(author)) {
      return res.status(403).json({
        message: `You are muted from public posting until ${new Date(author.mutedUntil).toLocaleString()}.`
      });
    }

    const trustedDomain = getTrustedDomainLabel(cleanLink) || getTrustedDomainLabel(cleanRepo);

    let pdfFileId = null;
    let pdfName = '';
    let pdfSize = 0;
    if (uploadedFile) {
      const cleanName = (uploadedFile.originalname || 'notes.pdf').replace(/[^a-zA-Z0-9._ -]/g, '_').slice(0, 140);
      const savedPdf = await PdfFile.create({
        filename: cleanName,
        mimeType: 'application/pdf',
        size: uploadedFile.size,
        data: uploadedFile.buffer,
        uploadedBy: author._id
      });
      pdfFileId = savedPdf._id;
      pdfName = cleanName;
      pdfSize = uploadedFile.size;
    }

    const created = await Resource.create({
      type,
      title: cleanTitle,
      description: cleanDesc,
      link: cleanLink,
      pdfFileId,
      pdfName,
      pdfSize,
      repoLink: type === 'project' ? cleanRepo : '',
      subject: cleanSubject,
      noteCategory: safeCategory,
      tags: cleanTags,
      trustedDomain,
      authorId: author._id,
      authorUsername: author.username,
      authorDisplayName: author.displayName || author.username,
      authorAvatarUrl: author.avatarUrl || '',
      campusDomain: author.campusDomain || '',
      campusName: author.campusName || ''
    });

    author.karma = (author.karma || 0) + 5;
    await author.save();

    return res.status(201).json({
      item: serializeResource(created, author.username),
      newKarma: author.karma
    });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/resources/:id/upvote - Toggle upvote (+2/-2 Karma to author, no self-farming)
router.post('/:id/upvote', verifyToken, async (req, res) => {
  try {
    const resource = await Resource.findById(req.params.id);
    if (!resource) return res.status(404).json({ message: 'Item not found.' });

    const username = req.user.username;
    if (resource.authorUsername === username) {
      return res.status(400).json({ message: 'You cannot upvote your own post.' });
    }

    const already = resource.upvotes.includes(username);
    if (already) {
      resource.upvotes = resource.upvotes.filter((u) => u !== username);
      await User.findByIdAndUpdate(resource.authorId, { $inc: { karma: -2 } });
    } else {
      resource.upvotes.push(username);
      await User.findByIdAndUpdate(resource.authorId, { $inc: { karma: 2 } });
    }

    await resource.save();
    return res.status(200).json({
      upvoteCount: resource.upvotes.length,
      hasUpvoted: !already
    });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/resources/:id/bookmark - Toggle save/bookmark
router.post('/:id/bookmark', verifyToken, async (req, res) => {
  try {
    const resource = await Resource.findById(req.params.id);
    if (!resource) return res.status(404).json({ message: 'Item not found.' });

    const username = req.user.username;
    const already = resource.bookmarks.includes(username);
    if (already) {
      resource.bookmarks = resource.bookmarks.filter((u) => u !== username);
    } else {
      resource.bookmarks.push(username);
    }

    await resource.save();
    return res.status(200).json({ hasBookmarked: !already });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// POST /api/resources/:id/comment - Add a comment
router.post('/:id/comment', verifyToken, async (req, res) => {
  try {
    const text = typeof req.body.text === 'string' ? req.body.text.trim().slice(0, 400) : '';
    if (!text) return res.status(400).json({ message: 'Comment cannot be empty.' });

    const [resource, currentUser] = await Promise.all([
      Resource.findById(req.params.id),
      User.findById(req.user.id).select('username displayName').lean()
    ]);

    if (!resource) return res.status(404).json({ message: 'Item not found.' });
    if (!currentUser) return res.status(404).json({ message: 'User not found.' });

    const fullUser = await User.findById(req.user.id).select('isBanned mutedUntil').lean();
    if (fullUser?.isBanned) return res.status(403).json({ message: 'This account is suspended.' });
    if (isUserMuted(fullUser)) {
      return res.status(403).json({
        message: `You are muted from public comments until ${new Date(fullUser.mutedUntil).toLocaleString()}.`
      });
    }

    const commentCheck = checkPublicText(text);
    if (!commentCheck.allowed) return res.status(400).json({ message: commentCheck.reason });

    const comment = {
      username: currentUser.username,
      displayName: currentUser.displayName || currentUser.username,
      text,
      createdAt: new Date()
    };

    resource.comments.push(comment);
    await resource.save();

    return res.status(201).json({
      comments: resource.comments.slice(-30),
      commentCount: resource.comments.length
    });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// DELETE /api/resources/:id - Delete own post
router.delete('/:id', verifyToken, async (req, res) => {
  try {
    const resource = await Resource.findById(req.params.id);
    if (!resource) return res.status(404).json({ message: 'Item not found.' });

    if (resource.authorUsername !== req.user.username) {
      return res.status(403).json({ message: 'You can only delete your own posts.' });
    }

    if (resource.pdfFileId) {
      await PdfFile.findByIdAndDelete(resource.pdfFileId);
    }
    await resource.deleteOne();

    // Reverse the +5 publishing Karma so users can't farm Karma by upload/delete loops
    const author = await User.findById(resource.authorId);
    let newKarma = null;
    if (author) {
      author.karma = Math.max(0, (author.karma || 0) - 5);
      await author.save();
      newKarma = author.karma;
    }

    return res.status(200).json({
      message: 'Removed from Vault (-5 Karma).',
      newKarma
    });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

module.exports = router;
