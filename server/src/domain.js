// Shapes the database into the objects the web app already works with, and applies the
// account changes the app sends back — keeping review status, payments and shared data server-controlled.
const C = require('./config');
const { q, one, all, tx } = require('./db');
const { uid, lower, passCode, EMAIL } = require('./util');
const { notify } = require('./messaging');
const { TIERS } = require('./pricing');

const ROLES = ['member', 'startup', 'investor', 'incubator', 'partner', 'expert'];
const VERIFY = { member: 'none', startup: 'light', investor: 'review', incubator: 'review', partner: 'code', expert: 'invite' };
const ROLE_NAME = { member: 'Entrecon member', startup: 'Startup', investor: 'Investor', incubator: 'Incubator or accelerator', partner: 'Partner', expert: 'Mentor, expert or speaker' };
const day = (d) => (d ? new Date(d).toISOString() : '');
const tierName = (t) => (TIERS[t] ? TIERS[t].name : t);

// Status a role gets when its profile is submitted.
function submittedStatus(role, codes) {
  const v = VERIFY[role];
  if (v === 'none') return 'verified';
  if (v === 'code') return String((codes || {}).partner || '').toUpperCase() === C.codes.partner ? 'verified' : 'pending';
  if (v === 'invite') return String((codes || {}).expert || '').toUpperCase() === C.codes.expert ? 'verified' : 'pending';
  return 'pending';
}

// ---------- orders and passes as the app shows them ----------
function orderDoc(o, refunds = []) {
  const p = o.pricing || {}, pl = o.payload || {};
  const kind = o.kind === 'cart' || o.kind === 'bank' || o.kind === 'application' ? 'new' : o.kind;
  const paid = o.status === 'paid' || o.status === 'refunded' || o.status === 'cancelled';
  return {
    id: o.id, kind, created: day(o.created_at), tier: o.tier, qty: o.qty, ext: !!p.ext, coupon: p.coupon || '',
    buyer: pl.buyer || {}, bill: pl.bill || { gst: false, gstin: '', legal: '', addr: '', state: '09' },
    items: p.items || [], amt: { taxable: p.taxable || 0, cgst: p.cgst || 0, sgst: p.sgst || 0, igst: p.igst || 0, total: p.total || 0, pos: p.pos || '09' },
    status: o.status === 'created' ? 'pending' : o.status === 'refunded' || o.status === 'cancelled' ? 'paid' : o.status,
    pay: o.kind === 'application' ? null : { method: o.method || (o.kind === 'bank' ? 'bank' : ''), id: o.payment_id || '', at: paid ? day(o.paid_at) : '', due: o.status === 'pending' ? day(new Date(new Date(o.created_at).getTime() + 7 * 864e5)) : '' },
    invoice: o.invoice_no || '',
    refunds: refunds.filter((r) => r.order_id === o.id).map((r) => ({ tix: r.pass_id, amt: Number(r.amount_paise) / 100, at: day(r.created_at), status: r.status === 'processed' ? 'Refunded' : 'Processing' })),
  };
}
function passDoc(p, orderId) {
  return { id: p.id, n: p.n, order: orderId || p.order_id, tier: p.tier, ext: p.ext, name: p.name, email: p.email, status: p.status, log: p.log || [],
    qr: p.status === 'active' ? passCode(p.id, p.qr_nonce) : '', checkedIn: day(p.checked_in_at) };
}

// ---------- account ----------
async function rolesOf(userId) {
  return all(`SELECT r.*, o.email AS org_email, os.data AS org_data, os.status AS org_status
    FROM roles r LEFT JOIN users o ON o.id = r.org_owner LEFT JOIN roles os ON os.user_id = r.org_owner AND os.role = 'startup'
    WHERE r.user_id = $1 ORDER BY r.created_at`, [userId]);
}
function roleObj(r) {
  const o = { status: r.status, data: r.data || {} };
  if (r.note) o.note = r.note;
  if (r.reply) o.reply = r.reply;
  if (r.org_owner) { o.org = r.org_email; o.member = true; o.access = r.access || 'member'; o.data = r.org_data || r.data || {}; o.status = r.org_status || r.status; }
  return o;
}
async function accountOf(u) {
  const acc = Object.assign({}, u.account || {});
  acc.email = u.email; acc.via = u.via; acc.created = day(u.created_at);
  acc.basic = Object.assign({ name: u.name || '' }, acc.basic || {});
  if (u.mobile_verified && u.mobile && String(acc.basic.mobile || '').replace(/\D/g, '').slice(-10) === u.mobile) acc.basic.mobileOk = true; else delete acc.basic.mobileOk;
  acc.roles = {}; (await rolesOf(u.id)).forEach((r) => { acc.roles[r.role] = roleObj(r); });
  acc.team = (await all('SELECT email, role, joined_id IS NOT NULL AS joined FROM team_members WHERE owner_id = $1 ORDER BY created_at', [u.id])).map((t) => ({ email: t.email, role: t.role, joined: t.joined }));
  acc.comps = (await all(`SELECT name, email FROM claims WHERE from_user = $1 AND pass_id IS NULL AND status <> 'revoked' ORDER BY created_at`, [u.id]));
  acc.reqs = (await all(`SELECT m.created_at, o.email FROM meeting_requests m JOIN users o ON o.id = m.owner_id WHERE m.investor_id = $1 ORDER BY m.created_at`, [u.id])).map((m) => ({ id: 'acct:' + m.email, at: day(m.created_at) }));
  delete acc.mobCode; delete acc.ws;
  return acc;
}

