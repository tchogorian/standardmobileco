import { HttpError, json, readJson, round2, randomId, nowIso, sitePrice, rateLimit } from './util.js';
import { loadListings } from './stock.js';
import { createInvoice, recordPayment, voidInvoice } from './qbo.js';
import { requireUser } from './accounts.js';
import { ensureFresh } from './ebay.js';
import { lockListings, saveOffer, getOffer, rowToOffer, buyerView } from './offers.js';
import * as stripe from './stripe.js';
import { notifyTeamCardPaid, emailCustomerCardPaid, notifyTeamTransferRequest, notifyTeamPaymentProblem } from './email.js';

const transferMin = (env) => Number(env.TRANSFER_MIN) || 2500;

export function parseListingIds(body) {
  const ids = Array.isArray(body.listingIds) ? [...new Set(body.listingIds.map(String))] : [];
  if (!ids.length || ids.length > 50 || ids.some((id) => !/^\d{6,15}$/.test(id))) throw new HttpError(400, 'Select between 1 and 50 listings.');
  return ids;
}

async function releaseHolds(env, offerId) {
  await env.DB.prepare('UPDATE listings SET held_by = NULL WHERE held_by = ?').bind(offerId).run();
}

// QuickBooks invoice for a card sale. Not emailed: the payment is recorded against it once Stripe confirms.
async function createCardInvoice(env, offer, total) {
  const date = nowIso();
  const invoice = {
    number: offer.id,
    date,
    dueDate: date,
    items: offer.items.map(({ id, title, price }) => ({ id, title, price })),
    subtotal: offer.askingTotal,
    total: round2(total),
    customer: offer.customer,
    payment: { card: true },
    qboId: null,
    qboCustomerId: null,
    qboError: null,
  };
  try {
    const created = await createInvoice(env, offer, invoice.total, date, { send: false, card: true });
    invoice.qboId = created.qboId;
    invoice.number = created.number;
    invoice.qboCustomerId = created.customerId;
  } catch (err) {
    console.error('qbo card invoice failed', offer.id, err.message);
    invoice.qboError = err.message.slice(0, 500);
  }
  return invoice;
}

async function voidQuietly(env, offer) {
  if (!offer.invoice?.qboId || offer.invoice.paidAt) return;
  try {
    await voidInvoice(env, offer.invoice.qboId);
    offer.invoice.voidedAt = nowIso();
  } catch (err) {
    console.error('qbo void failed', offer.id, err.message);
    offer.invoice.voidError = err.message.slice(0, 500);
  }
}

async function openSession(env, offer, lines, cancelPath) {
  const attempt = (offer.payment?.attempt || 0) + 1;
  const session = await stripe.createSession(env, {
    offer,
    lines,
    attempt,
    successUrl: `${env.SITE_ORIGIN}/account.html?paid=${offer.id}`,
    cancelUrl: `${env.SITE_ORIGIN}${cancelPath}`,
  });
  offer.payment = { ...(offer.payment || {}), method: 'card', attempt, ...session };
  return session.url;
}

// Buy now: holds the listings, creates the QuickBooks invoice and a Stripe Checkout session (or a
// bank-transfer request for large orders) at the listed prices.
export async function startCheckout(request, env, ctx) {
  const ip = request.headers.get('CF-Connecting-IP') || '';
  const user = await requireUser(request, env, { approved: true });
  await rateLimit(env.OFFER_LIMIT, user.id, 'Too many requests. Wait a minute and try again.');
  const body = await readJson(request);
  const ids = parseListingIds(body);
  const method = body.method === 'transfer' ? 'transfer' : 'card';
  if (method === 'card' && !stripe.configured(env)) throw new HttpError(503, 'Card checkout is not set up yet.');

  await ensureFresh(env);
  const rows = await loadListings(env, ids);
  if (rows.length !== ids.length) throw new HttpError(409, 'One or more listings are no longer available. Refresh and try again.');
  if (rows.some((r) => r.held_by)) throw new HttpError(409, 'One or more listings are already on hold. Refresh and try again.');
  const items = ids.map((id) => {
    const r = rows.find((x) => x.id === id);
    return { id, title: r.title, price: sitePrice(env, r.ebay_price), ebayUrl: r.ebay_url };
  });
  const askingTotal = round2(items.reduce((s, i) => s + i.price, 0));
  if (method === 'transfer' && askingTotal < transferMin(env)) {
    throw new HttpError(400, `Bank transfer is available on orders of $${transferMin(env).toLocaleString('en-US')} or more.`);
  }

  const offer = {
    id: randomId('OF-'),
    userId: user.id,
    createdAt: nowIso(),
    status: method === 'card' ? 'checkout' : 'transfer_requested',
    customer: { name: user.name, company: user.company, email: user.email, phone: user.phone },
    notes: '',
    items,
    askingTotal,
    offerAmount: askingTotal,
    agreedAmount: askingTotal,
    counterAmount: null,
    invoice: null,
    payment: { method },
    history: [{ at: nowIso(), action: method === 'card' ? 'checkout started' : 'bank transfer requested', by: 'customer' }],
  };

  await lockListings(env, offer.id, ids);
  if (method === 'transfer') {
    await saveOffer(env, offer, ip, true);
    ctx.waitUntil(notifyTeamTransferRequest(env, offer));
    return json({ result: 'transfer_requested', offerId: offer.id });
  }

  try {
    offer.invoice = await createCardInvoice(env, offer, askingTotal);
    const url = await openSession(env, offer, items.map((i) => ({ name: `${i.title} (#${i.id})`, amount: i.price })), `/stock.html?cancelled=${offer.id}`);
    await saveOffer(env, offer, ip, true);
    return json({ result: 'checkout', offerId: offer.id, url });
  } catch (err) {
    await releaseHolds(env, offer.id);
    await voidQuietly(env, offer);
    throw err;
  }
}

