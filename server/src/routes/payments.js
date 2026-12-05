// Razorpay Standard Checkout. The browser never decides the amount:
// /order prices the cart and creates the Razorpay order, /verify checks the signature,
// the webhook is the safety net if the browser closes before /verify.
const express = require('express');
const C = require('../config');
const { q, one, all, tx } = require('../db');
const { uid, lower, EMAIL, h, bad, hmac, safeEq, nextInvoice } = require('../util');
const { priceCart, priceUpgrade, refundPercent, TIERS } = require('../pricing');
const { auth, createSession, findOrCreate } = require('../auth');
const { notify, sendMail, esc } = require('../messaging');

const S = require('../settings');
const cfgNow = async () => ({ tiers: await S.tiers(), coupons: await S.coupons() });
const router = express.Router();

const refOk = (buyerEmail) => async (code) => {
  const u = await one('SELECT email FROM users WHERE ref_code = $1', [code]);
  return !!u && u.email !== lower(buyerEmail);
};
async function price(cart) {
  const code = String(cart.coupon || '').trim().toUpperCase();
  const ok = code ? await refOk((cart.buyer || {}).email)(code) : false;
  return priceCart(cart, () => ok, await cfgNow());
}
function cleanCart(p) {
  p = p || {};
  const b = p.buyer || {};
  return { tier: String(p.tier || ''), qty: parseInt(p.qty, 10) || 1, ext: !!p.ext, coupon: String(p.coupon || '').slice(0, 40),
    buyer: { name: String(b.name || '').slice(0, 120), email: lower(b.email), phone: String(b.phone || '').slice(0, 20), company: String(b.company || '').slice(0, 120), role: String(b.role || '').slice(0, 60), track: String(b.track || '').slice(0, 60) },
    bill: p.bill && typeof p.bill === 'object' ? { gst: !!p.bill.gst, gstin: String(p.bill.gstin || '').toUpperCase().slice(0, 15), legal: String(p.bill.legal || '').slice(0, 160), addr: String(p.bill.addr || '').slice(0, 300), state: String(p.bill.state || '09').slice(0, 2) } : { gst: false, state: '09' },
    attendees: (Array.isArray(p.attendees) ? p.attendees : []).slice(0, 10).map((a) => ({ name: String((a && a.name) || '').slice(0, 120), email: lower(a && a.email) })) };
}

// The buyer: the signed-in user, or an account created for the buyer's email.
async function buyerFor(req, cart) {
  if (req.user) return { user: req.user, token: null };
  if (!EMAIL.test(cart.buyer.email)) throw bad('Add a valid email for the order.');
  const existing = await one('SELECT * FROM users WHERE email = $1', [cart.buyer.email]);
  if (existing) return { user: existing, token: null, existing: true };
  const u = await one(`INSERT INTO users (email, name, via, email_verified, mobile) VALUES ($1,$2,'Pass purchase',false,$3) RETURNING *`, [cart.buyer.email, cart.buyer.name, String(cart.buyer.phone || '').replace(/\D/g, '').slice(-10) || null]);
  await q(`INSERT INTO roles (user_id, role, status) VALUES ($1,'member','verified')`, [u.id]);
  await q(`UPDATE users SET account = $2 WHERE id = $1`, [u.id, { basic: { name: cart.buyer.name, mobile: cart.buyer.phone, city: '', linkedin: '' }, done: true, stage: '', active: 'member', pick: ['member'] }]);
  return { user: u, token: await createSession(u.id, false, req.get('user-agent')), created: true };
}

