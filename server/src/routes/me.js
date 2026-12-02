// The signed-in person: state, account sync, and everything shared with other people
// (team invites, investor 1-on-1s, cohort links, gifted passes, notifications).
const express = require('express');
const C = require('../config');
const { q, one, all, tx } = require('../db');
const { uid, lower, EMAIL, h, bad } = require('../util');
const { auth, verifiedOnly } = require('../auth');
const { notify } = require('../messaging');
const { stateFor, saveAccount, tierName } = require('../domain');
const { TIERS } = require('../pricing');

const router = express.Router();
router.use(auth());

const fresh = (id) => one('SELECT * FROM users WHERE id = $1', [id]);
const send = async (req, res) => res.json(await stateFor(await fresh(req.user.id), req.sess));

router.get('/state', h(send));

router.put('/', h(async (req, res) => {
  await saveAccount(req.user, req.body.account, req.body.workspace);
  if (req.body.state) return send(req, res);
  res.json({ ok: true });
}));

router.delete('/', h(async (req, res) => {
  await tx(async (c) => {
    await c.query(`INSERT INTO audit (user_id, action, detail) VALUES ($1, 'account_deleted', $2)`, [req.user.id, { email: req.user.email }]);
    await c.query('UPDATE orders SET user_id = NULL WHERE user_id = $1', [req.user.id]);   // invoices are kept for tax law
    await c.query('DELETE FROM users WHERE id = $1', [req.user.id]);
  });
  res.json({ ok: true });
}));

// ---- notifications ----
router.post('/notes/read', verifiedOnly, h(async (req, res) => {
  await q('UPDATE notifications SET read = true WHERE email = $1 AND NOT read', [req.user.email]);
  res.json({ ok: true });
}));

// ---- startup team: join the startup that invited me ----
router.post('/team/join', verifiedOnly, h(async (req, res) => {
  const inv = await one(`SELECT tm.*, o.email AS owner_email, o.name AS owner_name FROM team_members tm JOIN users o ON o.id = tm.owner_id WHERE tm.email = $1 AND tm.joined_id IS NULL ORDER BY tm.created_at LIMIT 1`, [req.user.email]);
  if (!inv) throw bad('No team invite found for this email.');
  await tx(async (c) => {
    await c.query('UPDATE team_members SET joined_id = $3 WHERE owner_id = $1 AND email = $2', [inv.owner_id, inv.email, req.user.id]);
    await c.query(`INSERT INTO roles (user_id, role, status, org_owner, access) VALUES ($1,'startup','verified',$2,$3)
      ON CONFLICT (user_id, role) DO UPDATE SET org_owner = EXCLUDED.org_owner, access = EXCLUDED.access, updated_at = now()`, [req.user.id, inv.owner_id, inv.role]);
  });
  notify(inv.owner_email, `${req.user.name || req.user.email} joined your startup team on Entrecon.`, 'st_team');
  send(req, res);
}));

// ---- investor 1-on-1 requests ----
router.post('/meetings', verifiedOnly, h(async (req, res) => {
  const inv = await one(`SELECT r.status, r.data FROM roles r WHERE r.user_id = $1 AND r.role = 'investor'`, [req.user.id]);
  if (!inv || inv.status !== 'verified') throw bad('Your investor account needs to be verified first.', 403);
  const ownerEmail = lower(String(req.body.startup || '').replace(/^acct:/, ''));
  const owner = await one(`SELECT u.id, u.email, r.data FROM users u JOIN roles r ON r.user_id = u.id AND r.role = 'startup' AND r.org_owner IS NULL WHERE u.email = $1`, [ownerEmail]);
  if (!owner) throw bad('Startup not found.', 404);
  const ins = await q(`INSERT INTO meeting_requests (id, investor_id, owner_id, startup_name) VALUES ($1,$2,$3,$4) ON CONFLICT (investor_id, owner_id) DO NOTHING`, ['m' + uid(8), req.user.id, owner.id, (owner.data || {}).name || '']);
  if (ins.rowCount) {
    const firm = (inv.data || {}).firm;
    const team = (await all('SELECT email FROM team_members WHERE owner_id = $1 AND joined_id IS NOT NULL', [owner.id])).map((t) => t.email);
    [owner.email].concat(team).forEach((e) => notify(e, `${req.user.name || 'An investor'}${firm ? ` (${firm})` : ''} requested a 1-on-1 at Entrecon 3.0.`, 'investors'));
  }
  send(req, res);
}));
router.post('/meetings/:id/answer', verifiedOnly, h(async (req, res) => {
  const st = req.body.status === 'accepted' ? 'accepted' : 'declined';
  const m = await one(`SELECT m.*, i.email AS inv_email FROM meeting_requests m JOIN users i ON i.id = m.investor_id WHERE m.id = $1 AND (m.owner_id = $2 OR m.owner_id IN (SELECT org_owner FROM roles WHERE user_id = $2 AND org_owner IS NOT NULL))`, [req.params.id, req.user.id]);
  if (!m) throw bad('Request not found.', 404);
  const slot = st === 'accepted' ? String(req.body.slot || '').slice(0, 20) : null;
  await q(`UPDATE meeting_requests SET status = $2, slot = $3, answered_at = now() WHERE id = $1`, [m.id, st, slot]);
  notify(m.inv_email, `${m.startup_name || 'A startup'} ${st === 'accepted' ? `accepted your 1-on-1 request${slot ? ' for ' + slot + ' on 12 March' : ''}` : 'declined your 1-on-1 request'}.`, 'inv_tables');
  send(req, res);
}));

