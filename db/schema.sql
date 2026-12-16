-- ============================================================
-- ProjectPulse Database Schema
-- Compatible with: MySQL 8.0+ / MariaDB 10.5+
-- ============================================================

CREATE DATABASE IF NOT EXISTS projectpulse CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE projectpulse;

-- ── Departments ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS departments (
  id          VARCHAR(36)  PRIMARY KEY DEFAULT (UUID()),
  name        VARCHAR(100) NOT NULL UNIQUE,
  description TEXT,
  is_active   TINYINT(1)   NOT NULL DEFAULT 1,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- ── Users ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
  id            VARCHAR(36)  PRIMARY KEY DEFAULT (UUID()),
  name          VARCHAR(150) NOT NULL,
  email         VARCHAR(255) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  role          ENUM('Admin','Manager','ProjectLeader','User') NOT NULL DEFAULT 'User',
  department    VARCHAR(100),
  emp_id        VARCHAR(50),
  manager_id    VARCHAR(36),
  is_active     TINYINT(1)   NOT NULL DEFAULT 1,
  created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (manager_id) REFERENCES users(id) ON DELETE SET NULL
);

-- ── Projects ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS projects (
  id          VARCHAR(36)  PRIMARY KEY DEFAULT (UUID()),
  name        VARCHAR(200) NOT NULL,
  client_code VARCHAR(50)  NOT NULL,
  description TEXT,
  status      ENUM('Active','OnHold','Completed','Cancelled') NOT NULL DEFAULT 'Active',
  start_date  DATE,
  end_date    DATE,
  alloted_hours DECIMAL(8,2),
  created_by  VARCHAR(36),
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);

-- ── Tasks ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS tasks (
  id               VARCHAR(36)  PRIMARY KEY DEFAULT (UUID()),
  project_id       VARCHAR(36)  NOT NULL,
  name             VARCHAR(200) NOT NULL,
  description      TEXT,
  status           ENUM('Todo','InProgress','Done','Blocked') NOT NULL DEFAULT 'Todo',
  priority         ENUM('Low','Medium','High','Critical')     NOT NULL DEFAULT 'Medium',
  estimated_hours  DECIMAL(6,2),
  start_date       DATE,
  end_date         DATE,
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

-- ── Assignments ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS assignments (
  id          VARCHAR(36) PRIMARY KEY DEFAULT (UUID()),
  task_id     VARCHAR(36) NOT NULL,
  user_id     VARCHAR(36) NOT NULL,
  project_id  VARCHAR(36),
  assigned_by VARCHAR(36),
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_task_user (task_id, user_id),
  FOREIGN KEY (task_id)     REFERENCES tasks(id)    ON DELETE CASCADE,
  FOREIGN KEY (user_id)     REFERENCES users(id)    ON DELETE CASCADE,
  FOREIGN KEY (project_id)  REFERENCES projects(id) ON DELETE SET NULL,
  FOREIGN KEY (assigned_by) REFERENCES users(id)    ON DELETE SET NULL
);

-- ── Time Logs ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS time_logs (
  id         VARCHAR(36)   PRIMARY KEY DEFAULT (UUID()),
  user_id    VARCHAR(36)   NOT NULL,
  task_id    VARCHAR(36)   NOT NULL,
  project_id VARCHAR(36),
  log_date   DATE          NOT NULL,
  hours      DECIMAL(5,2)  NOT NULL CHECK (hours >= 0.25 AND hours <= 24),
  notes      TEXT,
  created_at DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_user_date (user_id, log_date),
  INDEX idx_task      (task_id),
  FOREIGN KEY (user_id)    REFERENCES users(id)    ON DELETE CASCADE,
  FOREIGN KEY (task_id)    REFERENCES tasks(id)    ON DELETE CASCADE,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL
);

-- ── Timesheets ───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS timesheets (
  id               VARCHAR(36) PRIMARY KEY DEFAULT (UUID()),
  user_id          VARCHAR(36) NOT NULL,
  week_start       DATE        NOT NULL,   -- always a Sunday (YYYY-MM-DD)
  status           ENUM('Draft','Submitted','Approved','Rejected') NOT NULL DEFAULT 'Draft',
  submitted_at     DATETIME,
  reviewed_at      DATETIME,
  reviewed_by      VARCHAR(36),
  rejected_reason  TEXT,
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_user_week (user_id, week_start),
  FOREIGN KEY (user_id)     REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (reviewed_by) REFERENCES users(id) ON DELETE SET NULL
);

-- ── Notification State ───────────────────────────────────────
-- Notifications themselves are computed fresh on every request from
-- existing tables (see routes/notifications.js) — nothing about a
-- notification is stored except whether *this user* has read or
-- cleared it. notif_key matches the `key` field the API already
-- generates (e.g. "task-overdue-<task id>", "ts-rejected-<id>").
-- 'cleared' rows are filtered out of the GET response entirely so
-- a dismissed notification never reappears, including after a
-- refresh or a fresh login; 'read' rows are kept but flagged.
CREATE TABLE IF NOT EXISTS notification_state (
  id         VARCHAR(36)  PRIMARY KEY DEFAULT (UUID()),
  user_id    VARCHAR(36)  NOT NULL,
  notif_key  VARCHAR(255) NOT NULL,
  status     ENUM('read','cleared') NOT NULL,
  created_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_user_notif (user_id, notif_key),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- ── Default Departments ──────────────────────────────────────
INSERT IGNORE INTO departments (id, name) VALUES
  (UUID(), 'Engineering'),
  (UUID(), 'Marketing'),
  (UUID(), 'Sales'),
  (UUID(), 'Finance'),
  (UUID(), 'HR'),
  (UUID(), 'Operations'),
  (UUID(), 'Product'),
  (UUID(), 'Design');

-- ── Default Admin User ───────────────────────────────────────
-- Password: admin123 (bcrypt hash — change immediately after first login)
INSERT IGNORE INTO users (id, name, email, password_hash, role, is_active) VALUES (
  UUID(),
  'System Admin',
  'admin@projectpulse.local',
  '$2b$10$92IXUNpkjO0rOQ5byMi.Ye4oKoEa3Ro9llC/.og/at2.uheWG/igi',
  'Admin',
  1
);