// Apply the account object the app sends. Review status, team joins and partner passes are not taken from the browser.
async function saveAccount(u, inc, ws) {
  inc = inc && typeof inc === 'object' ? inc : {};
  const keep = {};
  for (const k of Object.keys(inc)) if (!['email', 'via', 'created', 'roles', 'team', 'comps', 'reqs', 'ws', 'mobCode', 'codes'].includes(k)) keep[k] = inc[k];
  if (inc.codes) keep.codes = { partner: String(inc.codes.partner || '').toUpperCase().slice(0, 40), expert: String(inc.codes.expert || '').toUpperCase().slice(0, 40) };
  const basic = keep.basic || {};
  const name = String(basic.name || u.name || '').slice(0, 120);
  const cur = await rolesOf(u.id), byRole = {}; cur.forEach((r) => { byRole[r.role] = r; });
  const events = [];
  await tx(async (c) => {
    // roles
    const incRoles = inc.roles && typeof inc.roles === 'object' ? inc.roles : {};
    for (const role of Object.keys(incRoles)) {
      if (!ROLES.includes(role)) continue;
      const x = incRoles[role] || {}, have = byRole[role], data = x.data && typeof x.data === 'object' ? x.data : {};
      if (have && have.org_owner) {
        // a team member editing the shared startup profile (admins only)
        if (have.access === 'admin' && JSON.stringify(data) !== JSON.stringify(have.org_data || {})) await c.query(`UPDATE roles SET data = $2, updated_at = now() WHERE user_id = $1 AND role = 'startup'`, [have.org_owner, data]);
        continue;
      }
      if (!have && x.member) continue;   // joining someone else's startup happens through /api/me/team/join
      let status = have ? have.status : 'incomplete';
      const want = x.status;
      if (want === 'incomplete' && !have) status = VERIFY[role] === 'none' ? 'verified' : 'incomplete';
      else if ((want === 'pending' || want === 'verified') && (!have || have.status === 'incomplete')) status = submittedStatus(role, keep.codes);
      else if (want === 'pending' && have && have.status === 'info') status = 'pending';  // answered a request for more info
      else if (want === 'verified' && have && have.status === 'pending' && submittedStatus(role, keep.codes) === 'verified') status = 'verified';
      if (status === 'pending' && (!have || have.status !== 'pending')) events.push(['review', role]);
      const reply = x.reply && (!have || x.reply !== have.reply) ? String(x.reply).slice(0, 2000) : have ? have.reply : null;
      if (have) await c.query('UPDATE roles SET data = $3, status = $4, reply = $5, updated_at = now() WHERE user_id = $1 AND role = $2', [u.id, role, data, status, reply]);
      else await c.query('INSERT INTO roles (user_id, role, data, status, reply) VALUES ($1,$2,$3,$4,$5)', [u.id, role, data, status, reply]);
    }

    // team: notify new invitees
    if (Array.isArray(inc.team)) {
      const want = new Map();
      inc.team.forEach((t) => { const e = lower(t && t.email); if (EMAIL.test(e) && e !== u.email) want.set(e, t.role === 'admin' ? 'admin' : 'member'); });
      const have = new Map((await c.query('SELECT email, role FROM team_members WHERE owner_id = $1', [u.id])).rows.map((r) => [r.email, r.role]));
      for (const [e, role] of want) {
        if (!have.has(e)) { await c.query('INSERT INTO team_members (owner_id, email, role) VALUES ($1,$2,$3)', [u.id, e, role]); events.push(['team', e]); }
        else if (have.get(e) !== role) await c.query('UPDATE team_members SET role = $3 WHERE owner_id = $1 AND email = $2', [u.id, e, role]);
      }
      for (const e of have.keys()) if (!want.has(e)) {
        await c.query('DELETE FROM team_members WHERE owner_id = $1 AND email = $2', [u.id, e]);
        await c.query(`DELETE FROM roles r USING users m WHERE m.id = r.user_id AND m.email = $2 AND r.role = 'startup' AND r.org_owner = $1`, [u.id, e]);
      }
    }

    const sets = ['account = $2', 'name = $3', 'updated_at = now()'], params = [u.id, keep, name];
    if (ws && typeof ws === 'object') {
      const w = Object.assign({}, ws); delete w.orders; delete w.tix;   // payments come from the server, never the browser
      params.push(w); sets.push(`workspace = $${params.length}`);
      const code = String(w.ref || '').toUpperCase();
      if (/^ENT-[A-Z]{2,8}-[A-Z0-9]{4}$/.test(code)) {
        const clash = await c.query('SELECT 1 FROM users WHERE ref_code = $1 AND id <> $2', [code, u.id]);
        if (!clash.rowCount) { params.push(code); sets.push(`ref_code = $${params.length}`); }
      }
    }
    await c.query(`UPDATE users SET ${sets.join(', ')} WHERE id = $1`, params);
  });
  const startup = ((inc.roles || {}).startup || {}).data || {};
  for (const [k, v] of events) {
    if (k === 'team') notify(v, `${name || u.email} invited you to join ${startup.name || 'their startup'} on Entrecon. Sign up with this email to join.`, 'st_home');
    if (k === 'review') C.adminEmails.forEach((a) => notify(a, `New ${ROLE_NAME[v].toLowerCase()} account to review: ${name || u.email}.`, 'admin', false));
  }
}

