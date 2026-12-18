'use strict';
// Field rules. Each check returns { s, why?, n?, sug? }
//   s:   ok | missing | wrong | incomplete | unusual
//   why: short reason
//   n:   normalised value to store
//   sug: suggested correction (email typos)

const FIELDS = [
  { k: 'name', l: 'full name', L: 'Full name', ph: 'First and last name' },
  { k: 'email', l: 'email', L: 'Email', ph: 'name@example.com' },
  { k: 'phone', l: 'mobile number', L: 'Mobile number', ph: '10-digit mobile number' },
  { k: 'address', l: 'address', L: 'Address', ph: 'House, street, area, city, PIN' },
  { k: 'dob', l: 'date of birth', L: 'Date of birth', ph: 'DD/MM/YYYY' },
];
const FIELD = Object.fromEntries(FIELDS.map(f => [f.k, f]));

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const TYPO = {
  'gmial.com': 'gmail.com', 'gamil.com': 'gmail.com', 'gmai.com': 'gmail.com', 'gmal.com': 'gmail.com',
  'gmail.co': 'gmail.com', 'gmail.con': 'gmail.com', 'yaho.com': 'yahoo.com', 'yahoo.co': 'yahoo.com',
  'hotmal.com': 'hotmail.com', 'outlok.com': 'outlook.com', 'redifmail.com': 'rediffmail.com',
};
const THROWAWAY = ['example.com', 'test.com', 'mailinator.com', 'abc.com', 'xyz.com'];
const PLACEHOLDERS = ['test', 'na', 'n/a', 'abc', 'xyz', 'asdf', 'none', 'null', 'nil', 'xxx', 'candidate', 'name', '-'];

const C = {
  name(v) {
    if (PLACEHOLDERS.includes(v.toLowerCase())) return { s: 'wrong', why: 'not a real name' };
    if (/\d/.test(v)) return { s: 'wrong', why: 'contains numbers' };
    if (/[^\p{L}\s.'-]/u.test(v)) return { s: 'wrong', why: 'contains symbols' };
    const n = v.replace(/\s+/g, ' ').split(' ').map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
    if (n.replace(/[^\p{L}]/gu, '').length < 2) return { s: 'wrong', why: 'too short' };
    if (n.split(' ').length < 2) return { s: 'incomplete', why: 'only first name given, need full name', n };
    return { s: 'ok', n };
  },
  email(v) {
    const e = v.toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(e)) return { s: 'wrong', why: 'invalid email format' };
    const d = e.split('@')[1];
    if (TYPO[d]) return { s: 'unusual', why: `did you mean ${TYPO[d]}?`, n: e, sug: e.split('@')[0] + '@' + TYPO[d] };
    if (THROWAWAY.includes(d)) return { s: 'unusual', why: 'test email domain', n: e };
    return { s: 'ok', n: e };
  },
  phone(v) {
    if (/[a-z]/i.test(v)) return { s: 'wrong', why: 'contains letters' };
    let d = v.replace(/\D/g, '');
    if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
    else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
    if (d.length !== 10) return { s: 'wrong', why: `${d.length} digits, need 10 digits` };
    if (!/^[6-9]/.test(d)) return { s: 'wrong', why: 'should start with 6, 7, 8 or 9' };
    const n = '+91 ' + d.slice(0, 5) + ' ' + d.slice(5);
    if (/^(\d)\1+$/.test(d) || ['1234567890', '9876543210'].includes(d)) return { s: 'unusual', why: 'looks like a dummy number', n };
    return { s: 'ok', n };
  },
  address(v) {
    const n = v.replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ');
    const words = n.split(/[\s,]+/).filter(Boolean).length;
    if (words < 3) return { s: 'incomplete', why: 'only city given, need house no, street, city and PIN', n };
    if (!/\b[1-9]\d{5}\b/.test(n)) return { s: 'incomplete', why: 'PIN code missing', n };
    if (n.split(',').length < 3) return { s: 'unusual', why: 'address looks short', n };
    return { s: 'ok', n };
  },
  dob(v, today = new Date()) {
    let m = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/), y, mo, da;
    if (m) [, y, mo, da] = m;
    else if ((m = v.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/))) [, da, mo, y] = m;
    else return { s: 'wrong', why: 'use DD/MM/YYYY format' };
    y = +y; mo = +mo; da = +da;
    const dt = new Date(y, mo - 1, da);
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== da) return { s: 'wrong', why: 'invalid date' };
    if (dt > today) return { s: 'wrong', why: 'future date' };
    const before = today.getMonth() < mo - 1 || (today.getMonth() === mo - 1 && today.getDate() < da);
    const age = today.getFullYear() - y - (before ? 1 : 0);
    const n = String(da).padStart(2, '0') + ' ' + MON[mo - 1] + ' ' + y;
    if (age < 18) return { s: 'unusual', why: `age is ${age}, below 18`, n };
    if (age > 65) return { s: 'unusual', why: `age is ${age}`, n };
    return { s: 'ok', n };
  },
};

function check(k, raw) {
  const v = String(raw ?? '').trim();
  if (!v) return { s: 'missing', why: 'not available' };
  return C[k](v);
}

function checkAll(rec) {
  const out = {};
  for (const f of FIELDS) out[f.k] = check(f.k, rec[f.k]);
  return out;
}

module.exports = { FIELDS, FIELD, check, checkAll };
