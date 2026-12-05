import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  authenticateWebhook: vi.fn(),
  unauthenticatedAdmin: vi.fn(),
  processPreorderOrder: vi.fn(),
  recordOrderPurchases: vi.fn(),
}));

vi.mock("../app/lib/quantity-limits.server", () => ({
  recordOrderPurchases: mocks.recordOrderPurchases,
}));

vi.mock("../app/shopify.server", () => ({
  authenticate: { webhook: mocks.authenticateWebhook },
  unauthenticated: { admin: mocks.unauthenticatedAdmin },
}));

vi.mock("../app/lib/preorder-orders.server", () => ({
  processPreorderOrder: mocks.processPreorderOrder,
}));

import { action } from "../app/routes/webhooks.orders_create";

const SHOP = "contrarians.myshopify.com";
const ORDER_ID = "gid://shopify/Order/1001";
const admin = { graphql: vi.fn() };

function callAction() {
  const request = new Request("https://example.test/webhooks/orders/create", { method: "POST" });
  return action({ request, params: {}, context: {} } as Parameters<typeof action>[0]);
}

describe("orders/create webhook", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.authenticateWebhook.mockResolvedValue({
      shop: SHOP,
      topic: "ORDERS_CREATE",
      payload: { admin_graphql_api_id: ORDER_ID },
    });
    mocks.unauthenticatedAdmin.mockResolvedValue({ admin });
    mocks.recordOrderPurchases.mockResolvedValue(0);
  });

  it("records the order for lifetime quantity limits and retries if that fails", async () => {
    mocks.processPreorderOrder.mockResolvedValue({ processed: false, errors: [] });
    expect((await callAction()).status).toBe(200);
    expect(mocks.recordOrderPurchases).toHaveBeenCalledWith(SHOP, { admin_graphql_api_id: ORDER_ID });

    mocks.recordOrderPurchases.mockRejectedValue(new Error("db down"));
    expect((await callAction()).status).toBe(500);
  });

  it("processes the order with an offline admin client and returns 200", async () => {
    mocks.processPreorderOrder.mockResolvedValue({ processed: true, errors: [] });

    const response = await callAction();

    expect(response.status).toBe(200);
    expect(mocks.unauthenticatedAdmin).toHaveBeenCalledWith(SHOP);
    expect(mocks.processPreorderOrder).toHaveBeenCalledWith(admin, ORDER_ID);
  });

  it("returns 200 for an order with no preorder items", async () => {
    mocks.processPreorderOrder.mockResolvedValue({ processed: false, errors: [] });

    expect((await callAction()).status).toBe(200);
  });

  it("acknowledges a payload without an order id instead of retrying", async () => {
    mocks.authenticateWebhook.mockResolvedValue({ shop: SHOP, topic: "ORDERS_CREATE", payload: {} });

    const response = await callAction();

    expect(response.status).toBe(200);
    expect(mocks.processPreorderOrder).not.toHaveBeenCalled();
  });

  it("returns 500 so Shopify retries when an error is retryable", async () => {
    mocks.processPreorderOrder.mockResolvedValue({
      processed: true,
      errors: ["Note is too long", "Throttled"],
    });

    expect((await callAction()).status).toBe(500);
  });

  it("returns 200 when every error is permanent, so Shopify stops retrying", async () => {
    mocks.processPreorderOrder.mockResolvedValue({
      processed: true,
      errors: ["Fulfillment order is not in a holdable state"],
    });

    expect((await callAction()).status).toBe(200);
  });

  it("returns 500 when processing throws", async () => {
    mocks.processPreorderOrder.mockRejectedValue(new Error("fetch failed"));

    expect((await callAction()).status).toBe(500);
  });
});
