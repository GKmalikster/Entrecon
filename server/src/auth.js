// Sign-in with one-time codes (email or SMS), Google sign-in, and bearer-token sessions.
const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const C = require('./config');
const { q, one, tx } = require('./db');
const { sha, hmac, safeEq, lower, EMAIL, mobile10, h, bad } = require('./util');
const { sendMail, sendSms, esc } = require('./messaging');
const S = require('./settings');
const showCodes = async () => C.showCodes && !(await S.gateway()).live;   // never once real payments are on

const SESSION_DAYS = 60;

async function createSession(userId, verified, ua, daysOverride) {
  const token = crypto.randomBytes(32).toString('base64url');
  const days = daysOverride || (verified ? SESSION_DAYS : 2);
  await q('INSERT INTO sessions (token_hash, user_id, verified, user_agent, expires_at) VALUES ($1,$2,$3,$4, now() + ($5 || \' days\')::interval)', [sha(token), userId, verified, String(ua || '').slice(0, 200), String(days)]);
  return token;
}

// Middleware: req.user / req.sess when a valid bearer token is sent.
function auth(required = true) {
  return h(async (req, res, next) => {
    const m = /^Bearer (.+)$/.exec(req.get('authorization') || '');
    if (m) {
      const row = await one(`SELECT s.token_hash, s.verified, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.expires_at > now()`, [sha(m[1])]);
      if (row && row.blocked) throw bad('This account has been suspended. Contact the Entrecon team.', 403);
      if (row) {
        req.sess = { hash: row.token_hash, verified: row.verified }; delete row.token_hash; req.user = row;
        q('UPDATE sessions SET last_seen = now() WHERE token_hash = $1', [req.sess.hash]).catch(() => {});
      }
    }
    if (required && !req.user) throw bad('Please sign in again.', 401);
    next();
  });
}
const adminOnly = (req, res, next) => (req.user && req.user.is_admin ? next() : next(bad('Organisers only.', 403)));
const staffOnly = (req, res, next) => (req.user && (req.user.is_admin || req.user.is_staff) ? next() : next(bad('Door staff only.', 403)));
const verifiedOnly = (req, res, next) => (req.sess && req.sess.verified ? next() : next(bad('Verify your email to do this.', 403)));

// ---- one-time codes ----
const codeHash = (target, code) => hmac(C.secret + ':otp', target + ':' + code);
async function issueCode(channel, target, purpose, userId) {
  const recent = await one(`SELECT count(*)::int AS n FROM otps WHERE target = $1 AND created_at > now() - interval '1 hour'`, [target]);
  if (recent.n >= 6) throw bad('Too many codes requested. Try again in an hour.', 429);
  const code = String(crypto.randomInt(100000, 1000000));
  await q(`INSERT INTO otps (channel, target, purpose, user_id, code_hash, expires_at) VALUES ($1,$2,$3,$4,$5, now() + interval '10 minutes')`, [channel, target, purpose, userId || null, codeHash(target, code)]);
  if (channel === 'email') await sendMail(target, `${code} is your Entrecon code`, 'Your sign-in code', `Use this code to continue: <b style="font-size:24px;letter-spacing:4px;color:#F2E94E">${esc(code)}</b><br><br>It expires in 10 minutes. If you didn’t ask for it, ignore this email.`);
  else await sendSms(target, code);
  return (await showCodes()) ? { sent: true, devCode: code } : { sent: true };
}
async function checkCode(target, purpose, code) {
  const row = await one(`SELECT * FROM otps WHERE target = $1 AND purpose = $2 AND used_at IS NULL ORDER BY created_at DESC LIMIT 1`, [target, purpose]);
  if (!row) throw bad('Ask for a new code.');
  if (new Date(row.expires_at) < new Date()) throw bad('That code has expired. Ask for a new one.');
  if (row.tries >= 5) throw bad('Too many tries. Ask for a new code.', 429);
  if (!safeEq(row.code_hash, codeHash(target, String(code || '').replace(/\D/g, '')))) {
    await q('UPDATE otps SET tries = tries + 1 WHERE id = $1', [row.id]);
    throw Object.assign(bad(`That code doesn’t match. ${4 - row.tries} tries left.`), { tries: row.tries + 1 });
  }
  await q('UPDATE otps SET used_at = now() WHERE id = $1', [row.id]);
  return row;
}

