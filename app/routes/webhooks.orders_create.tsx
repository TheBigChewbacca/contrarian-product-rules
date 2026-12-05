import type { ActionFunctionArgs } from "react-router";
import { authenticate, unauthenticated } from "../shopify.server";
import { processPreorderOrder } from "../lib/preorder-orders.server";
import { isRetryable } from "../lib/webhook-retry.server";
import { recordOrderPurchases } from "../lib/quantity-limits.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload } = await authenticate.webhook(request);

  const orderId = typeof payload.admin_graphql_api_id === "string"
    ? payload.admin_graphql_api_id
    : null;
  if (!orderId) {
    console.error(`${topic}: no admin_graphql_api_id in payload`, { shop });
    return new Response();
  }

  // Feeds the lifetime quantity limits. Idempotent, so a retry is safe.
  try {
    await recordOrderPurchases(shop, payload);
  } catch (error) {
    console.error("Recording order purchases threw", {
      shop,
      orderId,
      error: error instanceof Error ? error.message : error,
    });
    return new Response(null, { status: 500 });
  }

  const { admin } = await unauthenticated.admin(shop);

  let result;
  try {
    result = await processPreorderOrder(admin, orderId);
  } catch (error) {
    // A thrown error is infrastructure-level (network, auth, database) and is
    // worth retrying.
    console.error("Preorder order processing threw", {
      shop,
      orderId,
      error: error instanceof Error ? error.message : error,
    });
    return new Response(null, { status: 500 });
  }

  if (result.errors.length === 0) return new Response();

  const retryable = result.errors.filter(isRetryable);
  console.error("Failed to process preorder order", {
    shop,
    orderId,
    errors: result.errors,
    willRetry: retryable.length > 0,
  });

  return retryable.length > 0
    ? new Response(null, { status: 500 })
    : new Response();
};
