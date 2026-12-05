import type { LoaderFunctionArgs } from "react-router";
import { authenticate, unauthenticated } from "../shopify.server";
import { evaluateLimits, parseCartItems } from "../lib/quantity-limits";
import {
  loadLimitedProducts,
  loadPurchasedCounts,
  resolveVariantProducts,
} from "../lib/quantity-limits.server";

// Storefront quantity-limit check, reached through the Shopify app proxy at
// /apps/cpr/check?items=<productId>:<qty>,...&variants=<variantId>:<qty>,...
// (variants is what an add-to-cart form carries). Shopify signs the request and
// adds logged_in_customer_id when the shopper is logged in, so the customer
// can't be spoofed from the browser.
//
// Fails open: if anything goes wrong the storefront lets the shopper through,
// because this check is a convenience layer, not a security boundary.
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const headers = { "Cache-Control": "no-store", "Content-Type": "application/json" };
  try {
    const { session } = await authenticate.public.appProxy(request);
    const shop = session?.shop ?? new URL(request.url).searchParams.get("shop");
    if (!shop) return new Response(JSON.stringify({ violations: [] }), { headers });

    const url = new URL(request.url);
    const cartItems = parseCartItems(url.searchParams.get("items"));
    const variantItems = parseCartItems(url.searchParams.get("variants"));
    if (cartItems.length === 0 && variantItems.length === 0) {
      return new Response(JSON.stringify({ violations: [] }), { headers });
    }

    const { admin } = await unauthenticated.admin(shop);
    const variantProducts = variantItems.length > 0
      ? await resolveVariantProducts(admin, variantItems.map((item) => item.productId))
      : new Map<string, string>();
    // parseCartItems calls its ids productId; for `variants` they are variant ids.
    const items = [
      ...cartItems,
      ...variantItems.flatMap((item) => {
        const productId = variantProducts.get(item.productId);
        return productId ? [{ productId, quantity: item.quantity }] : [];
      }),
    ];
    if (items.length === 0) return new Response(JSON.stringify({ violations: [] }), { headers });
    const limited = await loadLimitedProducts(admin, shop, items.map((item) => item.productId));
    if (limited.size === 0) return new Response(JSON.stringify({ violations: [] }), { headers });

    const customerId = url.searchParams.get("logged_in_customer_id");
    const purchased = customerId && /^\d+$/.test(customerId)
      ? await loadPurchasedCounts(shop, customerId, Array.from(limited.keys()))
      : null;

    return new Response(JSON.stringify({ violations: evaluateLimits(items, limited, purchased) }), { headers });
  } catch (error) {
    if (error instanceof Response) throw error; // failed proxy signature check
    console.error("Quantity limit check failed", { error: error instanceof Error ? error.message : error });
    return new Response(JSON.stringify({ violations: [] }), { headers });
  }
};
