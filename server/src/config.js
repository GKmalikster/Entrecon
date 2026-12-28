// All settings come from environment variables (see .env.example).
require('dotenv').config();
const list = (v) => String(v || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const prod = process.env.NODE_ENV === 'production';

const vercel = !!process.env.VERCEL;
const C = {
  prod,
  vercel,
  port: parseInt(process.env.PORT, 10) || 8080,
  publicUrl: (process.env.PUBLIC_URL || (process.env.VERCEL_PROJECT_PRODUCTION_URL ? 'https://' + process.env.VERCEL_PROJECT_PRODUCTION_URL : 'http://localhost:8080')).replace(/\/$/, ''),
  databaseUrl: process.env.DATABASE_URL || process.env.POSTGRES_URL || 'postgres://postgres@localhost:5432/entrecon',
  dbSsl: /^(1|true|require)$/i.test(process.env.DATABASE_SSL || '') || /neon\.tech|sslmode=require/.test(process.env.DATABASE_URL || process.env.POSTGRES_URL || ''),
  secret: process.env.APP_SECRET || (prod ? '' : 'dev-secret-change-me'),
  // Login codes are shown on screen only when this is on. Never on in production.
  showCodes: !prod && !/^(0|false)$/i.test(process.env.SHOW_CODES || '1'),
  adminEmails: list(process.env.ADMIN_EMAILS),
  adminLoginId: String(process.env.ADMIN_LOGIN_ID || 'admin').trim(),
  adminPassword: String(process.env.ADMIN_PASSWORD || ''),
  staffEmails: list(process.env.STAFF_EMAILS),
  corsOrigins: list(process.env.CORS_ORIGINS).concat(process.env.VERCEL_URL ? ['https://' + process.env.VERCEL_URL] : []).concat(['capacitor://localhost', 'https://localhost', 'http://localhost']),
  codes: { partner: (process.env.PARTNER_CODE || 'PTR-2027').toUpperCase(), expert: (process.env.EXPERT_CODE || 'EXP-2027').toUpperCase() },
  partnerComps: parseInt(process.env.PARTNER_COMP_PASSES, 10) || 4,
  razorpay: {
    keyId: process.env.RAZORPAY_KEY_ID || '',
    keySecret: process.env.RAZORPAY_KEY_SECRET || '',
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || '',
    // Without keys the server runs payments in test mode: the browser shows a simulator and the server records the result.
  },
  google: { clientId: process.env.GOOGLE_CLIENT_ID || '' },
  // Founder Lab and Jackie. Without a key the site uses its built-in quick estimates.
  ai: { key: process.env.ANTHROPIC_API_KEY || '', model: process.env.AI_MODEL || 'claude-sonnet-5-5', quick: process.env.AI_MODEL_QUICK || 'claude-haiku-5-5', dailyCap: parseInt(process.env.AI_DAILY_CAP, 10) || 1500 },
  smtp: { url: process.env.SMTP_URL || '', from: process.env.MAIL_FROM || 'Entrecon <hello@entrecon.in>' },
  sms: { msg91Key: process.env.MSG91_AUTH_KEY || '', msg91Template: process.env.MSG91_OTP_TEMPLATE_ID || '' },
  // Decks: on disk by default; inside the database on Vercel (no disk there, 4.5 MB request limit).
  fileStorage: (process.env.FILE_STORAGE || (vercel ? 'db' : 'disk')).toLowerCase(),
  uploadMaxMb: parseInt(process.env.UPLOAD_MAX_MB, 10) || (vercel ? 4 : 30),
  uploadDir: process.env.UPLOAD_DIR || require('path').join(__dirname, '..', 'uploads'),
  webDir: process.env.WEB_DIR || require('path').join(__dirname, '..', '..', 'public'),
  seller: {
    name: process.env.SELLER_NAME || 'Entrecon India',
    gstin: process.env.SELLER_GSTIN || '',
    bankName: process.env.BANK_NAME || '',
    bankIfsc: process.env.BANK_IFSC || '',
    bankAccount: process.env.BANK_ACCOUNT || '',
  },
};
C.payLive = !!(C.razorpay.keyId && C.razorpay.keySecret);
// SHOW_CODES=1 can show login codes on a hosted test site, but never once real payments are switched on.
if (prod && /^(1|true)$/i.test(process.env.SHOW_CODES || '') && !C.payLive) C.showCodes = true;
// Setup problems are reported clearly instead of crashing the server.
C.setupErrors = [];
if (prod && (!C.secret || C.secret.length < 32)) C.setupErrors.push('APP_SECRET is missing or shorter than 32 characters. Add a long random value in your hosting settings, then redeploy.');
if (!process.env.DATABASE_URL && !process.env.POSTGRES_URL && (prod || vercel)) C.setupErrors.push('DATABASE_URL is missing. Connect a PostgreSQL database (on Vercel: Storage tab → Neon), then redeploy.');
if (C.setupErrors.length) { console.error('SETUP PROBLEM:\n- ' + C.setupErrors.join('\n- ')); if (!C.secret) C.secret = require('crypto').randomBytes(32).toString('hex'); }
module.exports = C;