async function ownedOffer(request, env, offerId) {
  const user = await requireUser(request, env, { approved: true });
  const offer = await getOffer(env, offerId);
  if (!offer || offer.userId !== user.id) throw new HttpError(404, 'Order not found.');
  return offer;
}

// Pay now on an accepted offer (agreed price, listings already held).
export async function payOffer(request, env, ctx, offerId) {
  const offer = await ownedOffer(request, env, offerId);
  if (offer.status !== 'accepted') throw new HttpError(409, 'This order is not waiting for payment.');
  if (offer.payment?.method === 'transfer') throw new HttpError(409, 'This order is set up for bank transfer. Use the invoice details.');
  if (offer.payment?.sessionId && Date.parse(offer.payment.expiresAt) - Date.now() > 120_000) return json({ url: offer.payment.url });

  await ensureFresh(env);
  const held = await env.DB.prepare('SELECT COUNT(*) AS n FROM listings WHERE held_by = ? AND active = 1').bind(offer.id).first();
  if (held.n !== offer.items.length) {
    ctx.waitUntil(notifyTeamPaymentProblem(env, offer, 'Buyer tried to pay, but one or more items are no longer active (probably sold on eBay). Contact the buyer.'));
    throw new HttpError(409, 'One or more of these items is no longer available. We will contact you.');
  }

  const total = offer.agreedAmount ?? offer.offerAmount;
  if (!offer.invoice) offer.invoice = await createCardInvoice(env, offer, total);
  const n = offer.items.length;
  const url = await openSession(env, offer, [{ name: `Order ${offer.id} (${n} item${n > 1 ? 's' : ''})`, amount: total }], '/account.html');
  offer.history.push({ at: nowIso(), action: 'payment started', by: 'customer' });
  await saveOffer(env, offer);
  return json({ url });
}

// Large accepted orders can ask to pay by bank transfer instead; the team approves or declines.
export async function requestTransfer(request, env, ctx, offerId) {
  const offer = await ownedOffer(request, env, offerId);
  if (offer.status !== 'accepted' || offer.payment?.method === 'transfer') throw new HttpError(409, 'This order cannot switch to bank transfer.');
  const total = offer.agreedAmount ?? offer.offerAmount;
  if (total < transferMin(env)) throw new HttpError(400, `Bank transfer is available on orders of $${transferMin(env).toLocaleString('en-US')} or more.`);
  if (offer.payment?.sessionId) {
    const s = await stripe.expireSession(env, offer.payment.sessionId);
    if (s.status === 'complete') {
      await fulfilSession(env, ctx, s);
      throw new HttpError(409, 'This order was just paid by card.');
    }
  }
  await voidQuietly(env, offer);
  offer.invoice = null;
  offer.status = 'transfer_requested';
  offer.payment = { method: 'transfer', attempt: offer.payment?.attempt || 0 };
  offer.history.push({ at: nowIso(), action: 'bank transfer requested', by: 'customer' });
  await saveOffer(env, offer);
  ctx.waitUntil(notifyTeamTransferRequest(env, offer));
  return json(await buyerView(env, offer));
}

// The buyer came back from Stripe without paying: end the session now instead of holding for 30 minutes.
export async function cancelCheckout(request, env, ctx, offerId) {
  const offer = await ownedOffer(request, env, offerId);
  if (offer.status !== 'checkout' || !offer.payment?.sessionId) return json({ result: offer.status });
  const s = await stripe.expireSession(env, offer.payment.sessionId);
  if (s.status === 'complete') {
    await fulfilSession(env, ctx, s);
    return json({ result: 'paid' });
  }
  await sessionEnded(env, s, 'cancelled');
  return json({ result: 'cancelled' });
}

