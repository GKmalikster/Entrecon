// Public Founder Lab and Jackie endpoints. Prompts live in ../ai.js; the browser sends only the founder's input.
// Guarded by per-visitor rate limits, input size limits and a daily cap across the whole site.
const express = require('express');
const rateLimit = require('express-rate-limit');
const C = require('../config');
const { q, one } = require('../db');
const { h, bad } = require('../util');
const AI = require('../ai');

const router = express.Router();
const lim = (limit, mins) => rateLimit({ windowMs: mins * 60 * 1000, limit, standardHeaders: true, legacyHeaders: false, message: { error: 'You’ve used the Lab a lot in the last few minutes. Take a breather and try again shortly.', code: 'rate_limited' } });
const labLimit = lim(16, 10), chatLimit = lim(60, 10);

const today = () => new Date().toISOString().slice(0, 10);
async function spend(tool) {
  const day = today();
  const r = await one(`INSERT INTO counters (name, value) VALUES ($1, 1) ON CONFLICT (name) DO UPDATE SET value = counters.value + 1 RETURNING value`, ['ai:' + day]);
  q(`INSERT INTO counters (name, value) VALUES ($1, 1) ON CONFLICT (name) DO UPDATE SET value = counters.value + 1`, ['ai:' + day + ':' + tool]).catch(() => {});
  if (+r.value > C.ai.dailyCap) throw Object.assign(new Error('The Founder Lab has had a very busy day. Try again tomorrow, or use the quick estimate.'), { status: 429, code: 'cap', expose: true });
}
const str = (v, n) => String(v == null ? '' : v).slice(0, n);
const mode = (v) => (v === 'final' ? 'final' : 'first');
function answers(a) { return (Array.isArray(a) ? a : []).slice(0, 4).map((x) => ({ q: str(x && x.q, 200), a: str(x && x.a, 800) })); }
function images(a) {
  const out = []; let total = 0;
  (Array.isArray(a) ? a : []).slice(0, 6).forEach((d) => { d = String(d || '').replace(/^data:image\/\w+;base64,/, ''); if (!/^[A-Za-z0-9+/=]+$/.test(d)) return; total += d.length; if (total <= 1.6e6) out.push(d); });
  return out;
}
const guard = (tool) => h(async (req, res, next) => { if (!AI.on()) return res.status(503).json({ error: 'AI is off', code: 'off' }); await spend(tool); next(); });

router.get('/status', (req, res) => res.json({ on: AI.on() }));

router.post('/pitch', labLimit, guard('pitch'), h(async (req, res) => {
  const b = req.body || {}, text = str(b.text, 14000).trim(), im = images(b.images);
  if (text.length < 40 && !im.length) throw bad('Upload your deck, or add at least two or three sentences.');
  res.json(await AI.pitch({ text, sector: str(b.sector, 60), stage: str(b.stage, 60), answers: answers(b.answers), mode: mode(b.mode), images: im }));
}));
router.post('/dupe', labLimit, guard('dupe'), h(async (req, res) => {
  const b = req.body || {}, text = str(b.text, 14000).trim(), im = images(b.images);
  if (text.length < 25 && !im.length) throw bad('Upload a document, or describe the idea in a sentence or two.');
  res.json(await AI.dupe({ text, sector: str(b.sector, 60), answers: answers(b.answers), mode: mode(b.mode), images: im }));
}));
router.post('/market', labLimit, guard('market'), h(async (req, res) => {
  const b = req.body || {}, num = (v) => Math.max(0, Math.min(1e12, +v || 0));
  res.json(await AI.market({ who: str(b.who, 200), what: str(b.what, 400), n: num(b.n), p: num(b.p), r: Math.min(100, num(b.r)), w: Math.min(100, num(b.w)), answers: answers(b.answers), mode: mode(b.mode) }));
}));
function hist(a, max) { return (Array.isArray(a) ? a : []).slice(-max).map((m) => ({ role: m && m.role === 'assistant' ? 'assistant' : 'user', content: str(m && m.content, 2000) })); }
router.post('/grill/turn', chatLimit, guard('grill'), h(async (req, res) => {
  const b = req.body || {}, line = str(b.line, 400).trim();
  if (line.length < 10) throw bad('Add a one-line pitch first.');
  res.json(await AI.grillTurn({ line, hist: hist(b.hist, 20), n: Math.max(0, Math.min(5, +b.n || 0)), followups: Math.max(0, Math.min(3, +b.followups || 0)) }));
}));
router.post('/grill/verdict', labLimit, guard('verdict'), h(async (req, res) => {
  const b = req.body || {}, line = str(b.line, 400).trim();
  res.json(await AI.grillVerdict({ line, hist: hist(b.hist, 20) }));
}));
router.post('/jackie', chatLimit, guard('jackie'), h(async (req, res) => {
  res.json(await AI.jackie({ hist: hist((req.body || {}).hist, 10) }));
}));
router.use((err, req, res, next) => { if (err.code && err.expose) return res.status(err.status || 500).json({ error: err.message, code: err.code }); next(err); });

module.exports = router;
