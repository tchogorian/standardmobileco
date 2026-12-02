import { CONFIG, getStock, submitOffer, startCheckout, cancelCheckout, TRANSFER_MIN, formatMoney } from './api.js';
import { h, formatDateTime } from './dom.js';

const state = { stock: null, category: 'All', query: '', sort: 'featured', selected: new Set() };
const $ = (id) => document.getElementById(id);

init();

async function init() {
  $('search').addEventListener('input', (e) => { state.query = e.target.value.trim().toLowerCase(); renderList(); });
  $('sort').addEventListener('change', (e) => { state.sort = e.target.value; renderList(); });
  $('sel-clear').addEventListener('click', () => { state.selected.clear(); renderList(); });
  $('sel-offer').addEventListener('click', openOfferModal);
  $('sel-buy').addEventListener('click', openBuyModal);
  $('s-ebay').href = CONFIG.EBAY_STORE_URL;
  const cancelled = new URLSearchParams(location.search).get('cancelled');
  if (cancelled) {
    history.replaceState(null, '', location.pathname);
    if (/^OF-[A-Z0-9]{10}$/.test(cancelled)) await cancelCheckout(cancelled).catch(() => {});
  }
  await loadStock();
}

async function loadStock() {
  try {
    state.stock = await getStock();
  } catch (err) {
    $('list').replaceChildren(h('li', { class: 'load-err' }, err.message || 'Could not load stock.'));
    return;
  }
  for (const id of [...state.selected]) {
    const l = byId(id);
    if (!l || l.status !== 'available' || !state.stock.pricesVisible) state.selected.delete(id);
  }
  renderAccess();
  renderSummary();
  renderChips();
  renderList();
}

function renderAccess() {
  const { viewer, pricesVisible } = state.stock;
  $('nav-account').textContent = viewer ? 'My account' : 'Log in';
  for (const opt of $('sort').options) {
    if (opt.value.startsWith('price')) opt.disabled = !pricesVisible;
  }
  if (!pricesVisible && state.sort.startsWith('price')) { state.sort = 'featured'; $('sort').value = 'featured'; }

  const note = $('access-note');
  note.hidden = pricesVisible;
  if (pricesVisible) return;
  note.replaceChildren(...(viewer
    ? [h('strong', {}, 'Your account is waiting for approval. '),
      'We review new buyers within one business day and email you as soon as prices are open to you.']
    : [h('strong', {}, 'Prices are for approved wholesale buyers. '),
      'Create a free buyer account to see prices 3% below eBay and send offers. ',
      h('a', { class: 'btn sm', href: 'account.html#signup' }, 'Create account'), ' ',
      h('a', { class: 'btn ghost sm', href: 'account.html?next=stock' }, 'Log in')]));
}

function byId(id) {
  return state.stock.listings.find((l) => l.id === id);
}

function renderSummary() {
  const listings = state.stock.listings.filter((l) => l.status === 'available');
  $('s-listings').textContent = listings.length;
  $('s-cats').textContent = new Set(listings.map((l) => l.category)).size;
  $('s-lots').textContent = listings.filter((l) => l.isLot).length;
  $('updated').textContent = `Updated ${formatDateTime(state.stock.updatedAt)}.`;
}

function renderChips() {
  const byCount = new Map();
  for (const l of state.stock.listings) byCount.set(l.category, (byCount.get(l.category) || 0) + 1);
  const sorted = [...byCount].sort((a, b) => (a[0] === 'Other') - (b[0] === 'Other') || b[1] - a[1]);
  const counts = new Map([['All', state.stock.listings.length], ...sorted]);
  $('chips').replaceChildren(...[...counts].map(([name, n]) => h('button', {
    class: `chip${state.category === name ? ' active' : ''}`,
    type: 'button',
    role: 'tab',
    'aria-selected': state.category === name ? 'true' : 'false',
    onclick: () => { state.category = name; renderChips(); renderList(); },
  }, name, h('span', { class: 'c' }, n))));
}

function visibleListings() {
  let rows = state.stock.listings.filter((l) =>
    (state.category === 'All' || l.category === state.category) &&
    (!state.query || `${l.title} ${l.category} ${l.condition}`.toLowerCase().includes(state.query)));
  const sorters = {
    'price-asc': (a, b) => a.sitePrice - b.sitePrice,
    'price-desc': (a, b) => b.sitePrice - a.sitePrice,
    'title': (a, b) => a.title.localeCompare(b.title),
  };
  if (sorters[state.sort]) rows = [...rows].sort(sorters[state.sort]);
  return rows.sort((a, b) => (a.status === 'pending') - (b.status === 'pending'));
}

function renderList() {
  const rows = visibleListings();
  if (!rows.length) {
    $('list').replaceChildren(h('li', { class: 'empty' }, 'No listings match.'));
  } else {
    $('list').replaceChildren(...rows.map(renderRow));
  }
  renderSelbar();
}

