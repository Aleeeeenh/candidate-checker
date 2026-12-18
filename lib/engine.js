'use strict';
// The interview engine. All checks run on the server; the browser only
// shows messages and sends answers.
const { FIELDS, FIELD, check, checkAll } = require('./validate');
const { q, now, setting, audit, tx, DEFAULT_QUESTIONS } = require('./db');

const MAX_ATTEMPTS = 3;

function load(token) {
  const iv = q('SELECT * FROM interviews WHERE token=?').get(token);
  if (!iv) return null;
  iv.state = iv.state ? JSON.parse(iv.state) : null;
  return iv;
}
function save(iv) {
  q('UPDATE interviews SET state=?, status=? WHERE id=?').run(JSON.stringify(iv.state), iv.status, iv.id);
}
function say(iv, who, text) {
  q('INSERT INTO messages(interview_id,who,text,at) VALUES(?,?,?,?)').run(iv.id, who, text, now());
}
function logChange(iv, field, oldV, newV, action, status) {
  q(`INSERT INTO changes(interview_id,candidate_id,field,old_value,new_value,action,status,at)
     VALUES(?,?,?,?,?,?,?,?)`).run(iv.id, iv.candidate_id, field, oldV ?? '', newV ?? '', action, status, now());
  audit('candidate', iv.candidate_id, `${FIELD[field].L}: ${action}`, `${oldV || '(blank)'} -> ${newV || '(blank)'} [${status}]`);
}

function isExpired(iv) { return new Date(iv.expires_at) < new Date(); }

// First open of the link: look up the record and decide what to ask.
function start(iv) {
  const c = q('SELECT * FROM candidates WHERE id=?').get(iv.candidate_id);
  const rec = Object.fromEntries(FIELDS.map(f => [f.k, c[f.k] ?? '']));
  const st = checkAll(rec);
  const queue = FIELDS.filter(f => st[f.k].s !== 'ok').map(f => f.k);
  iv.state = { rec, st, queue, qi: 0, mode: null, pend: null, quick: [], att: {}, hrIdx: 0,
    questions: setting('hr_questions', DEFAULT_QUESTIONS) };
  iv.status = 'checking';
  q('UPDATE interviews SET started_at=? WHERE id=?').run(now(), iv.id);
  audit('candidate', iv.candidate_id, 'Interview opened', `link #${iv.id}`);

  const first = ['ok', 'incomplete'].includes(st.name.s) ? String(rec.name).trim().split(/\s+/)[0] : 'there';
  say(iv, 'bot', `Hello ${first}. Before the interview we need to check some of your details.`);
  if (!queue.length) {
    say(iv, 'bot', 'All your details are correct.');
    return toInterview(iv);
  }
  say(iv, 'bot', `Please update the following: ${queue.map(k => FIELD[k].l).join(', ')}.`);
  ask(iv);
}

function ask(iv) {
  const s = iv.state, k = s.queue[s.qi];
  if (!k) return finishChecks(iv);
  const r = s.st[k], l = FIELD[k].l, v = s.rec[k];
  s.quick = []; s.mode = 'enter';
  if (r.s === 'missing') say(iv, 'bot', `Please enter your ${l}.`);
  else if (r.s === 'wrong') say(iv, 'bot', `Your ${l} "${v}" is not valid (${r.why}). Please enter the correct ${l}.`);
  else if (r.s === 'incomplete') say(iv, 'bot', `Your ${l} "${v}" is incomplete (${r.why}). Please enter your full ${l}.`);
  else if (r.s === 'unusual') {
    say(iv, 'bot', `Please confirm your ${l}: ${r.n || v} (${r.why}).`);
    s.mode = 'choose';
    s.quick = [{ t: 'Yes, correct', a: 'keep' }];
    if (r.sug) s.quick.push({ t: `Use ${r.sug}`, a: 'use', v: r.sug });
    s.quick.push({ t: 'No, change it', a: 'edit' });
  }
}

function next(iv) { iv.state.qi++; ask(iv); }

function store(iv, value) {
  const s = iv.state, k = s.queue[s.qi], old = s.rec[k];
  const had = String(old ?? '').trim() !== '';
  logChange(iv, k, old, value, had ? 'corrected' : 'added', 'pending');
  s.rec[k] = value;
  s.st[k] = { s: 'updated' };
  say(iv, 'system', `${FIELD[k].L} updated`);
  next(iv);
}

function finishChecks(iv) {
  const s = iv.state;
  say(iv, 'bot', 'Thank you. Your details are updated.');
  toInterview(iv);
}

function toInterview(iv) {
  const s = iv.state;
  say(iv, 'system', 'Details check completed');
  say(iv, 'bot', 'Now please answer a few HR questions.');
  iv.status = 'interview';
  s.quick = [];
  if (!s.questions.length) return complete(iv);
  s.mode = 'hr'; s.hrIdx = 0;
  say(iv, 'bot', s.questions[0]);
}