async function findOrCreate(email, via, name) {
  email = lower(email);
  let u = await one('SELECT * FROM users WHERE email = $1', [email]);
  const isNew = !u;
  if (!u) u = await one(`INSERT INTO users (email, name, via, email_verified, is_admin, is_staff) VALUES ($1,$2,$3,true,$4,$5) RETURNING *`, [email, name || '', via, C.adminEmails.includes(email), C.staffEmails.includes(email)]);
  else {
    const upd = { verified: !u.email_verified, admin: C.adminEmails.includes(email) && !u.is_admin, staff: C.staffEmails.includes(email) && !u.is_staff };
    if (upd.verified || upd.admin || upd.staff) u = await one('UPDATE users SET email_verified = true, is_admin = is_admin OR $2, is_staff = is_staff OR $3 WHERE id = $1 RETURNING *', [u.id, C.adminEmails.includes(email), C.staffEmails.includes(email)]);
  }
  if (u.blocked) throw bad('This account has been suspended. Contact the Entrecon team.', 403);
  return { user: u, isNew };
}

const router = express.Router();
const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 40, standardHeaders: true, legacyHeaders: false });
router.use(limiter);

router.post('/start', h(async (req, res) => {
  const email = lower(req.body.email);
  if (!EMAIL.test(email)) throw bad('Enter a valid email address.');
  const exists = await one('SELECT id FROM users WHERE email = $1', [email]);
  if (req.body.mode === 'login' && !exists && !req.body.create) return res.json({ unknown: true });
  res.json({ exists: !!exists, ...(await issueCode('email', email, 'login', exists && exists.id)) });
}));

router.post('/verify', h(async (req, res) => {
  const email = lower(req.body.email);
  await checkCode(email, 'login', req.body.code);
  const { user, isNew } = await findOrCreate(email, 'Email code');
  res.json({ token: await createSession(user.id, true, req.get('user-agent')), isNew });
}));

router.post('/google', h(async (req, res) => {
  if (!C.google.clientId) throw bad('Google sign-in is not set up.', 404);
  const { OAuth2Client } = require('google-auth-library');
  const t = await new OAuth2Client(C.google.clientId).verifyIdToken({ idToken: req.body.credential, audience: C.google.clientId }).catch(() => null);
  const p = t && t.getPayload();
  if (!p || !p.email || !p.email_verified) throw bad('Google could not confirm your email.');
  const { user, isNew } = await findOrCreate(p.email, 'Google', p.name);
  res.json({ token: await createSession(user.id, true, req.get('user-agent')), isNew, name: p.name || '' });
}));

// ---- organiser login with an ID and password (admin console) ----
// The password is set in the admin console (stored as a scrypt hash) or, until then,
// from ADMIN_LOGIN_ID / ADMIN_PASSWORD in the hosting settings.
const scrypt = (pw, salt) => new Promise((ok, no) => crypto.scrypt(String(pw), salt, 64, (e, k) => e ? no(e) : ok(k.toString('hex'))));
async function adminLogin() {
  const saved = await S.get('adminLogin', null);
  if (saved && saved.hash) return { id: saved.id, source: 'admin', check: async (pw) => safeEq(await scrypt(pw, saved.salt), saved.hash) };
  if (C.adminPassword) return { id: C.adminLoginId, source: 'env', check: async (pw) => safeEq(sha(String(pw)), sha(C.adminPassword)) };
  return { id: C.adminLoginId, source: 'none', check: async () => false };
}
async function setAdminPassword(id, pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  await S.set('adminLogin', { id, salt, hash: await scrypt(pw, salt), at: new Date().toISOString() });
}
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 8, skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many wrong attempts. Try again in 15 minutes.' } });
router.post('/admin-login', loginLimiter, h(async (req, res) => {
  const L = await adminLogin();
  if (L.source === 'none') throw bad('Password login isn’t set up yet. Add ADMIN_PASSWORD in your hosting settings, or sign in with your email code.', 400);
  const id = lower(req.body.id), pw = String(req.body.password || '');
  const good = (await L.check(pw)) && id === lower(L.id);
  if (!good) { await new Promise((r) => setTimeout(r, 400)); throw bad('Wrong login ID or password.', 401); }
  const email = C.adminEmails[0] || (lower(L.id).replace(/[^a-z0-9._-]/g, '') || 'admin') + '@organiser.entrecon';
  const { user } = await findOrCreate(email, 'Admin password');
  if (user.blocked) throw bad('This account has been suspended.', 403);
  if (!user.is_admin) await q('UPDATE users SET is_admin = true WHERE id = $1', [user.id]);
  await q(`INSERT INTO audit (user_id, action, detail) VALUES ($1,'admin_password_login',$2)`, [user.id, { ua: String(req.get('user-agent') || '').slice(0, 120) }]);
  res.json({ token: await createSession(user.id, true, req.get('user-agent'), 7) });
}));

