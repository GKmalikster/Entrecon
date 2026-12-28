// Admin console API (/api/admin/...): engagement, people, payments, passes, content, settings, audit.
const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const C = require('../config');
const { q, one, all, tx } = require('../db');
const { h, bad, lower, EMAIL } = require('../util');
const { auth, adminOnly, adminLogin, setAdminPassword } = require('../auth');
const S = require('../settings');
const { TIERS } = require('../pricing');
const { refundPass } = require('./payments');
const site = require('./site');

const router = express.Router();
router.use(auth(), adminOnly);

const audit = (req, action, detail) => q(`INSERT INTO audit (user_id, action, detail) VALUES ($1,$2,$3)`, [req.user.id, action, detail || {}]);
const days = (req) => Math.max(1, Math.min(400, parseInt(req.query.days, 10) || 30));
const page = (req) => Math.max(0, parseInt(req.query.page, 10) || 0);
const rupees = (p) => Math.round(Number(p || 0)) / 100;

router.get('/me', (req, res) => res.json({ email: req.user.email, name: req.user.name }));

// ================= OVERVIEW + ENGAGEMENT =================
router.get('/analytics', h(async (req, res) => {
  const d = days(req), since = `now() - interval '${d} days'`, prev = `now() - interval '${2 * d} days'`;
  const [tot, totPrev] = await Promise.all([since, prev].map((from, i) => one(`
    SELECT count(DISTINCT sid)::int AS visitors, count(*) FILTER (WHERE name = 'view')::int AS views,
      count(DISTINCT sid) FILTER (WHERE name = 'purchase')::int AS buyers
    FROM events WHERE at > ${from} ${i ? `AND at <= ${since}` : ''}`)));
  const biz = await one(`SELECT
      (SELECT count(*) FROM users WHERE created_at > ${since})::int AS signups,
      (SELECT count(*) FROM users WHERE created_at > ${prev} AND created_at <= ${since})::int AS signups_prev,
      (SELECT coalesce(sum(amount_paise),0) FROM orders WHERE status = 'paid' AND paid_at > ${since})::bigint AS revenue,
      (SELECT coalesce(sum(amount_paise),0) FROM orders WHERE status = 'paid' AND paid_at > ${prev} AND paid_at <= ${since})::bigint AS revenue_prev,
      (SELECT coalesce(sum(qty),0) FROM orders WHERE status = 'paid' AND kind IN ('cart','bank') AND paid_at > ${since})::int AS passes,
      (SELECT coalesce(sum(qty),0) FROM orders WHERE status = 'paid' AND kind IN ('cart','bank') AND paid_at > ${prev} AND paid_at <= ${since})::int AS passes_prev`);
  const daily = await all(`
    WITH dd AS (SELECT generate_series((now() AT TIME ZONE 'Asia/Kolkata')::date - ${d - 1}, (now() AT TIME ZONE 'Asia/Kolkata')::date, '1 day')::date AS d)
    SELECT to_char(dd.d, 'YYYY-MM-DD') AS d,
      (SELECT count(DISTINCT sid) FROM events e WHERE (e.at AT TIME ZONE 'Asia/Kolkata')::date = dd.d)::int AS visitors,
      (SELECT count(*) FROM events e WHERE e.name = 'view' AND (e.at AT TIME ZONE 'Asia/Kolkata')::date = dd.d)::int AS views,
      (SELECT count(*) FROM users u WHERE (u.created_at AT TIME ZONE 'Asia/Kolkata')::date = dd.d)::int AS signups,
      (SELECT coalesce(sum(qty),0) FROM orders o WHERE o.status = 'paid' AND o.kind IN ('cart','bank') AND (o.paid_at AT TIME ZONE 'Asia/Kolkata')::date = dd.d)::int AS passes,
      (SELECT coalesce(sum(amount_paise),0) FROM orders o WHERE o.status = 'paid' AND (o.paid_at AT TIME ZONE 'Asia/Kolkata')::date = dd.d)::bigint AS revenue
    FROM dd ORDER BY dd.d`);
  const pages = await all(`SELECT path, count(*)::int AS views, count(DISTINCT sid)::int AS visitors FROM events WHERE name = 'view' AND at > ${since} GROUP BY path ORDER BY views DESC LIMIT 20`);
  const sources = await all(`WITH s AS (SELECT sid, (array_agg(src ORDER BY at) FILTER (WHERE src <> ''))[1] AS src, bool_or(name = 'purchase') AS bought, bool_or(name = 'signup') AS signed FROM events WHERE at > ${since} GROUP BY sid)
    SELECT coalesce(src, 'direct') AS source, count(*)::int AS visitors, count(*) FILTER (WHERE signed)::int AS signups, count(*) FILTER (WHERE bought)::int AS buyers FROM s GROUP BY 1 ORDER BY visitors DESC LIMIT 15`);
  const campaigns = await all(`SELECT camp AS campaign, med AS medium, count(DISTINCT sid)::int AS visitors, count(DISTINCT sid) FILTER (WHERE name = 'purchase')::int AS buyers FROM events WHERE camp <> '' AND at > ${since} GROUP BY camp, med ORDER BY visitors DESC LIMIT 15`);
  const devices = await all(`SELECT coalesce(nullif(device,''),'unknown') AS device, count(DISTINCT sid)::int AS visitors FROM events WHERE at > ${since} GROUP BY 1 ORDER BY 2 DESC`);
  const step = (cond) => `count(DISTINCT sid) FILTER (WHERE ${cond})::int`;
  const funnelPass = await one(`SELECT count(DISTINCT sid)::int AS visit, ${step(`name = 'view' AND path = 'pass'`)} AS pass_page,
      ${step(`name = 'checkout:details'`)} AS details, ${step(`name = 'checkout:pay'`)} AS pay, ${step(`name = 'purchase'`)} AS paid FROM events WHERE at > ${since}`);
  const funnelSignup = await one(`SELECT ${step(`name = 'view' AND path = 'me'`)} AS me_page, ${step(`name = 'signup:start'`)} AS started,
      ${step(`name = 'signup:verified'`)} AS verified, ${step(`name = 'signup'`)} AS completed FROM events WHERE at > ${since}`);
  const features = await all(`SELECT name, count(*)::int AS uses, count(DISTINCT sid)::int AS visitors FROM events WHERE at > ${since}
    AND (name LIKE 'lab:%' OR name LIKE 'jackie%' OR name IN ('deck:upload','intro:request','claim','share:referral','policy')) GROUP BY name ORDER BY uses DESC`);
  const clicks = await all(`SELECT name, count(*)::int AS clicks FROM events WHERE at > ${since} AND name LIKE 'act:%' GROUP BY name ORDER BY clicks DESC LIMIT 15`);
  const community = await one(`SELECT
      (SELECT count(*) FROM meeting_requests WHERE created_at > ${since})::int AS intros,
      (SELECT count(*) FROM meeting_requests WHERE status = 'accepted' AND created_at > ${since})::int AS intros_accepted,
      (SELECT count(*) FROM files WHERE kind = 'deck' AND created_at > ${since})::int AS decks,
      (SELECT count(*) FROM team_members WHERE joined_id IS NOT NULL AND created_at > ${since})::int AS team_joins,
      (SELECT count(*) FROM claims WHERE status = 'claimed' AND claimed_at > ${since})::int AS claims,
      (SELECT count(DISTINCT uid) FROM events WHERE uid IS NOT NULL AND at > now() - interval '30 days')::int AS active_members`);
  const live = await one(`SELECT count(DISTINCT sid)::int AS now FROM events WHERE at > now() - interval '5 minutes'`);
  const recent = await all(`SELECT e.at, e.name, e.path, e.src, e.device, u.email FROM events e LEFT JOIN users u ON u.id = e.uid ORDER BY e.at DESC LIMIT 25`);
  res.json({ days: d, totals: { ...tot, ...biz, revenue: rupees(biz.revenue), revenue_prev: rupees(biz.revenue_prev) }, prev: totPrev,
    daily: daily.map((r) => ({ ...r, revenue: rupees(r.revenue) })), pages, sources, campaigns, devices, funnelPass, funnelSignup, features, clicks, community, live: live.now, recent });
}));

