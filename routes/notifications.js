'use strict';
const express = require('express');
const { v4: uuidv4 } = require('uuid');
const pool    = require('../db/pool');
const { authenticate } = require('../middleware/auth');

// ─────────────────────────────────────────────────────────────
// NOTIFICATIONS  (read-only — derived from existing tables)
//
// No new DB table needed. This endpoint queries the same tables
// the frontend already fetches and returns a pre-built list of
// notification objects. The frontend useNotifications() hook
// can be replaced with a single call to this endpoint.
//
// GET /api/notifications
// Returns an array of notification objects for the current user:
//   { key, type, message, link }
// type: 'success' | 'error' | 'warning' | 'info'
// link: nav page name the frontend can route to on click
// ─────────────────────────────────────────────────────────────
const notificationsRouter = express.Router();
notificationsRouter.use(authenticate);

notificationsRouter.get('/', async (req, res) => {
  const user     = req.user;
  const isManager = user.role === 'Admin' || user.role === 'Manager' || user.role === 'ProjectLeader';
  const today    = new Date().toISOString().slice(0, 10);
  const notes    = [];

  try {
    // ── 1. Pending timesheets awaiting review (managers only) ──
    if (isManager) {
      const [pending] = await pool.query(
        `SELECT COUNT(*) AS c FROM timesheets WHERE status = 'Submitted'`
      );
      const count = pending[0].c;
      if (count > 0) {
        notes.push({
          key:     `ts-pending-${count}`,
          type:    'info',
          message: `${count} timesheet${count > 1 ? 's' : ''} waiting for your review`,
          link:    'timesheets',
        });
      }
    }

    // ── 2. Current user's own timesheet status (rejected / approved) ──
    const [mySheets] = await pool.query(
      `SELECT id, week_start, status, rejected_reason
       FROM timesheets
       WHERE user_id = ? AND status IN ('Rejected','Approved')
       ORDER BY week_start DESC
       LIMIT 10`,
      [user.id]
    );
    for (const ts of mySheets) {
      if (ts.status === 'Rejected') {
        notes.push({
          key:     `ts-rejected-${ts.id}`,
          type:    'error',
          message: `Your timesheet for ${ts.week_start} was rejected${ts.rejected_reason ? ': ' + ts.rejected_reason : ''}`,
          link:    'timesheets',
        });
      } else if (ts.status === 'Approved') {
        notes.push({
          key:     `ts-approved-${ts.id}`,
          type:    'success',
          message: `Your timesheet for ${ts.week_start} was approved`,
          link:    'timesheets',
        });
      }
    }

    // ── 3. Overdue tasks (any task past end_date and not Done/Cancelled) ──
    //    Managers see all; regular users see only tasks they are assigned to.
    let overdueQuery;
    let overdueParams;
    if (isManager) {
      overdueQuery = `
        SELECT id, name, end_date FROM tasks
        WHERE end_date < ? AND status NOT IN ('Done','Cancelled')
        ORDER BY end_date ASC
        LIMIT 5`;
      overdueParams = [today];
    } else {
      overdueQuery = `
        SELECT t.id, t.name, t.end_date FROM tasks t
        JOIN assignments a ON a.task_id = t.id AND a.user_id = ?
        WHERE t.end_date < ? AND t.status NOT IN ('Done','Cancelled')
        ORDER BY t.end_date ASC
        LIMIT 5`;
      overdueParams = [user.id, today];
    }
    const [overdue] = await pool.query(overdueQuery, overdueParams);
    for (const t of overdue) {
      notes.push({
        key:     `task-overdue-${t.id}`,
        type:    'warning',
        message: `Task "${t.name}" is overdue (due ${t.end_date})`,
        link:    'tasks',
      });
    }

    // ── 4. Friday timesheet reminder ──
    // Fires only on Fridays. Checks if the user already has a non-Draft
    // timesheet for the current week (Mon–Sun). If not, remind them.
    const dayOfWeek = new Date().getDay(); // 0=Sun … 5=Fri
    if (dayOfWeek === 5) {
      // Find Monday of the current week
      const now = new Date();
      const diffToMon = now.getDay() === 0 ? -6 : 1 - now.getDay();
      const mon = new Date(now);
      mon.setDate(now.getDate() + diffToMon);
      const weekStart = mon.toISOString().slice(0, 10);

      const [submitted] = await pool.query(
        `SELECT id FROM timesheets
         WHERE user_id = ? AND week_start = ? AND status <> 'Draft'
         LIMIT 1`,
        [user.id, weekStart]
      );
      if (!submitted.length) {
        notes.push({
          key:     'ts-reminder-friday',
          type:    'info',
          message: 'Reminder: Submit your timesheet before end of day today',
          link:    'timesheets',
        });
      }
    }

    // ── 5. New comments on tasks the user is assigned to ──
    // Shows if any task the user is assigned to has comments posted by
    // other users in the last 48 hours.
    //
    // The key includes the latest comment's timestamp (to the second),
    // not just the task_id. This matters for "clear": if the key were
    // task_id alone, clearing it would permanently blacklist that task's
    // comment notifications forever, since the key would never change
    // even as new comments keep arriving. Keying on the latest comment's
    // time means a clear only suppresses what existed at that moment —
    // the next new comment produces a different (unseen) key and
    // notifies normally.
    const [recentComments] = await pool.query(
      `SELECT c.task_id, t.name AS task_name, COUNT(*) AS cnt,
              MAX(c.created_at) AS latest_at
       FROM task_comments c
       JOIN tasks t ON t.id = c.task_id
       JOIN assignments a ON a.task_id = c.task_id AND a.user_id = ?
       WHERE c.user_id <> ? AND c.created_at >= NOW() - INTERVAL 48 HOUR
       GROUP BY c.task_id, t.name
       LIMIT 5`,
      [user.id, user.id]
    );
    for (const row of recentComments) {
      const latestTs = new Date(row.latest_at).getTime();
      notes.push({
        key:     `comment-new-${row.task_id}-${latestTs}`,
        type:    'info',
        message: `${row.cnt} new comment${row.cnt > 1 ? 's' : ''} on task "${row.task_name}"`,
        link:    'tasks',
      });
    }

    // ── Apply persisted read/cleared state ──
    // notif_state is per-user, keyed by the notification's natural key.
    // 'cleared' keys are dropped entirely so they never reappear, even
    // across refreshes/logins. 'read' keys are kept but flagged.
    const [stateRows] = await pool.query(
      `SELECT notif_key, status FROM notification_state WHERE user_id = ?`,
      [user.id]
    );
    const clearedKeys = new Set(stateRows.filter((r) => r.status === 'cleared').map((r) => r.notif_key));
    const readKeys    = new Set(stateRows.filter((r) => r.status === 'read').map((r) => r.notif_key));

    const visible = notes
      .filter((n) => !clearedKeys.has(n.key))
      .map((n) => ({ ...n, read: readKeys.has(n.key) }));

    res.json(visible);
  } catch (err) {
    console.error('GET /notifications error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/notifications/:key/read
// Marks one notification as read for the current user. Idempotent —
// upserts so repeated calls (or a later /clear) just update the row.
notificationsRouter.post('/:key/read', async (req, res) => {
  const { key } = req.params;
  try {
    await pool.query(
      `INSERT INTO notification_state (id, user_id, notif_key, status)
       VALUES (?,?,?,'read')
       ON DUPLICATE KEY UPDATE status = 'read', updated_at = CURRENT_TIMESTAMP`,
      [uuidv4(), req.user.id, key]
    );
    res.json({ message: 'Marked read' });
  } catch (err) {
    console.error('POST /notifications/:key/read error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/notifications/:key/clear
// Dismisses one notification permanently (until its underlying cause
// recurs with a new key, e.g. a different timesheet or task).
notificationsRouter.post('/:key/clear', async (req, res) => {
  const { key } = req.params;
  try {
    await pool.query(
      `INSERT INTO notification_state (id, user_id, notif_key, status)
       VALUES (?,?,?,'cleared')
       ON DUPLICATE KEY UPDATE status = 'cleared', updated_at = CURRENT_TIMESTAMP`,
      [uuidv4(), req.user.id, key]
    );
    res.json({ message: 'Cleared' });
  } catch (err) {
    console.error('POST /notifications/:key/clear error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/notifications/clear-all
// Clears every notification currently visible to the user in one call.
// Body: { keys: string[] } — the frontend sends the keys it currently
// has rendered, so anything not yet seen by this request isn't
// silently swallowed by a race with a fresh notification appearing.
notificationsRouter.post('/clear-all', async (req, res) => {
  const { keys } = req.body;
  if (!Array.isArray(keys) || keys.length === 0) {
    return res.json({ message: 'Nothing to clear' });
  }
  try {
    const values = keys.map((k) => [uuidv4(), req.user.id, k, 'cleared']);
    await pool.query(
      `INSERT INTO notification_state (id, user_id, notif_key, status)
       VALUES ?
       ON DUPLICATE KEY UPDATE status = 'cleared', updated_at = CURRENT_TIMESTAMP`,
      [values]
    );
    res.json({ message: 'Cleared all' });
  } catch (err) {
    console.error('POST /notifications/clear-all error:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = notificationsRouter;