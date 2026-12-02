// All settings come from environment variables (see .env.example).
require('dotenv').config();
const list = (v) => String(v || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const prod = process.env.NODE_ENV === 'production';

const C = {
  prod,
  port: parseInt(process.env.PORT, 10) || 8080,
  publicUrl: (process.env.PUBLIC_URL || 'http://localhost:8080').replace(/\/$/, ''),
  databaseUrl: process.env.DATABASE_URL || 'postgres://postgres@localhost:5432/entrecon',
  dbSsl: /^(1|true|require)$/i.test(process.env.DATABASE_SSL || ''),
  secret: process.env.APP_SECRET || (prod ? '' : 'dev-secret-change-me'),
  // Login codes are shown on screen only when this is on. Never on in production.
  showCodes: !prod && !/^(0|false)$/i.test(process.env.SHOW_CODES || '1'),
  adminEmails: list(process.env.ADMIN_EMAILS),
  staffEmails: list(process.env.STAFF_EMAILS),
  corsOrigins: list(process.env.CORS_ORIGINS).concat(['capacitor://localhost', 'https://localhost', 'http://localhost']),
  codes: { partner: (process.env.PARTNER_CODE || 'PTR-2027').toUpperCase(), expert: (process.env.EXPERT_CODE || 'EXP-2027').toUpperCase() },
  partnerComps: parseInt(process.env.PARTNER_COMP_PASSES, 10) || 4,
  razorpay: {
    keyId: process.env.RAZORPAY_KEY_ID || '',
    keySecret: process.env.RAZORPAY_KEY_SECRET || '',
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || '',
    // Without keys the server runs payments in test mode: the browser shows a simulator and the server records the result.
  },
  google: { clientId: process.env.GOOGLE_CLIENT_ID || '' },
  smtp: { url: process.env.SMTP_URL || '', from: process.env.MAIL_FROM || 'Entrecon <hello@entrecon.in>' },
  sms: { msg91Key: process.env.MSG91_AUTH_KEY || '', msg91Template: process.env.MSG91_OTP_TEMPLATE_ID || '' },
  uploadDir: process.env.UPLOAD_DIR || require('path').join(__dirname, '..', 'uploads'),
  webDir: process.env.WEB_DIR || require('path').join(__dirname, '..', '..', 'web'),
  seller: {
    name: process.env.SELLER_NAME || 'Entrecon India',
    gstin: process.env.SELLER_GSTIN || '',
    bankName: process.env.BANK_NAME || '',
    bankIfsc: process.env.BANK_IFSC || '',
    bankAccount: process.env.BANK_ACCOUNT || '',
  },
};
C.payLive = !!(C.razorpay.keyId && C.razorpay.keySecret);
if (prod && (!C.secret || C.secret.length < 32)) throw new Error('Set APP_SECRET to a random string of at least 32 characters.');
module.exports = C;
