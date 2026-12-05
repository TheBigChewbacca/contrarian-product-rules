import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { removeOrderPurchases } from "../lib/quantity-limits.server";

// A cancelled order shouldn't keep counting toward a customer's lifetime limit.
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload } = await authenticate.webhook(request);
  if (payload.id == null) {
    console.error(`${topic}: no order id in payload`, { shop });
    return new Response();
  }
  try {
    await removeOrderPurchases(shop, String(payload.id));
  } catch (error) {
    console.error("Removing cancelled order purchases threw", {
      shop,
      orderId: payload.id,
      error: error instanceof Error ? error.message : error,
    });
    return new Response(null, { status: 500 });
  }
  return new Response();
};
