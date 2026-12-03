// Organiser tools: review queue, numbers, bank transfers, attendee export, door staff, and check-in.
const express = require('express');
const { q, one, all } = require('../db');
const { lower, EMAIL, h, bad, readPassCode } = require('../util');
const { auth, adminOnly, staffOnly } = require('../auth');
const { notify } = require('../messaging');
const { ROLE_NAME, stateFor, tierName } = require('../domain');
const { markPaid } = require('./payments');

const router = express.Router();
router.use(auth());

// ---- door check-in (staff and admins) ----
router.post('/checkin', staffOnly, h(async (req, res) => {
  const code = String(req.body.code || '').trim();
  const parsed = readPassCode(code);
  let p = null;
  if (parsed) p = await one('SELECT p.*, o.payload FROM passes p JOIN orders o ON o.id = p.order_id WHERE p.id = $1', [parsed.id]);
  else if (/^[A-Z0-9-]{6,}$/i.test(code)) p = await one('SELECT p.*, o.payload FROM passes p JOIN orders o ON o.id = p.order_id WHERE p.id = $1', [code.toUpperCase()]);  // typed pass ID
  if (!p) return res.json({ ok: false, result: 'unknown', message: 'Not an Entrecon pass.' });
  const who = { id: p.id, name: p.name || (p.payload.buyer || {}).name || '', tier: tierName(p.tier), email: p.email };
  if (parsed && parsed.nonce !== p.qr_nonce) return res.json({ ok: false, result: 'replaced', message: 'This QR was replaced after a transfer. Ask for the current one.', pass: who });
  if (p.status === 'cancelled') return res.json({ ok: false, result: 'cancelled', message: 'This pass was cancelled.', pass: who });
  if (p.status !== 'active') return res.json({ ok: false, result: p.status, message: p.status === 'reserved' ? 'Payment not received yet.' : 'This pass is still in review.', pass: who });
  if (p.tier === 'circle') return res.json({ ok: false, result: 'no-event', message: 'Circle-only membership. No event access.', pass: who });
  if (p.checked_in_at) return res.json({ ok: false, result: 'already', message: `Already checked in at ${new Date(p.checked_in_at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' })}.`, pass: who });
  if (!parsed && !req.body.manual) return res.json({ ok: false, result: 'confirm', message: 'Typed pass ID. Check their photo ID, then confirm.', pass: who });
  await q(`UPDATE passes SET checked_in_at = now(), checked_in_by = $2, log = log || $3::jsonb WHERE id = $1 AND checked_in_at IS NULL`, [p.id, req.user.id, JSON.stringify([{ at: new Date().toISOString(), e: 'Checked in' }])]);
  res.json({ ok: true, result: 'in', message: 'Welcome to Entrecon 3.0.', pass: who });
}));
router.get('/checkin/stats', staffOnly, h(async (req, res) => {
  res.json(await one(`SELECT count(*) FILTER (WHERE p.status = 'active' AND p.tier <> 'circle')::int AS expected, count(p.checked_in_at)::int AS inside FROM passes p`));
}));

router.use(adminOnly);

router.post('/decide', h(async (req, res) => {
  const email = lower(req.body.email), role = String(req.body.role), status = String(req.body.status);
  if (!['verified', 'info', 'rejected'].includes(status)) throw bad('Unknown decision.');
  const u = await one('SELECT id FROM users WHERE email = $1', [email]);
  if (!u) throw bad('Account not found.', 404);
  const note = status === 'verified' ? null : String(req.body.note || '').slice(0, 1000);
  const r = await q(`UPDATE roles SET status = $3, note = $4, reviewed_by = $5, reviewed_at = now(), updated_at = now() WHERE user_id = $1 AND role = $2`, [u.id, role, status, note, req.user.id]);
  if (!r.rowCount) throw bad('Role not found.', 404);
  if (role === 'investor' && status === 'verified') await q(`UPDATE passes p SET status = 'active', log = log || '[{"e":"Investor approved"}]'::jsonb FROM orders o WHERE o.id = p.order_id AND o.user_id = $1 AND o.kind = 'application' AND p.status = 'review'`, [u.id]);
  await q(`INSERT INTO audit (user_id, action, detail) VALUES ($1,'role_decision',$2)`, [req.user.id, { email, role, status, note }]);
  const n = ROLE_NAME[role].toLowerCase();
  notify(email, status === 'verified' ? `Your ${n} account is verified. Everything is unlocked.` : status === 'info' ? `The Entrecon team needs more information about your ${n} account${note ? ': “' + note + '”' : '.'}` : `Your ${n} application was not approved${note ? ': “' + note + '”' : '.'}`, role);
  res.json(await stateFor(await one('SELECT * FROM users WHERE id = $1', [req.user.id]), req.sess));
}));