async function createPasses(c, order, cart, status) {
  const t = TIERS[order.tier];
  for (let i = 0; i < order.qty; i++) {
    const a = cart.attendees[i] || {};
    await c.query('INSERT INTO passes (id, order_id, n, tier, ext, name, email, status, log) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [`${order.id}-${i + 1}`, order.id, i + 1, order.tier, !!(order.pricing && order.pricing.ext), a.name || '', a.email || '', status, JSON.stringify([{ at: new Date().toISOString(), e: 'Issued' }])]);
  }
  if (!t) return;
}

// Passes assigned to someone other than the buyer: they can claim them into their own account.
async function offerClaims(order, cart, buyer) {
  for (let i = 0; i < order.qty; i++) {
    const a = cart.attendees[i] || {};
    if (!a.email || a.email === buyer.email) continue;
    const pid = `${order.id}-${i + 1}`;
    await q(`INSERT INTO claims (id, email, name, tier, from_label, from_user, pass_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`, ['c' + uid(10), a.email, a.name, order.tier, buyer.name || buyer.email, buyer.id, pid]);
    notify(a.email, `${buyer.name || 'Someone'} bought you a ${TIERS[order.tier].name} pass for Entrecon 3.0. Sign in with this email to see your QR code.`, 'tickets');
  }
}

async function markPaid(orderId, payment) {
  const order = await tx(async (c) => {
    const o = (await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId])).rows[0];
    if (!o) throw bad('Order not found', 404);
    if (o.status === 'paid') return { o, already: true };
    const invoice = await nextInvoice(c);
    const upd = (await c.query(`UPDATE orders SET status = 'paid', payment_id = $2, method = $3, invoice_no = $4, paid_at = now(), updated_at = now() WHERE id = $1 RETURNING *`, [orderId, payment.id, payment.method || 'razorpay', invoice])).rows[0];
    if (o.kind === 'cart') {
      const n = (await c.query('SELECT count(*)::int AS n FROM passes WHERE order_id = $1', [o.id])).rows[0].n;
      if (!n) await createPasses(c, upd, o.payload, 'active');
      else await c.query(`UPDATE passes SET status = 'active', log = log || $2::jsonb, updated_at = now() WHERE order_id = $1 AND status = 'reserved'`, [o.id, JSON.stringify([{ at: new Date().toISOString(), e: 'Activated after payment' }])]);
    } else if (o.kind === 'bank') {
      await c.query(`UPDATE passes SET status = 'active', log = log || $2::jsonb, updated_at = now() WHERE order_id = $1 AND status = 'reserved'`, [o.id, JSON.stringify([{ at: new Date().toISOString(), e: 'Activated after payment' }])]);
    } else if (o.kind === 'upgrade') {
      const pid = o.payload.passId, to = o.payload.to;
      const p = (await c.query('SELECT * FROM passes WHERE id = $1 FOR UPDATE', [pid])).rows[0];
      await c.query(`UPDATE passes SET tier = $2, log = log || $3::jsonb, updated_at = now() WHERE id = $1`, [pid, to, JSON.stringify([{ at: new Date().toISOString(), e: `Upgraded from ${TIERS[p.tier].name}` }])]);
    }
    const code = (upd.pricing || {}).coupon;
    if (code && upd.kind !== 'upgrade') await c.query('UPDATE coupons SET used = used + 1 WHERE code = $1', [code]);
    return { o: upd, fresh: o };
  });
  if (!order.already) {
    const o = order.o, b = (o.payload && o.payload.buyer) || {};
    if (o.kind === 'cart') { const buyer = await one('SELECT id, email, name FROM users WHERE id = $1', [o.user_id]); if (buyer) await offerClaims(o, o.payload, { ...buyer, name: b.name || buyer.name }); }
    sendMail(o.buyer_email, `Payment received · ${o.id}`, 'You’re in. See you on 12 March.', `We received ₹${(Number(o.amount_paise) / 100).toLocaleString('en-IN')} for order <b>${esc(o.id)}</b>. Tax invoice <b>${esc(o.invoice_no)}</b>.<br><br>Your passes and QR codes are in My Entrecon. Each person you named gets their own.`, ['Open my passes', C.publicUrl + '/#me']);
  }
  return order.o;
}

// ---- 1. create the order ----
router.post('/order', auth(false), h(async (req, res) => {
  const kind = req.body.kind, p = req.body.payload || {};
  const { rzp, keyId } = await S.gateway();
  let row, token = null, notice = '';
  if (kind === 'cart') {
    const cart = cleanCart(p);
    const pr = await price(cart);
    if (pr.apply) throw bad('Investor passes are by application.');
    const b = await buyerFor(req, cart); token = b.token; if (b.existing) notice = 'existing';
    row = await one(`INSERT INTO orders (id, user_id, kind, status, tier, qty, amount_paise, pricing, payload, buyer_email) VALUES ($1,$2,'cart','created',$3,$4,$5,$6,$7,$8) RETURNING *`,
      ['EC3-' + uid(6), b.user.id, pr.tier, pr.q, Math.round(pr.total * 100), pr, cart, cart.buyer.email]);
  } else if (kind === 'pending') {
    if (!req.user) throw bad('Please sign in again.', 401);
    row = await one(`SELECT * FROM orders WHERE id = $1 AND user_id = $2 AND status = 'pending'`, [String(p.orderId), req.user.id]);
    if (!row) throw bad('That order is not waiting for payment.');
  } else if (kind === 'upgrade') {
    if (!req.user) throw bad('Please sign in again.', 401);
    const pass = await one(`SELECT p.* FROM passes p JOIN orders o ON o.id = p.order_id WHERE p.id = $1 AND o.user_id = $2 AND p.status = 'active'`, [String(p.passId), req.user.id]);
    if (!pass) throw bad('Pass not found.');
    const pr = priceUpgrade(pass.tier, String(p.to), pass.id, await cfgNow());
    const src = await one('SELECT payload FROM orders WHERE id = $1', [pass.order_id]);
    row = await one(`INSERT INTO orders (id, user_id, kind, status, tier, qty, amount_paise, pricing, payload, buyer_email) VALUES ($1,$2,'upgrade','created',$3,1,$4,$5,$6,$7) RETURNING *`,
      ['UPG-' + uid(6), req.user.id, String(p.to), Math.round(pr.total * 100), pr, { passId: pass.id, to: String(p.to), buyer: src.payload.buyer, bill: src.payload.bill }, req.user.email]);
  } else throw bad('Unknown order type.');

  let razorpayOrderId = row.razorpay_order_id;
  if (rzp && !razorpayOrderId) {
    const ro = await rzp.orders.create({ amount: Number(row.amount_paise), currency: 'INR', receipt: row.id, notes: { entrecon_order: row.id } });
    razorpayOrderId = ro.id;
    await q('UPDATE orders SET razorpay_order_id = $2 WHERE id = $1', [row.id, ro.id]);
  }
  res.json({ orderId: row.id, razorpayOrderId, amount: Number(row.amount_paise), currency: 'INR', keyId, test: !rzp, token, notice });
}));