function renderRow(l) {
  const pending = l.status !== 'available';
  const canBuy = state.stock.pricesVisible;
  const checked = state.selected.has(l.id);
  const toggle = () => {
    if (pending || !canBuy) return;
    if (state.selected.has(l.id)) state.selected.delete(l.id); else state.selected.add(l.id);
    renderList();
  };
  const thumb = l.image
    ? h('div', { class: 'thumb' }, h('img', { src: l.image, alt: '', loading: 'lazy' }))
    : h('div', { class: 'thumb' }, l.category.split(' ')[0]);

  return h('li', { class: `row${checked ? ' selected' : ''}${pending ? ' pending' : ''}${canBuy ? '' : ' locked'}`, onclick: toggle },
    canBuy
      ? h('input', {
        type: 'checkbox', checked, disabled: pending, 'aria-label': `Select ${l.title}`,
        onclick: (e) => e.stopPropagation(), onchange: toggle,
      })
      : h('span'),
    thumb,
    h('div', {},
      h('div', { class: 'r-title' }, l.title),
      h('div', { class: 'r-meta' },
        l.isLot ? h('span', { class: 'tag lot' }, 'Lot') : null,
        pending ? h('span', { class: 'tag pending' }, 'Pending') : null,
        h('span', {}, l.condition),
        l.quantity ? h('span', {}, `${l.quantity} units`) : null,
        h('span', {}, l.category))),
    h('a', {
      class: 'r-ebay', href: l.ebayUrl, target: '_blank', rel: 'noopener',
      onclick: (e) => e.stopPropagation(),
    }, 'eBay \u2197'),
    canBuy
      ? h('div', { class: 'r-price' },
        h('div', { class: 'p' }, formatMoney(l.sitePrice)),
        h('div', { class: 'was' }, formatMoney(l.ebayPrice)))
      : h('div', { class: 'r-price' }, h('div', { class: 'locked-price' }, 'Buyers only')));
}

function selectedItems() {
  return [...state.selected].map(byId).filter(Boolean);
}

function askingTotal(items) {
  return Math.round(items.reduce((s, l) => s + l.sitePrice, 0) * 100) / 100;
}

function renderSelbar() {
  const items = selectedItems();
  $('selbar').hidden = items.length === 0;
  $('sel-count').textContent = items.length;
  $('sel-total').textContent = formatMoney(askingTotal(items));
}

// ---------- modal ----------

function openModal(content) {
  closeModal();
  const sheet = h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true' },
    h('button', { class: 'x', type: 'button', 'aria-label': 'Close', onclick: closeModal }, '\u00d7'),
    ...content);
  const modal = h('div', { class: 'modal', id: 'modal', onclick: (e) => { if (e.target === modal) closeModal(); } }, sheet);
  document.body.append(modal);
  document.addEventListener('keydown', escClose);
  return sheet;
}

function closeModal() {
  const m = $('modal');
  if (m) m.remove();
  document.removeEventListener('keydown', escClose);
}

function escClose(e) {
  if (e.key === 'Escape') closeModal();
}

function openOfferModal() {
  const items = selectedItems();
  if (!items.length) return;
  const asking = askingTotal(items);

  const offerInput = h('input', { name: 'offer', type: 'number', min: '1', step: '0.01', required: true, inputmode: 'decimal' });
  const hint = h('div', { class: 'hint ok' });
  const updateHint = () => {
    const v = Number(offerInput.value);
    if (!(v > 0)) { hint.className = 'hint'; hint.textContent = ''; return; }
    if (v >= asking) {
      hint.className = 'hint warn';
      hint.textContent = 'That is the listed price or more. Use Buy now instead.';
    } else {
      hint.className = 'hint warn';
      hint.textContent = `${Math.round((1 - v / asking) * 100)}% below asking: our team reviews it and replies by email.`;
    }
  };
  offerInput.addEventListener('input', updateHint);
  updateHint();

  const err = h('div', { class: 'f-err', role: 'alert' });
  const submit = h('button', { class: 'btn', type: 'submit' }, 'Submit offer');
  const form = h('form', { class: 'offer', novalidate: true },
    h('label', { class: 'fl' }, `Your offer (asking ${formatMoney(asking)}) *`, offerInput),
    hint,
    h('label', { class: 'fl' }, 'Notes', h('textarea', { name: 'notes', maxlength: '1000', placeholder: 'Shipping destination, payment timing, questions' })),
    h('p', { class: 'hint' }, 'If we accept, you pay by card from your account. ',
      h('a', { class: 'inline-link', href: 'account.html' }, 'My account')),
    err,
    h('div', { class: 'actions' },
      h('button', { class: 'btn ghost', type: 'button', onclick: closeModal }, 'Cancel'),
      submit));

  form.addEventListener('submit', (e) => onSubmitOffer(e, form, items, asking, submit, err));

  openModal([
    h('h2', {}, 'Make an offer'),
    h('p', { class: 'sub' }, `${items.length} listing${items.length > 1 ? 's' : ''} selected.`),
    h('ul', { class: 'picked' },
      ...items.map((l) => h('li', {}, h('span', {}, l.title), h('span', {}, formatMoney(l.sitePrice)))),
      h('li', { class: 'tot' }, h('span', {}, 'Asking total'), h('span', {}, formatMoney(asking)))),
    form,
  ]);
}

