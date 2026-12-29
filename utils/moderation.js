const OWNER_EMAIL = (process.env.OWNER_EMAIL || 'amritpalsinghs0945@gmail.com').trim().toLowerCase();

const BLOCKED_DOMAINS = [
  'bit.ly',
  'tinyurl.com',
  'shorturl.at',
  'rb.gy',
  'cutt.ly',
  'is.gd',
  't.me',
  'telegram.me',
  'chat.whatsapp.com',
  'wa.me',
  'iplogger.org',
  'grabify.link'
];

const TRUSTED_DOMAINS = {
  'github.com': 'GitHub',
  'drive.google.com': 'Google Drive',
  'docs.google.com': 'Google Docs',
  'notion.so': 'Notion',
  'notion.site': 'Notion',
  'youtube.com': 'YouTube',
  'youtu.be': 'YouTube',
  'vercel.app': 'Vercel',
  'netlify.app': 'Netlify',
  'render.com': 'Render',
  'figma.com': 'Figma',
  'geeksforgeeks.org': 'GFG',
  'leetcode.com': 'LeetCode',
  'stackoverflow.com': 'Stack Overflow',
  'medium.com': 'Medium',
  'arxiv.org': 'arXiv'
};

// Spam & scam patterns only for public spaces (profanity is allowed in casual chat; AI guards usernames)
const BLOCKED_PATTERNS = [
  /\b(free\s*crypto|double\s*your\s*money|guaranteed\s*profit|telegram\s*signal|whatsapp\s*group\s*join|click\s*here\s*to\s*win|dm\s*for\s*paid\s*work)\b/i,
  /(.)\1{9,}/ // 10+ repeated characters spam (e.g. aaaaaaaaaa)
];

// Simple in-memory sliding window rate limiter for public socket messages
const messageTimestamps = new Map(); // username -> number[]

function isOwnerEmail(email = '') {
  return email.trim().toLowerCase() === OWNER_EMAIL;
}

function getEffectiveRole(user) {
  if (!user) return 'user';
  if (isOwnerEmail(user.email)) return 'owner';
  if (user.role === 'owner' && !isOwnerEmail(user.email)) return 'user';
  return user.role || 'user';
}

function isStaff(user) {
  const role = getEffectiveRole(user);
  return role === 'owner' || role === 'coadmin';
}

function isUserMuted(user) {
  if (!user?.mutedUntil) return false;
  return new Date(user.mutedUntil).getTime() > Date.now();
}

function extractHostname(urlString = '') {
  try {
    const parsed = new URL(urlString.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

function isBlockedUrl(urlString = '') {
  if (!urlString) return false;
  const host = extractHostname(urlString);
  if (!host) return true;
  return BLOCKED_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
}

function getTrustedDomainLabel(urlString = '') {
  if (!urlString) return '';
  const host = extractHostname(urlString);
  if (!host) return '';
  const match = Object.keys(TRUSTED_DOMAINS).find(
    (domain) => host === domain || host.endsWith(`.${domain}`)
  );
  return match ? TRUSTED_DOMAINS[match] : '';
}

function checkPublicText(text = '') {
  const clean = text.trim();
  if (!clean) return { allowed: false, reason: 'Message cannot be empty.' };

  for (const pattern of BLOCKED_PATTERNS) {
    if (pattern.test(clean)) {
      return {
        allowed: false,
        reason: 'Blocked by public safety filter (abusive, scam, or spam content). Private DMs are unfiltered.'
      };
    }
  }

  // Block shady shortener / Telegram / WhatsApp invite links embedded in public text
  const lower = clean.toLowerCase();
  const hasBlockedDomain = BLOCKED_DOMAINS.some((d) => lower.includes(d));
  if (hasBlockedDomain) {
    return {
      allowed: false,
      reason: 'Shortened or external invite links are blocked in public spaces. Share direct links instead.'
    };
  }

  return { allowed: true };
}

function checkPublicRateLimit(username, maxCount = 5, windowMs = 10000) {
  const now = Date.now();
  const existing = (messageTimestamps.get(username) || []).filter((ts) => now - ts < windowMs);
  if (existing.length >= maxCount) {
    messageTimestamps.set(username, existing);
    return false;
  }
  existing.push(now);
  messageTimestamps.set(username, existing);
  return true;
}

function detectUserDepartments(degree = '') {
  const d = (degree || '').toLowerCase();
  const depts = new Set();
  if (/\b(cse|cs|computer\s*science|computer\s*eng|it|information\s*tech|software|ai\/ml|data\s*science)\b/i.test(d)) {
    depts.add('CSE');
  }
  if (/\b(bba|mba|business\s*admin|business\s*management|commerce|b\.com|bcom|management)\b/i.test(d)) {
    depts.add('BBA');
  }
  return Array.from(depts);
}

function canUserAccessDepartment(user, department = '') {
  if (!department) return true;
  if (isStaff(user)) return true; // Main Admin & Co-Admins can moderate all channels
  const depts = detectUserDepartments(user?.degree || '');
  return depts.includes(department.toUpperCase());
}

module.exports = {
  OWNER_EMAIL,
  isOwnerEmail,
  getEffectiveRole,
  isStaff,
  isUserMuted,
  isBlockedUrl,
  getTrustedDomainLabel,
  checkPublicText,
  checkPublicRateLimit,
  detectUserDepartments,
  canUserAccessDepartment
};