router.get('/overview', h(async (req, res) => {
  const people = await all(`SELECT role, count(*) FILTER (WHERE status = 'verified')::int AS verified, count(*) FILTER (WHERE status IN ('pending','info'))::int AS waiting, count(*)::int AS total FROM roles WHERE org_owner IS NULL GROUP BY role`);
  const users = await one(`SELECT count(*)::int AS total, count(*) FILTER (WHERE email_verified)::int AS verified, count(*) FILTER (WHERE blocked)::int AS blocked FROM users`);
  const passes = await all(`SELECT p.tier, count(*) FILTER (WHERE p.status = 'active')::int AS active, count(*) FILTER (WHERE p.status = 'reserved')::int AS reserved, count(*) FILTER (WHERE p.status = 'review')::int AS review, count(p.checked_in_at)::int AS inside FROM passes p GROUP BY p.tier`);
  const money = await one(`SELECT coalesce(sum(amount_paise) FILTER (WHERE status = 'paid'),0)::bigint AS gross, coalesce(sum(amount_paise) FILTER (WHERE status = 'pending'),0)::bigint AS pending,
      count(*) FILTER (WHERE status = 'paid')::int AS orders, (SELECT coalesce(sum(amount_paise),0) FROM refunds)::bigint AS refunded FROM orders`);
  const review = await one(`SELECT count(*)::int AS n FROM roles WHERE status IN ('pending','info') AND org_owner IS NULL`);
  const g = await S.gateway();
  res.json({ people, users, passes, money: { gross: rupees(money.gross), pending: rupees(money.pending), refunded: rupees(money.refunded), orders: money.orders }, review: review.n, payments: { mode: g.mode, source: g.source } });
}));

