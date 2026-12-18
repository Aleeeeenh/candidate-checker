'use strict';
// Small helpers: HTML escaping, layout, request parsing, CSV.

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Tagged template that escapes every interpolated value unless wrapped in raw().
class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
const raw = s => new Raw(String(s));
function html(strings, ...vals) {
  let out = strings[0];
  vals.forEach((v, i) => {
    if (Array.isArray(v)) out += v.map(x => (x instanceof Raw ? x.s : esc(x))).join('');
    else out += v instanceof Raw ? v.s : esc(v);
    out += strings[i + 1];
  });
  return raw(out);
}

const CSS = `
*{box-sizing:border-box}
body{font-family:Arial,sans-serif;font-size:14px;margin:0;background:#fff;color:#222}
.top{background:#2c3e50;color:#fff;padding:10px 20px}
.top a{color:#fff;margin-right:15px;text-decoration:none}
.top a.on{text-decoration:underline}
.top form{float:right;margin-top:-5px}
.top b{margin-right:25px}
.wrap{padding:15px 20px;max-width:1100px}
h1{font-size:20px}
h2{font-size:16px;margin-top:25px}
table{border-collapse:collapse;width:100%;margin-top:8px}
th,td{border:1px solid #ccc;padding:6px 8px;text-align:left;vertical-align:top}
th{background:#f2f2f2}
input,select,textarea{padding:5px;border:1px solid #aaa;font-size:14px;font-family:Arial,sans-serif}
textarea{width:100%}
button,.btn{padding:5px 12px;border:1px solid #888;background:#eee;cursor:pointer;font-size:14px;color:#222;text-decoration:none;display:inline-block}
.p{background:#2c3e50;color:#fff;border-color:#2c3e50}
.d{color:#c00}
.red{color:#c00}
.green{color:#080}
.grey{color:#777}
.msg{background:#ffffcc;border:1px solid #e6db55;padding:8px;margin-bottom:10px}
.form{width:auto}
.form td{border:none;padding:4px 8px 4px 0}
.form input,.form select{width:300px}
form.inline{display:inline}
`;

function page(title, body, { user, active, flash } = {}) {
  const links = [['/', 'Candidates'], ['/changes', 'Approvals'], ['/import', 'Import'], ['/audit', 'Audit log'], ['/settings', 'Settings']];
  const nav = user ? html`<div class="top"><b>Candidate Check</b>${links.map(([h, t]) => html`<a href="${h}" class="${active === h ? 'on' : ''}">${t}</a>`)}
    <form method="post" action="/logout">${user.name} <button>Logout</button></form></div>` : '';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${CSS}</style></head><body>${nav}<div class="wrap">${flash ? html`<div class="msg">${flash}</div>` : ''}${body}</div></body></html>`;
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function readBody(req, limit = 2e6) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      const s = Buffer.concat(chunks).toString('utf8');
      const type = req.headers['content-type'] || '';
      try {
        if (type.includes('application/json')) resolve(s ? JSON.parse(s) : {});
        else resolve(Object.fromEntries(new URLSearchParams(s)));
      } catch { resolve({}); }
    });
    req.on('error', reject);
  });
}

function parseCSV(text) {
  const rows = []; let row = [], cell = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') inQ = false;
      else cell += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim() !== ''));
}

const csvCell = v => { let s = String(v ?? ''); if (/^[=@]|^[+-](?![\d ])/.test(s)) s = "'" + s; return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
const toCSV = rows => rows.map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';

const fmt = iso => iso ? new Date(iso).toLocaleString('en-IN', { timeZone: process.env.TZ_DISPLAY || 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';

module.exports = { esc, html, raw, page, parseCookies, readBody, parseCSV, toCSV, fmt };
