// Copies the web app into www/ and writes config.js pointing at your live server.
// Usage: API_URL=https://app.entrecon.in npm run build
const fs = require('fs'), path = require('path');
const API = (process.env.API_URL || '').replace(/\/$/, '');
if (!API) { console.error('Set API_URL to your server, e.g. API_URL=https://app.entrecon.in npm run build'); process.exit(1); }
const src = path.join(__dirname, '..', '..', 'web'), out = path.join(__dirname, '..', 'www');
fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(src, out, { recursive: true, filter: (p) => !p.endsWith('sw.js') });
const cfg = { api: API + '/api', rzpKey: process.env.RAZORPAY_KEY_ID || '', google: process.env.GOOGLE_CLIENT_ID || '', showCodes: false, app: true, door: 'door.html' };
fs.writeFileSync(path.join(out, 'config.js'), `window.ENTRECON_CFG=${JSON.stringify(cfg)};\n`);
console.log('www ready → API', cfg.api);