// ================= PEOPLE =================
router.get('/users', h(async (req, res) => {
  const where = [], p = [];
  const qq = String(req.query.q || '').trim();
  if (qq) { p.push('%' + qq.toLowerCase() + '%'); where.push(`(lower(u.email) LIKE $${p.length} OR lower(u.name) LIKE $${p.length} OR u.mobile LIKE $${p.length})`); }
  if (req.query.role) { p.push(String(req.query.role)); where.push(`EXISTS (SELECT 1 FROM roles r WHERE r.user_id = u.id AND r.role = $${p.length})`); }
  if (req.query.status === 'pending') where.push(`EXISTS (SELECT 1 FROM roles r WHERE r.user_id = u.id AND r.status IN ('pending','info'))`);
  if (req.query.status === 'blocked') where.push('u.blocked');
  if (req.query.status === 'admin') where.push('(u.is_admin OR u.is_staff)');
  if (req.query.status === 'buyers') where.push(`EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id AND o.status = 'paid')`);
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const total = (await one(`SELECT count(*)::int AS n FROM users u ${w}`, p)).n;
  p.push(page(req) * 50);
  const rows = await all(`SELECT u.id, u.email, u.name, u.mobile, u.mobile_verified, u.email_verified, u.is_admin, u.is_staff, u.blocked, u.created_at, u.via,
      (SELECT max(last_seen) FROM sessions s WHERE s.user_id = u.id) AS last_seen,
      (SELECT json_agg(json_build_object('role', r.role, 'status', r.status, 'member', r.org_owner IS NOT NULL)) FROM roles r WHERE r.user_id = u.id) AS roles,
      (SELECT count(*) FROM passes ps JOIN orders o ON o.id = ps.order_id WHERE (o.user_id = u.id OR ps.holder_id = u.id) AND ps.status = 'active')::int AS passes,
      (SELECT coalesce(sum(amount_paise),0) FROM orders o WHERE o.user_id = u.id AND o.status = 'paid')::bigint AS spent
    FROM users u ${w} ORDER BY u.created_at DESC LIMIT 50 OFFSET $${p.length}`, p);
  res.json({ total, rows: rows.map((r) => ({ ...r, spent: rupees(r.spent) })) });
}));

router.get('/users/:id', h(async (req, res) => {
  const u = await one(`SELECT id, email, name, mobile, mobile_verified, email_verified, is_admin, is_staff, blocked, created_at, via, ref_code, account FROM users WHERE id = $1`, [req.params.id]);
  if (!u) throw bad('Not found', 404);
  const roles = await all(`SELECT r.role, r.status, r.data, r.note, r.reply, r.updated_at, o.email AS org FROM roles r LEFT JOIN users o ON o.id = r.org_owner WHERE r.user_id = $1`, [u.id]);
  const orders = await all(`SELECT id, kind, status, tier, qty, amount_paise, invoice_no, method, created_at, paid_at FROM orders WHERE user_id = $1 ORDER BY created_at DESC`, [u.id]);
  const passes = await all(`SELECT ps.id, ps.tier, ps.name, ps.email, ps.status, ps.checked_in_at FROM passes ps JOIN orders o ON o.id = ps.order_id WHERE o.user_id = $1 OR ps.holder_id = $1 ORDER BY ps.id`, [u.id]);
  const events = await all(`SELECT at, name, path FROM events WHERE uid = $1 ORDER BY at DESC LIMIT 40`, [u.id]);
  const sessions = await all(`SELECT created_at, last_seen, user_agent, verified FROM sessions WHERE user_id = $1 ORDER BY last_seen DESC LIMIT 5`, [u.id]);
  res.json({ user: { ...u, basic: (u.account || {}).basic || {}, account: undefined }, roles, orders: orders.map((o) => ({ ...o, amount: rupees(o.amount_paise) })), passes, events, sessions });
}));

