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

import { PAYMENT_BUTTON_SELECTOR } from './product-rules-core.js';

const CHECK_URL = '/apps/cpr/check';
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
async function findViolations(extraItems) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
  try {
    const items = (await fetchCartItems()).concat(extraItems);
    if (items.length === 0) return [];
    const response = await fetch(`${CHECK_URL}?items=${encodeURIComponent(toQuery(items))}`, {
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

// Items an add-to-cart form would add, if the form belongs to the product on
// this page. Other forms (recommendations etc.) are left to the cart check.
function itemsForForm(appEl, form) {
  if (appEl.dataset.cprProductPage !== 'true' || appEl.dataset.cprLimitActive !== 'true') return null;
  const variantInput = form.querySelector('[name="id"]');
  const variantIds = (appEl.dataset.cprVariantIds || '').split(',');
  if (!variantInput || !variantIds.includes(String(variantInput.value))) return null;
  const quantityInput = form.querySelector('[name="quantity"]');
  const quantity = Math.max(1, parseInt(quantityInput && quantityInput.value, 10) || 1);
  return [{ productId: appEl.dataset.cprProductId, quantity }];
}

export function applyLimitRule() {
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
      const extra = itemsForForm(appEl, form);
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
        extra = (form && itemsForForm(appEl, form)) || [];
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
