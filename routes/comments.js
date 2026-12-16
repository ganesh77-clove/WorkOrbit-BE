'use strict';
const express = require('express');
const { v4: uuidv4 } = require('uuid');
const pool    = require('../db/pool');
const { authenticate } = require('../middleware/auth');
const { notifyUsers, broadcastTaskComments } = require('../realtime');

// ─────────────────────────────────────────────────────────────
// TASK COMMENTS
// Every authenticated user can read and post comments.
// A user may only delete their own comment; Admin/Manager can
// delete any comment (moderation).
// ─────────────────────────────────────────────────────────────
const commentsRouter = express.Router();
commentsRouter.use(authenticate);

// GET /api/comments?task_id=<uuid>
// Returns all comments for one task, oldest first, with author info.
commentsRouter.get('/', async (req, res) => {
  const { task_id } = req.query;
  if (!task_id) return res.status(400).json({ error: 'task_id query param is required' });

  try {
    const [rows] = await pool.query(
      `SELECT c.id, c.task_id, c.user_id, c.body, c.created_at, c.updated_at,
              u.name AS user_name, u.role AS user_role, u.emp_id AS user_emp_id
       FROM task_comments c
       JOIN users u ON u.id = c.user_id
       WHERE c.task_id = ?
       ORDER BY c.created_at ASC`,
      [task_id]
    );
    res.json(rows);
  } catch (err) {
    console.error('GET /comments error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/comments
// Body: { task_id, body }
commentsRouter.post('/', async (req, res) => {
  const { task_id, body } = req.body;
  if (!task_id) return res.status(400).json({ error: 'task_id is required' });
  if (!body || !String(body).trim()) return res.status(400).json({ error: 'body is required' });
  if (String(body).trim().length > 5000) return res.status(400).json({ error: 'Comment exceeds 5000 character limit' });

  try {
    // Verify the task exists
    const [task] = await pool.query('SELECT id FROM tasks WHERE id = ?', [task_id]);
    if (!task.length) return res.status(404).json({ error: 'Task not found' });

    const id = uuidv4();
    await pool.query(
      'INSERT INTO task_comments (id, task_id, user_id, body) VALUES (?,?,?,?)',
      [id, task_id, req.user.id, String(body).trim()]
    );

    const [rows] = await pool.query(
      `SELECT c.id, c.task_id, c.user_id, c.body, c.created_at, c.updated_at,
              u.name AS user_name, u.role AS user_role, u.emp_id AS user_emp_id
       FROM task_comments c
       JOIN users u ON u.id = c.user_id
       WHERE c.id = ?`,
      [id]
    );
    const newComment = rows[0];

    // ── Push a live notification to everyone else assigned to this task ──
    // Mirrors the same key shape GET /api/notifications uses for the
    // "new comments" item (task_id + latest comment timestamp), so a
    // later poll/refresh and this real-time push never disagree about
    // what's "new" or already-seen.
    (async () => {
      try {
        const [assignees] = await pool.query(
          `SELECT a.user_id, t.name AS task_name
           FROM assignments a
           JOIN tasks t ON t.id = a.task_id
           WHERE a.task_id = ? AND a.user_id <> ?`,
          [task_id, req.user.id]
        );
        if (!assignees.length) return;

        const latestTs = new Date(newComment.created_at).getTime();
        const notification = {
          key:     `comment-new-${task_id}-${latestTs}`,
          type:    'info',
          message: `New comment on task "${assignees[0].task_name}"`,
          link:    'tasks',
        };
        notifyUsers(assignees.map((a) => a.user_id), notification);
      } catch (err) {
        // Real-time push is best-effort — never let it affect the
        // comment POST response, which has already succeeded.
        console.error('Realtime comment notify error:', err);
      }
    })();

    // Tell anyone else with this task's comment drawer open to refetch.
    broadcastTaskComments(task_id, req.user.id);

    res.status(201).json(newComment);
  } catch (err) {
    console.error('POST /comments error:', err);
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/comments/:id
// Owner can delete their own comment within 24 hours.
// Admin / Manager can delete any comment at any time (moderation).
const COMMENT_DELETE_WINDOW_MS = 24 * 60 * 60 * 1000;

commentsRouter.delete('/:id', async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM task_comments WHERE id = ?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Comment not found' });

    const comment = rows[0];
    const isOwner = comment.user_id === req.user.id;
    const isMod   = req.user.role === 'Admin' || req.user.role === 'Manager';

    if (!isOwner && !isMod) {
      return res.status(403).json({ error: 'You can only delete your own comments' });
    }

    if (isOwner && !isMod) {
      const ageMs = Date.now() - new Date(comment.created_at).getTime();
      if (ageMs > COMMENT_DELETE_WINDOW_MS) {
        return res.status(403).json({ error: 'Comments can only be deleted within 24 hours of posting' });
      }
    }

    await pool.query('DELETE FROM task_comments WHERE id = ?', [req.params.id]);
    broadcastTaskComments(comment.task_id, req.user.id);
    res.json({ message: 'Comment deleted' });
  } catch (err) {
    console.error('DELETE /comments error:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = commentsRouter;