import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { isLimitActive, parseProductRules } from "./product-rules";
import { customerKeyFor, numericId, type LimitedProduct } from "./quantity-limits";
import { TtlCache } from "./ttl-cache.server";

const NAMESPACE = "contrarian_product_rules";
const KEY = "rules";

// ---- Ledger writes (orders/create, orders/cancelled webhooks) ----

type OrderPayload = {
  id?: unknown;
  created_at?: unknown;
  email?: unknown;
  contact_email?: unknown;
  customer?: { id?: unknown; email?: unknown } | null;
  line_items?: Array<{ product_id?: unknown; quantity?: unknown }>;
};

// Idempotent: the unique (orderId, productId) key plus skipDuplicates means a
// webhook retry never double-counts.
export async function recordOrderPurchases(shop: string, order: OrderPayload): Promise<number> {
  if (order.id == null) return 0;
  const orderId = String(order.id);
  const email =
    [order.email, order.contact_email, order.customer?.email].find(
      (value): value is string => typeof value === "string" && value.trim() !== "",
    )?.trim().toLowerCase() ?? null;
  const customerKey = customerKeyFor(order.customer?.id == null ? null : String(order.customer.id), email);
  if (!customerKey) return 0; // e.g. a walk-in POS sale with no customer

  const totals = new Map<string, number>();
  for (const line of order.line_items ?? []) {
    if (line.product_id == null) continue;
    const quantity = Number(line.quantity);
    if (!Number.isInteger(quantity) || quantity <= 0) continue;
    const productId = String(line.product_id);
    totals.set(productId, (totals.get(productId) ?? 0) + quantity);
  }
  if (totals.size === 0) return 0;

  const createdAt = typeof order.created_at === "string" ? new Date(order.created_at) : new Date();
  const orderedAt = Number.isNaN(createdAt.getTime()) ? new Date() : createdAt;

  const result = await prisma.purchaseLedger.createMany({
    data: Array.from(totals, ([productId, quantity]) => ({
      shop,
      orderId,
      productId,
      quantity,
      customerKey,
      email,
      orderedAt,
    })),
    skipDuplicates: true,
  });
  return result.count;
}

// A cancelled order gives its quantity back to the customer.
export async function removeOrderPurchases(shop: string, orderId: string): Promise<void> {
  await prisma.purchaseLedger.deleteMany({ where: { shop, orderId } });
}

// ---- Counting ----

type ResetRow = { productId: string; customerKey: string | null; resetAt: Date };

// Latest reset that applies to this product for this customer (a reset for
// everyone, or one just for them). Purchases at or before it don't count.
function cutoffFor(resets: ResetRow[], productId: string, customerKey: string | null): Date | null {
  let latest: Date | null = null;
  for (const reset of resets) {
    if (reset.productId !== productId) continue;
    if (reset.customerKey !== null && reset.customerKey !== customerKey) continue;
    if (!latest || reset.resetAt > latest) latest = reset.resetAt;
  }
  return latest;
}

export async function loadPurchasedCounts(
  shop: string,
  customerKey: string,
  productIds: string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (productIds.length === 0) return counts;
  const [rows, resets] = await Promise.all([
    prisma.purchaseLedger.findMany({
      where: { shop, customerKey, productId: { in: productIds } },
      select: { productId: true, quantity: true, orderedAt: true },
    }),
    prisma.limitReset.findMany({
      where: {
        shop,
        productId: { in: productIds },
        OR: [{ customerKey: null }, { customerKey }],
      },
      select: { productId: true, customerKey: true, resetAt: true },
    }),
  ]);
  for (const row of rows) {
    const cutoff = cutoffFor(resets, row.productId, customerKey);
    if (cutoff && row.orderedAt <= cutoff) continue;
    counts.set(row.productId, (counts.get(row.productId) ?? 0) + row.quantity);
  }
  return counts;
}

export type CustomerCount = { customerKey: string; email: string | null; quantity: number };

