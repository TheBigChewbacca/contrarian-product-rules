import type { LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { loadPurchasedCounts } from "../lib/quantity-limits.server";

// How many of a product the logged-in customer has already bought, for the
// "You've bought 2 of 5" line on the product page. Reached through the app
// proxy at /apps/cpr/status?product=<productId>. `purchased` is null for
// guests (they can't be identified before checkout) and on any error.
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const headers = { "Cache-Control": "no-store", "Content-Type": "application/json" };
  const none = () => new Response(JSON.stringify({ purchased: null }), { headers });
  try {
    const { session } = await authenticate.public.appProxy(request);
    const url = new URL(request.url);
    const shop = session?.shop ?? url.searchParams.get("shop");
    const productId = url.searchParams.get("product") ?? "";
    const customerId = url.searchParams.get("logged_in_customer_id");
    if (!shop || !/^\d+$/.test(productId) || !customerId || !/^\d+$/.test(customerId)) return none();

    const counts = await loadPurchasedCounts(shop, customerId, [productId]);
    return new Response(JSON.stringify({ purchased: counts.get(productId) ?? 0 }), { headers });
  } catch (error) {
    if (error instanceof Response) throw error;
    console.error("Quantity limit status failed", { error: error instanceof Error ? error.message : error });
    return none();
  }
};
