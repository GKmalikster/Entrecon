// Entrecon 3.0 server: serves the web app and the API from one place.
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const compression = require('compression');
const C = require('./config');
const migrate = require('./migrate');
const auth = require('./auth');
const payments = require('./routes/payments');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use(helmet({
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      'default-src': ["'self'"],
      'script-src': ["'self'", "'unsafe-inline'", 'https://cdnjs.cloudflare.com', 'https://cdn.jsdelivr.net', 'https://checkout.razorpay.com', 'https://accounts.google.com'],
      'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', 'https://accounts.google.com'],
      'font-src': ["'self'", 'data:', 'https://fonts.gstatic.com'],
      'img-src': ["'self'", 'data:', 'blob:', 'https:'],
      'media-src': ["'self'", 'blob:'],
      'connect-src': ["'self'", 'https://api.razorpay.com', 'https://lumberjack.razorpay.com', 'https://accounts.google.com', 'https://cdnjs.cloudflare.com', 'https://cdn.jsdelivr.net'],
      'frame-src': ["'self'", 'https://api.razorpay.com', 'https://checkout.razorpay.com', 'https://accounts.google.com', 'https://www.youtube.com', 'https://www.youtube-nocookie.com'],
      'worker-src': ["'self'", 'blob:'],
      'object-src': ["'none'"],
      'base-uri': ["'self'"],
      'form-action': ["'self'"],
    },
  },
}));
app.use(compression());
// The mobile apps call the API from capacitor://localhost (iOS) and https://localhost (Android).
app.use('/api', cors({ origin: (o, cb) => cb(null, !o || C.corsOrigins.includes(o) || o === C.publicUrl), credentials: false, maxAge: 600 }));

// Razorpay webhook needs the raw body, so it is mounted before the JSON parser.
app.post('/api/payments/webhook', express.raw({ type: 'application/json' }), payments.webhook);
app.use(express.json({ limit: '2mb' }));

app.get('/api/health', (req, res) => res.json({ ok: true }));
app.use('/api/auth', auth.router);
app.use('/api/payments', payments.router);
app.use('/api/me', require('./routes/me'));
app.use('/api/files', require('./routes/files'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// Settings the web app reads at start-up. Its presence switches the app from demo mode to live mode.
app.get('/config.js', (req, res) => {
  const cfg = { api: '/api', rzpKey: C.razorpay.keyId, google: C.google.clientId, showCodes: C.showCodes,
    seller: { name: C.seller.name, gstin: C.seller.gstin, bank: C.seller.bankName, ifsc: C.seller.bankIfsc, account: C.seller.bankAccount } };
  res.type('application/javascript').set('Cache-Control', 'no-store').send(`window.ENTRECON_CFG=${JSON.stringify(cfg)};`);
});

// The web app (same files the mobile apps bundle).
app.use(express.static(C.webDir, {
  setHeaders: (res, p) => {
    if (/\.(html|webmanifest)$/.test(p) || p.endsWith('sw.js')) res.set('Cache-Control', 'no-cache');
    else if (/\/(img|logos|videos|icons|vendor)\//.test(p)) res.set('Cache-Control', 'public, max-age=2592000');
  },
}));
app.get('/door', (req, res) => res.sendFile(path.join(C.webDir, 'door.html')));

// Errors: friendly message, no stack traces to the browser.
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  const status = err.status || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 && !err.expose ? 'Something went wrong on our side. Please try again.' : err.code === 'LIMIT_FILE_SIZE' ? 'That file is over 30 MB.' : err.message });
});

if (require.main === module) {
  migrate().then(() => app.listen(C.port, () => console.log(`Entrecon running on ${C.publicUrl} (port ${C.port}) · payments ${C.payLive ? 'LIVE' : 'test mode'}`)))
    .catch((e) => { console.error('Could not start:', e.message); process.exit(1); });
}
module.exports = app;
