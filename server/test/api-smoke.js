// End-to-end API check against a running server: node test/api-smoke.js http://localhost:8099
const B = (process.argv[2] || 'http://localhost:8080') + '/api';
let fails = 0; const ok = (n, c) => { console.log((c ? 'PASS ' : 'FAIL ') + n); if (!c) fails++; };
async function call(tok, m, p, body) { const r = await fetch(B + p, { method: m, headers: Object.assign({ 'content-type': 'application/json' }, tok ? { authorization: 'Bearer ' + tok } : {}), body: body ? JSON.stringify(body) : undefined }); const j = await r.json().catch(() => ({})); if (!r.ok) j._status = r.status; return j; }
async function login(email) { const s = await call(null, 'POST', '/auth/start', { email, mode: 'signup' }); const v = await call(null, 'POST', '/auth/verify', { email, code: s.devCode }); return v.token; }
(async () => {
  const sfx = Date.now().toString(36);
  const E = (n) => `${n}.${sfx}@test.in`;
  // wrong code
  const s0 = await call(null, 'POST', '/auth/start', { email: E('x'), mode: 'login' }); ok('unknown login email flagged', s0.unknown === true);
  const s1 = await call(null, 'POST', '/auth/start', { email: E('x'), mode: 'signup' }); const bad = await call(null, 'POST', '/auth/verify', { email: E('x'), code: '000000' }); ok('wrong code rejected', bad._status === 400);
  const admin = await login('admin@entrecon.in');
  const f = await login(E('founder'));
  // founder onboarding: startup submitted -> pending; tries to self-verify
  await call(f, 'PUT', '/me', { account: { basic: { name: 'Asha Founder', mobile: '9876500001', city: 'Noida' }, done: true, active: 'startup', roles: { member: { status: 'verified', data: {} }, startup: { status: 'verified', data: { name: 'Millet Co', sector: 'D2C brands', stage: 'Seed', line: 'Millet snacks' } } }, team: [{ email: E('cofounder'), role: 'admin' }] }, workspace: { ref: 'ENT-ASHA-AB12', profile: { name: 'Asha' }, orders: [{ id: 'FAKE', status: 'paid' }] } });
  let st = await call(f, 'GET', '/me/state');
  ok('startup cannot self-verify (pending)', st.me.account.roles.startup.status === 'pending');
  ok('member auto-verified', st.me.account.roles.member.status === 'verified');
  ok('fake orders from browser ignored', st.me.workspace.orders.length === 0);
  ok('team invite saved', st.me.account.team.length === 1);
  // investor
  const i = await login(E('inv'));
  await call(i, 'PUT', '/me', { account: { basic: { name: 'Ravi Investor', linkedin: 'linkedin.com/in/ravi' }, done: true, active: 'investor', roles: { investor: { status: 'pending', data: { firm: 'Seed Fund', desig: 'Partner' } } } } });
  st = await call(i, 'GET', '/me/state'); ok('unverified investor sees no startups', !Object.keys(st.others).length);
  let m = await call(i, 'POST', '/me/meetings', { startup: 'acct:' + E('founder') }); ok('unverified investor cannot request 1-on-1', m._status === 403);
  // admin approves
  const ad = await call(admin, 'GET', '/me/state'); ok('admin sees review queue', !!ad.others[E('inv')]);
  const no = await call(f, 'POST', '/admin/decide', { email: E('inv'), role: 'investor', status: 'verified' }); ok('non-admin cannot approve', no._status === 403);
  await call(admin, 'POST', '/admin/decide', { email: E('inv'), role: 'investor', status: 'verified' });
  st = await call(i, 'GET', '/me/state'); ok('investor verified + notified', st.me.account.roles.investor.status === 'verified' && st.notes.length >= 1);
  ok('verified investor sees real startup', !!st.others[E('founder')]);
  m = await call(i, 'POST', '/me/meetings', { startup: 'acct:' + E('founder') }); ok('1-on-1 requested', m.mreq && m.mreq.length === 1);
  st = await call(f, 'GET', '/me/state'); ok('founder sees request', st.mreq.length === 1 && st.notes.some((n) => /1-on-1/.test(n.t)));
  await call(f, 'POST', `/me/meetings/${st.mreq[0].id}/answer`, { status: 'accepted', slot: '11:20' });
  st = await call(i, 'GET', '/me/state'); ok('investor sees accepted with slot', st.mreq[0].st === 'accepted' && st.mreq[0].slot === '11:20');
  // co-founder joins team
  const cf = await login(E('cofounder'));
  st = await call(cf, 'GET', '/me/state'); ok('invitee sees inviting startup', !!st.others[E('founder')] && st.others[E('founder')].team[0].email === E('cofounder'));
  st = await call(cf, 'POST', '/me/team/join'); ok('invitee joined startup', st.me.account.roles.startup && st.me.account.roles.startup.member && st.me.account.roles.startup.data.name === 'Millet Co');
  ok('team member sees 1-on-1', st.mreq.length === 1);
  // buy passes: 3 founder passes, one for a friend, with founder's referral code (by a different buyer)
  const b = await login(E('buyer'));
  const cart = { tier: 'founder', qty: 3, ext: false, coupon: 'ENT-ASHA-AB12', buyer: { name: 'Bina Buyer', email: E('buyer'), phone: '9876500003' }, bill: { gst: false, state: '09' }, attendees: [{ name: 'Bina Buyer', email: E('buyer') }, { name: 'Friend One', email: E('friend') }, {}] };
  const o = await call(b, 'POST', '/payments/order', { kind: 'cart', payload: cart });
  // 7999*3 = 23997; team -2400 = 21597; referral 10% -2160 = 19437; +18% = 22935.66
  ok('server price incl. referral + team discount = 22935.66', o.amount === 2293566);
  const pc = await call(b, 'POST', '/payments/test-confirm', { orderId: o.orderId }); ok('test payment confirmed with invoice', pc.ok && /^EC\/\d\d-\d\d\/\d{4}$/.test(pc.invoice));
  st = await call(b, 'GET', '/me/state'); ok('buyer has 1 order, 3 passes with QR', st.me.workspace.orders.length === 1 && st.me.workspace.tix.length === 3 && /^ECP\./.test(st.me.workspace.tix[0].qr));
  const fr = await login(E('friend'));
  st = await call(fr, 'GET', '/me/state'); ok('friend has a claim', st.claims.length === 1);
  st = await call(fr, 'POST', '/me/claims/claim'); ok('friend claimed pass', st.me.workspace.tix.length === 1 && st.me.workspace.tix[0].id === o.orderId + '-2');
  // door
  const qr = st.me.workspace.tix[0].qr;
  let ci = await call(b, 'POST', '/admin/checkin', { code: qr }); ok('non-staff cannot check in', ci._status === 403);
  ci = await call(admin, 'POST', '/admin/checkin', { code: qr }); ok('check-in works', ci.ok && ci.pass.name === 'Friend One');
  ci = await call(admin, 'POST', '/admin/checkin', { code: qr }); ok('second scan says already in', ci.result === 'already');
  ci = await call(admin, 'POST', '/admin/checkin', { code: qr.slice(0, -1) + (qr.slice(-1) === 'a' ? 'b' : 'a') }); ok('forged QR rejected', ci.result === 'unknown');
  // transfer invalidates old QR
  st = await call(b, 'GET', '/me/state'); const p3 = st.me.workspace.tix.find((t) => t.n === 1); const oldQr = p3.qr;
  st = await call(b, 'POST', `/me/passes/${p3.id}/assign`, { name: 'New Person', email: E('newp') });
  ci = await call(admin, 'POST', '/admin/checkin', { code: oldQr }); ok('old QR after transfer refused', ci.result === 'replaced');
  // refund
  const p4 = st.me.workspace.tix.find((t) => t.n === 3);
  const rf = await call(b, 'POST', '/payments/refund', { passId: p4.id }); ok('refund issued under policy', rf.ok && rf.pct === 90);
  // own referral code cannot be used by its owner
  const o2 = await call(f, 'POST', '/payments/order', { kind: 'cart', payload: { tier: 'student', qty: 1, coupon: 'ENT-ASHA-AB12', buyer: { name: 'Asha', email: E('founder') }, bill: { state: '09' }, attendees: [] } });
  ok('own referral code ignored (999 + GST)', o2.amount === 117882);
  // bank transfer + admin marks paid
  const rs = await call(f, 'POST', '/payments/reserve', { payload: { tier: 'explorer', qty: 1, buyer: { name: 'Asha', email: E('founder') }, bill: { state: '09' }, attendees: [{ name: 'Asha', email: E('founder') }] } });
  st = await call(f, 'GET', '/me/state'); ok('bank order pending, pass reserved', st.me.workspace.orders.some((x) => x.id === rs.orderId && x.status === 'pending') && st.me.workspace.tix.some((t) => t.status === 'reserved'));
  await call(admin, 'POST', `/admin/orders/${rs.orderId}/paid`, { reference: 'UTR123' });
  st = await call(f, 'GET', '/me/state'); ok('bank order paid after admin marks it', st.me.workspace.orders.some((x) => x.id === rs.orderId && x.status === 'paid'));
  // guest checkout creates an account + limited session
  const g = await call(null, 'POST', '/payments/order', { kind: 'cart', payload: { tier: 'student', qty: 1, buyer: { name: 'Guest', email: E('guest') }, bill: { state: '09' }, attendees: [] } });
  ok('guest gets limited session token', !!g.token);
  st = await call(g.token, 'GET', '/me/state'); ok('guest session is unverified', st.me.verified === false);
  // partner comps
  const pt = await login(E('partner'));
  await call(pt, 'PUT', '/me', { account: { basic: { name: 'Pat Partner' }, done: true, codes: { partner: 'PTR-2027' }, roles: { partner: { status: 'pending', data: { org: 'Media Co' } } } } });
  st = await call(pt, 'GET', '/me/state'); ok('partner code pre-approves', st.me.account.roles.partner.status === 'verified');
  st = await call(pt, 'POST', '/me/comps', { name: 'Comp Guest', email: E('comp') }); ok('comp pass assigned', st.me.account.comps.length === 1);
  const cg = await login(E('comp')); st = await call(cg, 'POST', '/me/claims/claim'); ok('comp pass claimed', st.me.workspace.tix.length === 1 && st.me.workspace.tix[0].tier === 'allaccess');
  // stats
  const ss = await call(admin, 'GET', '/admin/stats'); ok('stats report revenue', ss.gross > 0 && ss.passes.inside === 1);
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
