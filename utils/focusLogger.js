const User = require('../models/User');
const FocusSession = require('../models/FocusSession');
const PulsePost = require('../models/PulsePost');
const { isUserMuted } = require('./moderation');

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

async function logCompletedSprint({ userId, topic = 'Deep Focus', durationMinutes = 25, shareToFeed = true, io = null }) {
  const user = await User.findById(userId);
  if (!user || user.isBanned) return null;

  const safeMinutes = Math.min(180, Math.max(1, Number(durationMinutes) || 25));
  const safeTopic = typeof topic === 'string' && topic.trim() ? topic.trim().slice(0, 60) : 'Deep Focus';

  const today = getTodayKey(0);
  const yesterday = getTodayKey(-1);
  const weekKey = getIsoWeekKey();

  // Reset weekly counter automatically when a new ISO week starts
  if (user.weeklyResetKey !== weekKey) {
    user.weeklyFocusMinutes = 0;
    user.weeklyResetKey = weekKey;
  }
  user.weeklyFocusMinutes = (user.weeklyFocusMinutes || 0) + safeMinutes;
  user.totalFocusMinutes = (user.totalFocusMinutes || 0) + safeMinutes;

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
  let xpEarned = Math.max(5, Math.round(safeMinutes));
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
    topic: safeTopic,
    durationMinutes: safeMinutes,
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
      subject: safeTopic,
      text: `Completed a ${safeMinutes}m sprint on ${safeTopic}.`,
      sessionMeta: {
        durationMinutes: safeMinutes,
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
          durationMinutes: safeMinutes,
          xpEarned,
          streakCount: user.streakCount,
          bonusLabel: `${user.streakCount}-Day Streak`
        }
      });
    }

    if (io) {
      io.emit('pulse_updated');
    }
  }

  return {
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
  };
}

module.exports = {
  getTodayKey,
  getIsoWeekKey,
  getIstHour,
  logCompletedSprint
};
