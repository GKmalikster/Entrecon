// Email (any SMTP provider) and SMS (MSG91). Without credentials, messages are written to the server log.
const nodemailer = require('nodemailer');
const C = require('./config');
const { q } = require('./db');
const { uid } = require('./util');

const mailer = C.smtp.url ? nodemailer.createTransport(C.smtp.url) : null;
const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function shell(title, body, cta) {
  return `<!doctype html><html><body style="margin:0;background:#0E0E12;font-family:Arial,Helvetica,sans-serif;color:#fff">
<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px">
<table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#17171D;border-radius:16px;border:1px solid #2A2A33">
<tr><td style="padding:28px 32px 8px;font-weight:bold;letter-spacing:3px;font-size:18px">ENTRECON</td></tr>
<tr><td style="padding:8px 32px 0"><h1 style="font-size:22px;margin:0 0 12px">${esc(title)}</h1><div style="font-size:15px;line-height:1.6;color:#C9C9D2">${body}</div></td></tr>
${cta ? `<tr><td style="padding:20px 32px 0"><a href="${cta[1]}" style="display:inline-block;background:#F2E94E;color:#0E0E12;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:999px">${esc(cta[0])}</a></td></tr>` : ''}
<tr><td style="padding:24px 32px 28px;font-size:12px;color:#8A8A96">Entrecon 3.0 · Fri 12 March 2027 · IIM Lucknow EIC, Noida</td></tr>
</table></td></tr></table></body></html>`;
}

async function sendMail(to, subject, title, body, cta) {
  if (!mailer) { console.log(`[mail → ${to}] ${subject}`); return; }
  try { await mailer.sendMail({ from: C.smtp.from, to, subject, html: shell(title, body, cta), text: body.replace(/<[^>]+>/g, ' ') }); }
  catch (e) { console.error('mail failed', to, e.message); }
}

async function sendSms(mobile, code) {
  if (!C.sms.msg91Key) { console.log(`[sms → ${mobile}] code ${C.prod ? '******' : code}`); return; }
  try {
    const r = await fetch(`https://control.msg91.com/api/v5/otp?template_id=${encodeURIComponent(C.sms.msg91Template)}&mobile=91${mobile}&otp=${code}`, { method: 'POST', headers: { authkey: C.sms.msg91Key } });
    if (!r.ok) console.error('sms failed', r.status);
  } catch (e) { console.error('sms failed', e.message); }
}

// In-app notification (kept by email so people who haven't signed up yet still see it later), plus an email.
async function notify(email, text, tab = '', mail = true) {
  email = String(email || '').toLowerCase(); if (!email) return;
  await q('INSERT INTO notifications (id, email, text, tab) VALUES ($1,$2,$3,$4)', ['n' + uid(10), email, text, tab]);
  if (mail) sendMail(email, 'Entrecon 3.0: ' + text.slice(0, 70), 'You have an update', esc(text), ['Open My Entrecon', C.publicUrl + '/#me']);
}

module.exports = { sendMail, sendSms, notify, esc };
