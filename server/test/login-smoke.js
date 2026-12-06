// Admin ID/password login: node test/login-smoke.js http://localhost:8080  (ADMIN_LOGIN_ID=mukesh ADMIN_PASSWORD=Start-pass-2027)
const B = (process.argv[2] || 'http://localhost:8080') + '/api';
let fails = 0; const ok = (n, c) => { console.log((c ? 'PASS ' : 'FAIL ') + n); if (!c) fails++; };
const call = async (tok, m, p, body) => { const r = await fetch(B + p, { method: m, headers: Object.assign(body ? { 'content-type': 'application/json' } : {}, tok ? { authorization: 'Bearer ' + tok } : {}), body: body ? JSON.stringify(body) : undefined }); const j = await r.json().catch(() => ({})); j._s = r.status; return j; };
(async () => {
  ok('wrong password rejected', (await call(null, 'POST', '/auth/admin-login', { id: 'mukesh', password: 'nope' }))._s === 401);
  ok('wrong ID rejected', (await call(null, 'POST', '/auth/admin-login', { id: 'someone', password: 'Start-pass-2027' }))._s === 401);
  let r = await call(null, 'POST', '/auth/admin-login', { id: 'Mukesh', password: 'Start-pass-2027' });
  ok('correct login gives a token', !!r.token);
  const t = r.token;
  ok('token opens the console', (await call(t, 'GET', '/admin/me')).email === 'admin@entrecon.in');
  let s = await call(t, 'GET', '/admin/settings');
  ok('settings show env login', s.login && s.login.source === 'env' && s.login.id === 'mukesh');
  ok('weak password refused', (await call(t, 'PUT', '/admin/settings/login', { id: 'mukesh', current: 'Start-pass-2027', password: 'short' }))._s === 400);
  ok('wrong current password refused', (await call(t, 'PUT', '/admin/settings/login', { id: 'mukesh', current: 'bad', password: 'NewPass-2027x' }))._s === 400);
  ok('password changed', (await call(t, 'PUT', '/admin/settings/login', { id: 'gkadmin', current: 'Start-pass-2027', password: 'NewPass-2027x' })).ok === true);
  ok('old password stops working', (await call(null, 'POST', '/auth/admin-login', { id: 'mukesh', password: 'Start-pass-2027' }))._s === 401);
  ok('new ID + password work', !!(await call(null, 'POST', '/auth/admin-login', { id: 'gkadmin', password: 'NewPass-2027x' })).token);
  for (let i = 0; i < 8; i++) await call(null, 'POST', '/auth/admin-login', { id: 'x', password: 'y' + i });
  ok('repeated wrong attempts are blocked', (await call(null, 'POST', '/auth/admin-login', { id: 'gkadmin', password: 'NewPass-2027x' }))._s === 429);
  console.log(fails ? fails + ' FAILED' : 'ALL PASSED'); process.exit(fails ? 1 : 0);
})();
