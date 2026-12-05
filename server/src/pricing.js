// Server-side prices. The browser shows the same numbers, but only these are charged.
// Keep in step with TIERS / EXT / COUPONS in the website (public/index.html).
const TIERS = {
  student:   { name: 'Student',     price: 999,   event: true,  circleMonths: 1 },
  explorer:  { name: 'Explorer',    price: 2999,  event: true,  circleMonths: 3 },
  founder:   { name: 'Founder',     price: 4999,  event: true,  circleMonths: 6 },
  allaccess: { name: 'All-access',  price: 9999,  event: true,  circleMonths: 12 },
  investor:  { name: 'Investor',    price: 0,     event: true,  circleMonths: 12, apply: true },
  circle:    { name: 'Circle only', price: 4999,  event: false, circleMonths: 12 },
};
const EXT = 3999;                       // per pass, to make Circle 12 months
const GST = 0.18;
const SELLER_STATE = '09';              // Uttar Pradesh. Confirm with your CA.
const COUPONS = { EARLY10: { pct: 10, label: 'Early-bird 10%' } };
const REF_RE = /^ENT-[A-Z]{2,8}-[A-Z0-9]{4}$/;
const EVENT_AT = new Date('2027-03-12T09:00:00+05:30');

const r2 = (n) => Math.round(n * 100) / 100;
const canExt = (t) => !t.apply && t.circleMonths < 12;

function tax(items, pos) {
  const taxable = items.reduce((s, x) => s + x.a, 0);
  const t = r2(taxable * GST), intra = pos === SELLER_STATE;
  const cgst = intra ? r2(t / 2) : 0;
  return { taxable, cgst, sgst: intra ? r2(t - cgst) : 0, igst: intra ? 0 : t, tax: t, total: r2(taxable + t), pos };
}

// cart: { tier, qty, ext, coupon, bill:{state} }  refOk(code) -> true if the referral code belongs to someone else
// cfg: { tiers, coupons } from the admin console (settings.js); defaults are used without it.
function priceCart(cart, refOk = () => false, cfg = {}) {
  const T = cfg.tiers || TIERS, CP = cfg.coupons || COUPONS;
  const t = T[cart.tier];
  if (!t || t.hidden) throw Object.assign(new Error('Unknown pass'), { status: 400 });
  if (t.soldOut) throw Object.assign(new Error(`${t.name} passes are sold out.`), { status: 400, expose: true });
  if (t.salesOpen === false) throw Object.assign(new Error(`${t.name} passes are not on sale right now.`), { status: 400, expose: true });
  const q = (t.apply || !t.event) ? 1 : Math.max(1, Math.min(10, parseInt(cart.qty, 10) || 1));
  if (t.apply) return { tier: cart.tier, q: 1, items: [{ d: `${t.name} pass (application)`, q: 1, r: 0, a: 0 }], ...tax([{ a: 0 }], SELLER_STATE), apply: true };
  const items = [{ d: `${t.name} pass · Entrecon 3.0${t.event ? '' : ' (12 months)'}`, q, r: t.price, a: t.price * q }];
  const ext = !!(cart.ext && canExt(t));
  if (ext) items.push({ d: 'Circle extended to 12 months', q, r: EXT, a: EXT * q });
  const gross = items.reduce((s, x) => s + x.a, 0);
  if (q >= 3) items.push({ d: 'Team discount (10%)', q: 1, r: 0, a: -Math.round(gross * 0.10), disc: 1 });
  const code = String(cart.coupon || '').trim().toUpperCase();
  const c = CP[code] || (REF_RE.test(code) && refOk(code) ? { pct: 10, label: 'Friend referral 10%' } : null);
  if (c) {
    const after = items.reduce((s, x) => s + x.a, 0);
    items.push({ d: `Code ${code} (${c.label})`, q: 1, r: 0, a: -Math.round(after * c.pct / 100), disc: 1 });
  }
  const pos = t.event ? SELLER_STATE : String((cart.bill && cart.bill.state) || SELLER_STATE);
  return { tier: cart.tier, q, ext, coupon: c ? code : '', items, ...tax(items, pos) };
}

function priceUpgrade(fromTier, toTier, passId, cfg = {}) {
  const T = cfg.tiers || TIERS;
  const a = T[fromTier], b = T[toTier];
  if (!a || !b || b.apply || !b.event || b.price <= a.price) throw Object.assign(new Error('Not a valid upgrade'), { status: 400 });
  const diff = b.price - a.price;
  const items = [{ d: `Upgrade ${a.name} → ${b.name} (${passId})`, q: 1, r: diff, a: diff }];
  return { items, ...tax(items, SELLER_STATE) };
}

// Refund policy (sample — replace with the final terms).
function refundPercent(now = new Date()) {
  const days = Math.ceil((EVENT_AT - now) / 864e5);
  return days > 60 ? 90 : days >= 30 ? 50 : 0;
}

module.exports = { TIERS, EXT, priceCart, priceUpgrade, refundPercent, REF_RE, canExt };
