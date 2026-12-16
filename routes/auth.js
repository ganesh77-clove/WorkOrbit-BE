'use strict';
const express = require('express');
const bcrypt  = require('bcrypt');
const jwt     = require('jsonwebtoken');
const pool    = require('../db/pool');
const { authenticate } = require('../middleware/auth');

const router = express.Router();

// POST /api/auth/login
router.post('/login', async (req, res) => {
  const { email, empId, password } = req.body;
  const identifier = (email || empId || '').trim();
  if (!identifier || !password) return res.status(400).json({ error: 'Email/Employee ID and password required' });

  try {
    const [rows] = await pool.query(
      'SELECT * FROM users WHERE (email = ? OR emp_id = ?) AND is_active = 1',
      [identifier.toLowerCase(), identifier]
    );
    if (!rows.length) return res.status(401).json({ error: 'Invalid credentials' });

    const user = rows[0];
    const ok   = await bcrypt.compare(password, user.password_hash);
    if (!ok) return res.status(401).json({ error: 'Invalid credentials' });

    const token = jwt.sign(
      { id: user.id, role: user.role },
      process.env.JWT_SECRET,
      { expiresIn: process.env.JWT_EXPIRES_IN || '8h' }
    );

    // Return user without password hash
    const { password_hash, ...safeUser } = user;
    res.json({ token, user: safeUser });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/auth/me — verify token & return current user
router.get('/me', authenticate, (req, res) => {
  res.json({ user: req.user });
});

// POST /api/auth/change-password
router.post('/change-password', authenticate, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) return res.status(400).json({ error: 'Both passwords required' });
  if (newPassword.length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters' });

  try {
    const [rows] = await pool.query('SELECT password_hash FROM users WHERE id = ?', [req.user.id]);
    const ok = await bcrypt.compare(currentPassword, rows[0].password_hash);
    if (!ok) return res.status(400).json({ error: 'Current password is incorrect' });

    const hash = await bcrypt.hash(newPassword, 10);
    await pool.query('UPDATE users SET password_hash = ? WHERE id = ?', [hash, req.user.id]);
    res.json({ message: 'Password updated' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/auth/lookup-name?empId=862 — exact-match employee ID -> name only.
// Used to show "is this you?" on the login screen before authenticating.
// Deliberately returns nothing but a name on exact match; no partial matches, no other fields.
router.get('/lookup-name', async (req, res) => {
  const empId = (req.query.empId || '').trim();
  if (!empId) return res.status(400).json({ error: 'empId required' });

  try {
    const [rows] = await pool.query(
      'SELECT name FROM users WHERE emp_id = ? AND is_active = 1',
      [empId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json({ name: rows[0].name });
  } catch (err) {
    console.error('Lookup error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;