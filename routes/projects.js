'use strict';
const express = require('express');
const { v4: uuidv4 } = require('uuid');
const pool    = require('../db/pool');
const { authenticate, requireRole } = require('../middleware/auth');

const router = express.Router();
router.use(authenticate);

// GET /api/projects
router.get('/', async (req, res) => {
  try {
    const [rows] = await pool.query(`
      SELECT p.*, u.name AS created_by_name
      FROM projects p
      LEFT JOIN users u ON u.id = p.created_by
      ORDER BY p.created_at DESC
    `);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/projects/:id
router.get('/:id', async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM projects WHERE id = ?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Project not found' });
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/projects  (Manager/Admin)
router.post('/', requireRole('Admin', 'Manager'), async (req, res) => {
  const { name, client_code, description, status, start_date, end_date, alloted_hours, manual_spent_hours } = req.body;
  if (!name || !client_code) return res.status(400).json({ error: 'Name and client code are required' });

  // manual_spent_hours is a backfill field for projects that predate proper
  // time-log tracking. Only Admins may set it — a Manager sending it in the
  // body is silently ignored rather than trusted, since the frontend only
  // shows this field to Admins and we don't want to rely on that alone.
  const safeManualSpentHours = req.user.role === 'Admin' && manual_spent_hours !== undefined
    ? manual_spent_hours
    : null;

  try {
    const id = uuidv4();
    await pool.query(
      'INSERT INTO projects (id, name, client_code, description, status, start_date, end_date, alloted_hours, manual_spent_hours, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [id, name, client_code, description || null, status || 'Active', start_date || null, end_date || null, alloted_hours || null, safeManualSpentHours, req.user.id]
    );
    const [rows] = await pool.query('SELECT * FROM projects WHERE id = ?', [id]);
    res.status(201).json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PATCH /api/projects/:id  (Manager/Admin)
router.patch('/:id', requireRole('Admin', 'Manager'), async (req, res) => {
  const allowed = ['name', 'client_code', 'description', 'status', 'start_date', 'end_date', 'alloted_hours'];
  // manual_spent_hours is Admin-only. A Manager is allowed to PATCH a
  // project (per requireRole above) but must not be able to touch the
  // manual spent-hours baseline through this same route.
  if (req.user.role === 'Admin') allowed.push('manual_spent_hours');

  const updates = {};
  allowed.forEach(f => { if (req.body[f] !== undefined) updates[f] = req.body[f]; });
  if (!Object.keys(updates).length) return res.status(400).json({ error: 'No valid fields' });

  try {
    const [exists] = await pool.query('SELECT id FROM projects WHERE id = ?', [req.params.id]);
    if (!exists.length) return res.status(404).json({ error: 'Project not found' });

    const setClauses = Object.keys(updates).map(k => `\`${k}\` = ?`).join(', ');
    await pool.query(`UPDATE projects SET ${setClauses} WHERE id = ?`, [...Object.values(updates), req.params.id]);
    const [rows] = await pool.query('SELECT * FROM projects WHERE id = ?', [req.params.id]);
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/projects/:id  (Admin only)
router.delete('/:id', requireRole('Admin'), async (req, res) => {
  try {
    const [exists] = await pool.query('SELECT id FROM projects WHERE id = ?', [req.params.id]);
    if (!exists.length) return res.status(404).json({ error: 'Project not found' });
    await pool.query('DELETE FROM projects WHERE id = ?', [req.params.id]);
    res.json({ message: 'Project deleted' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;