const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const users = {};
const rooms = {};

const sessionMiddleware = session({
  secret: 'likeathome_secret_2025',
  resave: false,
  saveUninitialized: false
});

app.use(sessionMiddleware);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

io.engine.use(sessionMiddleware);

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, 'public/uploads/'),
  filename: (req, file, cb) => cb(null, uuidv4() + path.extname(file.originalname))
});
const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'video/mp4') cb(null, true);
    else cb(new Error('Only MP4 files are allowed'));
  },
  limits: { fileSize: 2 * 1024 * 1024 * 1024 }
});

function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

function authGuard(req, res, next) {
  if (!req.session.username) return res.redirect('/');
  next();
}

app.get('/', (req, res) => {
  if (req.session.username) return res.redirect('/dashboard');
  res.sendFile(path.join(__dirname, 'views/index.html'));
});
app.get('/dashboard', authGuard, (req, res) => res.sendFile(path.join(__dirname, 'views/dashboard.html')));
app.get('/room/:id', authGuard, (req, res) => res.sendFile(path.join(__dirname, 'views/room.html')));

app.post('/api/register', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.json({ ok: false, msg: 'Champs manquants' });
  if (users[username]) return res.json({ ok: false, msg: "Nom d'utilisateur déjà pris" });
  users[username] = { passwordHash: await bcrypt.hash(password, 10) };
  req.session.username = username;
  res.json({ ok: true });
});

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  const user = users[username];
  if (!user) return res.json({ ok: false, msg: 'Utilisateur introuvable' });
  const match = await bcrypt.compare(password, user.passwordHash);
  if (!match) return res.json({ ok: false, msg: 'Mot de passe incorrect' });
  req.session.username = username;
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => { req.session.destroy(); res.json({ ok: true }); });
app.get('/api/me', (req, res) => {
  if (!req.session.username) return res.json({ ok: false });
  res.json({ ok: true, username: req.session.username });
});

app.post('/api/rooms/create', authGuard, (req, res) => {
  const { password } = req.body;
  const id = uuidv4();
  let code = generateCode();
  while (Object.values(rooms).find(r => r.code === code)) code = generateCode();
  rooms[id] = { id, code, password: password || null, host: req.session.username, members: [], video: null, chat: [], maxMembers: 8, playing: false, currentTime: 0, lastSyncAt: Date.now() };
  res.json({ ok: true, roomId: id, code });
});

app.post('/api/rooms/join', authGuard, (req, res) => {
  const { codeOrId, password } = req.body;
  const room = Object.values(rooms).find(r => r.code === codeOrId.toUpperCase() || r.id === codeOrId);
  if (!room) return res.json({ ok: false, msg: 'Salle introuvable' });
  if (room.members.length >= room.maxMembers && !room.members.includes(req.session.username))
    return res.json({ ok: false, msg: 'Salle pleine (8/8)' });
  if (room.password && room.password !== password)
    return res.json({ ok: false, msg: 'Mot de passe incorrect' });
  res.json({ ok: true, roomId: room.id });
});

app.get('/api/rooms/:id', authGuard, (req, res) => {
  const room = rooms[req.params.id];
  if (!room) return res.json({ ok: false, msg: 'Salle introuvable' });
  res.json({ ok: true, room: { id: room.id, code: room.code, host: room.host, members: room.members, video: room.video, chat: room.chat, maxMembers: room.maxMembers } });
});

app.post('/api/rooms/:id/upload', authGuard, upload.single('video'), (req, res) => {
  const room = rooms[req.params.id];
  if (!room) return res.json({ ok: false });
  if (room.host !== req.session.username) return res.json({ ok: false, msg: 'Hôte uniquement' });
  room.video = { type: 'upload', src: '/uploads/' + req.file.filename, name: req.file.originalname };
  room.playing = false; room.currentTime = 0;
  io.to(req.params.id).emit('video-changed', room.video);
  res.json({ ok: true, video: room.video });
});

app.post('/api/rooms/:id/url', authGuard, (req, res) => {
  const { url } = req.body;
  const room = rooms[req.params.id];
  if (!room) return res.json({ ok: false });
  if (room.host !== req.session.username) return res.json({ ok: false, msg: 'Hôte uniquement' });

  let finalUrl = url;
  let videoType = 'url';
  const ytMatch = url.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/)([a-zA-Z0-9_-]{11})/);
  if (ytMatch) {
    finalUrl = `https://www.youtube.com/embed/${ytMatch[1]}?autoplay=1&enablejsapi=1`;
    videoType = 'youtube';
  }

  room.video = { type: videoType, src: finalUrl, name: url };
  room.playing = false; room.currentTime = 0;
  io.to(req.params.id).emit('video-changed', room.video);
  res.json({ ok: true, video: room.video });
});

io.on('connection', (socket) => {
  const username = socket.request.session?.username;
  if (!username) { socket.disconnect(); return; }

  socket.on('join-room', (roomId) => {
    const room = rooms[roomId];
    if (!room) return;
    if (!room.members.includes(username)) {
      if (room.members.length >= room.maxMembers) { socket.emit('room-full'); return; }
      room.members.push(username);
    }
    socket.join(roomId);
    socket.roomId = roomId;
    socket.username = username;
    io.to(roomId).emit('members-update', room.members);
    socket.emit('chat-history', room.chat);
    if (room.video) socket.emit('video-changed', room.video);

    let syncTime = room.currentTime;
    if (room.playing) syncTime += (Date.now() - room.lastSyncAt) / 1000;
    socket.emit('sync-state', { playing: room.playing, currentTime: syncTime });
    io.to(roomId).emit('system-msg', `${username} a rejoint la salle`);
  });

  socket.on('chat-msg', (msg) => {
    const room = rooms[socket.roomId];
    if (!room) return;
    const message = { username, text: msg, time: new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) };
    room.chat.push(message);
    if (room.chat.length > 200) room.chat.shift();
    io.to(socket.roomId).emit('chat-msg', message);
  });

  socket.on('video-play', ({ currentTime }) => {
    const room = rooms[socket.roomId];
    if (!room || room.host !== username) return;
    room.playing = true; room.currentTime = currentTime; room.lastSyncAt = Date.now();
    socket.to(socket.roomId).emit('video-play', { currentTime });
  });

  socket.on('video-pause', ({ currentTime }) => {
    const room = rooms[socket.roomId];
    if (!room || room.host !== username) return;
    room.playing = false; room.currentTime = currentTime; room.lastSyncAt = Date.now();
    socket.to(socket.roomId).emit('video-pause', { currentTime });
  });

  socket.on('video-seek', ({ currentTime }) => {
    const room = rooms[socket.roomId];
    if (!room || room.host !== username) return;
    room.currentTime = currentTime; room.lastSyncAt = Date.now();
    socket.to(socket.roomId).emit('video-seek', { currentTime });
  });

  socket.on('host-heartbeat', ({ currentTime, playing }) => {
    const room = rooms[socket.roomId];
    if (!room || room.host !== username) return;
    room.currentTime = currentTime; room.playing = playing; room.lastSyncAt = Date.now();
    socket.to(socket.roomId).emit('guest-sync', { currentTime, playing });
  });

  socket.on('disconnect', () => {
    const room = rooms[socket.roomId];
    if (!room) return;
    room.members = room.members.filter(m => m !== username);
    io.to(socket.roomId).emit('members-update', room.members);
    io.to(socket.roomId).emit('system-msg', `${username} a quitté la salle`);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Like at Home running on http://localhost:${PORT}`));