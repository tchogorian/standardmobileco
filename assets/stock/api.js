// Every network call the stock and admin pages make goes through this file.
// The backend (worker/) owns prices, invoices and listing holds; the pages only display them.

const LOCAL = ['localhost', '127.0.0.1'].includes(location.hostname);

export const CONFIG = {
  CURRENCY: 'USD',
  EBAY_STORE_URL: 'https://www.ebay.com/str/ludatronix',
  WHATSAPP_NUMBER: '17866135141',
  COMPANY_NAME: 'Standard Mobile Company',
  // Cloudflare's always-pass test key locally; the real widget key in production.
  TURNSTILE_SITE_KEY: LOCAL ? '1x00000000000000000000AA' : '0x4AAAAAAGFp5W7irQSfO3QB',
};

export function formatMoney(n) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: CONFIG.CURRENCY }).format(n);
}

export function whatsappLink(message) {
  return `https://wa.me/${CONFIG.WHATSAPP_NUMBER}?text=${encodeURIComponent(message)}`;
}

// { updatedAt, viewer:{ name, status }|null, pricesVisible, store, listings:[{ id, title, category, condition,
//   quantity, ebayPrice, sitePrice, isLot, status:'available'|'pending', image, ebayUrl }] }
// ebayPrice and sitePrice are null unless the viewer is an approved buyer.
export function getStock() {
  return request('GET', '/api/stock');
}

// input: { listingIds, offerAmount (below asking), notes }. Requires an approved buyer session.
// -> { result:'received', offerId, askingTotal }
export function submitOffer(input) {
  return request('POST', '/api/offers', input);
}

// Buy now at listed prices. input: { listingIds, method:'card'|'transfer' }
// -> { result:'checkout', offerId, url } (redirect to Stripe) | { result:'transfer_requested', offerId }
export const startCheckout = (input) => request('POST', '/api/checkout', input);

// Minimum order total for a bank-transfer request (mirrors TRANSFER_MIN on the server).
export const TRANSFER_MIN = 2500;

// ---------- buyer accounts ----------

export const getMe = () => request('GET', '/api/account/me');
export const signup = (input) => request('POST', '/api/account/signup', input);
export const login = (input) => request('POST', '/api/account/login', input);
export const logout = () => request('POST', '/api/account/logout', {});
export const updateProfile = (input) => request('PUT', '/api/account/me', input);
export const changePassword = (input) => request('POST', '/api/account/password', input);
export const forgotPassword = (input) => request('POST', '/api/account/forgot', input);
export const resetPassword = (input) => request('POST', '/api/account/reset', input);
export const myOffers = () => request('GET', '/api/account/offers');
export const acceptCounter = (offerId) => request('POST', `/api/account/offers/${encodeURIComponent(offerId)}/accept`, {});
export const payOffer = (offerId) => request('POST', `/api/account/offers/${encodeURIComponent(offerId)}/pay`, {});
export const requestTransfer = (offerId) => request('POST', `/api/account/offers/${encodeURIComponent(offerId)}/transfer`, {});
export const cancelCheckout = (offerId) => request('POST', `/api/account/offers/${encodeURIComponent(offerId)}/cancel`, {});

// ---------- admin ----------

export const ebayStatus = () => request('GET', '/api/admin/ebay/status');
export const ebaySync = (force = false) => request('POST', `/api/admin/ebay/sync${force ? '?force=1' : ''}`, {});
export const listUsers = () => request('GET', '/api/admin/users');
// action: 'approve' | 'reject' | 'disable' | 'enable'
export const decideUser = (userId, action) => request('POST', `/api/admin/users/${encodeURIComponent(userId)}/${action}`, {});

export function listOffers() {
  return request('GET', '/api/admin/offers');
}

// action: 'accept' | 'deny' | 'counter' | 'release' | 'approve_transfer' | 'card_only'
export function decideOffer(offerId, action, { counterAmount, message } = {}) {
  return request('POST', `/api/admin/offers/${encodeURIComponent(offerId)}/${action}`, { counterAmount, message });
}

export function qboStatus() {
  return request('GET', '/api/admin/qbo/status');
}

async function request(method, path, body) {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON error body */ }
  if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status}).`);
  return data;
}