// ---------- everything the app needs after sign-in ----------
async function stateFor(u, sess) {
  const verified = !!(sess && sess.verified);
  const account = await accountOf(u);
  const ws = Object.assign({}, u.workspace || {});
  const myRoles = account.roles;
  const isInv = myRoles.investor && myRoles.investor.status === 'verified';
  const isInc = myRoles.incubator && myRoles.incubator.status === 'verified';

  // orders I bought, passes in them, and passes others gave me
  const orders = await all('SELECT * FROM orders WHERE user_id = $1 OR (user_id IS NULL AND buyer_email = $2) ORDER BY created_at DESC', [u.id, u.email]);
  const oids = orders.map((o) => o.id);
  const refunds = oids.length ? await all('SELECT * FROM refunds WHERE order_id = ANY($1)', [oids]) : [];
  const passes = oids.length ? await all('SELECT * FROM passes WHERE order_id = ANY($1) ORDER BY order_id, n', [oids]) : [];
  const held = await all(`SELECT p.*, o.payload->'buyer'->>'name' AS from_name FROM passes p JOIN orders o ON o.id = p.order_id WHERE p.holder_id = $1 AND (o.user_id IS NULL OR o.user_id <> $1)`, [u.id]);
  const oDocs = orders.filter((o) => o.status !== 'created' && o.status !== 'failed').map((o) => orderDoc(o, refunds));
  const tix = passes.filter((p) => oDocs.some((d) => d.id === p.order_id)).map((p) => passDoc(p));
  held.forEach((p) => {
    const gid = 'GIFT-' + p.id;
    oDocs.push({ id: gid, kind: 'comp', created: day(p.updated_at), tier: p.tier, qty: 1, ext: p.ext, coupon: '', buyer: { name: u.name, email: u.email }, bill: { gst: false, state: '09' },
      items: [{ d: `${tierName(p.tier)} pass · from ${p.from_name || 'a friend'}`, q: 1, r: 0, a: 0 }], amt: { taxable: 0, cgst: 0, sgst: 0, igst: 0, total: 0, pos: '09' }, status: 'paid', pay: { method: 'comp', id: '', at: day(p.updated_at) }, invoice: '', refunds: [] });
    tix.push(passDoc(p, gid));
  });

  const others = {};
  const stub = (row, roles, extra) => { others[row.email] = Object.assign({ email: row.email, done: true, basic: { name: row.name || '', linkedin: ((row.account || {}).basic || {}).linkedin || '' }, roles: roles || {}, team: [] }, extra || {}); return others[row.email]; };

  let notes = [], mreq = [], claims = [], links = [];
  if (verified) {
    notes = (await all('SELECT * FROM notifications WHERE email = $1 ORDER BY created_at DESC LIMIT 100', [u.email])).map((n) => ({ id: n.id, to: n.email, t: n.text, tab: n.tab, at: day(n.created_at), read: n.read }));
    claims = (await all(`SELECT * FROM claims WHERE email = $1 AND status = 'open'`, [u.email])).map((c) => ({ id: c.id, email: c.email, name: c.name, tier: c.tier, from: c.from_label, st: c.status, at: day(c.created_at) }));
    // startups that invited me to their team
    for (const t of await all(`SELECT tm.role, o.id, o.email, o.name, o.account, r.data, r.status FROM team_members tm JOIN users o ON o.id = tm.owner_id LEFT JOIN roles r ON r.user_id = o.id AND r.role = 'startup' WHERE tm.email = $1 AND tm.joined_id IS NULL`, [u.email]))
      stub(t, { startup: { status: t.status || 'pending', data: t.data || {} } }, { team: [{ email: u.email, role: t.role }] });
    // 1-on-1 requests where I'm the investor or the startup (or on its team)
    const orgIds = [u.id].concat((await all(`SELECT org_owner FROM roles WHERE user_id = $1 AND org_owner IS NOT NULL`, [u.id])).map((r) => r.org_owner));
    mreq = (await all(`SELECT m.*, i.email AS inv_email, i.name AS inv_name, ri.data->>'firm' AS firm, o.email AS owner_email FROM meeting_requests m JOIN users i ON i.id = m.investor_id JOIN users o ON o.id = m.owner_id LEFT JOIN roles ri ON ri.user_id = i.id AND ri.role = 'investor' WHERE m.investor_id = $1 OR m.owner_id = ANY($2) ORDER BY m.created_at DESC`, [u.id, orgIds]))
      .map((m) => ({ id: m.id, inv: m.inv_email, invName: m.inv_name, firm: m.firm || '', sid: 'acct:' + m.owner_email, owner: m.owner_email, stName: m.startup_name, st: m.status, slot: m.slot || '', at: day(m.created_at) }));
    const orgEmails = [u.email].concat(Object.values(myRoles).filter((r) => r.org).map((r) => r.org));
    links = (await all(`SELECT l.*, i.email AS from_email FROM links l JOIN users i ON i.id = l.incubator_id WHERE l.incubator_id = $1 OR l.startup_email = ANY($2) ORDER BY l.created_at DESC`, [u.id, orgEmails]))
      .map((l) => ({ id: l.id, org: l.org, from: l.from_email, st_name: l.startup_name, email: l.startup_email, st: l.status, at: day(l.created_at) }));
  }
  // startup directory for verified investors and incubators (deal flow, cohort)
  if (verified && (isInv || isInc)) {
    for (const s of await all(`SELECT u.email, u.name, u.account, r.data, r.status, (SELECT f.id FROM files f WHERE f.user_id = u.id AND f.kind = 'deck' AND f.shared ORDER BY f.created_at DESC LIMIT 1) AS deck
        FROM roles r JOIN users u ON u.id = r.user_id WHERE r.role = 'startup' AND r.org_owner IS NULL AND r.status IN ('pending','verified') AND u.id <> $1 AND coalesce(r.data->>'name','') <> '' ORDER BY r.updated_at DESC LIMIT 300`, [u.id])) {
      const d = Object.assign({}, s.data || {}); if (s.deck) d.deckUrl = '/api/files/' + s.deck;
      if (!others[s.email]) stub(s, { startup: { status: s.status, data: d } });
    }
  }
  // organisers see every account in the review queue
  if (verified && u.is_admin) {
    const rows = await all(`SELECT u.email, u.name, u.account, r.role, r.status, r.data, r.note, r.reply FROM roles r JOIN users u ON u.id = r.user_id WHERE r.org_owner IS NULL AND u.id <> $1 ORDER BY (r.status IN ('pending','info')) DESC, r.updated_at DESC LIMIT 500`, [u.id]);
    rows.forEach((r) => { const s = others[r.email] || stub(r, {}); s.roles[r.role] = { status: r.status, data: r.data || {}, note: r.note || '', reply: r.reply || '' }; });
  }

  ws.orders = oDocs; ws.tix = tix;
  return {
    me: { email: u.email, account, workspace: ws, admin: u.is_admin, staff: u.is_staff || u.is_admin, verified, emailVerified: u.email_verified, mobileVerified: u.mobile_verified, ref: u.ref_code || '' },
    notes, mreq, claims, links, others,
  };
}

module.exports = { ROLES, VERIFY, ROLE_NAME, submittedStatus, orderDoc, passDoc, accountOf, saveAccount, stateFor, tierName };