// ---- incubator cohort links ----
router.post('/links', verifiedOnly, h(async (req, res) => {
  const r = await one(`SELECT status, data FROM roles WHERE user_id = $1 AND role = 'incubator'`, [req.user.id]);
  if (!r || r.status !== 'verified') throw bad('Your organisation account needs to be verified first.', 403);
  const name = String(req.body.name || '').trim().slice(0, 120), email = lower(req.body.email);
  if (!name || !EMAIL.test(email)) throw bad('Add the startup name and a valid email.');
  const org = (r.data || {}).org || 'An incubator';
  await q('INSERT INTO links (id, incubator_id, org, startup_name, startup_email) VALUES ($1,$2,$3,$4,$5)', ['l' + uid(8), req.user.id, org, name, email]);
  notify(email, `${org} wants to list your startup in their cohort.`, 'st_home');
  send(req, res);
}));
router.post('/links/:id/answer', verifiedOnly, h(async (req, res) => {
  const st = req.body.status === 'linked' ? 'linked' : 'declined';
  const l = await one(`SELECT l.*, i.email AS inc_email FROM links l JOIN users i ON i.id = l.incubator_id WHERE l.id = $1 AND l.status = 'requested' AND (l.startup_email = $2 OR l.startup_email IN (SELECT o.email FROM roles r JOIN users o ON o.id = r.org_owner WHERE r.user_id = $3))`, [req.params.id, req.user.email, req.user.id]);
  if (!l) throw bad('Request not found.', 404);
  await q('UPDATE links SET status = $2 WHERE id = $1', [l.id, st]);
  notify(l.inc_email, `${l.startup_name} ${st === 'linked' ? 'accepted' : 'declined'} your cohort request.`, 'inc_cohort');
  send(req, res);
}));

// ---- complimentary passes from partners ----
router.post('/comps', verifiedOnly, h(async (req, res) => {
  const r = await one(`SELECT status, data FROM roles WHERE user_id = $1 AND role = 'partner'`, [req.user.id]);
  if (!r || r.status !== 'verified') throw bad('Your partner account needs to be approved first.', 403);
  const name = String(req.body.name || '').trim().slice(0, 120), email = lower(req.body.email);
  if (!name || !EMAIL.test(email)) throw bad('Add a name and a valid email.');
  const used = await one(`SELECT count(*)::int AS n FROM claims WHERE from_user = $1 AND pass_id IS NULL AND status <> 'revoked'`, [req.user.id]);
  if (used.n >= C.partnerComps) throw bad(`Your package includes ${C.partnerComps} complimentary passes, and they’re all assigned.`);
  const from = (r.data || {}).org || 'A partner';
  await q(`INSERT INTO claims (id, email, name, tier, from_label, from_user) VALUES ($1,$2,$3,'allaccess',$4,$5)`, ['c' + uid(10), email, name, from, req.user.id]);
  notify(email, `${from} gave you an All-access pass for Entrecon 3.0. Sign in with this email to claim it.`, 'tickets');
  send(req, res);
}));
router.delete('/comps/:i', verifiedOnly, h(async (req, res) => {
  const list = await all(`SELECT id, status FROM claims WHERE from_user = $1 AND pass_id IS NULL AND status <> 'revoked' ORDER BY created_at`, [req.user.id]);
  const c = list[parseInt(req.params.i, 10)];
  if (!c) throw bad('Not found.', 404);
  if (c.status === 'claimed') throw bad('That pass has already been claimed.');
  await q(`UPDATE claims SET status = 'revoked' WHERE id = $1`, [c.id]);
  send(req, res);
}));

