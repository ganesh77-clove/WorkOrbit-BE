'use strict';
const mysql = require('mysql2/promise');

const pool = mysql.createPool({
  host:               process.env.DB_HOST     || 'localhost',
  port:               parseInt(process.env.DB_PORT || '3306'),
  database:           process.env.DB_NAME     || 'projectpulse',
  user:               process.env.DB_USER     || 'pp_user',
  password:           process.env.DB_PASSWORD || '',
  waitForConnections: true,
  connectionLimit:    20,
  queueLimit:         0,
  timezone:           '+00:00',
  charset:            'utf8mb4',
});

// The driver above is told to treat every DATETIME value as UTC ("timezone: '+00:00'").
// That's only true if the MySQL *session* actually writes/reads in UTC too — by default
// MySQL uses the host OS's local timezone (e.g. IST) for CURRENT_TIMESTAMP/NOW(), which
// caused timestamps like "Assigned At" to be off by the local UTC offset (e.g. showing
// ~5:30 hours ahead for IST). Forcing each connection's session time_zone to UTC keeps
// what's written and what's read consistent with the driver setting above.
pool.on('connection', (connection) => {
  connection.query("SET time_zone = '+00:00'");
});

// Test connection on startup
pool.getConnection()
  .then(conn => { console.log('✅ MySQL connected'); conn.release(); })
  .catch(err  => { console.error('❌ MySQL connection failed:', err.message); process.exit(1); });

module.exports = pool;