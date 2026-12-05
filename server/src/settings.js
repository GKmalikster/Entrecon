// Settings the organisers change from the admin console: pass prices and availability,
// discount codes, the announcement bar, and Razorpay keys (stored encrypted).
const crypto = require('crypto');
const C = require('./config');
const { q, one, all } = require('./db');
const { TIERS: DEFAULT_TIERS } = require('./pricing');

// ---- encryption for secrets kept in the database ----
const KEY = () => crypto.createHash('sha256').update(C.secret + ':settings').digest();
function seal(text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', KEY(), iv);
  const enc = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString('base64')).join('.');
}
function open(sealed) {
  try {
    const [iv, tag, enc] = String(sealed).split('.').map((x) => Buffer.from(x, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', KEY(), iv); d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
  } catch (e) { return ''; }
}

// ---- key/value store with a short cache ----
let cache = null, cacheAt = 0;
async function loadAll() {
  if (cache && Date.now() - cacheAt < 15000) return cache;
  const rows = await all('SELECT key, value FROM settings');
  cache = {}; rows.forEach((r) => { cache[r.key] = r.value; }); cacheAt = Date.now();
  return cache;
}
async function get(key, def) { const s = await loadAll(); return s[key] === undefined ? def : s[key]; }
async function set(key, value, userId) {
  await q(`INSERT INTO settings (key, value, updated_by, updated_at) VALUES ($1,$2,$3,now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`, [key, JSON.stringify(value), userId || null]);
  cache = null;
}
const bust = () => { cache = null; };

// ---- passes: defaults from pricing.js, overridden from the admin console ----
async function tiers() {
  const o = await get('passes', {});
  const out = {};
  for (const [id, t] of Object.entries(DEFAULT_TIERS)) {
    const x = o[id] || {};
    out[id] = { ...t,
      price: Number.isFinite(+x.price) && +x.price >= 0 ? Math.round(+x.price) : t.price,
      soldOut: !!x.soldOut,
      salesOpen: x.salesOpen === undefined ? true : !!x.salesOpen,
      hidden: !!x.hidden };
  }
  return out;
}
async function coupons() {
  const rows = await all(`SELECT * FROM coupons WHERE active AND (expires_at IS NULL OR expires_at > now()) AND (max_uses IS NULL OR used < max_uses)`);
  const out = {}; rows.forEach((r) => { out[r.code] = { pct: r.pct, label: r.label || `${r.pct}% off` }; });
  return out;
}

// ---- Razorpay: keys from the admin console win over environment variables ----
let gwCache = { sig: '', rzp: null };
async function gateway() {
  const s = await get('razorpay', null);
  let keyId = C.razorpay.keyId, keySecret = C.razorpay.keySecret, webhookSecret = C.razorpay.webhookSecret, source = keyId ? 'env' : 'none';
  if (s && s.keyId && s.keySecret) { keyId = s.keyId; keySecret = open(s.keySecret); webhookSecret = s.webhookSecret ? open(s.webhookSecret) : ''; source = 'admin'; }
  const live = !!(keyId && keySecret);
  const sig = keyId + ':' + crypto.createHash('sha256').update(keySecret || '').digest('hex');
  if (gwCache.sig !== sig) gwCache = { sig, rzp: live ? new (require('razorpay'))({ key_id: keyId, key_secret: keySecret }) : null };
  return { rzp: gwCache.rzp, keyId, keySecret, webhookSecret, source, live, mode: !live ? 'simulator' : /^rzp_live_/.test(keyId) ? 'live' : 'test' };
}

module.exports = { get, set, bust, tiers, coupons, gateway, seal, open };
