const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const jwt = require('jsonwebtoken');
require('dotenv').config();

const http = require('http');
const { Server } = require('socket.io');

const Message = require('./models/Message');
const User = require('./models/User');
const Channel = require('./models/Channel');
const {
  canUserAccessDepartment,
  checkPublicRateLimit,
  checkPublicText,
  isUserMuted
} = require('./utils/moderation');
const { isAiModerationEnabled } = require('./utils/aiModeration');
const { addLiveFocusMinutes, logCompletedSprint } = require('./utils/focusLogger');

const app = express();
const server = http.createServer(app);

const getJwtSecret = () => process.env.JWT_SECRET || 'fallback_super_secret_key';

const defaultAllowedOrigins = [
  'http://localhost:5173',
  'https://the-index-front.vercel.app'
];

const extraOrigins = (process.env.CLIENT_URL || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const allowedOrigins = [...new Set([...defaultAllowedOrigins, ...extraOrigins])];

const corsOriginCheck = (origin, callback) => {
  if (!origin || allowedOrigins.includes(origin)) {
    return callback(null, true);
  }
  return callback(new Error(`Origin not allowed by CORS: ${origin}`));
};

const io = new Server(server, {
  cors: {
    origin: allowedOrigins,
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    credentials: true
  }
});

app.set('io', io);

app.use(cors({
  origin: corsOriginCheck,
  credentials: true
}));
app.use(express.json({ limit: '1mb' }));

// Track database health honestly so Render/clients see real status
let lastDbError = null;
let reconnectTimer = null;
const dbStateMap = {
  0: 'disconnected',
  1: 'connected',
  2: 'connecting',
  3: 'disconnecting'
};

mongoose.connection.on('connected', () => {
  lastDbError = null;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  console.log('🔥 Database connected successfully');
  ensureDefaultChannels().catch((err) => console.error('Default channel seed error:', err.message));
});

mongoose.connection.on('error', (err) => {
  lastDbError = err.message;
  console.error('❌ Database connection error:', err.message);
});

mongoose.connection.on('disconnected', () => {
  console.warn('⚠️ Database disconnected');
  if (!reconnectTimer && process.env.MONGO_URI) {
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      console.log('🔄 Reconnecting to MongoDB...');
      connectDB();
    }, 5000);
  }
});

if (!process.env.MONGO_URI) {
  console.error('❌ MONGO_URI is not set in environment variables.');
}
if (!process.env.JWT_SECRET) {
  console.warn('⚠️ JWT_SECRET is not set. Set a strong JWT_SECRET in your environment for production.');
}
if (!process.env.GOOGLE_CLIENT_ID) {
  console.warn('⚠️ GOOGLE_CLIENT_ID is not set. Google Sign-In endpoint will return 503 until configured.');
}
if (!isAiModerationEnabled()) {
  console.warn('⚠️ GEMINI_API_KEY is not set. AI moderation is running local safety rules only.');
}

app.get('/api/status', (req, res) => {
  const readyState = mongoose.connection.readyState;
  const connected = readyState === 1;
  res.status(connected ? 200 : 503).json({
    status: connected ? 'ok' : 'degraded',
    message: connected
      ? 'The Index backend is live and ready.'
      : 'Backend is running, but database is not connected.',
    db: {
      connected,
      readyState,
      state: dbStateMap[readyState] || 'unknown',
      error: connected ? null : lastDbError
    },
    googleAuthConfigured: Boolean(process.env.GOOGLE_CLIENT_ID),
    aiModerationConfigured: isAiModerationEnabled()
  });
});

// Wait briefly for MongoDB during Render cold starts / Atlas reconnects instead of failing immediately
const waitForDb = (timeoutMs = 8000) => {
  if (mongoose.connection.readyState === 1) return Promise.resolve(true);

  if (mongoose.connection.readyState === 0 && process.env.MONGO_URI) {
    connectDB();
  }

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve(mongoose.connection.readyState === 1);
    }, timeoutMs);

    const onConnected = () => {
      cleanup();
      resolve(true);
    };

    const cleanup = () => {
      clearTimeout(timer);
      mongoose.connection.off('connected', onConnected);
    };

    mongoose.connection.once('connected', onConnected);
  });
};

const requireDb = async (req, res, next) => {
  if (mongoose.connection.readyState === 1) return next();
  const ready = await waitForDb(8000);
  if (ready) return next();
  return res.status(503).json({
    message: 'Server is waking up right now. Please wait a few seconds and try again.'
  });
};

