'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { q, now, setting, setSetting, audit, tx, DEFAULT_QUESTIONS } = require('./lib/db');
const { FIELDS, FIELD, checkAll } = require('./lib/validate');
const engine = require('./lib/engine');
const { html, raw, page, parseCookies, readBody, parseCSV, toCSV, fmt } = require('./lib/web');

const PORT = +process.env.PORT || 3000;
const LINK_DAYS = +process.env.LINK_DAYS || 7;
const SECURE = process.env.COOKIE_SECURE === '1';
const CANDIDATE_PAGE = fs.readFileSync(path.join(__dirname, 'public', 'interview.html'), 'utf8');

// ---------- auth ----------
function hashPass(p) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(p, salt, 64).toString('hex');
}
function checkPass(p, stored) {
  const [salt, h] = String(stored).split(':');
  if (!salt || !h) return false;
  const a = crypto.scryptSync(p, salt, 64), b = Buffer.from(h, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const token = (n = 24) => crypto.randomBytes(n).toString('base64url');

function currentUser(req) {
  const sid = parseCookies(req).sid;
  if (!sid) return null;
  return q(`SELECT u.* FROM hr_sessions s JOIN hr_users u ON u.id=s.user_id WHERE s.token=? AND s.expires_at>?`).get(sid, now()) || null;
}
function startSession(res, userId) {
  const t = token();
  q('INSERT INTO hr_sessions(token,user_id,expires_at) VALUES(?,?,?)').run(t, userId, new Date(Date.now() + 12 * 3600e3).toISOString());
  res.setHeader('Set-Cookie', `sid=${t}; HttpOnly; SameSite=Lax; Path=/; Max-Age=43200${SECURE ? '; Secure' : ''}`);
}
const loginFails = new Map();

// ---------- responses ----------
function send(res, code, body, type = 'text/html; charset=utf-8', extra = {}) {
  res.writeHead(code, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin', 'Cache-Control': 'no-store', ...extra });
  res.end(body);
}
const redirect = (res, to) => { res.writeHead(303, { Location: to }); res.end(); };
const json = (res, code, obj) => send(res, code, JSON.stringify(obj), 'application/json');
const notFound = (res, user) => send(res, 404, page('Not found', '<h1>Not found</h1>', { user }));

function baseUrl(req) {
  if (process.env.BASE_URL) return process.env.BASE_URL.replace(/\/$/, '');
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${req.headers.host}`;
}

// ---------- candidate status ----------
function summary(c) {
  const st = checkAll(c);
  const issues = FIELDS.filter(f => st[f.k].s !== 'ok').length;
  const iv = q('SELECT * FROM interviews WHERE candidate_id=? AND status!=? ORDER BY id DESC LIMIT 1').get(c.id, 'cancelled');
  const pending = q(`SELECT COUNT(*) n FROM changes WHERE candidate_id=? AND status='pending'`).get(c.id).n;
  const review = q(`SELECT COUNT(*) n FROM changes WHERE candidate_id=? AND status='needs_review'`).get(c.id).n;
  let status = 'No link';
  if (iv) {
    const expired = new Date(iv.expires_at) < new Date() && iv.status !== 'completed';
    status = expired ? 'Link expired' : IV_STATUS[iv.status];
  }
  return { st, issues, iv, pending, review, status };
}
const STATUS_TEXT = { ok: 'OK', missing: 'Missing', wrong: 'Invalid', incomplete: 'Incomplete', unusual: 'Confirm' };

// ---------- pages ----------
function candidatesPage(req, user, url, flash) {
  const term = (url.searchParams.get('q') || '').trim();
  const filter = url.searchParams.get('f') || '';
  const like = `%${term}%`;
  let rows = q(`SELECT * FROM candidates WHERE ?='' OR name LIKE ? OR email LIKE ? OR phone LIKE ? OR ref LIKE ? ORDER BY id DESC LIMIT 500`)
    .all(term, like, like, like, like).map(c => ({ c, s: summary(c) }));
  if (filter === 'issues') rows = rows.filter(r => r.s.issues);
  if (filter === 'review') rows = rows.filter(r => r.s.pending || r.s.review);
  if (filter === 'done') rows = rows.filter(r => r.s.status === 'Completed');
  const body = html`
    <h1>Candidates</h1>
    <p><a class="btn p" href="/candidates/new">+ Add Candidate</a></p>
    <form method="get" action="/">
      <input name="q" value="${term}" placeholder="Search">
      <select name="f">
        ${[['', 'All'], ['issues', 'Details to check'], ['review', 'Pending approval'], ['done', 'Completed']].map(([v, t]) => html`<option value="${v}" ${raw(v === filter ? 'selected' : '')}>${t}</option>`)}
      </select>
      <button>Search</button>
    </form>
    <table>
      <tr><th>#</th><th>ID</th><th>Name</th><th>Email</th><th>Details</th><th>Interview</th><th>Approvals</th></tr>
      ${rows.length ? rows.map(({ c, s }) => html`<tr>
        <td>${c.id}</td><td>${c.ref}</td>
        <td><a href="/candidates/${c.id}">${c.name || '(no name)'}</a></td>
        <td>${c.email}</td>
        <td class="${s.issues ? 'red' : 'green'}">${s.issues ? `${s.issues} to check` : 'OK'}</td>
        <td>${s.status}</td>
        <td class="${s.pending || s.review ? 'red' : ''}">${[s.pending && `${s.pending} pending`, s.review && `${s.review} flagged`].filter(Boolean).join(', ') || '-'}</td></tr>`) : html`<tr><td colspan="7">No candidates found.</td></tr>`}
    </table>`;
  return page('Candidates', body, { user, active: '/', flash });
}

function candidateForm(c = {}, action, label) {
  return html`<form method="post" action="${action}"><table class="form">
    <tr><td>Candidate ID</td><td><input name="ref" value="${c.ref || ''}"></td></tr>
    ${FIELDS.map(f => html`<tr><td>${f.L}</td><td><input name="${f.k}" value="${c[f.k] || ''}" placeholder="${f.ph}"></td></tr>`)}
    <tr><td></td><td><button class="p">${label}</button></td></tr></table></form>`;
}

function candidatePage(req, user, c, flash) {
  const s = summary(c);
  const ivs = q('SELECT * FROM interviews WHERE candidate_id=? ORDER BY id DESC').all(c.id);
  const ch = q(`SELECT ch.*, u.name reviewer FROM changes ch LEFT JOIN hr_users u ON u.id=ch.reviewed_by WHERE candidate_id=? ORDER BY ch.id DESC`).all(c.id);
  const base = baseUrl(req);
  const body = html`
    <p><a href="/">&lt; Back</a></p>
    <h1>${c.name || '(no name)'} ${c.ref ? `(${c.ref})` : ''}</h1>
    <p>Interview status: <b>${s.status}</b></p>

    <h2>Details</h2>
    <table>
      <tr><th>Field</th><th>Value</th><th>Status</th><th>Remarks</th></tr>
      ${FIELDS.map(f => { const r = s.st[f.k]; return html`<tr>
        <td>${f.L}</td><td>${c[f.k]}</td>
        <td class="${r.s === 'ok' ? 'green' : 'red'}">${STATUS_TEXT[r.s]}</td>
        <td>${r.why || ''}</td></tr>`; })}
    </table>

    <h2>Interview Links</h2>
    <form method="post" action="/candidates/${c.id}/interviews"><button class="p">Generate Link</button></form>
    ${ivs.length ? html`<table>
      <tr><th>Link</th><th>Status</th><th>Created</th><th>Expires</th><th>Action</th></tr>
      ${ivs.map(iv => { const url = `${base}/i/${iv.token}`; const exp = new Date(iv.expires_at) < new Date() && iv.status !== 'completed'; return html`<tr>
        <td><input value="${url}" readonly size="45" onclick="this.select()"></td>
        <td>${iv.status === 'cancelled' ? 'Cancelled' : exp ? 'Expired' : IV_STATUS[iv.status]}</td>
        <td>${fmt(iv.created_at)}</td><td>${fmt(iv.expires_at)}</td>
        <td><a href="/interviews/${iv.id}">View</a>
          ${iv.status !== 'completed' && iv.status !== 'cancelled' ? html` | <form method="post" action="/interviews/${iv.id}/cancel" class="inline"><button class="d">Cancel</button></form>` : ''}</td></tr>`; })}
    </table>` : ''}

    <h2>Changes</h2>
    ${ch.length ? html`
      ${ch.some(x => x.status === 'pending') ? html`<form method="post" action="/candidates/${c.id}/approve-all"><button>Approve All</button></form>` : ''}
      ${changeTable(ch)}` : html`<p class="grey">No changes.</p>`}

    <h2>Edit Details</h2>
    ${candidateForm(c, `/candidates/${c.id}`, 'Save')}
    ${user.role === 'admin' ? html`<form method="post" action="/candidates/${c.id}/delete" onsubmit="return confirm('Delete this candidate?')" style="margin-top:20px"><button class="d">Delete Candidate</button></form>` : ''}`;
  return page(c.name || 'Candidate', body, { user, active: '/', flash });
}

const IV_STATUS = { not_started: 'Not opened', checking: 'Checking details', interview: 'In interview', completed: 'Completed', cancelled: 'Cancelled' };
const CH_STATUS = { pending: 'Pending', approved: 'Approved', rejected: 'Rejected', needs_review: 'Needs review', recorded: 'Confirmed' };
function changeTable(list, withName) {
  return html`<table>
    <tr>${withName ? html`<th>Candidate</th>` : ''}<th>Field</th><th>Old Value</th><th>New Value</th><th>Type</th><th>Status</th><th>Date</th><th>Action</th></tr>
    ${list.map(x => html`<tr>
      ${withName ? html`<td><a href="/candidates/${x.candidate_id}">${x.cname || '(no name)'}</a></td>` : ''}
      <td>${FIELD[x.field]?.L || x.field}</td><td>${x.old_value}</td><td>${x.new_value}</td><td>${x.action}</td>
      <td class="${x.status === 'pending' || x.status === 'needs_review' ? 'red' : ''}">${CH_STATUS[x.status]}${x.reviewer ? ` by ${x.reviewer}` : ''}${x.note ? html`<br><span class="grey">${x.note}</span>` : ''}</td>
      <td>${fmt(x.reviewed_at || x.at)}</td>
      <td>${x.status === 'pending' ? html`
        <form method="post" action="/changes/${x.id}/approve" class="inline"><button class="p">Approve</button></form>
        <form method="post" action="/changes/${x.id}/reject" class="inline"><button>Reject</button></form>` : ''}</td></tr>`)}
  </table>`;
}

function reviewPage(user, flash) {
  const rows = q(`SELECT ch.*, c.name cname FROM changes ch JOIN candidates c ON c.id=ch.candidate_id
    WHERE ch.status IN ('pending','needs_review') ORDER BY ch.id`).all();
  const body = html`<h1>Approvals</h1>
    <p class="grey">Record is updated only after approval. "Needs review" means the candidate failed 3 times, call them and edit the details manually.</p>
    ${rows.length ? changeTable(rows, true) : html`<p>Nothing pending.</p>`}`;
  return page('Approvals', body, { user, active: '/changes', flash });
}

function transcriptPage(user, iv) {
  const c = q('SELECT * FROM candidates WHERE id=?').get(iv.candidate_id);
  const msgs = q('SELECT * FROM messages WHERE interview_id=? ORDER BY id').all(iv.id);
  const ans = q('SELECT * FROM hr_answers WHERE interview_id=? ORDER BY id').all(iv.id);
  const body = html`<p><a href="/candidates/${c.id}">&lt; Back</a></p>
    <h1>Interview - ${c.name || ''}</h1>
    <p>Status: ${IV_STATUS[iv.status]}<br>Started: ${fmt(iv.started_at) || '-'}<br>Completed: ${fmt(iv.completed_at) || '-'}</p>
    <h2>HR Answers</h2>
    ${ans.length ? html`<table><tr><th>Question</th><th>Answer</th></tr>${ans.map(a => html`<tr><td>${a.question}</td><td>${a.answer}</td></tr>`)}</table>` : html`<p class="grey">No answers yet.</p>`}
    <h2>Chat</h2>
    ${msgs.length ? html`<table><tr><th>Time</th><th>From</th><th>Message</th></tr>${msgs.map(m => html`<tr><td>${fmt(m.at)}</td><td>${m.who === 'bot' ? 'Bot' : m.who === 'candidate' ? 'Candidate' : 'System'}</td><td>${m.text}</td></tr>`)}</table>` : html`<p class="grey">Candidate has not opened the link yet.</p>`}`;
  return page('Interview', body, { user, active: '/' });
}

function importPage(user, flash, text = '') {
  const body = html`<h1>Import Candidates (CSV)</h1>
    <p>Columns: id, name, email, phone, address, dob</p>
    <form method="post" action="/import">
      <p><input type="file" id="file" accept=".csv"></p>
      <textarea name="csv" id="csv" rows="12" placeholder="id,name,email,phone,address,dob">${text}</textarea>
      <p><button class="p">Import</button> <a class="btn" href="/export/candidates.csv">Export CSV</a></p>
    </form>
    <script>document.getElementById('file').onchange=function(e){var r=new FileReader();r.onload=function(){document.getElementById('csv').value=r.result};r.readAsText(e.target.files[0])}</script>`;
  return page('Import', body, { user, active: '/import', flash });
}

function auditPage(user, url) {
  const pageNo = Math.max(1, +url.searchParams.get('p') || 1);
  const rows = q(`SELECT a.*, c.name cname FROM audit a LEFT JOIN candidates c ON c.id=a.candidate_id ORDER BY a.id DESC LIMIT 200 OFFSET ?`).all((pageNo - 1) * 200);
  const body = html`<h1>Audit Log</h1>
    <p><a class="btn" href="/export/audit.csv">Download Audit CSV</a> <a class="btn" href="/export/changes.csv">Download Changes CSV</a></p>
    <table><tr><th>Date</th><th>User</th><th>Candidate</th><th>Action</th><th>Details</th></tr>
    ${rows.map(a => html`<tr><td>${fmt(a.at)}</td><td>${a.actor}</td><td>${a.candidate_id ? html`<a href="/candidates/${a.candidate_id}">${a.cname || '#' + a.candidate_id}</a>` : ''}</td><td>${a.action}</td><td>${a.detail}</td></tr>`)}
    </table>
    <p>${pageNo > 1 ? html`<a href="/audit?p=${pageNo - 1}">&lt; Prev</a> ` : ''}${rows.length === 200 ? html`<a href="/audit?p=${pageNo + 1}">Next &gt;</a>` : ''}</p>`;
  return page('Audit Log', body, { user, active: '/audit' });
}

function settingsPage(user, flash) {
  const qs = setting('hr_questions', DEFAULT_QUESTIONS);
  const users = q('SELECT id,email,name,role FROM hr_users ORDER BY id').all();
  const body = html`<h1>Settings</h1>
    <h2>HR Questions (one per line)</h2>
    <form method="post" action="/settings/questions"><textarea name="questions" rows="8">${qs.join('\n')}</textarea><p><button class="p">Save</button></p></form>

    <h2>Change Password</h2>
    <form method="post" action="/settings/password"><table class="form">
      <tr><td>Current password</td><td><input type="password" name="current" required></td></tr>
      <tr><td>New password</td><td><input type="password" name="password" minlength="10" required></td></tr>
      <tr><td></td><td><button class="p">Change</button></td></tr></table></form>

    ${user.role === 'admin' ? html`<h2>Users</h2>
      <table><tr><th>Name</th><th>Email</th><th>Role</th><th>Action</th></tr>
      ${users.map(u => html`<tr><td>${u.name}</td><td>${u.email}</td><td>${u.role}</td><td>${u.id !== user.id ? html`<form method="post" action="/settings/users/${u.id}/delete" class="inline" onsubmit="return confirm('Remove user?')"><button class="d">Remove</button></form>` : ''}</td></tr>`)}
      </table>
      <h2>Add User</h2>
      <form method="post" action="/settings/users"><table class="form">
        <tr><td>Name</td><td><input name="name" required></td></tr>
        <tr><td>Email</td><td><input type="email" name="email" required></td></tr>
        <tr><td>Password</td><td><input type="password" name="password" minlength="10" required></td></tr>
        <tr><td>Role</td><td><select name="role"><option value="hr">HR</option><option value="admin">Admin</option></select></td></tr>
        <tr><td></td><td><button class="p">Add</button></td></tr></table></form>` : ''}`;
  return page('Settings', body, { user, active: '/settings', flash });
}

function authPage(title, action, extra = '', error = '') {
  return page(title, html`<div style="width:320px;margin:80px auto;border:1px solid #ccc;padding:20px">
    <h1>${title}</h1>
    ${error ? html`<p class="red">${error}</p>` : ''}
    <form method="post" action="${action}">${raw(extra)}
      <p>Email<br><input type="email" name="email" required style="width:100%"></p>
      <p>Password<br><input type="password" name="password" required style="width:100%"></p>
      <button class="p">${action === '/setup' ? 'Create Account' : 'Login'}</button></form></div>`);
}

// ---------- actions ----------
const cleanRec = b => Object.fromEntries([['ref', String(b.ref ?? '').trim().slice(0, 100)], ...FIELDS.map(f => [f.k, String(b[f.k] ?? '').trim().slice(0, 500)])]);

function createCandidate(rec, user, how) {
  const t = now();
  const r = q(`INSERT INTO candidates(ref,name,email,phone,address,dob,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`)
    .run(rec.ref, rec.name, rec.email, rec.phone, rec.address, rec.dob, user.id, t, t);
  audit(user.email, Number(r.lastInsertRowid), 'Candidate created', how);
  return Number(r.lastInsertRowid);
}

function approveChange(x, user) {
  const c = q('SELECT * FROM candidates WHERE id=?').get(x.candidate_id);
  let note = null;
  if ((c[x.field] ?? '') !== (x.old_value ?? '')) note = `Value was changed to "${c[x.field] || 'blank'}" before approval`;
  q(`UPDATE candidates SET ${x.field}=?, updated_at=? WHERE id=?`).run(x.new_value, now(), x.candidate_id);
  q(`UPDATE changes SET status='approved', reviewed_by=?, reviewed_at=?, note=? WHERE id=?`).run(user.id, now(), note, x.id);
  audit(user.email, x.candidate_id, `${FIELD[x.field].L}: change approved`, `${c[x.field] || '(blank)'} -> ${x.new_value}`);
}

const HEADER_MAP = { id: 'ref', ref: 'ref', 'candidate id': 'ref', 'application id': 'ref', name: 'name', 'full name': 'name',
  email: 'email', 'email address': 'email', phone: 'phone', mobile: 'phone', 'mobile number': 'phone', 'phone number': 'phone',
  address: 'address', dob: 'dob', 'date of birth': 'dob', birthdate: 'dob' };

// ---------- router ----------
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const m = (re) => p.match(re);
  const method = req.method;

  // Candidate interview (no login; the long random token is the key)
  let mm;
  if ((mm = m(/^\/i\/([\w-]{20,64})$/)) && method === 'GET') return send(res, 200, CANDIDATE_PAGE);
  if ((mm = m(/^\/api\/i\/([\w-]{20,64})$/))) {
    const body = method === 'POST' ? await readBody(req, 1e4) : null;
    const out = engine.step(mm[1], body);
    return json(res, out.error ? 410 : 200, out);
  }
  if (p === '/health') return json(res, 200, { ok: true });

  // Basic CSRF defence for HR forms: same-origin POSTs only.
  if (method === 'POST') {
    const origin = req.headers.origin;
    let ok = true;
    if (origin) { try { ok = new URL(origin).host === req.headers.host; } catch { ok = false; } }
    if (!ok) return send(res, 403, 'Forbidden', 'text/plain');
  }

  const hasUsers = q('SELECT COUNT(*) n FROM hr_users').get().n > 0;
  if (!hasUsers) {
    if (p === '/setup' && method === 'POST') {
      const b = await readBody(req);
      const email = String(b.email || '').trim().toLowerCase();
      if (!email || String(b.password || '').length < 10) return send(res, 400, authPage('Create Admin Account', '/setup', html`<p>Name<br><input name="name" required style="width:100%"></p>`.s, 'Password must be at least 10 characters.'));
      const r = q('INSERT INTO hr_users(email,name,pass,role,created_at) VALUES(?,?,?,?,?)').run(email, String(b.name || email).trim(), hashPass(b.password), 'admin', now());
      audit(email, null, 'Admin account created');
      startSession(res, Number(r.lastInsertRowid));
      return redirect(res, '/');
    }
    if (p === '/setup') return send(res, 200, authPage('Create Admin Account', '/setup', html`<p>Name<br><input name="name" required style="width:100%"></p>`.s));
    return redirect(res, '/setup');
  }

  if (p === '/login' && method === 'POST') {
    const ip = req.socket.remoteAddress;
    const f = loginFails.get(ip) || { n: 0, t: 0 };
    if (f.n >= 8 && Date.now() - f.t < 15 * 60e3) return send(res, 429, authPage('Login', '/login', '', 'Too many attempts. Try after 15 minutes.'));
    const b = await readBody(req);
    const u = q('SELECT * FROM hr_users WHERE email=?').get(String(b.email || '').trim().toLowerCase());
    if (!u || !checkPass(String(b.password || ''), u.pass)) {
      loginFails.set(ip, { n: f.n + 1, t: Date.now() });
      return send(res, 401, authPage('Login', '/login', '', 'Invalid email or password.'));
    }
    loginFails.delete(ip);
    startSession(res, u.id);
    audit(u.email, null, 'Signed in');
    return redirect(res, '/');
  }
  if (p === '/login') return send(res, 200, authPage('Login', '/login'));

  const user = currentUser(req);
  if (!user) return redirect(res, '/login');

  if (p === '/logout' && method === 'POST') {
    q('DELETE FROM hr_sessions WHERE token=?').run(parseCookies(req).sid);
    res.setHeader('Set-Cookie', 'sid=; Path=/; Max-Age=0');
    return redirect(res, '/login');
  }

  const flash = url.searchParams.get('msg') || '';

  if (p === '/' && method === 'GET') return send(res, 200, candidatesPage(req, user, url, flash));
  if (p === '/candidates/new') return send(res, 200, page('Add Candidate', html`<p><a href="/">&lt; Back</a></p><h1>Add Candidate</h1>${candidateForm({}, '/candidates', 'Save')}`, { user, active: '/' }));
  if (p === '/candidates' && method === 'POST') {
    const id = createCandidate(cleanRec(await readBody(req)), user, 'Added manually');
    return redirect(res, `/candidates/${id}?msg=Candidate added`);
  }

  if ((mm = m(/^\/candidates\/(\d+)(\/[\w-]+)?$/))) {
    const c = q('SELECT * FROM candidates WHERE id=?').get(+mm[1]);
    if (!c) return notFound(res, user);
    const sub = mm[2] || '';
    if (!sub && method === 'GET') return send(res, 200, candidatePage(req, user, c, flash));
    if (!sub && method === 'POST') {
      const rec = cleanRec(await readBody(req));
      const diffs = ['ref', ...FIELDS.map(f => f.k)].filter(k => (c[k] ?? '') !== rec[k]);
      if (diffs.length) {
        tx(() => {
          q('UPDATE candidates SET ref=?,name=?,email=?,phone=?,address=?,dob=?,updated_at=? WHERE id=?').run(rec.ref, rec.name, rec.email, rec.phone, rec.address, rec.dob, now(), c.id);
          for (const k of diffs) audit(user.email, c.id, `${FIELD[k]?.L || 'ID'}: edited by HR`, `${c[k] || '(blank)'} -> ${rec[k] || '(blank)'}`);
          // A flagged field that HR has now fixed is closed.
          for (const k of diffs) q(`UPDATE changes SET status='rejected', reviewed_by=?, reviewed_at=?, note='Closed, edited by HR' WHERE candidate_id=? AND field=? AND status IN ('needs_review','pending')`).run(user.id, now(), c.id, k);
        });
      }
      return redirect(res, `/candidates/${c.id}?msg=${encodeURIComponent(diffs.length ? 'Record saved' : 'No changes')}`);
    }
    if (sub === '/interviews' && method === 'POST') {
      const t = token();
      q('INSERT INTO interviews(candidate_id,token,created_by,created_at,expires_at) VALUES(?,?,?,?,?)').run(c.id, t, user.id, now(), new Date(Date.now() + LINK_DAYS * 864e5).toISOString());
      audit(user.email, c.id, 'Interview link created', `valid ${LINK_DAYS} days`);
      return redirect(res, `/candidates/${c.id}?msg=${encodeURIComponent('Link generated. Copy and send it to the candidate.')}`);
    }
    if (sub === '/approve-all' && method === 'POST') {
      const list = q(`SELECT * FROM changes WHERE candidate_id=? AND status='pending' ORDER BY id`).all(c.id);
      tx(() => list.forEach(x => approveChange(x, user)));
      return redirect(res, `/candidates/${c.id}?msg=${list.length} change(s) approved`);
    }
    if (sub === '/delete' && method === 'POST') {
      if (user.role !== 'admin') return send(res, 403, page('Not allowed', '<h1>Only admin can delete</h1>', { user }));
      tx(() => { audit(user.email, null, 'Candidate deleted', `#${c.id} ${c.name || ''}`); q('DELETE FROM candidates WHERE id=?').run(c.id); });
      return redirect(res, '/?msg=Candidate deleted');
    }
    return notFound(res, user);
  }

  if ((mm = m(/^\/interviews\/(\d+)(\/cancel)?$/))) {
    const iv = q('SELECT * FROM interviews WHERE id=?').get(+mm[1]);
    if (!iv) return notFound(res, user);
    if (mm[2] && method === 'POST') {
      q(`UPDATE interviews SET status='cancelled' WHERE id=? AND status!='completed'`).run(iv.id);
      audit(user.email, iv.candidate_id, 'Interview link cancelled', `link #${iv.id}`);
      return redirect(res, `/candidates/${iv.candidate_id}?msg=Link cancelled`);
    }
    return send(res, 200, transcriptPage(user, iv));
  }

  if ((mm = m(/^\/changes\/(\d+)\/(approve|reject)$/)) && method === 'POST') {
    const x = q('SELECT * FROM changes WHERE id=?').get(+mm[1]);
    if (!x) return notFound(res, user);
    if (x.status === 'pending') {
      if (mm[2] === 'approve') tx(() => approveChange(x, user));
      else {
        q(`UPDATE changes SET status='rejected', reviewed_by=?, reviewed_at=? WHERE id=?`).run(user.id, now(), x.id);
        audit(user.email, x.candidate_id, `${FIELD[x.field].L}: change rejected`, `${x.new_value} not applied`);
      }
    }
    const back = (req.headers.referer || '').includes('/changes') ? '/changes' : `/candidates/${x.candidate_id}`;
    return redirect(res, `${back}?msg=${mm[2] === 'approve' ? 'Change approved' : 'Change rejected'}`);
  }
  if (p === '/changes') return send(res, 200, reviewPage(user, flash));

  if (p === '/import' && method === 'POST') {
    const b = await readBody(req, 5e6);
    const rows = parseCSV(String(b.csv || ''));
    if (rows.length < 2) return send(res, 400, importPage(user, 'CSV is empty.', b.csv));
    const cols = rows[0].map(h => HEADER_MAP[h.trim().toLowerCase()] || null);
    if (!cols.includes('name') && !cols.includes('email')) return send(res, 400, importPage(user, 'name or email column not found.', b.csv));
    const recs = rows.slice(1).map(r => { const o = {}; cols.forEach((k, i) => { if (k) o[k] = r[i] ?? ''; }); return cleanRec(o); });
    tx(() => recs.forEach(r => createCandidate(r, user, 'Imported from CSV')));
    return redirect(res, `/?msg=${recs.length} candidate(s) imported`);
  }
  if (p === '/import') return send(res, 200, importPage(user, flash));

  if (p === '/audit') return send(res, 200, auditPage(user, url));
  const csvOut = (name, rows) => send(res, 200, toCSV(rows), 'text/csv; charset=utf-8', { 'Content-Disposition': `attachment; filename="${name}"` });
  if (p === '/export/audit.csv') return csvOut('audit-log.csv', [['Time', 'By', 'Candidate ID', 'Action', 'Detail'],
    ...q('SELECT * FROM audit ORDER BY id').all().map(a => [a.at, a.actor, a.candidate_id ?? '', a.action, a.detail])]);
  if (p === '/export/changes.csv') return csvOut('changes.csv', [['Time', 'Candidate', 'Field', 'Before', 'After', 'Action', 'Status', 'Reviewed by', 'Reviewed at', 'Note'],
    ...q(`SELECT ch.*, c.name cname, u.email rev FROM changes ch JOIN candidates c ON c.id=ch.candidate_id LEFT JOIN hr_users u ON u.id=ch.reviewed_by ORDER BY ch.id`).all()
      .map(x => [x.at, x.cname, FIELD[x.field]?.L, x.old_value, x.new_value, x.action, CH_STATUS[x.status], x.rev || '', x.reviewed_at || '', x.note || ''])]);
  if (p === '/export/candidates.csv') return csvOut('candidates.csv', [['id', 'name', 'email', 'phone', 'address', 'dob'],
    ...q('SELECT * FROM candidates ORDER BY id').all().map(c => [c.ref, c.name, c.email, c.phone, c.address, c.dob])]);

  if (p === '/settings' && method === 'GET') return send(res, 200, settingsPage(user, flash));
  if (p === '/settings/questions' && method === 'POST') {
    const b = await readBody(req);
    const list = String(b.questions || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(0, 30);
    setSetting('hr_questions', list);
    audit(user.email, null, 'HR questions updated', `${list.length} question(s)`);
    return redirect(res, '/settings?msg=Questions saved');
  }
  if (p === '/settings/password' && method === 'POST') {
    const b = await readBody(req);
    if (!checkPass(String(b.current || ''), user.pass)) return redirect(res, '/settings?msg=Current password is wrong');
    if (String(b.password || '').length < 10) return redirect(res, '/settings?msg=New password must be at least 10 characters');
    q('UPDATE hr_users SET pass=? WHERE id=?').run(hashPass(b.password), user.id);
    q('DELETE FROM hr_sessions WHERE user_id=? AND token!=?').run(user.id, parseCookies(req).sid);
    audit(user.email, null, 'Password changed');
    return redirect(res, '/settings?msg=Password changed');
  }
  if (p === '/settings/users' && method === 'POST' && user.role === 'admin') {
    const b = await readBody(req);
    const email = String(b.email || '').trim().toLowerCase();
    if (!email || String(b.password || '').length < 10) return redirect(res, '/settings?msg=Enter an email and a password of at least 10 characters');
    if (q('SELECT 1 FROM hr_users WHERE email=?').get(email)) return redirect(res, '/settings?msg=That email already has an account');
    q('INSERT INTO hr_users(email,name,pass,role,created_at) VALUES(?,?,?,?,?)').run(email, String(b.name || email).trim(), hashPass(b.password), b.role === 'admin' ? 'admin' : 'hr', now());
    audit(user.email, null, 'HR user added', `${email} (${b.role === 'admin' ? 'admin' : 'hr'})`);
    return redirect(res, '/settings?msg=User added');
  }
  if ((mm = m(/^\/settings\/users\/(\d+)\/delete$/)) && method === 'POST' && user.role === 'admin') {
    const u = q('SELECT * FROM hr_users WHERE id=?').get(+mm[1]);
    if (u && u.id !== user.id) {
      q('UPDATE candidates SET created_by=NULL WHERE created_by=?').run(u.id);
      q('UPDATE interviews SET created_by=NULL WHERE created_by=?').run(u.id);
      q('UPDATE changes SET reviewed_by=NULL WHERE reviewed_by=?').run(u.id);
      q('DELETE FROM hr_users WHERE id=?').run(u.id);
      audit(user.email, null, 'HR user removed', u.email);
    }
    return redirect(res, '/settings?msg=User removed');
  }

  return notFound(res, user);
}

http.createServer((req, res) => {
  handle(req, res).catch(err => {
    console.error(err);
    if (!res.headersSent) send(res, 500, 'Server error', 'text/plain');
  });
}).listen(PORT, () => console.log(`Candidate detail check running on http://localhost:${PORT}`));