router.post('/logout', auth(false), h(async (req, res) => {
  if (req.sess) await q('DELETE FROM sessions WHERE token_hash = $1', [req.sess.hash]);
  res.json({ ok: true });
}));

// Lost access to email: sign in with the verified mobile number instead.
router.post('/recover/start', h(async (req, res) => {
  const m = mobile10(req.body.mobile);
  if (m.length !== 10) throw bad('Enter the 10-digit mobile number on your account.');
  const u = await one('SELECT id FROM users WHERE mobile = $1 AND mobile_verified ORDER BY updated_at DESC LIMIT 1', [m]);
  if (!u) return res.json((await showCodes()) ? { sent: false, unknown: true } : { sent: true }); // don't reveal which numbers exist in production
  res.json(await issueCode('sms', m, 'recover', u.id));
}));
router.post('/recover/verify', h(async (req, res) => {
  const m = mobile10(req.body.mobile);
  const row = await checkCode(m, 'recover', req.body.code);
  if ((await one('SELECT blocked FROM users WHERE id = $1', [row.user_id]) || {}).blocked) throw bad('This account has been suspended. Contact the Entrecon team.', 403);
  res.json({ token: await createSession(row.user_id, true, req.get('user-agent')) });
}));

// Verify the mobile number during sign-up.
router.post('/mobile/start', auth(), h(async (req, res) => {
  const m = mobile10(req.body.mobile);
  if (m.length !== 10) throw bad('Enter a 10-digit mobile number first.');
  res.json(await issueCode('sms', m, 'mobile', req.user.id));
}));
router.post('/mobile/verify', auth(), h(async (req, res) => {
  const m = mobile10(req.body.mobile);
  const row = await checkCode(m, 'mobile', req.body.code);
  if (row.user_id !== req.user.id) throw bad('Ask for a new code.');
  await q('UPDATE users SET mobile = $2, mobile_verified = true, updated_at = now() WHERE id = $1', [req.user.id, m]);
  res.json({ ok: true });
}));

// Change the email on the account. Everything addressed to the old email moves with it.
router.post('/email/start', auth(), h(async (req, res) => {
  const email = lower(req.body.email);
  if (!EMAIL.test(email)) throw bad('Enter a valid email address.');
  if (email === req.user.email) throw bad('That’s already your email.');
  if (await one('SELECT 1 FROM users WHERE email = $1', [email])) throw bad('Another account already uses that email.');
  res.json(await issueCode('email', email, 'change_email', req.user.id));
}));
router.post('/email/verify', auth(), h(async (req, res) => {
  const email = lower(req.body.email);
  const row = await checkCode(email, 'change_email', req.body.code);
  if (row.user_id !== req.user.id) throw bad('Ask for a new code.');
  const old = req.user.email;
  await tx(async (c) => {
    await c.query('UPDATE users SET email = $2, email_verified = true, updated_at = now() WHERE id = $1', [req.user.id, email]);
    await c.query('UPDATE notifications SET email = $2 WHERE email = $1', [old, email]);
    await c.query('UPDATE claims SET email = $2 WHERE email = $1', [old, email]);
    await c.query('UPDATE team_members SET email = $2 WHERE email = $1', [old, email]);
    await c.query('UPDATE links SET startup_email = $2 WHERE startup_email = $1', [old, email]);
    await c.query('UPDATE passes SET email = $2 WHERE lower(email) = $1', [old, email]);
    await c.query('UPDATE orders SET buyer_email = $2 WHERE buyer_email = $1', [old, email]);
    await c.query(`INSERT INTO audit (user_id, action, detail) VALUES ($1, 'email_changed', $2)`, [req.user.id, { from: old, to: email }]);
  });
  res.json({ ok: true, email });
}));

module.exports = { router, auth, adminOnly, staffOnly, verifiedOnly, createSession, findOrCreate, showCodes, adminLogin, setAdminPassword };
