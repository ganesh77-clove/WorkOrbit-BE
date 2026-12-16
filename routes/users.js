'use strict';
const express = require('express');
const bcrypt  = require('bcrypt');
const { v4: uuidv4 } = require('uuid');
const pool    = require('../db/pool');
const { authenticate, requireRole } = require('../middleware/auth');

const router = express.Router();
router.use(authenticate);

const SAFE_COLS = 'id, name, email, role, department, emp_id, manager_id, is_active, created_at';

// GET /api/users
router.get('/', async (req, res) => {
  try {
    const [rows] = await pool.query(`SELECT ${SAFE_COLS} FROM users ORDER BY name`);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/users/:id
router.get('/:id', async (req, res) => {
  try {
    const [rows] = await pool.query(`SELECT ${SAFE_COLS} FROM users WHERE id = ?`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'User not found' });
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/users  (Admin only)
router.post('/', requireRole('Admin'), async (req, res) => {
  const { name, email, password, role, department, emp_id, manager_id } = req.body;
  if (!name || !email || !password) return res.status(400).json({ error: 'Name, email and password are required' });
  if (!emp_id || !String(emp_id).trim()) return res.status(400).json({ error: 'Employee ID is required' });

  try {
    const [exists] = await pool.query('SELECT id FROM users WHERE email = ?', [email.toLowerCase()]);
    if (exists.length) return res.status(409).json({ error: 'Email already in use' });

    const [empExists] = await pool.query('SELECT id FROM users WHERE emp_id = ?', [emp_id]);
    if (empExists.length) return res.status(409).json({ error: 'Employee ID already in use' });

    const hash = await bcrypt.hash(password, 10);
    const id   = uuidv4();
    await pool.query(
      'INSERT INTO users (id, name, email, password_hash, role, department, emp_id, manager_id) VALUES (?,?,?,?,?,?,?,?)',
      [id, name, email.toLowerCase(), hash, role || 'User', department || null, emp_id, manager_id || null]
    );
    const [rows] = await pool.query(`SELECT ${SAFE_COLS} FROM users WHERE id = ?`, [id]);
    res.status(201).json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PATCH /api/users/:id  (Admin, or self for limited fields)
router.patch('/:id', async (req, res) => {
  const isSelf  = req.user.id === req.params.id;
  const isAdmin = req.user.role === 'Admin';
  if (!isSelf && !isAdmin) return res.status(403).json({ error: 'Forbidden' });

  try {
    const [rows] = await pool.query('SELECT id FROM users WHERE id = ?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'User not found' });

    const allowed = isAdmin
      ? ['name', 'email', 'role', 'department', 'emp_id', 'manager_id', 'is_active']
      : ['name', 'department'];  // non-admins can only update own name/dept

    const updates = {};
    allowed.forEach(f => { if (req.body[f] !== undefined) updates[f] = req.body[f]; });
    if (!Object.keys(updates).length) return res.status(400).json({ error: 'No valid fields to update' });

    if ('emp_id' in updates) {
      if (!updates.emp_id || !String(updates.emp_id).trim()) {
        return res.status(400).json({ error: 'Employee ID is required' });
      }
      const [empExists] = await pool.query('SELECT id FROM users WHERE emp_id = ? AND id != ?', [updates.emp_id, req.params.id]);
      if (empExists.length) return res.status(409).json({ error: 'Employee ID already in use' });
    }

    const setClauses = Object.keys(updates).map(k => `\`${k}\` = ?`).join(', ');
    await pool.query(`UPDATE users SET ${setClauses} WHERE id = ?`, [...Object.values(updates), req.params.id]);

    const [updated] = await pool.query(`SELECT ${SAFE_COLS} FROM users WHERE id = ?`, [req.params.id]);
    res.json(updated[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/users/:id/reset-password  (Admin only)
router.post('/:id/reset-password', requireRole('Admin'), async (req, res) => {
  const { newPassword } = req.body;
  if (!newPassword || newPassword.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  try {
    const hash = await bcrypt.hash(newPassword, 10);
    await pool.query('UPDATE users SET password_hash = ? WHERE id = ?', [hash, req.params.id]);
    res.json({ message: 'Password reset successfully' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;