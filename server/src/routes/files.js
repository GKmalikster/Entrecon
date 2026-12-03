// Pitch deck uploads. Stored on disk (UPLOAD_DIR, a mounted volume in production) or, with FILE_STORAGE=db, inside PostgreSQL.
const fs = require('fs');
const path = require('path');
const express = require('express');
const multer = require('multer');
const C = require('../config');
const { q, one } = require('../db');
const { h, bad } = require('../util');
const { auth } = require('../auth');

const inDb = C.fileStorage === 'db';
if (!inDb) fs.mkdirSync(C.uploadDir, { recursive: true });
const upload = multer({
  storage: inDb ? multer.memoryStorage() : multer.diskStorage({ destination: C.uploadDir, filename: (req, f, cb) => cb(null, `${Date.now()}-${Math.random().toString(36).slice(2)}${path.extname(f.originalname).toLowerCase().replace(/[^.a-z]/g, '')}`) }),
  limits: { fileSize: C.uploadMaxMb * 1048576 },
  fileFilter: (req, f, cb) => cb(/\.(pdf|pptx?|key)$/i.test(f.originalname) ? null : bad('Upload a PDF, PowerPoint or Keynote file.'), true),
});

const router = express.Router();

router.post('/', auth(), upload.single('file'), h(async (req, res) => {
  if (!req.file) throw bad('No file received.');
  const n = await one(`SELECT count(*)::int AS n FROM files WHERE user_id = $1 AND kind = 'deck'`, [req.user.id]);
  if (n.n >= 12) { if (req.file.path) fs.unlink(req.file.path, () => {}); throw bad('You have too many decks stored. Remove an old one first.'); }
  const f = await one('INSERT INTO files (user_id, kind, name, mime, size, path, data) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
    [req.user.id, 'deck', req.file.originalname.slice(0, 200), req.file.mimetype, req.file.size, inDb ? null : path.basename(req.file.path), inDb ? req.file.buffer : null]);
  res.json({ id: f.id, url: '/api/files/' + f.id });
}));

router.post('/:id/share', auth(), h(async (req, res) => {
  const r = await q('UPDATE files SET shared = $3 WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id, !!req.body.shared]);
  if (!r.rowCount) throw bad('File not found.', 404);
  res.json({ ok: true });
}));

router.delete('/:id', auth(), h(async (req, res) => {
  const f = await one('DELETE FROM files WHERE id = $1 AND user_id = $2 RETURNING path', [req.params.id, req.user.id]);
  if (f && f.path) fs.unlink(path.join(C.uploadDir, f.path), () => {});
  res.json({ ok: true });
}));

// The owner, organisers, and verified investors (for shared decks) can open a deck.
// Browsers can't send the bearer header on a plain link, so the token may also come as ?t=.
router.get('/:id', (req, res, next) => { if (req.query.t && !req.get('authorization')) req.headers.authorization = 'Bearer ' + req.query.t; next(); }, auth(), h(async (req, res) => {
  if (!/^[0-9a-f-]{36}$/.test(req.params.id)) throw bad('File not found.', 404);
  const f = await one('SELECT id, user_id, name, mime, path, shared, data IS NOT NULL AS in_db FROM files WHERE id = $1', [req.params.id]);
  if (!f) throw bad('File not found.', 404);
  let ok = f.user_id === req.user.id || req.user.is_admin;
  if (!ok && f.shared) ok = !!(await one(`SELECT 1 FROM roles WHERE user_id = $1 AND role = 'investor' AND status = 'verified'`, [req.user.id]));
  if (!ok) throw bad('You don’t have access to this deck.', 403);
  res.set('Content-Disposition', `inline; filename="${f.name.replace(/[^\w.\- ]/g, '_')}"`).set('Cache-Control', 'private, no-store').type(f.mime);
  if (f.in_db) return res.send((await one('SELECT data FROM files WHERE id = $1', [f.id])).data);
  res.sendFile(path.join(C.uploadDir, f.path));
}));

module.exports = router;
