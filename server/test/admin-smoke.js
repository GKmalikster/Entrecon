// Admin console API checks: node test/admin-smoke.js http://localhost:8080  (ADMIN_EMAILS must include admin@entrecon.in)
const B = (process.argv[2] || 'http://localhost:8080') + '/api';
let fails = 0; const ok = (n, c) => { console.log((c ? 'PASS ' : 'FAIL ') + n); if (!c) fails++; };
async function call(tok, m, p, body, raw) { const r = await fetch(B + p, { method: m, headers: Object.assign({ 'content-type': 'application/json' }, tok ? { authorization: 'Bearer ' + tok } : {}), body: body ? JSON.stringify(body) : undefined }); if (raw) return r; const j = await r.json().catch(() => ({})); if (!r.ok) j._status = r.status; return j; }
async function login(email) { const s = await call(null, 'POST', '/auth/start', { email, mode: 'signup' }); const v = await call(null, 'POST', '/auth/verify', { email, code: s.devCode }); return v.token; }
(async () => {
  const sfx = Date.now().toString(36), E = (n) => `${n}.${sfx}@test.in`;
  const admin = await login('admin@entrecon.in'); const u = await login(E('buyer'));
  ok('non-admin blocked from console', (await call(u, 'GET', '/admin/overview'))._status === 403);
  // tracking
  const sid = 'abc' + sfx + 'xyz12';
  let r = await call(null, 'POST', '/t', { sid, ref: 'linkedin.com', utm: { s: 'linkedin', m: 'social', c: 'launch' }, dev: 'mobile', events: [{ n: 'view', p: 'home' }, { n: 'view', p: 'pass' }, { n: 'checkout:details' }, { n: 'checkout:pay' }, { n: 'purchase' }, { n: 'bad name!' }] }, true);
  ok('tracking accepted', r.status === 204);
  const an = await call(admin, 'GET', '/admin/analytics?days=7');
  ok('analytics: visitors + funnel', an.totals.visitors >= 1 && an.funnelPass.paid >= 1 && an.funnelPass.pass_page >= 1);
  ok('analytics: source + campaign', an.sources.some((s) => s.source === 'linkedin') && an.campaigns.some((c) => c.campaign === 'launch'));
  ok('analytics: daily series', an.daily.length === 7);
  // passes settings + price change flows to checkout
  r = await call(admin, 'PUT', '/admin/settings/passes', { student: { price: 799 }, explorer: { soldOut: true } });
  ok('prices saved', r.passes && r.passes.student.price === 799 && r.passes.explorer.soldOut);
  const pub = await call(null, 'GET', '/content'); ok('public content shows prices', pub.passes.student.price === 799 && pub.passes.explorer.soldOut === true);
  const o1 = await call(u, 'POST', '/payments/order', { kind: 'cart', payload: { tier: 'student', qty: 1, buyer: { name: 'B', email: E('buyer') }, bill: { state: '09' }, attendees: [] } });
  ok('checkout uses new price (799 + GST = 942.82)', o1.amount === 94282);
  const o2 = await call(u, 'POST', '/payments/order', { kind: 'cart', payload: { tier: 'explorer', qty: 1, buyer: { name: 'B', email: E('buyer') }, bill: { state: '09' }, attendees: [] } });
  ok('sold-out pass refused', o2._status === 400 && /sold out/.test(o2.error));
  await call(admin, 'PUT', '/admin/settings/passes', { student: { price: 999 }, explorer: { soldOut: false } });
  // coupons
  r = await call(admin, 'POST', '/admin/coupons', { code: 'LAUNCH25', pct: 25, maxUses: 1 });
  ok('coupon created', r.ok);
  const o3 = await call(u, 'POST', '/payments/order', { kind: 'cart', payload: { tier: 'student', qty: 1, coupon: 'launch25', buyer: { name: 'B', email: E('buyer') }, bill: { state: '09' }, attendees: [{ name: 'B', email: E('buyer') }] } });
  ok('coupon applied (999-250 + GST = 883.82)', o3.amount === 88382);
  await call(u, 'POST', '/payments/test-confirm', { orderId: o3.orderId });
  const cps = await call(admin, 'GET', '/admin/coupons'); ok('coupon use counted', cps.find((c) => c.code === 'LAUNCH25').used === 1);
  const o4 = await call(u, 'POST', '/payments/order', { kind: 'cart', payload: { tier: 'student', qty: 1, coupon: 'LAUNCH25', buyer: { name: 'B', email: E('buyer') }, bill: { state: '09' }, attendees: [] } });
  ok('used-up coupon ignored', o4.amount === 117882);
  // orders + refund by admin
  const ol = await call(admin, 'GET', '/admin/orders?q=' + o3.orderId.toLowerCase()); ok('orders search', ol.rows.length === 1 && ol.rows[0].passes.length === 1);
  r = await call(admin, 'POST', `/admin/passes/${ol.rows[0].passes[0].id}/refund`, { pct: 100 }); ok('admin full refund', r.ok && r.pct === 100 && r.amount === 883.82);
  const csv = await call(admin, 'GET', '/admin/orders.csv', null, true); ok('orders CSV', csv.status === 200 && (await csv.text()).includes(o3.orderId));
  // users
  const ul = await call(admin, 'GET', '/admin/users?q=' + sfx); ok('users search', ul.total >= 1);
  const bid = ul.rows.find((x) => x.email === E('buyer')).id;
  const ud = await call(admin, 'GET', '/admin/users/' + bid); ok('user detail with orders', ud.orders.length >= 1);
  await call(admin, 'POST', '/admin/users/' + bid, { blocked: true });
  ok('blocked user signed out', (await call(u, 'GET', '/me/state'))._status === 401);
  const relog = await call(null, 'POST', '/auth/start', { email: E('buyer'), mode: 'login' }); const rv = await call(null, 'POST', '/auth/verify', { email: E('buyer'), code: relog.devCode });
  ok('blocked user cannot sign in', rv._status === 403);
  await call(admin, 'POST', '/admin/users/' + bid, { blocked: false });
  const me = (await call(admin, 'GET', '/admin/users?q=admin@entrecon.in')).rows[0];
  ok('cannot remove own admin', (await call(admin, 'POST', '/admin/users/' + me.id, { is_admin: false }))._status === 400);
  // content
  r = await call(admin, 'PUT', '/admin/content', { items: [{ key: 'home|h1:1', kind: 'text', value: 'Hello <b>world</b><script>alert(1)</script><img src=x onerror=1>', orig: 'Old', page: 'home' }] });
  ok('content saved', r.ok);
  let pc = await call(null, 'GET', '/content'); const it = pc.items.find((i) => i.key === 'home|h1:1');
  ok('content sanitised', it && it.value === 'Hello <b>world</b>');
  ok('bad image URL refused', (await call(admin, 'PUT', '/admin/content', { items: [{ key: 'x', kind: 'img', value: 'javascript:alert(1)' }] }))._status === 400);
  const hist = await call(admin, 'GET', '/admin/content/history?key=home|h1:1'); ok('history kept', hist.length === 1);
  await call(admin, 'POST', '/admin/content/revert', { key: 'home|h1:1' });
  pc = await call(null, 'GET', '/content'); ok('revert removes override', !pc.items.find((i) => i.key === 'home|h1:1'));
  await call(admin, 'POST', '/admin/content/restore', { id: hist[0].id });
  pc = await call(null, 'GET', '/content'); ok('restore brings it back', !!pc.items.find((i) => i.key === 'home|h1:1'));
  await call(admin, 'POST', '/admin/content/revert', { key: 'home|h1:1' });
  // announcement
  await call(admin, 'PUT', '/admin/settings/announcement', { on: true, text: 'Early-bird ends 31 Dec', link: '#/pass', linkText: 'Get your pass' });
  pc = await call(null, 'GET', '/content'); ok('announcement public', pc.announcement.on && /Early-bird/.test(pc.announcement.text));
  await call(admin, 'PUT', '/admin/settings/announcement', { on: false });
  // razorpay
  const bk = await call(admin, 'PUT', '/admin/settings/razorpay', { keyId: 'nope', keySecret: 'x' }); ok('bad Razorpay key refused', bk._status === 400);
  const st = await call(admin, 'GET', '/admin/settings'); ok('settings: simulator mode, webhook URL', st.razorpay.mode === 'simulator' && /\/api\/payments\/webhook$/.test(st.webhookUrl));
  // overview + audit + review
  const ov = await call(admin, 'GET', '/admin/overview'); ok('overview', ov.money && ov.users.total >= 2);
  const au = await call(admin, 'GET', '/admin/audit'); ok('audit log records actions', au.some((a) => a.action === 'content_saved') && au.some((a) => a.action === 'pass_refunded'));
  ok('review queue endpoint', Array.isArray(await call(admin, 'GET', '/admin/review')));
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
