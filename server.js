const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
require('dotenv').config();

const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);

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
  // Allow non-browser tools (curl, server-to-server health checks) with no Origin header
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

app.use(cors({
  origin: corsOriginCheck,
  credentials: true
}));
app.use(express.json());

// Track database health honestly so Render/clients see real status
let lastDbError = null;
const dbStateMap = {
  0: 'disconnected',
  1: 'connected',
  2: 'connecting',
  3: 'disconnecting'
};

mongoose.connection.on('connected', () => {
  lastDbError = null;
  console.log('🔥 Database connected successfully');
});

mongoose.connection.on('error', (err) => {
  lastDbError = err.message;
  console.error('❌ Database connection error:', err.message);
});

let reconnectTimer = null;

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

// Startup config warnings (do not crash existing deployments missing optional keys)
if (!process.env.MONGO_URI) {
  console.error('❌ MONGO_URI is not set in environment variables.');
}
if (!process.env.JWT_SECRET) {
  console.warn('⚠️ JWT_SECRET is not set. Set a strong JWT_SECRET in your environment for production.');
}
if (!process.env.GOOGLE_CLIENT_ID) {
  console.warn('⚠️ GOOGLE_CLIENT_ID is not set. Google Sign-In endpoint will return 503 until configured.');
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
    googleAuthConfigured: Boolean(process.env.GOOGLE_CLIENT_ID)
  });
});

// Fail fast with a clean 503 instead of hanging 10s on Mongoose buffering
const requireDb = (req, res, next) => {
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({
      message: 'Database is currently unavailable. Please check MongoDB Atlas connectivity and try again.'
    });
  }
  return next();
};

const userRoutes = require('./routes/userRoutes');
app.use('/api/users', requireDb, userRoutes);

const roomData = {};

io.on('connection', (socket) => {
  console.log(`🔌 Student connected: ${socket.id}`);

  // JOIN ROOM
  socket.on('join_room', ({ roomName, username }) => {
    if (!roomName || !username) return;
    socket.join(roomName);
    socket.roomName = roomName;
    socket.username = username;

    if (!roomData[roomName]) {
      roomData[roomName] = {
        timeLeft: 25 * 60,
        timerRunning: false,
        intervalId: null,
        users: [],
        messages: []
      };
    }

    if (!roomData[roomName].users.includes(username)) {
      roomData[roomName].users.push(username);
    }

    console.log(`🚪 ${username} joined ${roomName}`);

    io.to(roomName).emit('timer_update', roomData[roomName].timeLeft);
    io.to(roomName).emit('users_update', roomData[roomName].users);
    socket.emit('chat_history', roomData[roomName].messages);
  });

  // START TIMER
  socket.on('start_timer', (roomName) => {
    const room = roomData[roomName];
    if (room && !room.timerRunning) {
      room.timerRunning = true;
      room.intervalId = setInterval(() => {
        room.timeLeft -= 1;
        io.to(roomName).emit('timer_update', room.timeLeft);

        if (room.timeLeft <= 0) {
          clearInterval(room.intervalId);
          room.timerRunning = false;
          room.timeLeft = 25 * 60;
          io.to(roomName).emit('timer_update', room.timeLeft);
        }
      }, 1000);
    }
  });

  // CHAT SYSTEM LOGIC
  socket.on('send_message', (messageData) => {
    if (!messageData?.roomName) return;
    const room = roomData[messageData.roomName];
    if (room) {
      room.messages.push(messageData);
      if (room.messages.length > 50) {
        room.messages.shift();
      }
    }
    io.to(messageData.roomName).emit('receive_message', messageData);
  });

  const handleLeave = () => {
    const roomName = socket.roomName;
    const username = socket.username;

    if (roomName && roomData[roomName]) {
      roomData[roomName].users = roomData[roomName].users.filter((u) => u !== username);
      io.to(roomName).emit('users_update', roomData[roomName].users);

      if (roomData[roomName].users.length === 0) {
        clearInterval(roomData[roomName].intervalId);
        roomData[roomName].timerRunning = false;
      }
    }
  };

  socket.on('leave_room', () => {
    if (socket.roomName) {
      socket.leave(socket.roomName);
    }
    handleLeave();
    socket.roomName = null;
  });

  socket.on('disconnect', () => {
    console.log(`❌ Student disconnected: ${socket.id}`);
    handleLeave();
  });
});

// Express error handler (including clean CORS errors)
app.use((err, req, res, next) => {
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
      serverSelectionTimeoutMS: 5000
    });
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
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
server.listen(PORT, () => {
  console.log(`🚀 Server is running on port ${PORT}`);
  connectDB();
});