// Everyone with a counting purchase of this product, biggest first. Used by
// the admin page to show who is at or over the limit.
export async function loadProductCustomerCounts(
  shop: string,
  productId: string,
): Promise<CustomerCount[]> {
  const [rows, resets] = await Promise.all([
    prisma.purchaseLedger.findMany({
      where: { shop, productId },
      select: { customerKey: true, email: true, quantity: true, orderedAt: true },
    }),
    prisma.limitReset.findMany({
      where: { shop, productId },
      select: { productId: true, customerKey: true, resetAt: true },
    }),
  ]);
  const byCustomer = new Map<string, CustomerCount>();
  for (const row of rows) {
    const cutoff = cutoffFor(resets, productId, row.customerKey);
    if (cutoff && row.orderedAt <= cutoff) continue;
    const entry = byCustomer.get(row.customerKey) ?? {
      customerKey: row.customerKey,
      email: row.email,
      quantity: 0,
    };
    entry.quantity += row.quantity;
    entry.email = row.email ?? entry.email;
    byCustomer.set(row.customerKey, entry);
  }
  return Array.from(byCustomer.values()).sort((a, b) => b.quantity - a.quantity);
}

// customerKey null resets everyone on this product.
export async function resetLifetimeCount(
  shop: string,
  productId: string,
  customerKey: string | null,
): Promise<void> {
  await prisma.limitReset.create({ data: { shop, productId, customerKey } });
}

// ---- Rule lookup for the storefront check ----

const limitCache = new TtlCache<LimitedProduct | null>(30 * 1000);

// Reads each product's limit rule from its metafield. Cached briefly so a
// shopper clicking around doesn't cost an Admin API call per click.
export async function loadLimitedProducts(
  admin: AdminApiContext,
  shop: string,
  productIds: string[],
): Promise<Map<string, LimitedProduct>> {
  const limited = new Map<string, LimitedProduct>();
  const missing: string[] = [];
  for (const productId of productIds) {
    const cached = limitCache.get(`${shop}:${productId}`);
    if (!cached) missing.push(productId);
    else if (cached.value) limited.set(productId, cached.value);
  }
  if (missing.length === 0) return limited;

  const response = await admin.graphql(
    `#graphql
      query LimitedProducts($ids: [ID!]!) {
        nodes(ids: $ids) {
          ... on Product {
            id
            title
            rulesMetafield: metafield(namespace: "${NAMESPACE}", key: "${KEY}") {
              jsonValue
              value
            }
          }
        }
      }`,
    { variables: { ids: missing.map((id) => `gid://shopify/Product/${id}`) } },
  );
  const result = (await response.json()) as {
    data?: {
      nodes: Array<{
        id: string;
        title: string;
        rulesMetafield: { jsonValue: unknown; value: string } | null;
      } | null>;
    };
    errors?: Array<{ message: string }>;
  };
  if (result.errors?.length || !result.data) {
    throw new Error(`Unable to load limit rules: ${result.errors?.map((e) => e.message).join("; ")}`);
  }

  for (const node of result.data.nodes) {
    if (!node) continue;
    const productId = numericId(node.id);
    const rule = parseProductRules(node.rulesMetafield?.jsonValue ?? node.rulesMetafield?.value)?.limit;
    const entry = isLimitActive(rule) ? { title: node.title, rule } : null;
    limitCache.set(`${shop}:${productId}`, entry);
    if (entry) limited.set(productId, entry);
  }
  return limited;
}

// Variant -> product ids, so the storefront can send just the variant id its
// add-to-cart form carries (the form has no product id on every theme). A
// variant never changes product, so this is cached for a good while.
const variantProductCache = new TtlCache<string | null>(10 * 60 * 1000);

export async function resolveVariantProducts(
  admin: AdminApiContext,
  variantIds: string[],
): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  const missing: string[] = [];
  for (const variantId of variantIds) {
    const cached = variantProductCache.get(variantId);
    if (!cached) missing.push(variantId);
    else if (cached.value) resolved.set(variantId, cached.value);
  }
  if (missing.length === 0) return resolved;

  const response = await admin.graphql(
    `#graphql
      query VariantProducts($ids: [ID!]!) {
        nodes(ids: $ids) {
          ... on ProductVariant { id product { id } }
        }
      }`,
    { variables: { ids: missing.map((id) => `gid://shopify/ProductVariant/${id}`) } },
  );
  const result = (await response.json()) as {
    data?: { nodes: Array<{ id: string; product: { id: string } } | null> };
    errors?: Array<{ message: string }>;
  };
  if (result.errors?.length || !result.data) {
    throw new Error(`Unable to resolve variants: ${result.errors?.map((e) => e.message).join("; ")}`);
  }
  for (const node of result.data.nodes) {
    if (!node) continue;
    const variantId = numericId(node.id);
    const productId = numericId(node.product.id);
    variantProductCache.set(variantId, productId);
    resolved.set(variantId, productId);
  }
  return resolved;
}

export function clearLimitCache(): void {
  limitCache.clear();
  variantProductCache.clear();
}
