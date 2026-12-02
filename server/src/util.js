const crypto = require('crypto');
const C = require('./config');

const uid = (n = 8) => { const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = ''; const b = crypto.randomBytes(n); for (let i = 0; i < n; i++) s += a[b[i] % a.length]; return s; };
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const hmac = (key, s) => crypto.createHmac('sha256', key).update(String(s)).digest('hex');
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const lower = (s) => String(s || '').trim().toLowerCase();
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const digits = (s) => String(s || '').replace(/\D/g, '');
const mobile10 = (s) => digits(s).slice(-10);
const now = () => new Date().toISOString();

// Wrap async route handlers so errors reach the error middleware.
const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status, expose: true });

// Signed pass code printed in the QR: ECP.<passId>.<nonce>.<sig>
const passCode = (id, nonce) => `ECP.${id}.${nonce}.${hmac(C.secret + ':qr', id + '.' + nonce).slice(0, 16)}`;
function readPassCode(code) {
  const m = /^ECP\.([A-Z0-9-]+)\.([a-f0-9]+)\.([a-f0-9]{16})$/.exec(String(code || '').trim());
  if (!m) return null;
  return safeEq(hmac(C.secret + ':qr', m[1] + '.' + m[2]).slice(0, 16), m[3]) ? { id: m[1], nonce: m[2] } : null;
}

// Invoice numbers EC/26-27/0001 — per financial year, gap-free inside a transaction.
async function nextInvoice(client) {
  const d = new Date(), fy = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1;
  const key = `invoice-${fy}`;
  const r = await client.query(`INSERT INTO counters (name, value) VALUES ($1, 1) ON CONFLICT (name) DO UPDATE SET value = counters.value + 1 RETURNING value`, [key]);
  return `EC/${String(fy).slice(2)}-${String(fy + 1).slice(2)}/${String(r.rows[0].value).padStart(4, '0')}`;
}

module.exports = { uid, sha, hmac, safeEq, lower, EMAIL, digits, mobile10, now, h, bad, passCode, readPassCode, nextInvoice };