const userRoutes = require('./routes/userRoutes');
const resourceRoutes = require('./routes/resourceRoutes');
const adminRoutes = require('./routes/adminRoutes');
const { router: channelRoutes, ensureDefaultChannels } = require('./routes/channelRoutes');
const pulseRoutes = require('./routes/pulseRoutes');
app.use('/api/users', requireDb, userRoutes);
app.use('/api/resources', requireDb, resourceRoutes);
app.use('/api/admin', requireDb, adminRoutes);
app.use('/api/channels', requireDb, channelRoutes);
app.use('/api/pulse', requireDb, pulseRoutes);

// --- Socket.io JWT Auth Middleware ---
io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token) {
    return next(new Error('Authentication required'));
  }
  try {
    const decoded = jwt.verify(token, getJwtSecret());
    if (!decoded?.username) {
      return next(new Error('Invalid token payload'));
    }
    socket.user = { id: decoded.id, username: decoded.username };
    return next();
  } catch {
    return next(new Error('Invalid or expired token'));
  }
});

// In-memory presence & active timer state (messages are persisted in MongoDB)
const DEFAULT_POMODORO_SECONDS = 25 * 60;
const MAX_CHANNEL_MESSAGES = 100;
const roomState = {}; // { [roomName]: { timeLeft, timerRunning, intervalId, members: Map<socketId, { username, topic }> } }

const trimChannelMessages = async (roomName) => {
  if (!roomName || isDmRoom(roomName) || mongoose.connection.readyState !== 1) return;
  try {
    const count = await Message.countDocuments({ roomName });
    if (count > MAX_CHANNEL_MESSAGES) {
      const oldest = await Message.find({ roomName })
        .sort({ createdAt: 1 })
        .limit(count - MAX_CHANNEL_MESSAGES)
        .select('_id')
        .lean();
      if (oldest.length > 0) {
        await Message.deleteMany({ _id: { $in: oldest.map((d) => d._id) } });
      }
    }
  } catch (err) {
    console.error('Failed to trim channel messages:', err.message);
  }
};

const ensureRoom = (roomName) => {
  if (!roomState[roomName]) {
    roomState[roomName] = {
      timeLeft: DEFAULT_POMODORO_SECONDS,
      timerRunning: false,
      endTime: null,
      intervalId: null,
      members: new Map(),
      focusProgress: new Map() // username -> { userId, topic, unloggedMs, lastTickAt, loggedMinutesThisRun }
    };
  }
  return roomState[roomName];
};

const flushRoomFocusMinutes = (room, now = Date.now()) => {
  if (!room || !room.focusProgress || mongoose.connection.readyState !== 1) return;

  room.focusProgress.forEach((tracker, uname) => {
    if (!tracker.lastTickAt) {
      tracker.lastTickAt = now;
      return;
    }

    const deltaMs = Math.max(0, now - tracker.lastTickAt);
    tracker.lastTickAt = now;
    tracker.unloggedMs += deltaMs;

    const wholeMinutes = Math.floor(tracker.unloggedMs / 60000);
    if (wholeMinutes >= 1) {
      tracker.unloggedMs -= wholeMinutes * 60000;
      tracker.loggedMinutesThisRun += wholeMinutes;

      addLiveFocusMinutes({ userId: tracker.userId, minutes: wholeMinutes, io })
        .then((stats) => {
          if (!stats) return;
          room.members.forEach((member, sid) => {
            if (member.username === uname) {
              io.to(sid).emit('focus_minute_logged', {
                addedMinutes: wholeMinutes,
                sessionMinutes: tracker.loggedMinutesThisRun,
                weeklyFocusMinutes: stats.weeklyFocusMinutes,
                totalFocusMinutes: stats.totalFocusMinutes,
                streakCount: stats.streakCount
              });
            }
          });
        })
        .catch((err) => console.error(`Live focus minute error for @${uname}:`, err.message));
    }
  });
};

const syncFocusTrackerForRoom = (roomName, username, userId, topic) => {
  const room = roomState[roomName];
  if (!room || roomName !== 'Global_Focus_Room') return;
  const existing = room.focusProgress.get(username);
  if (existing) {
    existing.topic = topic || existing.topic;
    if (room.timerRunning && !existing.lastTickAt) {
      existing.lastTickAt = Date.now();
    }
  } else {
    room.focusProgress.set(username, {
      userId,
      topic: topic || 'Deep Focus',
      unloggedMs: 0,
      lastTickAt: room.timerRunning ? Date.now() : null,
      loggedMinutesThisRun: 0
    });
  }
};

