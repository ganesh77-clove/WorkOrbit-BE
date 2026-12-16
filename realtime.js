'use strict';
const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');

// ─────────────────────────────────────────────────────────────
// REAL-TIME NOTIFICATIONS (Socket.IO)
//
// One room per user, named after their user id. A socket only
// joins its own room — never anyone else's — so a push always
// goes to exactly the right person and nobody else.
//
// Auth reuses the exact same JWT issued by POST /api/auth/login
// and verified the same way as the REST `authenticate` middleware:
// same secret, same payload shape ({ id, role }). The token is
// sent once at connection time (socket.handshake.auth.token),
// not as a header, since the browser's Socket.IO client doesn't
// attach Authorization headers the way fetch/axios do.
//
// This module only handles delivery. It does not decide *what*
// counts as a notification — routes (e.g. comments.js) call
// notifyUser(...) after writing to the DB, same shape as what
// GET /api/notifications already returns: { key, type, message, link }.
// ─────────────────────────────────────────────────────────────

let io = null;

function initRealtime(httpServer, corsOrigins) {
  io = new Server(httpServer, {
    cors: {
      origin: corsOrigins,
      methods: ['GET', 'POST'],
    },
  });

  // Authenticate every socket connection before it's allowed to join a room.
  io.use((socket, next) => {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error('No token provided'));
    try {
      const payload = jwt.verify(token, process.env.JWT_SECRET);
      socket.userId = payload.id;
      next();
    } catch (err) {
      next(new Error('Invalid or expired token'));
    }
  });

  io.on('connection', (socket) => {
    // Private room — only this user's own connections are in it.
    // (A user can have multiple tabs/devices open; all join the same room.)
    socket.join(`user:${socket.userId}`);

    socket.on('disconnect', () => {
      // Socket.IO removes the socket from its rooms automatically.
    });
  });

  return io;
}

// Push one notification object straight to a single user's open
// connections, instantly. Matches the shape GET /api/notifications
// already returns so the frontend can handle both the same way.
function notifyUser(userId, notification) {
  if (!io) return; // realtime not initialized (e.g. during tests) — no-op
  io.to(`user:${userId}`).emit('notification:new', notification);
}

// Push to several users at once (e.g. everyone assigned to a task).
function notifyUsers(userIds, notification) {
  if (!io) return;
  for (const id of userIds) notifyUser(id, notification);
}

// ─────────────────────────────────────────────────────────────
// DATA CHANGE BROADCASTS
//
// Used for "everyone sees everything live" — new/edited/deleted
// tasks, projects, assignments, timesheets, etc. Rather than push
// the full updated row over the socket (which would mean every
// write route re-implements the field-mapping/permission logic
// that GET /api/<table> already has), this just tells every OTHER
// connected tab "table X changed" — that tab then calls its
// existing fetch for that table, the same one it already runs on
// login. Self-healing: a tab that missed an event because it was
// briefly disconnected just gets the correct state on the very
// next signal of any kind, since it's a real GET, not a diff.
//
// excludeUserId is the person who made the change — their own tab
// already has the new state locally (it made the API call and
// updated its own React state), so it doesn't need telling.
// ─────────────────────────────────────────────────────────────
function broadcastDataChange(table, excludeUserId) {
  if (!io) return;
  if (excludeUserId) {
    io.except(`user:${excludeUserId}`).emit('data:changed', { table });
  } else {
    io.emit('data:changed', { table });
  }
}

// Comments are scoped to one task, not a whole table — an open comment
// drawer only needs to know when *its own* task gets a new/removed
// comment, not every comment anywhere. Broadcast app-wide (cheap, tiny
// payload); the frontend filters by task_id and ignores anything that
// isn't the task it currently has open.
function broadcastTaskComments(taskId, excludeUserId) {
  if (!io) return;
  const payload = { taskId };
  if (excludeUserId) {
    io.except(`user:${excludeUserId}`).emit('comments:changed', payload);
  } else {
    io.emit('comments:changed', payload);
  }
}

// ─────────────────────────────────────────────────────────────
// CHAT BROADCASTS
//
// Chat reuses the same per-user rooms everything else here uses —
// "push to a list of user ids" is exactly notifyUsers' job, so these
// are thin wrappers that just name the event and shape the payload
// consistently for the frontend's chat socket listeners.
// ─────────────────────────────────────────────────────────────

// A new message was posted. Pushed to every OTHER member of the
// conversation — the sender's own tab already has it (it made the
// POST and appended locally), same exclusion logic as broadcastDataChange.
function broadcastChatMessage(memberUserIds, message) {
  if (!io) return;
  for (const id of memberUserIds) io.to(`user:${id}`).emit('chat:message', message);
}

// Someone was added to a new conversation (direct chat just started,
// or added to a group) — lets their conversation list pick it up
// without a manual refresh.
function broadcastConversationNew(memberUserIds, conversationId) {
  if (!io) return;
  for (const id of memberUserIds) io.to(`user:${id}`).emit('chat:conversation-new', { conversationId });
}

// `readerUserId` has read up to "now" in `conversationId`. Pushed to
// the other members so an open thread can update its "seen" state live.
function broadcastChatRead(memberUserIds, conversationId, readerUserId) {
  if (!io) return;
  for (const id of memberUserIds) io.to(`user:${id}`).emit('chat:read', { conversationId, readerUserId, at: new Date().toISOString() });
}

module.exports = {
  initRealtime, notifyUser, notifyUsers, broadcastDataChange, broadcastTaskComments,
  broadcastChatMessage, broadcastConversationNew, broadcastChatRead,
};