async function onSubmitOffer(e, form, items, asking, submit, err) {
  e.preventDefault();
  err.textContent = '';
  const f = new FormData(form);
  const offerAmount = Math.round(Number(f.get('offer')) * 100) / 100;
  if (!(offerAmount > 0)) return void (err.textContent = 'Enter your offer.');
  if (offerAmount >= asking) return void (err.textContent = 'That is the listed price or more. Use Buy now instead.');

  submit.disabled = true;
  submit.textContent = 'Sending\u2026';
  try {
    const res = await submitOffer({
      listingIds: items.map((l) => l.id),
      offerAmount,
      notes: String(f.get('notes') || '').trim(),
    });
    state.selected.clear();
    showReceived(res);
    loadStock();
  } catch (ex) {
    err.textContent = ex.message || 'Something went wrong. Try again.';
    submit.disabled = false;
    submit.textContent = 'Submit offer';
  }
}

function openBuyModal() {
  const items = selectedItems();
  if (!items.length) return;
  const total = askingTotal(items);
  const err = h('div', { class: 'f-err', role: 'alert' });
  const payBtn = h('button', { class: 'btn', type: 'button' }, `Pay ${formatMoney(total)} by card`);
  const transferBtn = total >= TRANSFER_MIN
    ? h('button', { class: 'btn ghost', type: 'button' }, 'Request bank transfer')
    : null;

  const go = async (method, btn) => {
    err.textContent = '';
    payBtn.disabled = true;
    if (transferBtn) transferBtn.disabled = true;
    const label = btn.textContent;
    btn.textContent = method === 'card' ? 'Opening secure checkout\u2026' : 'Sending\u2026';
    try {
      const res = await startCheckout({ listingIds: items.map((l) => l.id), method });
      state.selected.clear();
      if (res.url) { location.href = res.url; return; }
      showTransferRequested(res);
      loadStock();
    } catch (ex) {
      err.textContent = ex.message || 'Something went wrong. Try again.';
      btn.textContent = label;
      payBtn.disabled = false;
      if (transferBtn) transferBtn.disabled = false;
    }
  };
  payBtn.addEventListener('click', () => go('card', payBtn));
  if (transferBtn) transferBtn.addEventListener('click', () => go('transfer', transferBtn));

  openModal([
    h('h2', {}, 'Buy now'),
    h('p', { class: 'sub' }, `${items.length} listing${items.length > 1 ? 's' : ''} at the listed price.`),
    h('ul', { class: 'picked' },
      ...items.map((l) => h('li', {}, h('span', {}, l.title), h('span', {}, formatMoney(l.sitePrice)))),
      h('li', { class: 'tot' }, h('span', {}, 'Total'), h('span', {}, formatMoney(total)))),
    h('p', { class: 'hint' }, 'You pay on Stripe\u2019s secure page by debit or credit card, Apple Pay or Google Pay. Items are held for 30 minutes while you pay.'),
    transferBtn ? h('p', { class: 'hint' }, `Orders of ${formatMoney(TRANSFER_MIN)} or more can request bank transfer instead; our team confirms it first.`) : null,
    err,
    h('div', { class: 'actions' },
      h('button', { class: 'btn ghost', type: 'button', onclick: closeModal }, 'Cancel'),
      transferBtn,
      payBtn),
  ]);
}

function showTransferRequested(res) {
  openModal([
    h('div', { class: 'done' },
      h('div', { class: 'ck' }, '\u2713'),
      h('h2', {}, 'Bank transfer requested'),
      h('p', { class: 'sub' }, `Reference ${res.offerId}. These items are held for you. Our team will confirm and email your invoice with Zelle and wire details, or ask you to pay by card.`),
      h('div', { class: 'actions' },
        h('a', { class: 'btn ghost', href: 'account.html' }, 'My orders'),
        h('button', { class: 'btn', type: 'button', onclick: closeModal }, 'Done'))),
  ]);
}

function showReceived(res) {
  openModal([
    h('div', { class: 'done' },
      h('div', { class: 'ck' }, '\u2713'),
      h('h2', {}, 'Offer received'),
      h('p', { class: 'sub' }, `Reference ${res.offerId}. Our team reviews offers below asking, usually within one business day. We'll email you, and you can follow it in your account.`),
      h('div', { class: 'actions' },
        h('a', { class: 'btn ghost', href: 'account.html' }, 'My offers'),
        h('button', { class: 'btn', type: 'button', onclick: closeModal }, 'Done'))),
  ]);
}