async function sessionEnded(env, session, outcome = 'expired') {
  const offer = await getOffer(env, session.metadata?.offerId || '');
  if (!offer || offer.payment?.sessionId !== session.id) return;
  if (offer.status === 'checkout') {
    await releaseHolds(env, offer.id);
    await voidQuietly(env, offer);
    offer.status = outcome;
    offer.history.push({ at: nowIso(), action: `checkout ${outcome}`, by: 'stripe' });
  } else if (offer.status === 'accepted') {
    offer.payment = { method: 'card', attempt: offer.payment.attempt };
  } else {
    return;
  }
  await saveOffer(env, offer);
}

export async function fulfilSession(env, ctx, session) {
  if (session.payment_status !== 'paid') return;
  const offer = await getOffer(env, session.metadata?.offerId || '');
  if (!offer) {
    console.error('stripe payment for unknown offer', session.id);
    return;
  }
  if (offer.status === 'paid') return;
  const total = offer.agreedAmount ?? offer.offerAmount;
  if (session.amount_total !== stripe.cents(total) || session.currency !== 'usd') {
    ctx.waitUntil(notifyTeamPaymentProblem(env, offer, `Stripe charged ${session.amount_total / 100} ${session.currency}, but the order total is ${total} USD. Check Stripe session ${session.id}.`));
    return;
  }
  const claim = await env.DB.prepare("UPDATE offers SET status = 'paid' WHERE id = ? AND status IN ('checkout', 'accepted')").bind(offer.id).run();
  if (claim.meta.changes !== 1) {
    ctx.waitUntil(notifyTeamPaymentProblem(env, offer, `Card payment received (Stripe ${session.payment_intent}) but the order was already ${offer.status}. Refund it in Stripe or fulfil it by hand.`));
    return;
  }

  const paidAt = nowIso();
  offer.status = 'paid';
  offer.payment = { ...offer.payment, paidAt, paymentIntent: session.payment_intent, sessionId: session.id, url: null };
  const held = await env.DB.prepare('SELECT id FROM listings WHERE held_by = ? AND active = 1').bind(offer.id).all();
  const heldIds = new Set(held.results.map((r) => r.id));
  const soldElsewhere = offer.items.filter((i) => !heldIds.has(i.id));

  if (!offer.invoice || (!offer.invoice.qboId && offer.invoice.qboError)) offer.invoice = await createCardInvoice(env, offer, total);
  offer.invoice.paidAt = paidAt;
  if (offer.invoice.qboId) {
    try {
      const p = await recordPayment(env, {
        invoiceQboId: offer.invoice.qboId,
        customerId: offer.invoice.qboCustomerId,
        amount: offer.invoice.total,
        reference: session.payment_intent,
        note: `Card payment via Stripe. PaymentIntent ${session.payment_intent}, Checkout ${session.id}, website order ${offer.id}.`,
      });
      offer.payment.qboPaymentId = p.qboId;
    } catch (err) {
      console.error('qbo payment failed', offer.id, err.message);
      offer.payment.qboError = err.message.slice(0, 500);
    }
  }
  offer.history.push({ at: paidAt, action: 'paid', by: 'stripe', amount: total });
  await saveOffer(env, offer);
  ctx.waitUntil(Promise.all([notifyTeamCardPaid(env, offer, soldElsewhere), emailCustomerCardPaid(env, offer)]));
}

export async function stripeWebhook(request, env, ctx) {
  const event = await stripe.verifyWebhook(env, request);
  const session = event.data?.object;
  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    await fulfilSession(env, ctx, session);
  } else if (event.type === 'checkout.session.expired') {
    await sessionEnded(env, session);
  }
  return json({ received: true });
}

// Cron safety net in case a webhook was missed.
export async function sweepCheckouts(env, ctx) {
  if (!stripe.configured(env)) return;
  const { results } = await env.DB.prepare("SELECT * FROM offers WHERE status = 'checkout' LIMIT 50").all();
  for (const offer of results.map(rowToOffer)) {
    if (!offer.payment?.sessionId || Date.parse(offer.payment.expiresAt) > Date.now() - 120_000) continue;
    try {
      const s = await stripe.getSession(env, offer.payment.sessionId);
      if (s.status === 'complete') await fulfilSession(env, ctx, s);
      else if (s.status === 'expired') await sessionEnded(env, s);
    } catch (err) {
      console.error('checkout sweep failed', offer.id, err.message);
    }
  }
}

export { createCardInvoice, voidQuietly, releaseHolds };
