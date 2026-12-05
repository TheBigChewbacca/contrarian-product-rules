// Contrarian Product Rules — quantity limits.
//
// Loaded on demand by product-rules.js, on a product page with a limit or any
// page whose cart holds a limited product. Before an item is added or the
// shopper heads to checkout, asks the app (through the Shopify app proxy at
// /apps/cpr/check) whether the cart would break a per-order or lifetime limit,
// and blocks with a message if so.
//
// This is a convenience layer, not a security boundary: it fails open on any
// error or timeout, and can't stop someone using a direct checkout link.

import { PAYMENT_BUTTON_SELECTOR, mountProductOverlay } from './product-rules-core.js';

const CHECK_URL = '/apps/cpr/check';
const STATUS_URL = '/apps/cpr/status';
const CHECK_TIMEOUT_MS = 4000;
const CHECKOUT_SELECTOR = 'button[name="checkout"], input[name="checkout"], a[href*="/checkout"]';

let attached = false;

async function fetchCartItems() {
  const response = await fetch('/cart.js', { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
  const cart = await response.json();
  return (cart.items || []).map((item) => ({ productId: String(item.product_id), quantity: item.quantity }));
}

function toQuery(items) {
  const totals = new Map();
  items.forEach((item) => totals.set(item.productId, (totals.get(item.productId) || 0) + item.quantity));
  return Array.from(totals, ([productId, quantity]) => `${productId}:${quantity}`).join(',');
}

// Resolves to a list of violation messages. Any failure resolves to [].
// `extraVariants` is what an add-to-cart form is about to add, as
// { productId: <variant id>, quantity }: forms carry a variant id, not a
// product id, so the app resolves it.
async function findViolations(extraVariants) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
  try {
    const items = await fetchCartItems();
    if (items.length === 0 && extraVariants.length === 0) return [];
    let query = `items=${encodeURIComponent(toQuery(items))}`;
    if (extraVariants.length > 0) query += `&variants=${encodeURIComponent(toQuery(extraVariants))}`;
    const response = await fetch(`${CHECK_URL}?${query}`, {
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
      signal: controller.signal,
    });
    if (!response.ok) return [];
    const data = await response.json();
    return Array.isArray(data.violations) ? data.violations.map((violation) => violation.message) : [];
  } catch (error) {
    return [];
  } finally {
    window.clearTimeout(timer);
  }
}

function showAlert(anchor, messages, placement) {
  document.querySelectorAll('[data-cpr-limit-alert]').forEach((el) => el.remove());
  const alert = document.createElement('div');
  alert.className = 'cpr-limit-alert';
  alert.dataset.cprLimitAlert = 'true';
  alert.setAttribute('role', 'alert');
  messages.forEach((message) => {
    const line = document.createElement('p');
    line.textContent = message;
    alert.appendChild(line);
  });
  if (anchor) anchor.insertAdjacentElement(placement, alert);
  else document.body.prepend(alert);
}

// The variant and quantity an add-to-cart form is about to add. FormData is
// used because themes (Dawn and its descendants) keep the quantity input
// outside the <form> element and link it with a form="..." attribute, which
// form.querySelector would miss.
function itemsForForm(form) {
  const data = new FormData(form);
  const variantId = data.get('id');
  if (!variantId || !/^\d+$/.test(String(variantId))) return null;
  const quantity = Math.max(1, parseInt(data.get('quantity'), 10) || 1);
  return [{ productId: String(variantId), quantity }];
}

function describeLimit(rule) {
  const parts = [];
  if (rule.perOrder > 0) parts.push(`Limit ${rule.perOrder} per order`);
  if (rule.lifetime > 0) parts.push(`Limit ${rule.lifetime} per customer`);
  return parts.join(' · ');
}

// Shows "Limit 2 per order · Limit 5 per customer" by the add-to-cart button,
// plus how many the logged-in customer has already bought.
function renderNotice(appEl) {
  if (appEl.dataset.cprProductPage !== 'true' || appEl.dataset.cprLimitActive !== 'true') return;
  let rules = null;
  try {
    rules = JSON.parse(appEl.dataset.cprRules);
  } catch (error) {
    return;
  }
  const rule = rules && rules.limit;
  if (!rule || !(rule.enabled == 1)) return;
  const perOrder = parseInt(rule.perOrder, 10) || 0;
  const lifetime = parseInt(rule.lifetime, 10) || 0;
  if (perOrder <= 0 && lifetime <= 0) return;

  const el = document.createElement('div');
  el.className = 'cpr-limit-notice';
  el.dataset.cprLimitNotice = 'true';
  el.setAttribute('role', 'status');
  const text = document.createElement('p');
  text.className = 'cpr-limit-notice__text';
  text.textContent = describeLimit({ perOrder, lifetime });
  el.appendChild(text);
  const bought = document.createElement('p');
  bought.className = 'cpr-limit-notice__bought';
  bought.hidden = true;
  el.appendChild(bought);

  mountProductOverlay(el, {
    fallback: (overlayEl) =>
      (document.querySelector('main') || document.querySelector("[role='main']") || document.body).prepend(
        overlayEl,
      ),
  });

  if (lifetime > 0 && appEl.dataset.cprLoggedIn === 'true') {
    fetch(`${STATUS_URL}?product=${encodeURIComponent(appEl.dataset.cprProductId)}`, {
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
    })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (!data || typeof data.purchased !== 'number') return;
        bought.textContent =
          data.purchased >= lifetime
            ? `You've already bought ${data.purchased}, the most allowed.`
            : `You've already bought ${data.purchased} of ${lifetime}.`;
        bought.hidden = false;
      })
      .catch(() => {});
  }
}

export function applyLimitRule() {
  const appEl = document.querySelector('[data-cpr-app]');
  if (appEl) renderNotice(appEl);
  if (attached) return;
  attached = true;

  const getApp = () => document.querySelector('[data-cpr-app]');

  document.addEventListener(
    'submit',
    (event) => {
      const form = event.target;
      const appEl = getApp();
      if (!appEl || !(form instanceof HTMLFormElement) || !form.action.includes('/cart/add')) return;
      if (form.dataset.cprLimitOk === 'true') {
        delete form.dataset.cprLimitOk;
        return;
      }
      const extra = itemsForForm(form);
      if (!extra) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const submitter = event.submitter;
      findViolations(extra).then((messages) => {
        if (messages.length > 0) return showAlert(form, messages, 'afterbegin');
        form.dataset.cprLimitOk = 'true';
        typeof form.requestSubmit === 'function' ? form.requestSubmit(submitter) : form.submit();
      });
    },
    true,
  );

  document.addEventListener(
    'click',
    (event) => {
      const appEl = getApp();
      const control = event.target instanceof Element ? event.target.closest(`${CHECKOUT_SELECTOR}, ${PAYMENT_BUTTON_SELECTOR}`) : null;
      if (!appEl || !control) return;
      if (control.dataset.cprLimitOk === 'true') {
        delete control.dataset.cprLimitOk;
        return;
      }
      // Buy-it-now buttons skip the cart, so count this product as added.
      let extra = [];
      if (control.matches(PAYMENT_BUTTON_SELECTOR)) {
        const form = control.closest('form') || document.querySelector('form[action*="/cart/add"]');
        extra = (form && itemsForForm(form)) || [];
        if (extra.length === 0) return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      findViolations(extra).then((messages) => {
        if (messages.length > 0) return showAlert(control, messages, 'beforebegin');
        control.dataset.cprLimitOk = 'true';
        control.click();
      });
    },
    true,
  );
}
