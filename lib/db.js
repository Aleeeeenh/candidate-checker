'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const file = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'app.db');
fs.mkdirSync(path.dirname(file), { recursive: true });
const db = new DatabaseSync(file);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS hr_users (
  id INTEGER PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  pass TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'hr',          -- admin | hr
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS hr_sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES hr_users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);
-- Official candidate records. Only HR approval or HR edits change these.
CREATE TABLE IF NOT EXISTS candidates (
  id INTEGER PRIMARY KEY,
  ref TEXT,                                 -- your own candidate / application ID
  name TEXT, email TEXT, phone TEXT, address TEXT, dob TEXT,
  created_by INTEGER REFERENCES hr_users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- One interview per link.
CREATE TABLE IF NOT EXISTS interviews (
  id INTEGER PRIMARY KEY,
  candidate_id INTEGER NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  token TEXT UNIQUE NOT NULL,
  status TEXT NOT NULL DEFAULT 'not_started', -- not_started | checking | interview | completed | cancelled
  state TEXT,                                -- engine state (JSON)
  created_by INTEGER REFERENCES hr_users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  interview_id INTEGER NOT NULL REFERENCES interviews(id) ON DELETE CASCADE,
  who TEXT NOT NULL,                         -- bot | candidate | system
  text TEXT NOT NULL,
  at TEXT NOT NULL
);
-- Candidate-confirmed corrections, held until HR decides.
CREATE TABLE IF NOT EXISTS changes (
  id INTEGER PRIMARY KEY,
  interview_id INTEGER REFERENCES interviews(id) ON DELETE SET NULL,
  candidate_id INTEGER NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  field TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT,
  action TEXT NOT NULL,                      -- corrected | added | confirmed | flagged
  status TEXT NOT NULL,                      -- pending | approved | rejected | needs_review | recorded
  at TEXT NOT NULL,
  reviewed_by INTEGER REFERENCES hr_users(id),
  reviewed_at TEXT,
  note TEXT
);
CREATE TABLE IF NOT EXISTS hr_answers (
  id INTEGER PRIMARY KEY,
  interview_id INTEGER NOT NULL REFERENCES interviews(id) ON DELETE CASCADE,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  candidate_id INTEGER,
  action TEXT NOT NULL,
  detail TEXT
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

const now = () => new Date().toISOString();
const q = (sql) => db.prepare(sql);

function setting(key, fallback) {
  const r = q('SELECT value FROM settings WHERE key=?').get(key);
  return r ? JSON.parse(r.value) : fallback;
}
function setSetting(key, value) {
  q('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value));
}
function audit(actor, candidateId, action, detail = '') {
  q('INSERT INTO audit(at,actor,candidate_id,action,detail) VALUES(?,?,?,?,?)').run(now(), actor, candidateId ?? null, action, detail);
}
function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

const DEFAULT_QUESTIONS = [
  'Tell us a little about yourself and why you are interested in this role.',
  'What is your current or most recent role, and what were your main responsibilities?',
  'What is your notice period, and when could you start?',
  'What are your salary expectations?',
];

module.exports = { db, q, now, setting, setSetting, audit, tx, DEFAULT_QUESTIONS };
