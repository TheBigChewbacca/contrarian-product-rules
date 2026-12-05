import type { LimitRule } from "./product-rules";

// Pure limit logic, shared by the storefront check endpoint and the admin
// page. Product ids are Shopify's numeric ids as strings (what the storefront
// and order webhooks use), not gids.

export type CartItem = { productId: string; quantity: number };
export type LimitedProduct = { title: string; rule: LimitRule };
export type LimitViolation = { productId: string; message: string };

export function numericId(id: string): string {
  return id.split("/").pop() ?? id;
}

// "123:2,456:1" -> items. Anything malformed is dropped; the check is a
// convenience for the customer, so bad input must not throw.
export function parseCartItems(raw: string | null): CartItem[] {
  if (!raw) return [];
  const totals = new Map<string, number>();
  for (const part of raw.split(",").slice(0, 100)) {
    const [productId, quantity] = part.split(":");
    const qty = Number(quantity);
    if (!/^\d+$/.test(productId ?? "") || !Number.isInteger(qty) || qty <= 0) continue;
    totals.set(productId, (totals.get(productId) ?? 0) + qty);
  }
  return Array.from(totals, ([productId, quantity]) => ({ productId, quantity }));
}

// `purchased` is the customer's lifetime count per product, or null when the
// shopper isn't logged in (guests can't be identified before checkout, so only
// the per-order limit applies to them).
export function evaluateLimits(
  items: CartItem[],
  limited: Map<string, LimitedProduct>,
  purchased: Map<string, number> | null,
): LimitViolation[] {
  const violations: LimitViolation[] = [];
  for (const { productId, quantity } of items) {
    const product = limited.get(productId);
    if (!product) continue;
    const { perOrder, lifetime } = product.rule;
    const { title } = product;

    if (perOrder > 0 && quantity > perOrder) {
      violations.push({
        productId,
        message: `${title} is limited to ${perOrder} per order. Please lower the quantity to ${perOrder} or fewer.`,
      });
      continue;
    }

    if (lifetime > 0 && purchased) {
      const already = purchased.get(productId) ?? 0;
      const remaining = Math.max(0, lifetime - already);
      if (quantity > remaining) {
        violations.push({
          productId,
          message:
            remaining === 0
              ? `${title} is limited to ${lifetime} per customer, and you've already bought ${already}.`
              : `${title} is limited to ${lifetime} per customer. You've already bought ${already}, so you can add up to ${remaining} more.`,
        });
      }
    }
  }
  return violations;
}

export function customerKeyFor(customerId: string | null | undefined, email: string | null | undefined): string | null {
  if (customerId && /^\d+$/.test(customerId)) return customerId;
  const normalized = email?.trim().toLowerCase();
  return normalized ? normalized : null;
}