const isDmRoom = (roomName) => typeof roomName === 'string' && roomName.startsWith('dm:');
const isPublicChatRoom = (roomName) =>
  typeof roomName === 'string' && !isDmRoom(roomName) && roomName !== 'Global_Focus_Room';

const getChatroomActivity = () => {
  const uniqueUsers = new Set();
  const rooms = [];

  Object.entries(roomState).forEach(([name, room]) => {
    if (!isPublicChatRoom(name)) return;
    const roomUsers = new Set();
    room.members.forEach((member) => {
      if (member?.username) {
        roomUsers.add(member.username);
        uniqueUsers.add(member.username);
      }
    });
    if (roomUsers.size > 0) {
      rooms.push({ name, count: roomUsers.size });
    }
  });

  rooms.sort((a, b) => b.count - a.count);
  return { totalActive: uniqueUsers.size, rooms };
};

const emitChatActivity = () => {
  io.emit('chat_activity_update', getChatroomActivity());
};

app.get('/api/chat-activity', (req, res) => {
  return res.status(200).json(getChatroomActivity());
});

const canAccessRoom = (roomName, username) => {
  if (!roomName || typeof roomName !== 'string') return false;
  if (!isDmRoom(roomName)) return true;
  const parts = roomName.split(':');
  if (parts.length !== 3) return false;
  return parts[1] === username || parts[2] === username;
};

const emitRoomPresence = (roomName) => {
  const room = roomState[roomName];
  if (!room) return;

  // Deduplicate by username while preserving each user's latest topic
  const byUser = new Map();
  room.members.forEach((member) => {
    byUser.set(member.username, member);
  });

  const uniqueMembers = Array.from(byUser.values());
  io.to(roomName).emit('users_update', uniqueMembers.map((m) => m.username));
  io.to(roomName).emit('presence_update', uniqueMembers);

  if (isPublicChatRoom(roomName)) {
    emitChatActivity();
  }
};

const emitTimerState = (roomName) => {
  const room = roomState[roomName];
  if (!room) return;
  io.to(roomName).emit('timer_update', {
    timeLeft: room.timeLeft,
    timerRunning: room.timerRunning
  });
};

const leaveRoomBySocket = (socket, roomName) => {
  if (!roomName) return;
  socket.leave(roomName);

  const room = roomState[roomName];
  if (!room) return;

  room.members.delete(socket.id);
  // If user has no remaining tabs inside the Focus room, flush & stop their live focus tracker
  if (roomName === 'Global_Focus_Room' && socket.user?.username) {
    const stillHere = Array.from(room.members.values()).some((m) => m.username === socket.user.username);
    if (!stillHere) {
      flushRoomFocusMinutes(room, Date.now());
      room.focusProgress.delete(socket.user.username);
    }
  }
  emitRoomPresence(roomName);

  if (room.members.size === 0) {
    if (room.intervalId) {
      clearInterval(room.intervalId);
      room.intervalId = null;
    }
    room.timerRunning = false;
  }
};

