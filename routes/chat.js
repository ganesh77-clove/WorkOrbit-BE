'use strict';
const express = require('express');
const { v4: uuidv4 } = require('uuid');
const pool    = require('../db/pool');
const { authenticate } = require('../middleware/auth');
const { notifyUsers, broadcastChatMessage, broadcastConversationNew, broadcastChatRead } = require('../realtime');

// ─────────────────────────────────────────────────────────────
// CHAT — 1:1 and group messaging
//
// A direct chat is a 2-member conversation with type='direct';
// nothing else treats it specially. Group chats are the same
// table with type='group' and a name. Every handler below first
// confirms the requester is a member of the conversation before
// touching it — same idea as comments.js checking task existence,
// just scoped to conversation membership instead.
//
// Group creation (POST / with type:'group') is restricted to
// Admin/Manager/ProjectLeader. Starting a direct chat (type:'direct')
// is open to everyone — any authenticated user can DM any other.
// ─────────────────────────────────────────────────────────────
const chatRouter = express.Router();
chatRouter.use(authenticate);

const canCreateGroup = (role) => role === 'Admin' || role === 'Manager' || role === 'ProjectLeader';

// Confirms the current user belongs to a conversation; returns the
// membership row (so callers can check role:'admin' for group-admin
// actions) or null if they're not a member / it doesn't exist.
async function getMembership(conversationId, userId) {
  const [rows] = await pool.query(
    'SELECT * FROM conversation_members WHERE conversation_id = ? AND user_id = ?',
    [conversationId, userId]
  );
  return rows[0] || null;
}