// ---- claim passes given to my email ----
router.post('/claims/claim', verifiedOnly, h(async (req, res) => {
  const open = await all(`SELECT * FROM claims WHERE email = $1 AND status = 'open'`, [req.user.email]);
  for (const c of open) {
    await tx(async (t) => {
      if (c.pass_id) {
        const p = (await t.query(`UPDATE passes SET holder_id = $2, name = CASE WHEN name = '' THEN $3 ELSE name END, log = log || $4::jsonb, updated_at = now() WHERE id = $1 AND status IN ('active','reserved') RETURNING id`,
          [c.pass_id, req.user.id, req.user.name || c.name, JSON.stringify([{ at: new Date().toISOString(), e: 'Claimed by ' + req.user.email }])])).rows[0];
        await t.query(`UPDATE claims SET status = $2, claimed_at = now() WHERE id = $1`, [c.id, p ? 'claimed' : 'revoked']);
      } else {
        const oid = 'GIFT-' + uid(5), tier = TIERS[c.tier] ? c.tier : 'allaccess';
        const pricing = { items: [{ d: `${tierName(tier)} pass · gift from ${c.from_label}`, q: 1, r: 0, a: 0 }], taxable: 0, cgst: 0, sgst: 0, igst: 0, total: 0, pos: '09' };
        await t.query(`INSERT INTO orders (id, user_id, kind, status, tier, qty, amount_paise, pricing, payload, buyer_email, method, paid_at) VALUES ($1,$2,'comp','paid',$3,1,0,$4,$5,$6,'comp',now())`,
          [oid, req.user.id, tier, pricing, { buyer: { name: req.user.name || c.name, email: req.user.email }, from: c.from_label }, req.user.email]);
        await t.query(`INSERT INTO passes (id, order_id, n, tier, name, email, status, log) VALUES ($1,$2,1,$3,$4,$5,'active',$6)`,
          [oid + '-1', oid, tier, req.user.name || c.name, req.user.email, JSON.stringify([{ at: new Date().toISOString(), e: 'Claimed from ' + c.from_label }])]);
        await t.query(`UPDATE claims SET status = 'claimed', order_id = $2, claimed_at = now() WHERE id = $1`, [c.id, oid]);
      }
    });
  }
  send(req, res);
}));

// ---- name or transfer a pass I bought ----
router.post('/passes/:id/assign', h(async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 120), email = lower(req.body.email);
  if (!name || !EMAIL.test(email)) throw bad('Add a name and a valid email.');
  const p = await one(`SELECT p.*, o.user_id FROM passes p JOIN orders o ON o.id = p.order_id WHERE p.id = $1 AND o.user_id = $2 AND p.status <> 'cancelled'`, [req.params.id, req.user.id]);
  if (!p) throw bad('Pass not found.', 404);
  if (p.checked_in_at) throw bad('This pass has already been used at the door.');
  const transfer = !!p.name;
  await tx(async (c) => {
    // a transfer gets a new QR code; the old one stops working
    await c.query(`UPDATE passes SET name = $2, email = $3, holder_id = NULL, qr_nonce = CASE WHEN $4 THEN encode(gen_random_bytes(6),'hex') ELSE qr_nonce END, log = log || $5::jsonb, updated_at = now() WHERE id = $1`,
      [p.id, name, email, transfer, JSON.stringify([{ at: new Date().toISOString(), e: (transfer ? 'Transferred to ' : 'Assigned to ') + name }])]);
    await c.query(`UPDATE claims SET status = 'revoked' WHERE pass_id = $1 AND status = 'open'`, [p.id]);
    if (email !== req.user.email) await c.query(`INSERT INTO claims (id, email, name, tier, from_label, from_user, pass_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`, ['c' + uid(10), email, name, p.tier, req.user.name || req.user.email, req.user.id, p.id]);
  });
  if (email !== req.user.email) notify(email, `${req.user.name || 'Someone'} ${transfer ? 'transferred' : 'assigned'} a ${tierName(p.tier)} pass for Entrecon 3.0 to you. Sign in with this email to see your QR code.`, 'tickets');
  send(req, res);
}));

module.exports = router;
