// PayChangu (Malawi) hosted-checkout adapter: Airtel Money, TNM Mpamba, cards and bank payments.
// Docs: https://developer.paychangu.com  - test with your PayChangu TEST keys before going live.
import crypto from 'crypto';

const BASE = (process.env.PAYCHANGU_API_BASE_URL || 'https://api.paychangu.com').replace(/\/$/, '');
const SECRET = process.env.PAYCHANGU_SECRET_KEY || '';
const WEBHOOK_SECRET = process.env.PAYCHANGU_WEBHOOK_SECRET || '';

export const enabled = () => Boolean(SECRET && process.env.PUBLIC_URL);

async function call(path, opts = {}) {
  const r = await fetch(BASE + path, {
    ...opts,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}`, ...(opts.headers || {}) },
    signal: AbortSignal.timeout(15000),
  });
  let body = {};
  try { body = await r.json(); } catch { /* non-JSON */ }
  return { ok: r.ok, status: r.status, body };
}

export async function createCheckout({ txRef, amount, customer, description }) {
  const publicUrl = process.env.PUBLIC_URL.replace(/\/$/, '');
  const [first, ...rest] = String(customer.name || 'Customer').split(' ');
  const payload = {
    amount: String(amount), currency: 'MWK', tx_ref: txRef,
    callback_url: `${publicUrl}/api/webhooks/paychangu`,
    return_url: `${publicUrl}/?paid=${encodeURIComponent(txRef)}`,
    first_name: first, last_name: rest.join(' ') || '-',
    customization: { title: 'INFINITY GDS', description: String(description).slice(0, 100) },
  };
  if (customer.email) payload.email = customer.email;
  const r = await call('/payment', { method: 'POST', body: JSON.stringify(payload) });
  const url = r.body?.data?.checkout_url;
  if (!r.ok || !url) { console.error('PayChangu checkout failed', r.status, JSON.stringify(r.body).slice(0, 300)); throw new Error('Could not start online payment'); }
  return url;
}

// Server-side verification: never trust the browser redirect or the webhook body alone.
export async function verify(txRef) {
  const r = await call(`/verify-payment/${encodeURIComponent(txRef)}`);
  const d = r.body?.data || {};
  return {
    reachable: r.ok,
    status: String(d.status || r.body?.status || '').toLowerCase(), // 'success' | 'failed' | 'pending' ...
    amount: Number(d.amount), currency: d.currency, txRef: d.tx_ref || txRef,
  };
}

export function validSignature(rawBody, header) {
  if (!WEBHOOK_SECRET || !header) return false;
  const expected = crypto.createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex');
  const a = Buffer.from(expected), b = Buffer.from(String(header).trim().toLowerCase());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
