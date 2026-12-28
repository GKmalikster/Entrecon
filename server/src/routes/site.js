// Public endpoints the website reads at start-up: edited content, announcement bar, pass availability,
// public images, and the privacy-friendly analytics collector.
const express = require('express');
const rateLimit = require('express-rate-limit');
const C = require('../config');
const { q, one, all } = require('../db');
const { h, bad } = require('../util');
const { auth } = require('../auth');
const S = require('../settings');

const router = express.Router();

// ---- content the organisers edited, applied by the site on top of the built page ----
let contentCache = null, contentAt = 0;
router.get('/content', h(async (req, res) => {
  if (!contentCache || Date.now() - contentAt > 10000) {
    const items = await all('SELECT key, kind, value, orig FROM content ORDER BY key');
    const tiers = await S.tiers();
    const passes = {};
    Object.entries(tiers).forEach(([id, t]) => { passes[id] = { price: t.price, soldOut: t.soldOut, salesOpen: t.salesOpen, hidden: t.hidden }; });
    contentCache = { items, announcement: await S.get('announcement', { on: false }), passes, speakers: await S.get('speakers', null), sections: await S.get('sections', { hidden: [] }), v: Date.now() };
    contentAt = Date.now();
  }
  res.set('Cache-Control', 'public, max-age=10').json(contentCache);
}));
router.bustContent = () => { contentCache = null; };

// ---- images uploaded in the content editor (public) ----
router.get('/media/:id', h(async (req, res) => {
  if (!/^[0-9a-f-]{36}$/.test(req.params.id)) throw bad('Not found', 404);
  const f = await one(`SELECT name, mime, path, data FROM files WHERE id = $1 AND kind = 'media'`, [req.params.id]);
  if (!f) throw bad('Not found', 404);
  res.set('Cache-Control', 'public, max-age=31536000, immutable').type(f.mime);
  if (f.data) return res.send(f.data);
  res.sendFile(require('path').join(C.uploadDir, f.path));
}));

// ---- analytics collector ----
// Stores no IP address and no personal details: a random visit id, the page, the event name,
// where the visit came from and the device type. Signed-in visits are linked to the account.
const NAME = /^[a-z0-9_:.\-]{1,48}$/i;
const clip = (s, n) => String(s || '').slice(0, n);
const limiter = rateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: true, legacyHeaders: false });
router.post('/t', limiter, auth(false), h(async (req, res) => {
  const b = req.body || {};
  const sid = clip(b.sid, 40);
  if (!/^[a-z0-9]{8,40}$/i.test(sid) || !Array.isArray(b.events)) return res.status(204).end();
  if (/bot|crawl|spider|preview|headless/i.test(req.get('user-agent') || '')) return res.status(204).end();
  const src = clip((b.utm && b.utm.s) || b.ref || '', 80).toLowerCase(), med = clip(b.utm && b.utm.m, 40).toLowerCase(), camp = clip(b.utm && b.utm.c, 80);
  const dev = ['mobile', 'tablet', 'desktop', 'app'].includes(b.dev) ? b.dev : '';
  const rows = b.events.slice(0, 40).filter((e) => e && NAME.test(e.n));
  if (!rows.length) return res.status(204).end();
  const vals = [], params = [];
  rows.forEach((e, i) => {
    let props = {};
    try { const j = JSON.stringify(e.x && typeof e.x === 'object' && !Array.isArray(e.x) ? e.x : {}); if (j.length <= 600) props = JSON.parse(j); } catch (err) { props = {}; }
    const at = Number.isFinite(+e.t) && Math.abs(Date.now() - e.t) < 864e5 ? new Date(+e.t) : new Date();
    const o = i * 10;
    vals.push(`($${o + 1},$${o + 2},$${o + 3},$${o + 4},$${o + 5},$${o + 6},$${o + 7},$${o + 8},$${o + 9},$${o + 10})`);
    params.push(at, sid, req.user ? req.user.id : null, e.n.toLowerCase(), clip(e.p, 60), props, src, med, camp, dev);
  });
  await q(`INSERT INTO events (at, sid, uid, name, path, props, src, med, camp, device) VALUES ${vals.join(',')}`, params);
  if (Math.random() < 0.01) q(`DELETE FROM events WHERE at < now() - interval '400 days'`).catch(() => {});
  res.status(204).end();
}));

module.exports = router;
