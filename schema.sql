PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  telegram_id INTEGER PRIMARY KEY,
  email TEXT UNIQUE,
  awaiting_email INTEGER NOT NULL DEFAULT 0 CHECK (awaiting_email IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS admins (
  telegram_id INTEGER PRIMARY KEY,
  added_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS petitions (
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES users(telegram_id),
  title TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS petitions_owner_created ON petitions(owner_id, created_at DESC);
CREATE TABLE IF NOT EXISTS inline_candidates (
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES users(telegram_id),
  title TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS inline_candidates_expiry ON inline_candidates(expires_at);
CREATE TABLE IF NOT EXISTS enlistments (
  petition_id TEXT NOT NULL REFERENCES petitions(id),
  user_id INTEGER NOT NULL REFERENCES users(telegram_id),
  email_snapshot TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (petition_id, user_id)
);
CREATE INDEX IF NOT EXISTS enlistments_current ON enlistments(petition_id, active, updated_at, user_id);
CREATE TABLE IF NOT EXISTS rate_limits (
  action TEXT PRIMARY KEY,
  max_requests INTEGER NOT NULL CHECK (max_requests BETWEEN 1 AND 10000),
  window_seconds INTEGER NOT NULL CHECK (window_seconds BETWEEN 1 AND 86400)
);
CREATE TABLE IF NOT EXISTS rate_windows (
  user_id INTEGER NOT NULL,
  action TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  request_count INTEGER NOT NULL,
  PRIMARY KEY (user_id, action)
);
CREATE TABLE IF NOT EXISTS processed_updates (
  update_id INTEGER PRIMARY KEY,
  claimed_at INTEGER NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1))
);
