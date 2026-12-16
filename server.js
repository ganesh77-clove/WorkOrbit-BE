'use strict';
require('dotenv').config();

const express    = require('express');
const http       = require('http');
const helmet     = require('helmet');
const cors       = require('cors');
const rateLimit  = require('express-rate-limit');
const path       = require('path');

const { initRealtime, broadcastDataChange } = require('./realtime');

const authRouter = require('./routes/auth');
const usersRouter = require('./routes/users');
const projectsRouter = require('./routes/projects');
const {
  tasksRouter, assignmentsRouter, timelogsRouter,
  timesheetsRouter, deptsRouter, reportsRouter
} = require('./routes/resources');
const commentsRouter       = require('./routes/comments');
const notificationsRouter  = require('./routes/notifications');
const chatRouter           = require('./routes/chat');

const app  = express();
app.set('trust proxy', 'loopback');
const PORT = process.env.PORT || 3000;

// ── Security headers ─────────────────────────────────────────
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc:  ["'self'", "'unsafe-inline'"],   // needed for inline JS in the single-file app
      styleSrc:   ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc:    ["'self'", 'https://fonts.gstatic.com'],
      imgSrc:     ["'self'", 'data:'],
      connectSrc: ["'self'", 'ws:', 'wss:'],    
            upgradeInsecureRequests: null, // 'self' covers same-origin fetch; ws:/wss: needed for the Socket.IO connection
    }
  }
}));

// ── CORS ─────────────────────────────────────────────────────
const allowedOrigins = (process.env.CORS_ORIGIN || '*').split(',').map(s => s.trim());
app.use(cors({
  origin: allowedOrigins.includes('*') ? '*' : allowedOrigins,
  methods: ['GET','POST','PATCH','DELETE','OPTIONS'],
  allowedHeaders: ['Content-Type','Authorization'],
}));

// ── Body parsing ─────────────────────────────────────────────
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false }));

// ── Rate limiting ────────────────────────────────────────────
app.use('/api/auth/login', rateLimit({
  windowMs: 15 * 60 * 1000,  // 15 minutes
  max: 20,
  message: { error: 'Too many login attempts. Try again in 15 minutes.' }
}));
app.use('/api/auth/lookup-name', rateLimit({
  windowMs: 15 * 60 * 1000,  // 15 minutes
  max: 30,
  message: { error: 'Too many requests. Try again in 15 minutes.' }
}));
app.use('/api/', rateLimit({
  windowMs: 60 * 1000,   // 1 minute
  max: 300,              // generous for intranet use
  skip: () => process.env.NODE_ENV !== 'production',
}));

// ── Live data sync (broadcast-on-write) ──────────────────────
// For every successful POST/PATCH/DELETE under /api/<resource>,
// tell every OTHER connected browser tab "this table changed" so
// they can refetch it — same idea as the existing notification
// push, just for the underlying data instead of the bell icon.
// This is one generic hook instead of editing every route file
// individually, so users/projects/tasks/assignments/timelogs/
// timesheets/departments all get live sync for free.
//
// Table keys match exactly what the frontend's DB.table(key) already
// uses (see App.jsx), so the socket payload needs no translation on
// either end.
const RESOURCE_TABLE_BY_PREFIX = {
  '/api/users':       'pp_users',
  '/api/projects':    'pp_projects',
  '/api/tasks':       'pp_tasks',
  '/api/assignments': 'pp_assignments',
  '/api/timelogs':    'pp_timelogs',
  '/api/timesheets':  'pp_timesheets',
  '/api/departments': 'pp_departments',
};
const MUTATING_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

app.use((req, res, next) => {
  res.on('finish', () => {
    if (!MUTATING_METHODS.has(req.method)) return;
    if (res.statusCode < 200 || res.statusCode >= 300) return; // only broadcast successful writes

    const prefix = Object.keys(RESOURCE_TABLE_BY_PREFIX).find((p) => req.path.startsWith(p));
    if (!prefix) return;

    const table = RESOURCE_TABLE_BY_PREFIX[prefix];
    // req.user is set by the `authenticate` middleware inside each route
    // file, which runs before the route handler — by the time `finish`
    // fires here, req.user is already populated for any authenticated write.
    broadcastDataChange(table, req.user?.id);
  });
  next();
});

// ── API Routes ───────────────────────────────────────────────
app.use('/api/auth',          authRouter);
app.use('/api/users',         usersRouter);
app.use('/api/projects',      projectsRouter);
app.use('/api/tasks',         tasksRouter);
app.use('/api/assignments',   assignmentsRouter);
app.use('/api/timelogs',      timelogsRouter);
app.use('/api/timesheets',    timesheetsRouter);
app.use('/api/departments',   deptsRouter);
app.use('/api/reports',       reportsRouter);
app.use('/api/comments',      commentsRouter);
app.use('/api/notifications', notificationsRouter);
app.use('/api/chat',          chatRouter);

// ── Health check ─────────────────────────────────────────────
app.get('/api/health', (req, res) => res.json({
  status: 'ok', version: '2.0.0', time: new Date().toISOString()
}));

// ── Serve frontend ───────────────────────────────────────────
// The compiled frontend HTML is placed in /public/index.html
app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── Global error handler ─────────────────────────────────────
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

// ── Real-time (Socket.IO) ────────────────────────────────────
// Attaches to the same underlying HTTP server as Express, sharing
// one port. Routes that need to push live notifications (e.g.
// comments.js after a new comment is posted) import notifyUser/
// notifyUsers from ./realtime directly.
const server = http.createServer(app);
initRealtime(server, allowedOrigins.includes('*') ? '*' : allowedOrigins);

// ── Start ────────────────────────────────────────────────────
server.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 ProjectPulse server running on port ${PORT}`);
  console.log(`   Environment : ${process.env.NODE_ENV || 'development'}`);
  console.log(`   Frontend    : http://localhost:${PORT}`);
  console.log(`   API base    : http://localhost:${PORT}/api`);
  console.log(`   Realtime    : ws://localhost:${PORT} (Socket.IO)`);
});

module.exports = app;