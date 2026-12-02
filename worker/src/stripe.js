import { HttpError, hmacHex, timingSafeEqual } from './util.js';

// Stripe Checkout via plain fetch (form-encoded REST API).

const API = 'https://api.stripe.com/v1';

export function configured(env) {
  return !!env.STRIPE_SECRET_KEY;
}

function flatten(obj, prefix = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') flatten(v, key, out);
    else out.append(key, String(v));
  }
  return out;
}

async function api(env, method, path, params, idempotencyKey) {
  if (!configured(env)) throw new HttpError(503, 'Card checkout is not set up yet.');
  const headers = { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` };
  if (params) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const res = await fetch(`${API}${path}`, { method, headers, body: params ? flatten(params) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`Stripe ${method} ${path.split('?')[0]} failed ${res.status}: ${data.error?.code || ''} ${data.error?.message || ''}`.trim());
    err.code = data.error?.code;
    err.status = res.status;
    throw err;
  }
  return data;
}

export const cents = (amount) => Math.round(amount * 100);

// lines: [{ name, amount }] in dollars. Sessions expire after 31 minutes (Stripe's minimum is 30).
export async function createSession(env, { offer, lines, successUrl, cancelUrl, attempt }) {
  const expiresAt = Math.floor(Date.now() / 1000) + 31 * 60;
  const session = await api(env, 'POST', '/checkout/sessions', {
    mode: 'payment',
    allowed_payment_method_types: ['card'],
    customer_email: offer.customer.email,
    client_reference_id: offer.id,
    metadata: { offerId: offer.id },
    payment_intent_data: { metadata: { offerId: offer.id }, description: `Standard Mobile Company order ${offer.id}` },
    expires_at: expiresAt,
    success_url: successUrl,
    cancel_url: cancelUrl,
    line_items: lines.map((l) => ({
      quantity: 1,
      price_data: { currency: 'usd', unit_amount: cents(l.amount), product_data: { name: l.name.slice(0, 250) } },
    })),
  }, `${offer.id}-${attempt}`);
  return { sessionId: session.id, url: session.url, expiresAt: new Date(expiresAt * 1000).toISOString() };
}

export function getSession(env, sessionId) {
  return api(env, 'GET', `/checkout/sessions/${encodeURIComponent(sessionId)}`);
}

// Returns the session afterwards; if it had already completed, the caller should fulfil instead.
export async function expireSession(env, sessionId) {
  try {
    return await api(env, 'POST', `/checkout/sessions/${encodeURIComponent(sessionId)}/expire`, {});
  } catch (err) {
    if (err.status === 400) return getSession(env, sessionId);
    throw err;
  }
}

// Verifies the Stripe-Signature header (HMAC-SHA256 over "t.payload") and returns the parsed event.
export async function verifyWebhook(env, request) {
  if (!env.STRIPE_WEBHOOK_SECRET) throw new HttpError(503, 'Webhook secret is not set.');
  const raw = await request.text();
  if (raw.length > 1_000_000) throw new HttpError(413, 'Too large.');
  const header = request.headers.get('Stripe-Signature') || '';
  const parts = header.split(',').map((p) => p.split('='));
  const t = parts.find(([k]) => k === 't')?.[1];
  const sigs = parts.filter(([k]) => k === 'v1').map(([, v]) => v);
  if (!t || !/^\d+$/.test(t) || !sigs.length) throw new HttpError(400, 'Bad signature.');
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) throw new HttpError(400, 'Stale signature.');
  const expected = await hmacHex(env.STRIPE_WEBHOOK_SECRET, `${t}.${raw}`);
  if (!sigs.some((s) => timingSafeEqual(s, expected))) throw new HttpError(400, 'Bad signature.');
  return JSON.parse(raw);
}
