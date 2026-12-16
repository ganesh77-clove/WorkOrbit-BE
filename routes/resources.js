'use strict';
const express = require('express');
const { v4: uuidv4 } = require('uuid');
const pool    = require('../db/pool');
const { authenticate, requireRole } = require('../middleware/auth');

// ─────────────────────────────────────────────────────────────
// TASKS
// ─────────────────────────────────────────────────────────────
const tasksRouter = express.Router();
tasksRouter.use(authenticate);

tasksRouter.get('/', async (req, res) => {
  try {
    const [rows] = await pool.query(`
      SELECT t.*, p.name AS project_name
      FROM tasks t
      LEFT JOIN projects p ON p.id = t.project_id
      ORDER BY t.created_at DESC
    `);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

tasksRouter.get('/:id', async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM tasks WHERE id = ?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Task not found' });
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

tasksRouter.post('/', requireRole('Admin', 'Manager', 'ProjectLeader'), async (req, res) => {
  const { project_id, name, description, status, priority, estimated_hours, start_date, end_date } = req.body;
  if (!project_id || !name) return res.status(400).json({ error: 'project_id and name are required' });
  try {
    const id = uuidv4();
    await pool.query(
      'INSERT INTO tasks (id, project_id, name, description, status, priority, estimated_hours, start_date, end_date) VALUES (?,?,?,?,?,?,?,?,?)',
      [id, project_id, name, description || null, status || 'Todo', priority || 'Medium',
       estimated_hours || null, start_date || null, end_date || null]
    );
    const [rows] = await pool.query('SELECT * FROM tasks WHERE id = ?', [id]);
    res.status(201).json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

tasksRouter.patch('/:id', requireRole('Admin', 'Manager', 'ProjectLeader'), async (req, res) => {
  const allowed = ['name', 'description', 'status', 'priority', 'estimated_hours', 'start_date', 'end_date', 'project_id'];
  const updates = {};
  allowed.forEach(f => { if (req.body[f] !== undefined) updates[f] = req.body[f]; });
  if (!Object.keys(updates).length) return res.status(400).json({ error: 'No valid fields' });
  try {
    await pool.query(
      `UPDATE tasks SET ${Object.keys(updates).map(k=>`\`${k}\`=?`).join(',')} WHERE id=?`,
      [...Object.values(updates), req.params.id]
    );
    const [rows] = await pool.query('SELECT * FROM tasks WHERE id = ?', [req.params.id]);
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

tasksRouter.delete('/:id', requireRole('Admin', 'Manager', 'ProjectLeader'), async (req, res) => {
  try {
    await pool.query('DELETE FROM tasks WHERE id = ?', [req.params.id]);
    res.json({ message: 'Task deleted' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─────────────────────────────────────────────────────────────
// ASSIGNMENTS
// ─────────────────────────────────────────────────────────────
const assignmentsRouter = express.Router();
assignmentsRouter.use(authenticate);

assignmentsRouter.get('/', async (req, res) => {
  try {
    const [rows] = await pool.query(`
      SELECT a.*, u.name AS user_name, u.role AS user_role,
             t.name AS task_name, p.name AS project_name
      FROM assignments a
      LEFT JOIN users u    ON u.id = a.user_id
      LEFT JOIN tasks t    ON t.id = a.task_id
      LEFT JOIN projects p ON p.id = a.project_id
      ORDER BY a.created_at DESC
    `);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

assignmentsRouter.post('/', requireRole('Admin', 'Manager', 'ProjectLeader'), async (req, res) => {
  const { task_id, user_id, project_id, assigned_hours } = req.body;
  if (!task_id || !user_id) return res.status(400).json({ error: 'task_id and user_id are required' });
  if (assigned_hours !== undefined && assigned_hours !== null && assigned_hours !== '' && (isNaN(assigned_hours) || assigned_hours < 0)) {
    return res.status(400).json({ error: 'assigned_hours must be a non-negative number' });
  }
  try {
    const [dup] = await pool.query('SELECT id FROM assignments WHERE task_id=? AND user_id=?', [task_id, user_id]);
    if (dup.length) return res.status(409).json({ error: 'User already assigned to this task' });
    const id = uuidv4();
    await pool.query(
      'INSERT INTO assignments (id, task_id, user_id, project_id, assigned_by, assigned_hours) VALUES (?,?,?,?,?,?)',
      [id, task_id, user_id, project_id || null, req.user.id, assigned_hours || 0]
    );
    const [rows] = await pool.query('SELECT * FROM assignments WHERE id = ?', [id]);
    res.status(201).json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PATCH /api/assignments/:id
// Two different things can be updated here, with different permission rules:
//   - assigned_hours: the estimate itself. Admin/Manager can edit any time;
//     ProjectLeader only within 12 hours of creation (unchanged from before).
//   - manual_status: the "Mark Done / Reopen" override used when a task
//     genuinely finishes under its estimated hours (so the normal
//     hours-vs-assigned status would otherwise stay stuck on "Ongoing").
//     Admin/Manager/ProjectLeader can set this any time (status changes
//     aren't subject to the 12h assigned-hours edit window), and so can
//     the assignee themselves.
const ASSIGNMENT_EDIT_WINDOW_MS = 12 * 60 * 60 * 1000;
assignmentsRouter.patch('/:id', async (req, res) => {
  const allowed = ['assigned_hours', 'manual_status'];
  const updates = {};
  allowed.forEach(f => { if (req.body[f] !== undefined) updates[f] = req.body[f]; });
  if (!Object.keys(updates).length) return res.status(400).json({ error: 'No valid fields' });
  if (updates.assigned_hours !== undefined && updates.assigned_hours !== null && updates.assigned_hours !== '' && (isNaN(updates.assigned_hours) || updates.assigned_hours < 0)) {
    return res.status(400).json({ error: 'assigned_hours must be a non-negative number' });
  }
  if (updates.manual_status !== undefined && updates.manual_status !== null && updates.manual_status !== 'Done') {
    return res.status(400).json({ error: "manual_status must be 'Done' or null" });
  }
  try {
    const [exists] = await pool.query('SELECT id, user_id, created_at FROM assignments WHERE id = ?', [req.params.id]);
    if (!exists.length) return res.status(404).json({ error: 'Assignment not found' });
    const assignment = exists[0];
    const ageMs = Date.now() - new Date(assignment.created_at).getTime();
    const isPrivileged = req.user.role === 'Admin' || req.user.role === 'Manager';
    const isProjectLeader = req.user.role === 'ProjectLeader';
    const isProjectLeaderInWindow = isProjectLeader && ageMs <= ASSIGNMENT_EDIT_WINDOW_MS;
    const isAssignee = assignment.user_id === req.user.id;

    if (updates.assigned_hours !== undefined) {
      // Changing the estimate itself is still restricted the same way it
      // always was — being the assignee is not enough on its own.
      if (!isPrivileged && !isProjectLeaderInWindow) {
        return res.status(403).json({ error: req.user.role === 'ProjectLeader'
          ? 'This assignment can no longer be edited (12-hour edit window has passed)'
          : 'Not authorized to edit assigned hours' });
      }
    }
    if (updates.manual_status !== undefined && updates.assigned_hours === undefined) {
      // Status-only update: Admin/Manager/ProjectLeader always, plus the
      // assignee themselves — none of these are subject to the 12h window,
      // which only governs edits to assigned_hours above.
      if (!isPrivileged && !isProjectLeader && !isAssignee) {
        return res.status(403).json({ error: 'Not authorized to update this assignment\'s status' });
      }
    }

    await pool.query(
      `UPDATE assignments SET ${Object.keys(updates).map(k=>`\`${k}\`=?`).join(',')} WHERE id=?`,
      [...Object.values(updates), req.params.id]
    );
    const [rows] = await pool.query('SELECT * FROM assignments WHERE id = ?', [req.params.id]);
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

assignmentsRouter.delete('/:id', requireRole('Admin', 'Manager', 'ProjectLeader'), async (req, res) => {
  try {
    await pool.query('DELETE FROM assignments WHERE id = ?', [req.params.id]);
    res.json({ message: 'Assignment removed' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─────────────────────────────────────────────────────────────
// TIME LOGS
// ─────────────────────────────────────────────────────────────
const timelogsRouter = express.Router();
timelogsRouter.use(authenticate);

timelogsRouter.get('/', async (req, res) => {
  try {
    // Users see only their own; managers/admins see all
    let sql = `SELECT l.*, u.name AS user_name, t.name AS task_name, p.name AS project_name
               FROM time_logs l
               LEFT JOIN users u    ON u.id = l.user_id
               LEFT JOIN tasks t    ON t.id = l.task_id
               LEFT JOIN projects p ON p.id = l.project_id`;
    const params = [];
    if (req.user.role === 'User') { sql += ' WHERE l.user_id = ?'; params.push(req.user.id); }
    sql += ' ORDER BY l.log_date DESC, l.created_at DESC';
    const [rows] = await pool.query(sql, params);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

timelogsRouter.post('/', async (req, res) => {
  const { task_id, project_id, log_date, hours, notes } = req.body;
  if (!task_id || !log_date || !hours) return res.status(400).json({ error: 'task_id, log_date and hours are required' });
  if (hours < 0.25 || hours > 24) return res.status(400).json({ error: 'Hours must be between 0.25 and 24' });

  try {
    // Daily cap check
    const [dayLogs] = await pool.query(
      'SELECT SUM(hours) AS total FROM time_logs WHERE user_id=? AND log_date=?',
      [req.user.id, log_date]
    );
    const dayTotal = parseFloat(dayLogs[0]?.total || 0);
    if (dayTotal + parseFloat(hours) > 24) {
      return res.status(400).json({ error: `Adding ${hours}h would exceed the 24h daily cap (currently ${dayTotal}h logged)` });
    }

    const id = uuidv4();
    await pool.query(
      'INSERT INTO time_logs (id, user_id, task_id, project_id, log_date, hours, notes) VALUES (?,?,?,?,?,?,?)',
      [id, req.user.id, task_id, project_id || null, log_date, hours, notes || null]
    );
    const [rows] = await pool.query('SELECT * FROM time_logs WHERE id = ?', [id]);
    res.status(201).json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

timelogsRouter.delete('/:id', async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM time_logs WHERE id = ?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Time log not found' });
    if (rows[0].user_id !== req.user.id && req.user.role === 'User') {
      return res.status(403).json({ error: 'Cannot delete another user\'s time log' });
    }
    await pool.query('DELETE FROM time_logs WHERE id = ?', [req.params.id]);
    res.json({ message: 'Time log deleted' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PATCH /api/timelogs/:id
// Admin/Manager can edit any time log at any time.
// A regular User may only edit their own entry, and only within 12 hours
// of when it was originally created (rows[0].created_at). This is enforced
// server-side so it can't be bypassed by calling the API directly.
const TIMELOG_USER_EDIT_WINDOW_MS = 12 * 60 * 60 * 1000;
timelogsRouter.patch('/:id', async (req, res) => {
  const allowed = ['task_id', 'project_id', 'log_date', 'hours', 'notes'];
  const updates = {};
  allowed.forEach(f => { if (req.body[f] !== undefined) updates[f] = req.body[f]; });
  if (!Object.keys(updates).length) return res.status(400).json({ error: 'No valid fields' });

  if (updates.hours !== undefined && (isNaN(updates.hours) || updates.hours < 0.25 || updates.hours > 24)) {
    return res.status(400).json({ error: 'Hours must be between 0.25 and 24' });
  }

  try {
    const [rows] = await pool.query('SELECT * FROM time_logs WHERE id = ?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Time log not found' });
    const log = rows[0];

    if (req.user.role === 'User') {
      if (log.user_id !== req.user.id) {
        return res.status(403).json({ error: 'Cannot edit another user\'s time log' });
      }
      const ageMs = Date.now() - new Date(log.created_at).getTime();
      if (ageMs > TIMELOG_USER_EDIT_WINDOW_MS) {
        return res.status(403).json({ error: 'This time log can no longer be edited (12-hour edit window has passed)' });
      }
    }

    // Daily cap check if hours is changing
    if (updates.hours !== undefined) {
      const [dayLogs] = await pool.query(
        'SELECT SUM(hours) AS total FROM time_logs WHERE user_id=? AND log_date=? AND id<>?',
        [log.user_id, updates.log_date || log.log_date, req.params.id]
      );
      const dayTotal = parseFloat(dayLogs[0]?.total || 0);
      if (dayTotal + parseFloat(updates.hours) > 24) {
        return res.status(400).json({ error: `Updating to ${updates.hours}h would exceed the 24h daily cap (currently ${dayTotal}h logged that day)` });
      }
    }

    await pool.query(
      `UPDATE time_logs SET ${Object.keys(updates).map(k=>`\`${k}\`=?`).join(',')} WHERE id=?`,
      [...Object.values(updates), req.params.id]
    );
    const [updated] = await pool.query('SELECT * FROM time_logs WHERE id = ?', [req.params.id]);
    res.json(updated[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Bulk replace logs for a week (used by timesheet save-draft)
timelogsRouter.post('/bulk-replace', async (req, res) => {
  const { week_start, entries } = req.body;
  // entries: [{ task_id, project_id, log_date, hours, notes }]
  if (!week_start || !Array.isArray(entries)) return res.status(400).json({ error: 'week_start and entries[] required' });

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    // Delete all logs for this user this week
    const weekDates = Array.from({ length: 7 }, (_, i) => {
      const d = new Date(week_start);
      d.setUTCDate(d.getUTCDate() + i);
      return d.toISOString().slice(0, 10);
    });
    await conn.query(
      'DELETE FROM time_logs WHERE user_id = ? AND log_date IN (?)',
      [req.user.id, weekDates]
    );
    // Insert new entries
    for (const e of entries) {
      if (!e.task_id || !e.log_date || !e.hours || parseFloat(e.hours) <= 0) continue;
      await conn.query(
        'INSERT INTO time_logs (id, user_id, task_id, project_id, log_date, hours, notes) VALUES (?,?,?,?,?,?,?)',
        [uuidv4(), req.user.id, e.task_id, e.project_id || null, e.log_date, e.hours, e.notes || 'Weekly timesheet']
      );
    }
    await conn.commit();
    res.json({ message: 'Time logs updated', count: entries.filter(e => parseFloat(e.hours) > 0).length });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

// ─────────────────────────────────────────────────────────────
// TIMESHEETS
// ─────────────────────────────────────────────────────────────
const timesheetsRouter = express.Router();
timesheetsRouter.use(authenticate);

timesheetsRouter.get('/', async (req, res) => {
  try {
    let sql = `SELECT ts.*, u.name AS user_name, u.emp_id, u.department,
                      r.name AS reviewed_by_name
               FROM timesheets ts
               LEFT JOIN users u ON u.id = ts.user_id
               LEFT JOIN users r ON r.id = ts.reviewed_by`;
    const params = [];
    if (req.user.role === 'User') {
      sql += ' WHERE ts.user_id = ?'; params.push(req.user.id);
    } else if (req.user.role === 'Manager' || req.user.role === 'ProjectLeader') {
      sql += ' WHERE ts.user_id IN (SELECT id FROM users WHERE manager_id = ? OR id = ?)';
      params.push(req.user.id, req.user.id);
    }
    sql += ' ORDER BY ts.week_start DESC';
    const [rows] = await pool.query(sql, params);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET or create timesheet for a specific user+week
timesheetsRouter.post('/get-or-create', async (req, res) => {
  const { user_id, week_start } = req.body;
  // Only Admins may create/fetch a timesheet on behalf of someone else
  // (e.g. backfilling). Everyone else always operates on their own record,
  // regardless of what user_id the client sends.
  const uid = (user_id && req.user.role === 'Admin') ? user_id : req.user.id;
  if (!week_start) return res.status(400).json({ error: 'week_start required' });

  try {
    const [rows] = await pool.query(
      'SELECT * FROM timesheets WHERE user_id = ? AND week_start = ?', [uid, week_start]
    );
    if (rows.length) return res.json(rows[0]);

    const id = uuidv4();
    await pool.query(
      'INSERT INTO timesheets (id, user_id, week_start, status) VALUES (?,?,?,?)',
      [id, uid, week_start, 'Draft']
    );
    const [created] = await pool.query('SELECT * FROM timesheets WHERE id = ?', [id]);
    res.status(201).json(created[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

timesheetsRouter.patch('/:id', async (req, res) => {
  // submitted_at / reviewed_at / reviewed_by are deliberately NOT accepted
  // from the client. Two reasons:
  //  1. Trust — a client-supplied reviewed_by could misattribute who
  //     approved/rejected a sheet, and a client-supplied timestamp could
  //     backdate it.
  //  2. Correctness — the frontend was sending `new Date().toISOString()`
  //     (e.g. "2026-08-31T09:20:33.869Z"), which MySQL's DATETIME columns
  //     reject outright ("Incorrect datetime value"). Passing a real JS
  //     Date object (below) lets the driver format it correctly instead.
  const allowed = ['status', 'rejected_reason'];
  const updates = {};
  allowed.forEach(f => { if (req.body[f] !== undefined) updates[f] = req.body[f]; });
  if (!Object.keys(updates).length) return res.status(400).json({ error: 'No valid fields' });

  try {
    const [existingRows] = await pool.query('SELECT * FROM timesheets WHERE id = ?', [req.params.id]);
    if (!existingRows.length) return res.status(404).json({ error: 'Timesheet not found' });
    const sheet = existingRows[0];
    const isOwner = sheet.user_id === req.user.id;
    const isAdmin = req.user.role === 'Admin';

    // ── Authorization: who is allowed to move a timesheet into which status ──
    // - Submitting (Draft -> Submitted) is only for the sheet's own owner.
    // - Reviewing (-> Approved / Rejected) is only for the owner's manager
    //   chain (Manager/ProjectLeader whose direct report this is) or Admin.
    //   Without this check, any logged-in user could hit this endpoint and
    //   approve/reject (including their own) timesheet.
    if (updates.status === 'Submitted') {
      if (!isOwner) return res.status(403).json({ error: 'You can only submit your own timesheet' });
      updates.submitted_at = new Date();
    } else if (updates.status === 'Approved' || updates.status === 'Rejected') {
      if (!isAdmin) {
        const [mgrRows] = await pool.query('SELECT manager_id FROM users WHERE id = ?', [sheet.user_id]);
        const isDirectManager = mgrRows.length && mgrRows[0].manager_id === req.user.id
          && (req.user.role === 'Manager' || req.user.role === 'ProjectLeader');
        if (!isDirectManager) {
          return res.status(403).json({ error: 'Only the employee\'s manager or an Admin can review this timesheet' });
        }
      }
      if (sheet.status !== 'Submitted') {
        return res.status(400).json({ error: 'Only a submitted timesheet can be approved or rejected' });
      }
      if (updates.status === 'Rejected' && (!updates.rejected_reason || !String(updates.rejected_reason).trim())) {
        return res.status(400).json({ error: 'A reason is required when rejecting a timesheet' });
      }
      updates.reviewed_at = new Date();
      updates.reviewed_by = req.user.id;
    } else if (updates.status === 'Draft') {
      if (!isAdmin) return res.status(403).json({ error: 'Forbidden' });
    }

    await pool.query(
      `UPDATE timesheets SET ${Object.keys(updates).map(k=>`\`${k}\`=?`).join(',')} WHERE id=?`,
      [...Object.values(updates), req.params.id]
    );
    const [rows] = await pool.query('SELECT * FROM timesheets WHERE id = ?', [req.params.id]);
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─────────────────────────────────────────────────────────────
// DEPARTMENTS
// ─────────────────────────────────────────────────────────────
const deptsRouter = express.Router();
deptsRouter.use(authenticate);

deptsRouter.get('/', async (req, res) => {
  try {
    const [rows] = await pool.query(`
      SELECT d.*, COUNT(u.id) AS user_count
      FROM departments d
      LEFT JOIN users u ON u.department = d.name
      GROUP BY d.id ORDER BY d.name
    `);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

deptsRouter.post('/', requireRole('Admin'), async (req, res) => {
  const { name, description } = req.body;
  if (!name) return res.status(400).json({ error: 'Name is required' });
  try {
    const id = uuidv4();
    await pool.query('INSERT INTO departments (id, name, description) VALUES (?,?,?)', [id, name, description || null]);
    const [rows] = await pool.query('SELECT * FROM departments WHERE id = ?', [id]);
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Department name already exists' });
    res.status(500).json({ error: err.message });
  }
});

deptsRouter.patch('/:id', requireRole('Admin'), async (req, res) => {
  const allowed = ['name', 'description', 'is_active'];
  const updates = {};
  allowed.forEach(f => { if (req.body[f] !== undefined) updates[f] = req.body[f]; });
  try {
    await pool.query(
      `UPDATE departments SET ${Object.keys(updates).map(k=>`\`${k}\`=?`).join(',')} WHERE id=?`,
      [...Object.values(updates), req.params.id]
    );
    const [rows] = await pool.query('SELECT * FROM departments WHERE id = ?', [req.params.id]);
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

deptsRouter.delete('/:id', requireRole('Admin'), async (req, res) => {
  try {
    const [d] = await pool.query('SELECT * FROM departments WHERE id = ?', [req.params.id]);
    if (!d.length) return res.status(404).json({ error: 'Department not found' });
    const [inUse] = await pool.query('SELECT COUNT(*) AS c FROM users WHERE department = ?', [d[0].name]);
    if (inUse[0].c > 0) return res.status(409).json({ error: `Cannot delete — ${inUse[0].c} user(s) assigned to this department` });
    await pool.query('DELETE FROM departments WHERE id = ?', [req.params.id]);
    res.json({ message: 'Department deleted' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─────────────────────────────────────────────────────────────
// REPORTS
// ─────────────────────────────────────────────────────────────
const reportsRouter = express.Router();
reportsRouter.use(authenticate);
reportsRouter.use(requireRole('Admin', 'Manager'));

reportsRouter.get('/hours-by-user', async (req, res) => {
  const { from, to } = req.query;
  try {
    let sql = `SELECT u.name, u.emp_id, u.department,
                      SUM(l.hours) AS total_hours,
                      COUNT(DISTINCT l.log_date) AS days_worked
               FROM time_logs l
               JOIN users u ON u.id = l.user_id
               WHERE 1=1`;
    const params = [];
    if (from) { sql += ' AND l.log_date >= ?'; params.push(from); }
    if (to)   { sql += ' AND l.log_date <= ?'; params.push(to); }
    sql += ' GROUP BY u.id ORDER BY total_hours DESC';
    const [rows] = await pool.query(sql, params);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

reportsRouter.get('/project-progress', async (req, res) => {
  try {
    const [rows] = await pool.query(`
      SELECT p.id, p.name, p.client_code, p.status, p.start_date, p.end_date,
             COUNT(DISTINCT t.id)                              AS total_tasks,
             SUM(t.status = 'Done')                           AS done_tasks,
             COALESCE(SUM(t.estimated_hours), 0)              AS estimated_hours,
             COALESCE(SUM(l.hours), 0)                        AS logged_hours
      FROM projects p
      LEFT JOIN tasks     t ON t.project_id = p.id
      LEFT JOIN time_logs l ON l.project_id = p.id
      GROUP BY p.id ORDER BY p.created_at DESC
    `);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

reportsRouter.get('/over-budget', async (req, res) => {
  try {
    const [rows] = await pool.query(`
      SELECT t.id, t.name AS task_name, p.name AS project_name,
             t.estimated_hours, COALESCE(SUM(l.hours), 0) AS logged_hours,
             COALESCE(SUM(l.hours), 0) - t.estimated_hours AS overage
      FROM tasks t
      LEFT JOIN projects  p ON p.id = t.project_id
      LEFT JOIN time_logs l ON l.task_id = t.id
      WHERE t.estimated_hours IS NOT NULL
      GROUP BY t.id
      HAVING logged_hours > t.estimated_hours
      ORDER BY overage DESC
    `);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/reports/overview-projects
// Returns one row per project: allotted hours, spent hours, remaining, status, health
// "Spent" = auto-logged time_logs hours + the Admin-entered manual baseline
// (manual_spent_hours), same combined figure the Projects list already shows.
reportsRouter.get('/overview-projects', async (req, res) => {
  try {
    const [rows] = await pool.query(`
      SELECT
        p.id,
        p.name                              AS project,
        p.client_code                       AS client_code,
        p.status,
        COALESCE(p.alloted_hours, 0)        AS allotted,
        COALESCE(SUM(l.hours), 0) + COALESCE(p.manual_spent_hours, 0) AS spent,
        COALESCE(p.alloted_hours, 0) - (COALESCE(SUM(l.hours), 0) + COALESCE(p.manual_spent_hours, 0)) AS remaining
      FROM projects p
      LEFT JOIN time_logs l ON l.project_id = p.id
      GROUP BY p.id
      ORDER BY p.name ASC
    `);
    // Compute health label server-side for simplicity
    const result = rows.map(r => {
      const allotted = parseFloat(r.allotted);
      const spent    = parseFloat(r.spent);
      const remaining = parseFloat(r.remaining);
      let health = 'Completed';
      if (r.status !== 'Completed') {
        if (allotted <= 0)           health = 'No Budget Set';
        else if (remaining < 0)      health = 'Over Budget';
        else if (remaining / allotted < 0.2) health = 'Near Completion';
        else                         health = 'On Track';
      } else {
        health = remaining < 0 ? 'Over Budget' : 'Completed';
      }
      return { ...r, allotted, spent, remaining, health };
    });
    res.json(result);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/reports/overview-tasks
// Returns one row per (project, task): allotted, spent, remaining, status, health
reportsRouter.get('/overview-tasks', async (req, res) => {
  try {
    const [rows] = await pool.query(`
      SELECT
        p.name                              AS project,
        p.client_code                       AS client_code,
        t.name                              AS task,
        t.status                            AS task_status,
        COALESCE(t.estimated_hours, 0)      AS allotted,
        COALESCE(SUM(l.hours), 0)           AS spent,
        COALESCE(t.estimated_hours, 0) - COALESCE(SUM(l.hours), 0) AS remaining
      FROM tasks t
      LEFT JOIN projects  p ON p.id = t.project_id
      LEFT JOIN time_logs l ON l.task_id = t.id
      GROUP BY t.id
      ORDER BY p.name ASC, t.name ASC
    `);
    const result = rows.map(r => {
      const allotted  = parseFloat(r.allotted);
      const spent     = parseFloat(r.spent);
      const remaining = parseFloat(r.remaining);
      let health = 'Completed';
      if (r.task_status !== 'Done') {
        if (allotted <= 0)               health = 'No Budget Set';
        else if (remaining < 0)          health = 'Over Budget';
        else if (remaining / allotted < 0.2) health = 'Near Completion';
        else                             health = 'On Track';
      } else {
        health = remaining < 0 ? 'Over Budget' : 'Completed';
      }
      return { ...r, allotted, spent, remaining, health };
    });
    res.json(result);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = { tasksRouter, assignmentsRouter, timelogsRouter, timesheetsRouter, deptsRouter, reportsRouter };