router.post('/users/:id', h(async (req, res) => {
  const u = await one('SELECT id, email, is_admin FROM users WHERE id = $1', [req.params.id]);
  if (!u) throw bad('Not found', 404);
  const ch = {};
  for (const k of ['is_admin', 'is_staff', 'blocked']) if (typeof req.body[k] === 'boolean') ch[k] = req.body[k];
  if (u.id === req.user.id && (ch.is_admin === false || ch.blocked === true)) throw bad('You can’t remove your own organiser access or suspend yourself.');
  const keys = Object.keys(ch);
  if (!keys.length) throw bad('Nothing to change.');
  await q(`UPDATE users SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`, [u.id, ...keys.map((k) => ch[k])]);
  if (ch.blocked) await q('DELETE FROM sessions WHERE user_id = $1', [u.id]);
  await audit(req, 'user_updated', { email: u.email, ...ch });
  res.json({ ok: true });
}));

router.get('/review', h(async (req, res) => {
  res.json(await all(`SELECT u.id, u.email, u.name, u.account->'basic' AS basic, r.role, r.status, r.data, r.note, r.reply, r.updated_at
    FROM roles r JOIN users u ON u.id = r.user_id WHERE r.status IN ('pending','info') AND r.org_owner IS NULL ORDER BY r.updated_at`));
}));

// ================= SALES & PAYMENTS =================
function orderFilter(req) {
  const where = [`o.status <> 'created'`], p = [];
  const qq = String(req.query.q || '').trim();
  if (qq) { p.push('%' + qq.toLowerCase() + '%'); where.push(`(lower(o.id) LIKE $${p.length} OR lower(o.buyer_email) LIKE $${p.length} OR lower(o.payload->'buyer'->>'name') LIKE $${p.length} OR lower(coalesce(o.invoice_no,'')) LIKE $${p.length} OR lower(coalesce(o.payment_id,'')) LIKE $${p.length})`); }
  if (req.query.status) { p.push(String(req.query.status)); where.push(`o.status = $${p.length}`); }
  if (req.query.tier) { p.push(String(req.query.tier)); where.push(`o.tier = $${p.length}`); }
  return { w: 'WHERE ' + where.join(' AND '), p };
}
router.get('/orders', h(async (req, res) => {
  const { w, p } = orderFilter(req);
  const total = await one(`SELECT count(*)::int AS n, coalesce(sum(amount_paise) FILTER (WHERE status = 'paid'),0)::bigint AS paid FROM orders o ${w}`, p);
  p.push(page(req) * 50);
  const rows = await all(`SELECT o.id, o.kind, o.status, o.tier, o.qty, o.amount_paise, o.invoice_no, o.method, o.payment_id, o.razorpay_order_id, o.buyer_email, o.payload->'buyer'->>'name' AS buyer, o.created_at, o.paid_at, o.pricing->>'coupon' AS coupon,
      (SELECT json_agg(json_build_object('id', ps.id, 'name', ps.name, 'email', ps.email, 'status', ps.status, 'in', ps.checked_in_at) ORDER BY ps.n) FROM passes ps WHERE ps.order_id = o.id) AS passes,
      (SELECT coalesce(sum(amount_paise),0) FROM refunds rf WHERE rf.order_id = o.id)::bigint AS refunded
    FROM orders o ${w} ORDER BY o.created_at DESC LIMIT 50 OFFSET $${p.length}`, p);
  res.json({ total: total.n, paid: rupees(total.paid), rows: rows.map((r) => ({ ...r, amount: rupees(r.amount_paise), refunded: rupees(r.refunded) })) });
}));
router.get('/orders.csv', h(async (req, res) => {
  const { w, p } = orderFilter(req);
  const rows = await all(`SELECT o.id, o.created_at, o.paid_at, o.status, o.kind, o.tier, o.qty, o.amount_paise, o.invoice_no, o.method, o.payment_id, o.buyer_email, o.payload->'buyer'->>'name' AS buyer, o.payload->'buyer'->>'company' AS company, o.payload->'bill'->>'gstin' AS gstin, o.pricing->>'coupon' AS coupon,
      (SELECT coalesce(sum(amount_paise),0) FROM refunds rf WHERE rf.order_id = o.id)::bigint AS refunded FROM orders o ${w} ORDER BY o.created_at DESC`, p);
  const cell = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
  const head = ['Order', 'Created', 'Paid', 'Status', 'Type', 'Pass', 'Qty', 'Amount (INR)', 'Refunded (INR)', 'Invoice', 'Method', 'Payment ID', 'Buyer', 'Buyer email', 'Company', 'GSTIN', 'Code'];
  const lines = [head.map(cell).join(',')].concat(rows.map((r) => [r.id, r.created_at && r.created_at.toISOString(), r.paid_at && r.paid_at.toISOString(), r.status, r.kind, (TIERS[r.tier] || {}).name || r.tier, r.qty, rupees(r.amount_paise), rupees(r.refunded), r.invoice_no, r.method, r.payment_id, r.buyer, r.buyer_email, r.company, r.gstin, r.coupon].map(cell).join(',')));
  res.set('Content-Type', 'text/csv; charset=utf-8').set('Content-Disposition', 'attachment; filename="entrecon-orders.csv"').send('﻿' + lines.join('\n'));
}));
router.post('/passes/:id/refund', h(async (req, res) => {
  const pct = req.body.pct === undefined || req.body.pct === null || req.body.pct === '' ? null : +req.body.pct;
  if (pct !== null && !(pct >= 0 && pct <= 100)) throw bad('Refund percentage must be between 0 and 100.');
  const r = await refundPass(req.params.id, { pct, by: req.user.id });
  res.json({ ok: true, amount: r.amount, pct: r.pct });
}));

