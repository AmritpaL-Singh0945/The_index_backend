const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
require('dotenv').config();

const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: [
      "http://localhost:5173",
      "https://the-index-front.vercel.app"
    ],
    methods: ["GET", "POST", "PUT"],
    credentials: true
  }
});

app.use(cors());
app.use(express.json()); 

const userRoutes = require('./routes/userRoutes');
app.use('/api/users', userRoutes); 

app.get('/api/status', (req, res) => {
  res.json({ message: 'The Index backend is live and ready.' });
});

const roomData = {}; 

io.on('connection', (socket) => {
  console.log(`🔌 Student connected: ${socket.id}`);

  // JOIN ROOM
  socket.on('join_room', ({ roomName, username }) => {
    socket.join(roomName);
    socket.roomName = roomName;
    socket.username = username;

    // Initialize room with a messages array to store history
    if (!roomData[roomName]) {
      roomData[roomName] = { 
        timeLeft: 25 * 60, 
        timerRunning: false,
        intervalId: null,
        users: [],
        messages: [] // <-- NEW: Message buffer
      };
    }

    if (!roomData[roomName].users.includes(username)) {
      roomData[roomName].users.push(username);
    }

    console.log(`🚪 ${username} joined ${roomName}`);

    // Broadcast updates
    io.to(roomName).emit('timer_update', roomData[roomName].timeLeft);
    io.to(roomName).emit('users_update', roomData[roomName].users);
    
    // <-- NEW: Send the last 50 messages ONLY to the person who just joined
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

  // --- CHAT SYSTEM LOGIC ---
  socket.on('send_message', (messageData) => {
    const room = roomData[messageData.roomName];
    if (room) {
      // Store message in memory
      room.messages.push(messageData);
      
      // If we exceed 50 messages, remove the oldest one
      if (room.messages.length > 50) {
        room.messages.shift(); 
      }
    }
    // Broadcast to everyone
    io.to(messageData.roomName).emit('receive_message', messageData);
  });
  // -------------------------

  const handleLeave = () => {
    const roomName = socket.roomName;
    const username = socket.username;

    if (roomName && roomData[roomName]) {
      roomData[roomName].users = roomData[roomName].users.filter(u => u !== username);
      io.to(roomName).emit('users_update', roomData[roomName].users);

      // When the room empties, clear the interval AND reset the running state
      if (roomData[roomName].users.length === 0) {
        clearInterval(roomData[roomName].intervalId);
        roomData[roomName].timerRunning = false; // <-- ADD THIS LINE
      }
    }
  };

  socket.on('leave_room', () => {
    socket.leave(socket.roomName);
    handleLeave();
    socket.roomName = null;
  });

  socket.on('disconnect', () => {
    console.log(`❌ Student disconnected: ${socket.id}`);
    handleLeave();
  });
});

mongoose.connect(process.env.MONGO_URI)
  .then(() => console.log('🔥 Database connected successfully'))
  .catch((err) => console.log('Database connection failed:', err));

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => {
  console.log(`🚀 Server is running on port ${PORT}`);
});