// ---- 2. verify the checkout result ----
router.post('/verify', auth(false), h(async (req, res) => {
  const { orderId, razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
  const { rzp, keySecret } = await S.gateway();
  if (!rzp) throw bad('Payments are in test mode.');
  const o = await one('SELECT * FROM orders WHERE id = $1', [String(orderId)]);
  if (!o || o.razorpay_order_id !== razorpay_order_id) throw bad('Order not found.', 404);
  if (!safeEq(hmac(keySecret, `${razorpay_order_id}|${razorpay_payment_id}`), razorpay_signature)) throw bad('Payment could not be verified.');
  let method = 'razorpay';
  try { method = (await rzp.payments.fetch(razorpay_payment_id)).method || method; } catch (e) { /* keep generic label */ }
  const paid = await markPaid(o.id, { id: razorpay_payment_id, method });
  res.json({ ok: true, invoice: paid.invoice_no, method });
}));

// Test mode only (no Razorpay keys): the simulator in the browser confirms the payment.
router.post('/test-confirm', auth(false), h(async (req, res) => {
  if ((await S.gateway()).rzp) throw bad('Not available with live payments.', 403);
  const o = await one(`SELECT * FROM orders WHERE id = $1 AND status IN ('created','pending')`, [String(req.body.orderId)]);
  if (!o) throw bad('Order not found.', 404);
  if (req.body.fail) { await q(`UPDATE orders SET status = 'failed' WHERE id = $1 AND status = 'created'`, [o.id]); return res.json({ ok: false }); }
  const paid = await markPaid(o.id, { id: 'pay_test_' + uid(10), method: 'test' });
  res.json({ ok: true, invoice: paid.invoice_no, method: 'test', id: paid.payment_id });
}));

// Bank transfer: reserve the passes, activate when the money arrives (organiser marks it paid).
router.post('/reserve', auth(false), h(async (req, res) => {
  const cart = cleanCart(req.body.payload);
  const pr = await price(cart);
  if (pr.apply) throw bad('Investor passes are by application.');
  const b = await buyerFor(req, cart);
  const row = await tx(async (c) => {
    const o = (await c.query(`INSERT INTO orders (id, user_id, kind, status, tier, qty, amount_paise, pricing, payload, buyer_email, method) VALUES ($1,$2,'bank','pending',$3,$4,$5,$6,$7,$8,'bank') RETURNING *`,
      ['EC3-' + uid(6), b.user.id, pr.tier, pr.q, Math.round(pr.total * 100), pr, cart, cart.buyer.email])).rows[0];
    await createPasses(c, o, cart, 'reserved');
    return o;
  });
  sendMail(cart.buyer.email, `Passes reserved · ${row.id}`, 'Your passes are reserved for 7 days', `Transfer <b>₹${(pr.total).toLocaleString('en-IN')}</b> to ${esc(C.seller.name)}${C.seller.bankAccount ? `, A/c ${esc(C.seller.bankAccount)}, IFSC ${esc(C.seller.bankIfsc)}` : ''}, with reference <b>${esc(row.id)}</b>. Passes turn active when the money arrives.`, ['Open My Entrecon', C.publicUrl + '/#me']);
  res.json({ orderId: row.id, token: b.token });
}));

// Investor pass: free, by application. Passes stay "in review" until an organiser approves the investor.
router.post('/apply', auth(false), h(async (req, res) => {
  const cart = cleanCart(req.body.payload); cart.tier = 'investor';
  const pr = await price(cart);
  const b = await buyerFor(req, cart);
  const row = await tx(async (c) => {
    const o = (await c.query(`INSERT INTO orders (id, user_id, kind, status, tier, qty, amount_paise, pricing, payload, buyer_email) VALUES ($1,$2,'application','application','investor',1,0,$3,$4,$5) RETURNING *`,
      ['EC3-' + uid(6), b.user.id, pr, cart, cart.buyer.email])).rows[0];
    await createPasses(c, o, { attendees: [{ name: cart.buyer.name, email: cart.buyer.email }] }, 'review');
    return o;
  });
  C.adminEmails.forEach((a) => notify(a, `New investor pass application: ${cart.buyer.name || cart.buyer.email}.`, 'admin', false));
  res.json({ orderId: row.id, token: b.token });
}));

// Cancel a pass and refund under the policy.
// Cancel a pass and refund it. Members get the policy percentage; organisers can choose any percentage.
async function refundPass(passId, { ownerId = null, pct = null, by = null } = {}) {
  const pass = await one(`SELECT p.*, o.user_id, o.amount_paise, o.qty, o.payment_id, o.id AS oid FROM passes p JOIN orders o ON o.id = p.order_id
    WHERE p.id = $1 AND ($2::uuid IS NULL OR o.user_id = $2) AND o.status = 'paid' AND o.kind <> 'comp' AND p.status = 'active'`, [String(passId), ownerId]);
  if (!pass) throw bad('Pass not found or not refundable.');
  if (pass.checked_in_at && ownerId) throw bad('This pass has already been used.');
  if (pct === null) pct = refundPercent();
  pct = Math.max(0, Math.min(100, Math.round(pct)));
  if (!pct && ownerId) throw bad('Refunds have closed. You can transfer the pass instead.');
  const ups = await all(`SELECT amount_paise FROM orders WHERE kind = 'upgrade' AND status = 'paid' AND payload->>'passId' = $1`, [pass.id]);
  const share = Number(pass.amount_paise) / Math.max(1, pass.qty) + ups.reduce((s, u) => s + Number(u.amount_paise), 0);
  const amount = Math.round(share * pct / 100);
  const { rzp } = await S.gateway();
  let rid = null, status = 'processed';
  if (amount > 0 && rzp && pass.payment_id && /^pay_/.test(pass.payment_id) && !/^pay_test_/.test(pass.payment_id)) {
    const r = await rzp.payments.refund(pass.payment_id, { amount, notes: { pass: pass.id } });
    rid = r.id; status = 'requested';
  }
  await tx(async (c) => {
    await c.query(`UPDATE passes SET status = 'cancelled', log = log || $2::jsonb, updated_at = now() WHERE id = $1`, [pass.id, JSON.stringify([{ at: new Date().toISOString(), e: by ? 'Cancelled by the Entrecon team' : 'Cancelled' }])]);
    if (amount > 0) await c.query(`INSERT INTO refunds (id, order_id, pass_id, amount_paise, pct, status, razorpay_refund_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`, ['rf_' + uid(10), pass.oid, pass.id, amount, pct, status, rid]);
    if (by) await c.query(`INSERT INTO audit (user_id, action, detail) VALUES ($1,'pass_refunded',$2)`, [by, { pass: pass.id, pct, amount: amount / 100 }]);
  });
  return { amount: amount / 100, pct, pass };
}

router.post('/refund', auth(), h(async (req, res) => {
  const r = await refundPass(req.body.passId, { ownerId: req.user.id });
  res.json({ ok: true, amount: r.amount, pct: r.pct });
}));

// ---- webhook (raw body; mounted before express.json in index.js) ----
const webhook = h(async (req, res) => {
  const sig = req.get('x-razorpay-signature');
  const raw = req.rawBody || req.body;
  const { webhookSecret } = await S.gateway();   // rawBody is set when running on Vercel (see app.js)
  if (!webhookSecret || !sig || !Buffer.isBuffer(raw) || !safeEq(hmac(webhookSecret, raw), sig)) return res.status(400).end();
  const evt = JSON.parse(raw.toString('utf8'));
  const pay = evt.payload && evt.payload.payment && evt.payload.payment.entity;
  if (evt.event === 'payment.captured' && pay) {
    const o = await one('SELECT id FROM orders WHERE razorpay_order_id = $1', [pay.order_id]);
    if (o) await markPaid(o.id, { id: pay.id, method: pay.method });
  }
  if (evt.event === 'refund.processed') {
    const ref = evt.payload.refund.entity;
    await q(`UPDATE refunds SET status = 'processed' WHERE razorpay_refund_id = $1`, [ref.id]);
  }
  res.json({ ok: true });
});

module.exports = { router, webhook, markPaid, refundPass };