router.get('/stats', h(async (req, res) => {
  const sales = await all(`SELECT tier, count(*)::int AS orders, sum(qty)::int AS passes, sum(amount_paise)::bigint AS paise FROM orders WHERE status = 'paid' AND kind IN ('cart','bank') GROUP BY tier ORDER BY paise DESC`);
  const upg = await one(`SELECT coalesce(sum(amount_paise),0)::bigint AS paise FROM orders WHERE status = 'paid' AND kind = 'upgrade'`);
  const refunded = await one(`SELECT coalesce(sum(amount_paise),0)::bigint AS paise FROM refunds`);
  const pending = await all(`SELECT id, tier, qty, amount_paise, buyer_email, payload->'buyer'->>'name' AS name, created_at FROM orders WHERE status = 'pending' ORDER BY created_at`);
  const passes = await one(`SELECT count(*) FILTER (WHERE status = 'active')::int AS active, count(*) FILTER (WHERE status = 'reserved')::int AS reserved, count(*) FILTER (WHERE status = 'review')::int AS review, count(*) FILTER (WHERE status = 'active' AND name = '')::int AS unnamed, count(checked_in_at)::int AS inside FROM passes`);
  const roles = await all(`SELECT role, count(*) FILTER (WHERE status = 'verified')::int AS verified, count(*) FILTER (WHERE status IN ('pending','info'))::int AS waiting, count(*)::int AS total FROM roles WHERE org_owner IS NULL GROUP BY role`);
  const users = await one(`SELECT count(*)::int AS n, count(*) FILTER (WHERE created_at > now() - interval '7 days')::int AS week FROM users`);
  const meetings = await one(`SELECT count(*)::int AS requested, count(*) FILTER (WHERE status = 'accepted')::int AS accepted FROM meeting_requests`);
  const daily = await all(`SELECT to_char(paid_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS d, sum(amount_paise)::bigint AS paise, sum(qty)::int AS passes FROM orders WHERE status = 'paid' AND kind IN ('cart','bank') AND paid_at > now() - interval '30 days' GROUP BY 1 ORDER BY 1`);
  const gross = sales.reduce((s, x) => s + Number(x.paise), 0) + Number(upg.paise);
  res.json({ sales, gross: gross / 100, refunded: Number(refunded.paise) / 100, pending, passes, roles, users, meetings, daily });
}));

router.post('/orders/:id/paid', h(async (req, res) => {
  const o = await one(`SELECT id FROM orders WHERE id = $1 AND status = 'pending' AND kind = 'bank'`, [req.params.id]);
  if (!o) throw bad('No pending bank transfer with that order ID.', 404);
  await markPaid(o.id, { id: String(req.body.reference || 'bank').slice(0, 60), method: 'bank' });
  await q(`INSERT INTO audit (user_id, action, detail) VALUES ($1,'bank_received',$2)`, [req.user.id, { order: o.id, reference: req.body.reference || '' }]);
  res.json({ ok: true });
}));

router.post('/staff', h(async (req, res) => {
  const email = lower(req.body.email);
  if (!EMAIL.test(email)) throw bad('Enter a valid email.');
  const r = await q('UPDATE users SET is_staff = $2 WHERE email = $1', [email, req.body.on !== false]);
  if (!r.rowCount) throw bad('That person needs to sign up first.', 404);
  res.json({ ok: true });
}));

// CSV of everyone holding an active pass (for badges and the door list).
router.get('/attendees.csv', h(async (req, res) => {
  const rows = await all(`SELECT p.id, p.tier, p.name, p.email, p.status, p.checked_in_at, o.id AS order_id, o.payload->'buyer'->>'name' AS buyer, o.payload->'buyer'->>'company' AS company, o.buyer_email
    FROM passes p JOIN orders o ON o.id = p.order_id WHERE p.status IN ('active','reserved','review') ORDER BY p.tier, p.name`);
  const cell = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
  const lines = [['Pass', 'Tier', 'Name', 'Email', 'Status', 'Checked in', 'Order', 'Buyer', 'Company', 'Buyer email'].map(cell).join(',')]
    .concat(rows.map((r) => [r.id, tierName(r.tier), r.name, r.email, r.status, r.checked_in_at ? new Date(r.checked_in_at).toISOString() : '', r.order_id, r.buyer, r.company, r.buyer_email].map(cell).join(',')));
  res.set('Content-Type', 'text/csv; charset=utf-8').set('Content-Disposition', 'attachment; filename="entrecon-attendees.csv"').send('﻿' + lines.join('\n'));
}));

module.exports = router;