io.on('connection', (socket) => {
  const username = socket.user.username;
  socket.joinedRooms = new Set();
  console.log(`🔌 Student connected: @${username} (${socket.id})`);

  // JOIN ROOM (supports public channels with department gating, Pomodoro rooms, and private DMs)
  socket.on('join_room', async ({ roomName, topic = '', leavePrevious = false } = {}) => {
    const cleanRoom = typeof roomName === 'string' ? roomName.trim() : '';
    if (!canAccessRoom(cleanRoom, username)) {
      socket.emit('room_error', { message: 'You do not have access to this room.' });
      return;
    }

    // Enforce department gating for public channels (CSE Help = CSE only, BBA Help = BBA only, etc.)
    if (!isDmRoom(cleanRoom) && cleanRoom !== 'Global_Focus_Room' && mongoose.connection.readyState === 1) {
      try {
        const [channelDoc, userDoc] = await Promise.all([
          Channel.findOne({ name: cleanRoom, status: 'approved' }).lean(),
          User.findById(socket.user.id).select('email role degree').lean()
        ]);
        if (channelDoc?.department && !canUserAccessDepartment(userDoc, channelDoc.department)) {
          socket.emit('room_error', {
            message: `Only ${channelDoc.department} students can access #${channelDoc.name}. Update your Degree in Profile to unlock.`
          });
          return;
        }
      } catch (err) {
        console.error('Channel access check error:', err.message);
      }
    }

    if (leavePrevious) {
      socket.joinedRooms.forEach((prevRoom) => {
        if (prevRoom !== cleanRoom) {
          leaveRoomBySocket(socket, prevRoom);
          socket.joinedRooms.delete(prevRoom);
        }
      });
    }

    const room = ensureRoom(cleanRoom);
    const cleanTopic = typeof topic === 'string' ? topic.trim().slice(0, 60) : '';
    socket.join(cleanRoom);
    socket.joinedRooms.add(cleanRoom);
    room.members.set(socket.id, { userId: socket.user.id, username, topic: cleanTopic });
    syncFocusTrackerForRoom(cleanRoom, username, socket.user.id, cleanTopic);

    emitTimerState(cleanRoom);
    emitRoomPresence(cleanRoom);

    // Load last 50 persisted messages from MongoDB (hide flagged/removed in public channels; keep DMs untouched)
    if (mongoose.connection.readyState === 1) {
      try {
        const query = isDmRoom(cleanRoom)
          ? { roomName: cleanRoom }
          : { roomName: cleanRoom, status: 'active' };
        const docs = await Message.find(query)
          .sort({ createdAt: -1 })
          .limit(50)
          .lean();
        const history = docs.reverse().map((doc) => ({
          id: doc._id,
          roomName: doc.roomName,
          sender: doc.sender,
          text: doc.text,
          createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
          time: doc.time || '',
          replyTo: doc.replyTo?.id ? doc.replyTo : null
        }));
        socket.emit('chat_history', { roomName: cleanRoom, messages: history });
      } catch (err) {
        console.error('Failed to load chat history:', err.message);
        socket.emit('chat_history', { roomName: cleanRoom, messages: [] });
      }
    } else {
      socket.emit('chat_history', { roomName: cleanRoom, messages: [] });
    }
  });

  // START TIMER (uses wall-clock endTime + live minute-by-minute leaderboard tracking)
  socket.on('start_timer', (roomName) => {
    const room = roomState[roomName];
    if (!room || room.timerRunning || !socket.joinedRooms.has(roomName)) return;

    const startNow = Date.now();
    room.timerRunning = true;
    room.endTime = startNow + room.timeLeft * 1000;

    // Start live focus trackers for every unique member currently inside the Focus room
    if (roomName === 'Global_Focus_Room') {
      room.members.forEach((member) => {
        if (!member?.userId) return;
        syncFocusTrackerForRoom(roomName, member.username, member.userId, member.topic);
        const tracker = room.focusProgress.get(member.username);
        if (tracker) tracker.lastTickAt = startNow;
      });
    }

    emitTimerState(roomName);

    room.intervalId = setInterval(() => {
      const now = Date.now();
      const remaining = Math.max(0, Math.round((room.endTime - now) / 1000));
      room.timeLeft = remaining;

      // Live minute-by-minute leaderboard credit while running
      if (roomName === 'Global_Focus_Room') {
        flushRoomFocusMinutes(room, now);
      }

      if (remaining <= 0) {
        clearInterval(room.intervalId);
        room.intervalId = null;
        room.endTime = null;
        room.timerRunning = false;
        room.timeLeft = DEFAULT_POMODORO_SECONDS;

        // Snapshot unique members currently in the room and award completion bonus + Pulse card
        const uniqueUsers = new Map();
        room.members.forEach((member, socketId) => {
          if (!member?.userId) return;
          if (!uniqueUsers.has(member.username)) {
            const tracker = room.focusProgress.get(member.username);
            uniqueUsers.set(member.username, {
              ...member,
              loggedMinutesThisRun: tracker?.loggedMinutesThisRun || 0,
              socketIds: [socketId]
            });
          } else {
            uniqueUsers.get(member.username).socketIds.push(socketId);
          }
        });

        // Reset trackers cleanly for the next round
        room.focusProgress.forEach((tracker) => {
          tracker.lastTickAt = null;
          tracker.unloggedMs = 0;
          tracker.loggedMinutesThisRun = 0;
        });

        io.to(roomName).emit('timer_complete', {
          roomName,
          durationMinutes: 25,
          serverLogged: true
        });

        if (mongoose.connection.readyState === 1) {
          uniqueUsers.forEach((entry) => {
            logCompletedSprint({
              userId: entry.userId,
              topic: entry.topic || 'Deep Focus',
              durationMinutes: 25,
              alreadyLoggedMinutes: entry.loggedMinutesThisRun,
              shareToFeed: true,
              io
            })
              .then((result) => {
                if (!result?.stats) return;
                entry.socketIds.forEach((sid) => {
                  io.to(sid).emit('sprint_logged', { stats: result.stats });
                });
              })
              .catch((err) => console.error(`Failed to auto-log sprint for @${entry.username}:`, err.message));
          });
        }
      }

      emitTimerState(roomName);
    }, 1000);
  });

  // PAUSE TIMER
  socket.on('pause_timer', (roomName) => {
    const room = roomState[roomName];
    if (!room || !room.timerRunning || !socket.joinedRooms.has(roomName)) return;

    const now = Date.now();
    if (roomName === 'Global_Focus_Room') {
      flushRoomFocusMinutes(room, now);
      room.focusProgress.forEach((tracker) => {
        tracker.lastTickAt = null;
      });
    }

    if (room.intervalId) {
      clearInterval(room.intervalId);
      room.intervalId = null;
    }
    if (room.endTime) {
      room.timeLeft = Math.max(0, Math.round((room.endTime - now) / 1000));
      room.endTime = null;
    }
    room.timerRunning = false;
    emitTimerState(roomName);
  });

  // RESET TIMER
  socket.on('reset_timer', (roomName) => {
    const room = roomState[roomName];
    if (!room || !socket.joinedRooms.has(roomName)) return;

    if (roomName === 'Global_Focus_Room') {
      flushRoomFocusMinutes(room, Date.now());
      room.focusProgress.forEach((tracker) => {
        tracker.lastTickAt = null;
        tracker.unloggedMs = 0;
        tracker.loggedMinutesThisRun = 0;
      });
    }

    if (room.intervalId) {
      clearInterval(room.intervalId);
      room.intervalId = null;
    }
    room.endTime = null;
    room.timerRunning = false;
    room.timeLeft = DEFAULT_POMODORO_SECONDS;
    emitTimerState(roomName);
  });

  // CHAT MESSAGE (public channels are moderated & rate-limited; private DMs are unrestricted)
  socket.on('send_message', async (messageData = {}) => {
    const cleanRoom = typeof messageData.roomName === 'string' ? messageData.roomName.trim() : '';
    const text = typeof messageData.text === 'string' ? messageData.text.trim() : '';

    if (!cleanRoom || !text || text.length > 1000) return;
    if (!canAccessRoom(cleanRoom, username) || !socket.joinedRooms.has(cleanRoom)) {
      socket.emit('room_error', { message: 'Join the room before sending messages.' });
      return;
    }

    const dm = isDmRoom(cleanRoom);
    if (!dm) {
      // Check mute/ban status against DB for public channels
      if (mongoose.connection.readyState === 1) {
        try {
          const senderDoc = await User.findById(socket.user.id).select('isBanned mutedUntil').lean();
          if (senderDoc?.isBanned) {
            socket.emit('room_error', { message: 'Your account has been suspended.' });
            return;
          }
          if (isUserMuted(senderDoc)) {
            socket.emit('room_error', {
              message: `You are muted in public channels until ${new Date(senderDoc.mutedUntil).toLocaleString()}. DMs remain open.`
            });
            return;
          }
        } catch (err) {
          console.error('Moderation lookup error:', err.message);
        }
      }

      if (!checkPublicRateLimit(username)) {
        socket.emit('room_error', { message: 'Slow down — too many messages in a row.' });
        return;
      }

      // Instant local check (<1ms) so obvious spam/abuse never appears
      const localCheck = checkPublicText(text);
      if (!localCheck.allowed) {
        socket.emit('room_error', { message: localCheck.reason });
        return;
      }
    }

    const now = new Date();
    const createdAt = now.toISOString();
    const time = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    const rawReply = messageData.replyTo;
    const replyTo = rawReply && rawReply.id && rawReply.sender && rawReply.text
      ? {
          id: String(rawReply.id).slice(0, 80),
          sender: String(rawReply.sender).slice(0, 40),
          text: String(rawReply.text).trim().slice(0, 140)
        }
      : null;

    const outgoing = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      roomName: cleanRoom,
      sender: username,
      text,
      createdAt,
      time,
      replyTo
    };

    if (mongoose.connection.readyState === 1) {
      try {
        const saved = await Message.create({
          roomName: cleanRoom,
          roomType: dm ? 'dm' : 'channel',
          sender: username,
          text,
          time,
          replyTo: replyTo || undefined
        });
        outgoing.id = saved._id;
        outgoing.createdAt = saved.createdAt ? saved.createdAt.toISOString() : createdAt;

        // Rolling 100-message cap for public channels (runs async for zero chat delay)
        if (!dm) {
          trimChannelMessages(cleanRoom);
        }
      } catch (err) {
        console.error('Failed to persist message:', err.message);
      }
    }

    // Clear sender typing indicator & broadcast message immediately
    socket.to(cleanRoom).emit('user_stop_typing', { roomName: cleanRoom, username });
    io.to(cleanRoom).emit('receive_message', outgoing);
  });

  // TYPING INDICATORS (WhatsApp-style live presence)
  socket.on('typing_start', ({ roomName } = {}) => {
    const cleanRoom = typeof roomName === 'string' ? roomName.trim() : '';
    if (!cleanRoom || !socket.joinedRooms.has(cleanRoom)) return;
    socket.to(cleanRoom).emit('user_typing', { roomName: cleanRoom, username });
  });

  socket.on('typing_stop', ({ roomName } = {}) => {
    const cleanRoom = typeof roomName === 'string' ? roomName.trim() : '';
    if (!cleanRoom || !socket.joinedRooms.has(cleanRoom)) return;
    socket.to(cleanRoom).emit('user_stop_typing', { roomName: cleanRoom, username });
  });

  // UNSEND MESSAGE (sender can unsend their own messages in both public channels and DMs)
  socket.on('delete_message', async ({ roomName, messageId } = {}) => {
    const cleanRoom = typeof roomName === 'string' ? roomName.trim() : '';
    if (!cleanRoom || !messageId || !socket.joinedRooms.has(cleanRoom)) return;

    if (mongoose.connection.readyState !== 1) return;
    if (!mongoose.Types.ObjectId.isValid(messageId)) return;

    try {
      const msg = await Message.findById(messageId);
      if (!msg) return;
      if (msg.roomName !== cleanRoom) return;
      if (msg.sender !== username) {
        socket.emit('room_error', { message: 'You can only unsend your own messages.' });
        return;
      }

      await msg.deleteOne();
      io.to(cleanRoom).emit('message_deleted', { roomName: cleanRoom, messageId: String(messageId) });
    } catch (err) {
      console.error('Failed to unsend message:', err.message);
    }
  });

  socket.on('leave_room', (roomName) => {
    if (roomName) {
      socket.to(roomName).emit('user_stop_typing', { roomName, username });
      leaveRoomBySocket(socket, roomName);
      socket.joinedRooms.delete(roomName);
      return;
    }
    socket.joinedRooms.forEach((joined) => {
      socket.to(joined).emit('user_stop_typing', { roomName: joined, username });
      leaveRoomBySocket(socket, joined);
    });
    socket.joinedRooms.clear();
  });

  socket.on('disconnect', () => {
    console.log(`❌ Student disconnected: @${username} (${socket.id})`);
    socket.joinedRooms.forEach((joined) => {
      socket.to(joined).emit('user_stop_typing', { roomName: joined, username });
      leaveRoomBySocket(socket, joined);
    });
    socket.joinedRooms.clear();
  });
});

app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ message: 'Upload payload is too large.' });
  }
  if (err && err.message && err.message.startsWith('Origin not allowed by CORS')) {
    return res.status(403).json({ message: err.message });
  }
  console.error('Unhandled error:', err);
  return res.status(500).json({ message: 'Internal server error' });
});

async function connectDB() {
  if (!process.env.MONGO_URI) {
    lastDbError = 'MONGO_URI is not defined';
    return;
  }

  if (mongoose.connection.readyState === 1 || mongoose.connection.readyState === 2) {
    return;
  }

  try {
    await mongoose.connect(process.env.MONGO_URI, {
      serverSelectionTimeoutMS: 8000
    });
  } catch (err) {
    lastDbError = err.message;
    console.error('Database connection failed:', err.message);
    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        console.log('🔄 Retrying MongoDB connection...');
        connectDB();
      }, 5000);
    }
  }
}

const PORT = process.env.PORT || 5000;
connectDB();
server.listen(PORT, () => {
  console.log(`🚀 Server is running on port ${PORT}`);
});