function complete(iv) {
  iv.status = 'completed'; iv.state.mode = 'done'; iv.state.quick = [];
  say(iv, 'bot', 'Thank you. Interview completed. HR will contact you.');
  q('UPDATE interviews SET completed_at=? WHERE id=?').run(now(), iv.id);
  audit('candidate', iv.candidate_id, 'Interview completed', `link #${iv.id}`);
}

function answer(iv, text) {
  const s = iv.state;
  text = String(text ?? '').trim().slice(0, 2000);
  if (!text) return;
  if (s.mode === 'hr') {
    const qn = s.questions[s.hrIdx];
    say(iv, 'candidate', text);
    q('INSERT INTO hr_answers(interview_id,question,answer,at) VALUES(?,?,?,?)').run(iv.id, qn, text, now());
    s.hrIdx++;
    if (s.hrIdx < s.questions.length) say(iv, 'bot', s.questions[s.hrIdx]);
    else complete(iv);
    return;
  }
  if (s.mode !== 'enter') return;
  const k = s.queue[s.qi];
  say(iv, 'candidate', text);
  const r = check(k, text);
  if (r.s === 'ok') {
    s.pend = r.n; s.mode = 'choose';
    say(iv, 'bot', `You entered: ${r.n}. Is this correct?`);
    s.quick = [{ t: 'Yes', a: 'save' }, { t: 'No', a: 'edit' }];
    return;
  }
  if (r.s === 'unusual') {
    s.pend = r.n; s.mode = 'choose';
    say(iv, 'bot', `You entered: ${r.n} (${r.why}). Is this correct?`);
    s.quick = [{ t: 'Yes', a: 'save' }];
    if (r.sug) s.quick.push({ t: `Use ${r.sug}`, a: 'use', v: r.sug });
    s.quick.push({ t: 'No', a: 'edit' });
    return;
  }
  s.att[k] = (s.att[k] || 0) + 1;
  if (s.att[k] >= MAX_ATTEMPTS) {
    logChange(iv, k, s.rec[k], text, 'flagged', 'needs_review');
    s.st[k] = { s: 'flagged' };
    say(iv, 'bot', `Could not verify your ${FIELD[k].l}. HR will contact you about it.`);
    return next(iv);
  }
  const left = MAX_ATTEMPTS - s.att[k];
  say(iv, 'bot', `${r.why[0].toUpperCase() + r.why.slice(1)}. Please try again (${left} ${left === 1 ? 'try' : 'tries'} left).`);
}

function choose(iv, i) {
  const s = iv.state, opt = s.quick[i];
  if (s.mode !== 'choose' || !opt) return;
  const k = s.queue[s.qi];
  say(iv, 'candidate', opt.t);
  s.quick = [];
  if (opt.a === 'keep') {
    logChange(iv, k, s.rec[k], s.rec[k], 'confirmed', 'recorded');
    s.st[k] = { s: 'confirmed' };
    next(iv);
  } else if (opt.a === 'edit') {
    s.mode = 'enter';
    say(iv, 'bot', `Please enter your ${FIELD[k].l}.`);
  } else if (opt.a === 'use') store(iv, opt.v);
  else if (opt.a === 'save') store(iv, s.pend);
}

// Public view of an interview for the candidate's browser.
function view(iv) {
  const msgs = q('SELECT who,text FROM messages WHERE interview_id=? ORDER BY id').all(iv.id);
  const s = iv.state || {};
  const k = s.queue?.[s.qi];
  return {
    messages: msgs,
    quick: (s.quick || []).map(o => o.t),
    input: s.mode === 'enter' || s.mode === 'hr',
    placeholder: s.mode === 'hr' ? 'Your answer' : k ? FIELD[k].ph : '',
    done: iv.status === 'completed',
    progress: s.mode === 'hr' ? `Question ${s.hrIdx + 1} of ${s.questions.length}` :
      iv.status === 'checking' ? `Step ${Math.min(s.qi + 1, s.queue.length)} of ${s.queue.length}` : '',
  };
}

// Runs one step for the candidate, atomically.
function step(token, body) {
  return tx(() => {
    const iv = load(token);
    if (!iv || iv.status === 'cancelled') return { error: 'Invalid link.' };
    if (isExpired(iv) && iv.status !== 'completed') return { error: 'This link has expired. Please contact HR.' };
    if (!iv.state) start(iv);
    else if (body && iv.status !== 'completed') {
      if (typeof body.choice === 'number') choose(iv, body.choice);
      else if (typeof body.text === 'string') answer(iv, body.text);
    }
    save(iv);
    return view(iv);
  });
}

module.exports = { step };