// ================= PASSES, PRICES, CODES =================
router.get('/settings', h(async (req, res) => {
  const g = await S.gateway();
  const s = await S.get('razorpay', null);
  res.json({
    passes: await S.tiers(),
    announcement: await S.get('announcement', { on: false, text: '', link: '', tone: 'yellow' }),
    razorpay: { mode: g.mode, source: g.source, keyId: g.keyId ? g.keyId.slice(0, 12) + '…' + g.keyId.slice(-4) : '', hasWebhookSecret: !!g.webhookSecret, envKeys: !!C.razorpay.keyId, savedAt: s && s.savedAt },
    webhookUrl: C.publicUrl + '/api/payments/webhook',
    email: { configured: !!C.smtp.url, from: C.smtp.from }, sms: { configured: !!C.sms.msg91Key },
    admins: (await all('SELECT email, name FROM users WHERE is_admin ORDER BY email')), staff: (await all('SELECT email, name FROM users WHERE is_staff AND NOT is_admin ORDER BY email')),
    publicUrl: C.publicUrl, storage: C.fileStorage,
    ai: await (async () => { const d = new Date().toISOString().slice(0, 10); const rows = await all(`SELECT name, value FROM counters WHERE name LIKE $1`, ['ai:' + d + '%']); const by = {}; rows.forEach((r) => { by[r.name.replace('ai:' + d, '').replace(/^:/, '') || 'total'] = +r.value; }); return { on: !!C.ai.key, model: C.ai.model, quick: C.ai.quick, cap: C.ai.dailyCap, today: by }; })(),
    login: await (async () => { const L = await adminLogin(); return { id: L.id, source: L.source }; })(),
  });
}));
router.put('/settings/passes', h(async (req, res) => {
  const cur = await S.get('passes', {}), next = { ...cur };
  for (const [id, x] of Object.entries(req.body || {})) {
    if (!TIERS[id] || typeof x !== 'object') continue;
    const n = { ...(cur[id] || {}) };
    if (x.price !== undefined) { const v = Math.round(+x.price); if (!(v >= 0 && v <= 1000000)) throw bad(`Price for ${TIERS[id].name} must be between 0 and 10,00,000.`); if (TIERS[id].apply && v !== 0) throw bad('Investor passes stay free (by application).'); n.price = v; }
    for (const k of ['soldOut', 'salesOpen', 'hidden']) if (typeof x[k] === 'boolean') n[k] = x[k];
    next[id] = n;
  }
  await S.set('passes', next, req.user.id); site.bustContent();
  await audit(req, 'passes_updated', req.body);
  res.json({ ok: true, passes: await S.tiers() });
}));
router.put('/settings/announcement', h(async (req, res) => {
  const b = req.body || {};
  const a = { on: !!b.on, text: String(b.text || '').slice(0, 200), link: /^(https?:\/\/|#)/.test(b.link || '') ? String(b.link).slice(0, 300) : '', linkText: String(b.linkText || '').slice(0, 40), tone: ['yellow', 'dark', 'red'].includes(b.tone) ? b.tone : 'yellow' };
  await S.set('announcement', a, req.user.id); site.bustContent();
  await audit(req, 'announcement_updated', a);
  res.json({ ok: true, announcement: a });
}));
router.put('/settings/razorpay', h(async (req, res) => {
  const keyId = String(req.body.keyId || '').trim(), keySecret = String(req.body.keySecret || '').trim(), webhookSecret = String(req.body.webhookSecret || '').trim();
  if (!/^rzp_(test|live)_[A-Za-z0-9]{8,}$/.test(keyId)) throw bad('Key ID should look like rzp_test_… or rzp_live_…');
  if (keySecret.length < 10) throw bad('Paste the Key Secret from the Razorpay dashboard.');
  // check the keys before saving
  try { await new (require('razorpay'))({ key_id: keyId, key_secret: keySecret }).orders.all({ count: 1 }); }
  catch (e) { throw bad('Razorpay rejected these keys. Check that the Key ID and Secret belong together.'); }
  await S.set('razorpay', { keyId, keySecret: S.seal(keySecret), webhookSecret: webhookSecret ? S.seal(webhookSecret) : '', savedAt: new Date().toISOString() }, req.user.id);
  await audit(req, 'razorpay_keys_saved', { keyId, mode: /^rzp_live_/.test(keyId) ? 'live' : 'test' });
  res.json({ ok: true });
}));
router.delete('/settings/razorpay', h(async (req, res) => {
  await q(`DELETE FROM settings WHERE key = 'razorpay'`); S.bust();
  await audit(req, 'razorpay_keys_removed', {});
  res.json({ ok: true });
}));
router.post('/settings/razorpay/test', h(async (req, res) => {
  const g = await S.gateway();
  if (!g.rzp) return res.json({ ok: true, mode: 'simulator', message: 'No Razorpay keys yet. Checkout uses the test simulator.' });
  try { await g.rzp.orders.all({ count: 1 }); res.json({ ok: true, mode: g.mode, message: `Connected to Razorpay (${g.mode} mode).` }); }
  catch (e) { res.json({ ok: false, mode: g.mode, message: 'Razorpay rejected the saved keys. Save new ones.' }); }
}));

router.put('/settings/login', h(async (req, res) => {
  const id = String(req.body.id || '').trim(), pw = String(req.body.password || '');
  if (!/^[A-Za-z0-9._@-]{3,60}$/.test(id)) throw bad('Login ID: 3–60 letters, numbers, dots, dashes or @.');
  if (pw.length < 10) throw bad('Use a password of at least 10 characters.');
  if (!/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) throw bad('Use letters and at least one number in the password.');
  const L = await adminLogin();
  if (L.source !== 'none' && !(await L.check(String(req.body.current || '')))) throw bad('Your current password isn’t right.');
  await setAdminPassword(id, pw);
  await audit(req, 'admin_login_changed', { id });
  res.json({ ok: true });
}));
router.get('/coupons', h(async (req, res) => res.json(await all('SELECT * FROM coupons ORDER BY created_at DESC'))));
router.post('/coupons', h(async (req, res) => {
  const code = String(req.body.code || '').trim().toUpperCase(), pct = Math.round(+req.body.pct);
  if (!/^[A-Z0-9]{3,20}$/.test(code)) throw bad('Codes are 3–20 letters or numbers.');
  if (/^ENT-/.test(code)) throw bad('Codes starting ENT- are reserved for referrals.');
  if (!(pct >= 1 && pct <= 100)) throw bad('Discount must be 1–100%.');
  const max = req.body.maxUses ? Math.max(1, parseInt(req.body.maxUses, 10)) : null;
  const exp = req.body.expires ? new Date(req.body.expires) : null;
  if (exp && isNaN(exp)) throw bad('Check the expiry date.');
  await q(`INSERT INTO coupons (code, pct, label, max_uses, expires_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (code) DO UPDATE SET pct = EXCLUDED.pct, label = EXCLUDED.label, max_uses = EXCLUDED.max_uses, expires_at = EXCLUDED.expires_at, active = true`,
    [code, pct, String(req.body.label || `${pct}% off`).slice(0, 60), max, exp]);
  await audit(req, 'coupon_saved', { code, pct, max, exp });
  res.json({ ok: true });
}));
router.patch('/coupons/:code', h(async (req, res) => {
  await q('UPDATE coupons SET active = $2 WHERE code = $1', [req.params.code.toUpperCase(), !!req.body.active]);
  await audit(req, 'coupon_' + (req.body.active ? 'enabled' : 'disabled'), { code: req.params.code });
  res.json({ ok: true });
}));

// ================= CONTENT =================
const ALLOWED = /^(b|strong|i|em|br|a|span|u|small)$/i;
function clean(html) {
  return String(html || '').slice(0, 5000)
    .replace(/<\s*(script|style|iframe|object|embed)[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/<\s*(\/?)\s*([a-z0-9]+)([^>]*)>/gi, (m, close, tag, attrs) => {
      if (!ALLOWED.test(tag)) return '';
      if (close) return `</${tag.toLowerCase()}>`;
      if (tag.toLowerCase() === 'a') { const hm = /href\s*=\s*"([^"]*)"/i.exec(attrs) || /href\s*=\s*'([^']*)'/i.exec(attrs); const href = hm && /^(https?:\/\/|mailto:|tel:|#)/i.test(hm[1]) ? hm[1].replace(/"/g, '&quot;') : '#'; return `<a href="${href}"${/^https?:/i.test(href) ? ' target="_blank" rel="noopener"' : ''}>`; }
      return `<${tag.toLowerCase()}>`;
    });
}
router.get('/content', h(async (req, res) => {
  res.json(await all(`SELECT c.key, c.kind, c.value, c.orig, c.page, c.updated_at, u.email AS by, (SELECT count(*) FROM content_history hh WHERE hh.key = c.key)::int AS versions FROM content c LEFT JOIN users u ON u.id = c.updated_by ORDER BY c.updated_at DESC`));
}));
router.get('/content/history', h(async (req, res) => {
  res.json(await all(`SELECT hh.id, hh.key, hh.kind, hh.value, hh.orig, hh.page, hh.at, u.email AS by FROM content_history hh LEFT JOIN users u ON u.id = hh.by ${req.query.key ? 'WHERE hh.key = $1' : ''} ORDER BY hh.at DESC LIMIT 200`, req.query.key ? [req.query.key] : []));
}));
router.put('/content', h(async (req, res) => {
  const items = Array.isArray(req.body.items) ? req.body.items.slice(0, 500) : [];
  if (!items.length) throw bad('Nothing to save.');
  await tx(async (c) => {
    for (const it of items) {
      const key = String(it.key || '').slice(0, 400), kind = it.kind === 'img' ? 'img' : 'text';
      if (!key) continue;
      const value = kind === 'img' ? (/^(\/api\/media\/[0-9a-f-]{36}|https:\/\/[^"'<>\s]+)$/.test(it.value || '') ? it.value : null) : clean(it.value);
      if (value === null) throw bad('Images must be uploaded through the editor.');
      const orig = String(it.orig || '').slice(0, 5000), pg = String(it.page || '').slice(0, 40);
      await c.query(`INSERT INTO content (key, kind, value, orig, page, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5,$6,now())
        ON CONFLICT (key) DO UPDATE SET kind = EXCLUDED.kind, value = EXCLUDED.value, page = EXCLUDED.page, updated_by = EXCLUDED.updated_by, updated_at = now()`, [key, kind, value, orig, pg, req.user.id]);
      await c.query(`INSERT INTO content_history (key, kind, value, orig, page, by) VALUES ($1,$2,$3,$4,$5,$6)`, [key, kind, value, orig, pg, req.user.id]);
    }
  });
  site.bustContent();
  await audit(req, 'content_saved', { count: items.length, pages: [...new Set(items.map((i) => i.page))] });
  res.json({ ok: true, saved: items.length });
}));
router.post('/content/revert', h(async (req, res) => {
  const keys = (Array.isArray(req.body.keys) ? req.body.keys : [req.body.key]).filter(Boolean).slice(0, 500);
  for (const key of keys) {
    const c = await one('DELETE FROM content WHERE key = $1 RETURNING kind, orig, page', [key]);
    if (c) await q(`INSERT INTO content_history (key, kind, value, orig, page, by) VALUES ($1,$2,NULL,$3,$4,$5)`, [key, c.kind, c.orig, c.page, req.user.id]);
  }
  site.bustContent();
  await audit(req, 'content_reverted', { count: keys.length });
  res.json({ ok: true });
}));
router.post('/content/restore', h(async (req, res) => {
  const v = await one('SELECT * FROM content_history WHERE id = $1', [req.body.id]);
  if (!v || v.value === null) throw bad('That version can’t be restored.');
  await q(`INSERT INTO content (key, kind, value, orig, page, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5,$6,now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`, [v.key, v.kind, v.value, v.orig, v.page, req.user.id]);
  await q(`INSERT INTO content_history (key, kind, value, orig, page, by) VALUES ($1,$2,$3,$4,$5,$6)`, [v.key, v.kind, v.value, v.orig, v.page, req.user.id]);
  site.bustContent();
  await audit(req, 'content_restored', { key: v.key });
  res.json({ ok: true });
}));

// ---- speakers (the home page lineup) ----
const PHOTO = /^(\/api\/media\/[0-9a-f-]{36}|img\/[a-z0-9/_.-]+\.(svg|jpe?g|png|webp)|https:\/\/[^"'<>\s]+)$/i;
router.get('/speakers', h(async (req, res) => res.json(await S.get('speakers', null))));
router.put('/speakers', h(async (req, res) => {
  const list = Array.isArray(req.body.speakers) ? req.body.speakers.slice(0, 120) : null;
  if (!list) throw bad('Send the full speaker list.');
  const out = list.map((x, i) => {
    const name = String(x.name || '').trim().slice(0, 80);
    if (!name) throw bad(`Speaker ${i + 1} needs a name.`);
    const photo = String(x.photo || '').trim();
    if (photo && !PHOTO.test(photo)) throw bad(`The photo for ${name} must be uploaded here.`);
    return { id: String(x.id || '').replace(/[^a-z0-9-]/gi, '').slice(0, 40) || ('s' + Date.now().toString(36) + i), name, title: String(x.title || '').trim().slice(0, 120), photo, headliner: !!x.headliner, hidden: !!x.hidden };
  });
  await S.set('speakers', out, req.user.id); site.bustContent();
  await audit(req, 'speakers_updated', { count: out.length });
  res.json({ ok: true, speakers: out });
}));
// ---- home page sections: show or hide ----
router.put('/settings/sections', h(async (req, res) => {
  const hidden = (Array.isArray(req.body.hidden) ? req.body.hidden : []).map(String).filter((x) => /^[A-Za-z][\w-]{0,40}$/.test(x)).slice(0, 40);
  await S.set('sections', { hidden }, req.user.id); site.bustContent();
  await audit(req, 'sections_updated', { hidden });
  res.json({ ok: true, hidden });
}));

// images for the content editor
const inDb = C.fileStorage === 'db';
const upload = multer({
  storage: inDb ? multer.memoryStorage() : multer.diskStorage({ destination: (r, f, cb) => { fs.mkdirSync(C.uploadDir, { recursive: true }); cb(null, C.uploadDir); }, filename: (r, f, cb) => cb(null, `m-${Date.now()}-${Math.random().toString(36).slice(2)}${path.extname(f.originalname).toLowerCase().replace(/[^.a-z]/g, '')}`) }),
  limits: { fileSize: Math.min(C.uploadMaxMb, 4) * 1048576 },
  fileFilter: (r, f, cb) => cb(/^image\/(jpeg|png|webp|gif|svg\+xml)$/.test(f.mimetype) ? null : bad('Upload a JPG, PNG, WebP, GIF or SVG image.'), true),
});
router.post('/media', upload.single('file'), h(async (req, res) => {
  if (!req.file) throw bad('No image received.');
  const f = await one(`INSERT INTO files (user_id, kind, name, mime, size, path, data, shared) VALUES ($1,'media',$2,$3,$4,$5,$6,true) RETURNING id`,
    [req.user.id, req.file.originalname.slice(0, 200), req.file.mimetype, req.file.size, inDb ? null : path.basename(req.file.path), inDb ? req.file.buffer : null]);
  await audit(req, 'image_uploaded', { name: req.file.originalname });
  res.json({ id: f.id, url: '/api/media/' + f.id });
}));
router.get('/media', h(async (req, res) => res.json(await all(`SELECT id, name, mime, size, created_at FROM files WHERE kind = 'media' ORDER BY created_at DESC LIMIT 100`))));

// ================= AUDIT =================
router.get('/audit', h(async (req, res) => {
  res.json(await all(`SELECT a.at, a.action, a.detail, u.email FROM audit a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.at DESC LIMIT 100 OFFSET $1`, [page(req) * 100]));
}));

module.exports = router;
