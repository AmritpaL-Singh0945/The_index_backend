const { checkPublicText } = require('./moderation');

const GEMINI_TIMEOUT_MS = 6500;
const RESERVED_USERNAMES = [
  'admin',
  'administrator',
  'owner',
  'mainadmin',
  'coadmin',
  'moderator',
  'mod',
  'staff',
  'support',
  'official',
  'theindex',
  'the_index',
  'system',
  'root',
  'superuser',
  'helpdesk'
];

const USERNAME_BANNED_SUBSTRINGS = [
  'fuck',
  'bitch',
  'asshole',
  'motherfuck',
  'bastard',
  'dickhead',
  'chutiya',
  'madarchod',
  'bhenchod',
  'bsdk',
  'gandu',
  'harami',
  'randi',
  'lodu'
];

// Normalize common leetspeak substitutions (e.g. "f*ck", "a$$", "chut1ya") for instant local catching
function normalizeForFilter(input = '') {
  return input
    .toLowerCase()
    .replace(/0/g, 'o')
    .replace(/1/g, 'i')
    .replace(/3/g, 'e')
    .replace(/4/g, 'a')
    .replace(/5/g, 's')
    .replace(/7/g, 't')
    .replace(/@/g, 'a')
    .replace(/\$/g, 's')
    .replace(/[._\-*]+/g, '');
}

function isAiModerationEnabled() {
  return Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim());
}

async function callGeminiModeration(prompt) {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;

  const model = (process.env.GEMINI_MODEL || 'gemini-flash-lite-latest').trim();
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 200,
          responseMimeType: 'application/json'
        }
      }),
      signal: controller.signal
    });

    if (!response.ok) {
      console.warn(`AI moderation HTTP ${response.status} — falling back to local rules.`);
      return null;
    }

    const data = await response.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    if (!rawText) return null;

    const parsed = JSON.parse(rawText);
    if (typeof parsed.allowed === 'boolean') {
      return {
        allowed: parsed.allowed,
        reason: parsed.allowed
          ? ''
          : (typeof parsed.reason === 'string' && parsed.reason.trim()
            ? parsed.reason.trim().slice(0, 160)
            : 'Blocked by AI safety moderation.')
      };
    }
    return null;
  } catch (err) {
    console.warn(`AI moderation unavailable (${err.message}) — falling back to local rules.`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function checkUsernameLocal(username = '', options = {}) {
  const clean = (username || '').trim();
  if (!clean) return { allowed: false, reason: 'Username cannot be empty.' };

  if (!options.allowDisplayName) {
    if (!/^[a-zA-Z0-9_.-]{3,24}$/.test(clean)) {
      return {
        allowed: false,
        reason: 'Username must be 3-24 characters using only letters, numbers, underscores, dots, or hyphens.'
      };
    }
  }

  const normalized = normalizeForFilter(clean);

  // Block reserved / impersonation names unless explicitly allowed (e.g. display name)
  if (!options.allowDisplayName) {
    const isReserved = RESERVED_USERNAMES.some(
      (r) => normalized === r || (r.length >= 5 && normalized.includes(r))
    );
    if (isReserved) {
      return {
        allowed: false,
        reason: 'This username is reserved or looks like official impersonation.'
      };
    }
  }

  // Catch disguised/suffixed profanity inside usernames (e.g. "chut1ya_99", "fuck123")
  const hasBannedSub = USERNAME_BANNED_SUBSTRINGS.some((word) => normalized.includes(word));
  if (hasBannedSub) {
    return { allowed: false, reason: 'Username contains inappropriate or disguised profanity.' };
  }

  const basic = checkPublicText(clean);
  if (!basic.allowed) {
    return { allowed: false, reason: 'Username contains inappropriate or spam language.' };
  }

  // Also test word-separated leetspeak string against local patterns
  const normCheck = checkPublicText(normalized);
  if (!normCheck.allowed) {
    return { allowed: false, reason: 'Username contains inappropriate or disguised profanity.' };
  }

  return { allowed: true };
}

async function checkUsernameWithAI(value = '', options = {}) {
  const local = checkUsernameLocal(value, options);
  if (!local.allowed) return { ...local, source: 'local' };

  if (!isAiModerationEnabled()) {
    return { allowed: true, source: 'local' };
  }

  const kind = options.allowDisplayName ? 'display name' : 'username';
  const prompt = [
    `You are a strict safety moderator for a college student study app called "The Index".`,
    `Evaluate this ${kind}: "${value.replace(/"/g, "'")}".`,
    `Reject it if it contains ANY of the following in English, Hindi, Hinglish, or Punjabi (including leetspeak, slang, or disguised spelling):`,
    `- profanity, slurs, vulgar, or sexually explicit words`,
    `- hate speech, harassment, or bullying`,
    `- fake impersonation of admins, staff, university officials, or famous scammers`,
    `- scam/spam promo (crypto, betting, paid assignments, links, phone numbers)`,
    `Normal Indian/international student names, nicknames, and coding handles (like "arjun_dev", "riya_04", "dbms_grinder", "hacker_01") MUST be allowed.`,
    `Respond ONLY with JSON: {"allowed": boolean, "reason": "short 1-sentence reason if rejected, else empty string"}`
  ].join('\n');

  const aiResult = await callGeminiModeration(prompt);
  if (aiResult) return { ...aiResult, source: 'ai' };
  return { allowed: true, source: 'local_fallback' };
}

async function checkPublicMessageWithAI(text = '', context = 'public chat channel') {
  const local = checkPublicText(text);
  if (!local.allowed) return { ...local, source: 'local' };

  if (!isAiModerationEnabled()) {
    return { allowed: true, source: 'local' };
  }

  // Tiny normal messages ("hi", "ok", "thanks", "yes") don't need an AI round-trip
  if (text.trim().length <= 4) {
    return { allowed: true, source: 'local' };
  }

  const prompt = [
    `You are a strict moderation system for PUBLIC spaces in a college student study platform ("The Index").`,
    `Context: ${context}.`,
    `Message to check: "${text.replace(/"/g, "'")}".`,
    `Reject it if it contains ANY of the following in English, Hindi, Hinglish, or Punjabi (including leetspeak or disguised spelling):`,
    `- profanity, slurs, sexual content, harassment, threats, or bullying`,
    `- scams, phishing, fake giveaways, betting, crypto promo, paid assignment/cheating ads`,
    `- clearly fabricated/malicious misinformation designed to mislead students (e.g. fake exam cancellation claims, fake official university notices)`,
    `- spam or gibberish flooding`,
    `Normal casual student talk, study questions, project pitches, friendly banter, and constructive criticism MUST be allowed.`,
    `Respond ONLY with JSON: {"allowed": boolean, "reason": "short 1-sentence reason if rejected, else empty string"}`
  ].join('\n');

  const aiResult = await callGeminiModeration(prompt);
  if (aiResult) return { ...aiResult, source: 'ai' };
  return { allowed: true, source: 'local_fallback' };
}

module.exports = {
  isAiModerationEnabled,
  checkUsernameLocal,
  checkUsernameWithAI,
  checkPublicMessageWithAI
};