// ── GET /api/chat/conversations ──
// List every conversation the current user belongs to, newest activity
// first, with the other member's info (direct) or member count (group),
// a preview of the last message, and an unread count.
chatRouter.get('/conversations', async (req, res) => {
  try {
    const [convos] = await pool.query(
      `SELECT c.id, c.type, c.name, c.created_by, c.created_at, c.last_message_at,
              cm.last_read_at
       FROM conversations c
       JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.user_id = ?
       ORDER BY c.last_message_at IS NULL, c.last_message_at DESC, c.created_at DESC`,
      [req.user.id]
    );
    if (!convos.length) return res.json([]);

    const ids = convos.map((c) => c.id);

    // Other members of every conversation in one query (avoids N+1).
    const [members] = await pool.query(
      `SELECT cm.conversation_id, u.id AS user_id, u.name, u.role, u.department, u.emp_id
       FROM conversation_members cm
       JOIN users u ON u.id = cm.user_id
       WHERE cm.conversation_id IN (?)`,
      [ids]
    );

    // Last message per conversation, one query via a correlated MAX + join.
    const [lastMsgs] = await pool.query(
      `SELECT m.conversation_id, m.body, m.sender_id, m.created_at, m.deleted_at
       FROM messages m
       JOIN (
         SELECT conversation_id, MAX(created_at) AS max_at
         FROM messages WHERE conversation_id IN (?) GROUP BY conversation_id
       ) latest ON latest.conversation_id = m.conversation_id AND latest.max_at = m.created_at`,
      [ids]
    );

    // Unread count per conversation: messages from someone else, created
    // after this user's last_read_at (or all of them if never read), and
    // not hidden by this user's own "clear chat" cutoff.
    const [unread] = await pool.query(
      `SELECT m.conversation_id, COUNT(*) AS cnt
       FROM messages m
       JOIN conversation_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = ?
       WHERE m.conversation_id IN (?) AND m.sender_id <> ?
         AND (cm.last_read_at IS NULL OR m.created_at > cm.last_read_at)
         AND (cm.cleared_at IS NULL OR m.created_at > cm.cleared_at)
       GROUP BY m.conversation_id`,
      [req.user.id, ids, req.user.id]
    );

    const membersByConvo = {};
    members.forEach((m) => {
      if (!membersByConvo[m.conversation_id]) membersByConvo[m.conversation_id] = [];
      membersByConvo[m.conversation_id].push(m);
    });
    const lastMsgByConvo = {};
    lastMsgs.forEach((m) => { lastMsgByConvo[m.conversation_id] = m; });
    const unreadByConvo = {};
    unread.forEach((u) => { unreadByConvo[u.conversation_id] = u.cnt; });

    const result = convos.map((c) => {
      const allMembers = membersByConvo[c.id] || [];
      const otherMembers = allMembers.filter((m) => m.user_id !== req.user.id);
      const last = lastMsgByConvo[c.id] || null;
      return {
        id: c.id,
        type: c.type,
        name: c.type === 'group' ? c.name : (otherMembers[0]?.name || 'Unknown User'),
        memberCount: allMembers.length,
        otherMembers: c.type === 'direct' ? otherMembers[0] || null : otherMembers,
        lastMessage: last ? {
          body: last.deleted_at ? null : last.body,
          deleted: !!last.deleted_at,
          senderId: last.sender_id,
          createdAt: last.created_at,
        } : null,
        lastMessageAt: c.last_message_at,
        unreadCount: unreadByConvo[c.id] || 0,
      };
    });

    res.json(result);
  } catch (err) {
    console.error('GET /chat/conversations error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/chat/conversations ──
// Body for direct chat: { type: 'direct', userId }
// Body for group chat:  { type: 'group', name, memberIds: [] }
// Starting a direct chat with someone you already have one with
// returns the existing conversation instead of creating a duplicate.
chatRouter.post('/conversations', async (req, res) => {
  const { type, userId, name, memberIds } = req.body;

  if (type === 'direct') {
    if (!userId) return res.status(400).json({ error: 'userId is required' });
    if (userId === req.user.id) return res.status(400).json({ error: "Can't start a chat with yourself" });

    try {
      const [target] = await pool.query('SELECT id, name FROM users WHERE id = ? AND is_active = 1', [userId]);
      if (!target.length) return res.status(404).json({ error: 'User not found' });

      // Look for an existing direct conversation between exactly these two users.
      const [existing] = await pool.query(
        `SELECT c.id FROM conversations c
         JOIN conversation_members m1 ON m1.conversation_id = c.id AND m1.user_id = ?
         JOIN conversation_members m2 ON m2.conversation_id = c.id AND m2.user_id = ?
         WHERE c.type = 'direct'
         LIMIT 1`,
        [req.user.id, userId]
      );
      if (existing.length) {
        return res.json({ id: existing[0].id, existed: true });
      }

      const id = uuidv4();
      await pool.query(
        'INSERT INTO conversations (id, type, created_by) VALUES (?,?,?)',
        [id, 'direct', req.user.id]
      );
      await pool.query(
        'INSERT INTO conversation_members (conversation_id, user_id, role) VALUES (?,?,?),(?,?,?)',
        [id, req.user.id, 'member', id, userId, 'member']
      );

      broadcastConversationNew([userId], id);
      res.status(201).json({ id, existed: false });
    } catch (err) {
      console.error('POST /chat/conversations (direct) error:', err);
      res.status(500).json({ error: err.message });
    }
    return;
  }

  if (type === 'group') {
    if (!canCreateGroup(req.user.role)) {
      return res.status(403).json({ error: 'Only Admins, Managers, and Project Leaders can create group chats' });
    }
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'Group name is required' });
    const ids = Array.isArray(memberIds) ? [...new Set(memberIds.filter((m) => m && m !== req.user.id))] : [];
    if (!ids.length) return res.status(400).json({ error: 'Select at least one other member' });

    try {
      const [validUsers] = await pool.query(
        'SELECT id FROM users WHERE id IN (?) AND is_active = 1',
        [ids]
      );
      if (validUsers.length !== ids.length) {
        return res.status(400).json({ error: 'One or more selected users are invalid' });
      }

      const id = uuidv4();
      await pool.query(
        'INSERT INTO conversations (id, type, name, created_by) VALUES (?,?,?,?)',
        [id, 'group', String(name).trim(), req.user.id]
      );

      const memberRows = [[id, req.user.id, 'admin'], ...ids.map((uid) => [id, uid, 'member'])];
      await pool.query('INSERT INTO conversation_members (conversation_id, user_id, role) VALUES ?', [memberRows]);

      broadcastConversationNew(ids, id);
      res.status(201).json({ id, existed: false });
    } catch (err) {
      console.error('POST /chat/conversations (group) error:', err);
      res.status(500).json({ error: err.message });
    }
    return;
  }

  res.status(400).json({ error: "type must be 'direct' or 'group'" });
});

// ── PATCH /api/chat/conversations/:id ──
// Group-admin only: rename the group, or add/remove members.
// Body: { name?, addMemberIds?: [], removeMemberIds?: [] }
chatRouter.patch('/conversations/:id', async (req, res) => {
  const { id } = req.params;
  const { name, addMemberIds, removeMemberIds } = req.body;

  try {
    const [convoRows] = await pool.query('SELECT * FROM conversations WHERE id = ?', [id]);
    if (!convoRows.length) return res.status(404).json({ error: 'Conversation not found' });
    const convo = convoRows[0];
    if (convo.type !== 'group') return res.status(400).json({ error: 'Only group chats can be edited' });

    const membership = await getMembership(id, req.user.id);
    if (!membership) return res.status(403).json({ error: 'Not a member of this conversation' });
    if (membership.role !== 'admin') return res.status(403).json({ error: 'Only group admins can edit this group' });

    if (name && String(name).trim()) {
      await pool.query('UPDATE conversations SET name = ? WHERE id = ?', [String(name).trim(), id]);
    }

    if (Array.isArray(addMemberIds) && addMemberIds.length) {
      const newIds = [...new Set(addMemberIds.filter(Boolean))];
      const [validUsers] = await pool.query('SELECT id FROM users WHERE id IN (?) AND is_active = 1', [newIds]);
      if (validUsers.length !== newIds.length) return res.status(400).json({ error: 'One or more users to add are invalid' });

      const rows = newIds.map((uid) => [id, uid, 'member']);
      await pool.query(
        'INSERT INTO conversation_members (conversation_id, user_id, role) VALUES ? ON DUPLICATE KEY UPDATE role = role',
        [rows]
      );
      broadcastConversationNew(newIds, id);
    }

    if (Array.isArray(removeMemberIds) && removeMemberIds.length) {
      await pool.query(
        'DELETE FROM conversation_members WHERE conversation_id = ? AND user_id IN (?)',
        [id, removeMemberIds]
      );
    }

    res.json({ message: 'Group updated' });
  } catch (err) {
    console.error('PATCH /chat/conversations/:id error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── DELETE /api/chat/conversations/:id/members/me ──
// Leave a group. (Leaving a direct chat isn't a thing — delete isn't
// offered for those in the UI; this route only makes sense for groups
// but isn't restricted server-side beyond "you must be a member".)
chatRouter.delete('/conversations/:id/members/me', async (req, res) => {
  try {
    const membership = await getMembership(req.params.id, req.user.id);
    if (!membership) return res.status(404).json({ error: 'Not a member of this conversation' });
    await pool.query(
      'DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?',
      [req.params.id, req.user.id]
    );
    res.json({ message: 'Left conversation' });
  } catch (err) {
    console.error('DELETE /chat/conversations/:id/members/me error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/chat/conversations/:id/messages?before=<messageId>&limit=50 ──
// Cursor-paginated history, newest page first. `before` is a message id;
// when given, returns the 50 messages immediately preceding it so the
// frontend can "load older messages" on scroll-up without re-fetching
// everything. Returned oldest-first (ready to render top-to-bottom).
chatRouter.get('/conversations/:id/messages', async (req, res) => {
  const { id } = req.params;
  const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);

  try {
    const membership = await getMembership(id, req.user.id);
    if (!membership) return res.status(403).json({ error: 'Not a member of this conversation' });

    // "Clear chat" cutoff — messages at/before this are hidden from this
    // user's own view only; other members are unaffected (see getMembership /
    // DELETE /conversations/:id/messages below).
    const clearedAt = membership.cleared_at || null;

    let rows;
    if (req.query.before) {
      const [cursorRows] = await pool.query('SELECT created_at FROM messages WHERE id = ?', [req.query.before]);
      if (!cursorRows.length) return res.status(400).json({ error: 'Invalid before cursor' });
      [rows] = await pool.query(
        `SELECT m.id, m.sender_id, m.body, m.created_at, m.edited_at, m.deleted_at,
                u.name AS sender_name
         FROM messages m
         JOIN users u ON u.id = m.sender_id
         WHERE m.conversation_id = ? AND m.created_at < ?
           AND (? IS NULL OR m.created_at > ?)
         ORDER BY m.created_at DESC
         LIMIT ?`,
        [id, cursorRows[0].created_at, clearedAt, clearedAt, limit]
      );
    } else {
      [rows] = await pool.query(
        `SELECT m.id, m.sender_id, m.body, m.created_at, m.edited_at, m.deleted_at,
                u.name AS sender_name
         FROM messages m
         JOIN users u ON u.id = m.sender_id
         WHERE m.conversation_id = ?
           AND (? IS NULL OR m.created_at > ?)
         ORDER BY m.created_at DESC
         LIMIT ?`,
        [id, clearedAt, clearedAt, limit]
      );
    }

    // Read-up-to point for double-tick rendering: the earliest last_read_at
    // among every OTHER member of this conversation. Any of my own messages
    // sent at or before this timestamp have been seen by every other
    // participant — same threshold WhatsApp/Telegram-style double ticks use.
    // A single number here lets the frontend derive each message's tick
    // state (sent vs read) without the backend flagging every row.
    const [otherReadRows] = await pool.query(
      `SELECT MIN(last_read_at) AS read_up_to,
              SUM(CASE WHEN last_read_at IS NULL THEN 1 ELSE 0 END) AS unread_members
       FROM conversation_members
       WHERE conversation_id = ? AND user_id <> ?`,
      [id, req.user.id]
    );
    const otherInfo = otherReadRows[0] || {};
    // If ANY other member has never read at all, nothing is "read by everyone" yet.
    const readUpTo = Number(otherInfo.unread_members) === 0 ? otherInfo.read_up_to : null;

    const messages = rows.reverse().map((m) => ({
      id: m.id,
      senderId: m.sender_id,
      senderName: m.sender_name,
      body: m.deleted_at ? null : m.body,
      deleted: !!m.deleted_at,
      createdAt: m.created_at,
      editedAt: m.edited_at,
    }));

    res.json({ messages, hasMore: rows.length === limit, readUpTo });
  } catch (err) {
    console.error('GET /chat/conversations/:id/messages error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/chat/conversations/:id/messages ──
// Body: { body }
chatRouter.post('/conversations/:id/messages', async (req, res) => {
  const { id } = req.params;
  const { body } = req.body;
  if (!body || !String(body).trim()) return res.status(400).json({ error: 'body is required' });
  if (String(body).trim().length > 5000) return res.status(400).json({ error: 'Message exceeds 5000 character limit' });

  try {
    const membership = await getMembership(id, req.user.id);
    if (!membership) return res.status(403).json({ error: 'Not a member of this conversation' });

    const msgId = uuidv4();
    const trimmed = String(body).trim();
    await pool.query(
      'INSERT INTO messages (id, conversation_id, sender_id, body) VALUES (?,?,?,?)',
      [msgId, id, req.user.id, trimmed]
    );
    await pool.query('UPDATE conversations SET last_message_at = NOW() WHERE id = ?', [id]);
    // Sending counts as having read up to the message you just sent.
    await pool.query(
      'UPDATE conversation_members SET last_read_at = NOW() WHERE conversation_id = ? AND user_id = ?',
      [id, req.user.id]
    );

    const [rows] = await pool.query(
      `SELECT m.id, m.sender_id, m.body, m.created_at, u.name AS sender_name
       FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?`,
      [msgId]
    );
    const saved = rows[0];
    const newMessage = {
      id: saved.id,
      conversationId: id,
      senderId: saved.sender_id,
      senderName: saved.sender_name,
      body: saved.body,
      deleted: false,
      createdAt: saved.created_at,
    };

    // Push to every other member's open tabs. Best-effort, mirrors
    // comments.js's pattern of never letting realtime failures affect
    // the already-successful write.
    (async () => {
      try {
        const [others] = await pool.query(
          'SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id <> ?',
          [id, req.user.id]
        );
        if (!others.length) return;
        broadcastChatMessage(others.map((o) => o.user_id), newMessage);

        const [convoRow] = await pool.query('SELECT type, name FROM conversations WHERE id = ?', [id]);
        const label = convoRow[0]?.type === 'group' ? (convoRow[0].name || 'a group chat') : saved.sender_name;
        notifyUsers(others.map((o) => o.user_id), {
          key: `chat-${id}-${msgId}`,
          type: 'info',
          message: convoRow[0]?.type === 'group'
            ? `${saved.sender_name} in ${label}: ${trimmed.slice(0, 80)}`
            : `New message from ${label}`,
          link: 'chat',
        });
      } catch (err) {
        console.error('Realtime chat notify error:', err);
      }
    })();

    res.status(201).json(newMessage);
  } catch (err) {
    console.error('POST /chat/conversations/:id/messages error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── DELETE /api/chat/conversations/:id/messages ──
// "Clear chat" for the current user only — sets their own membership
// cutoff (cleared_at) to now, which the GET .../messages query above
// uses to hide everything at/before it. The other member(s) keep their
// full history; nothing is deleted from the messages table. Sending or
// receiving a new message afterwards makes the thread visible again
// starting from that point, same as WhatsApp/Telegram "clear chat".
chatRouter.delete('/conversations/:id/messages', async (req, res) => {
  try {
    const membership = await getMembership(req.params.id, req.user.id);
    if (!membership) return res.status(403).json({ error: 'Not a member of this conversation' });

    await pool.query(
      'UPDATE conversation_members SET cleared_at = NOW() WHERE conversation_id = ? AND user_id = ?',
      [req.params.id, req.user.id]
    );

    res.json({ message: 'Chat cleared' });
  } catch (err) {
    console.error('DELETE /chat/conversations/:id/messages error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── PATCH /api/chat/conversations/:id/read ──
// Marks everything in this conversation read-up-to-now for the
// current user. Called when the thread is opened / scrolled to bottom.
chatRouter.patch('/conversations/:id/read', async (req, res) => {
  try {
    const membership = await getMembership(req.params.id, req.user.id);
    if (!membership) return res.status(403).json({ error: 'Not a member of this conversation' });

    await pool.query(
      'UPDATE conversation_members SET last_read_at = NOW() WHERE conversation_id = ? AND user_id = ?',
      [req.params.id, req.user.id]
    );

    const [others] = await pool.query(
      'SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id <> ?',
      [req.params.id, req.user.id]
    );
    if (others.length) broadcastChatRead(others.map((o) => o.user_id), req.params.id, req.user.id);

    res.json({ message: 'Marked read' });
  } catch (err) {
    console.error('PATCH /chat/conversations/:id/read error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── DELETE /api/chat/messages/:id ──
// Soft delete. Sender can delete their own message at any time
// (no 24h window here, unlike task comments — chat messages are
// more like instant messaging where "delete for everyone" is
// expected to always be available).
chatRouter.delete('/messages/:id', async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM messages WHERE id = ?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Message not found' });
    const message = rows[0];

    if (message.sender_id !== req.user.id) {
      return res.status(403).json({ error: 'You can only delete your own messages' });
    }

    await pool.query('UPDATE messages SET deleted_at = NOW(), body = ? WHERE id = ?', ['', req.params.id]);

    const [others] = await pool.query(
      'SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id <> ?',
      [message.conversation_id, req.user.id]
    );
    if (others.length) {
      broadcastChatMessage(others.map((o) => o.user_id), {
        id: message.id,
        conversationId: message.conversation_id,
        senderId: message.sender_id,
        body: null,
        deleted: true,
        createdAt: message.created_at,
      });
    }

    res.json({ message: 'Message deleted' });
  } catch (err) {
    console.error('DELETE /chat/messages/:id error:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = chatRouter;