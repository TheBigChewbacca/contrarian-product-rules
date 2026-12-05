import { describe, expect, it } from "vitest";
import { processPreorderOrder } from "../app/lib/preorder-orders.server";
import { createFakeAdmin, type GraphQLHandler } from "./fake-admin";

const ORDER_ID = "gid://shopify/Order/1001";

type LineProduct = {
  id: string;
  rules?: unknown;
  // Store the rules as the raw metafield string instead of jsonValue.
  asString?: boolean;
} | null;

function preorderRules(releaseDate: string, enabled = true) {
  return {
    version: 1,
    pickup_only: { enabled: false, message: "" },
    preorder: {
      enabled,
      releaseDate,
      message: "Preorder now available.",
      badgeText: "Preorder",
      showCountdown: false,
    },
  };
}

function orderQuery({
  products,
  note = null,
  tags = [],
  fulfillmentOrders = [{ id: "gid://shopify/FulfillmentOrder/1", status: "OPEN" }],
}: {
  products: LineProduct[];
  note?: string | null;
  tags?: string[];
  fulfillmentOrders?: Array<{ id: string; status: string }>;
}): GraphQLHandler {
  return () => ({
    data: {
      order: {
        id: ORDER_ID,
        note,
        tags,
        lineItems: {
          nodes: products.map((product) => ({
            product: product
              ? {
                  id: product.id,
                  rulesMetafield:
                    product.rules === undefined
                      ? null
                      : product.asString
                        ? { jsonValue: null, value: JSON.stringify(product.rules) }
                        : { jsonValue: product.rules, value: JSON.stringify(product.rules) },
                }
              : null,
          })),
        },
        fulfillmentOrders: { nodes: fulfillmentOrders },
      },
    },
  });
}

const orderUpdateOk: GraphQLHandler = (variables) => ({
  data: {
    orderUpdate: {
      order: variables.input,
      userErrors: [],
    },
  },
});

const holdOk: GraphQLHandler = (variables) => ({
  data: {
    fulfillmentOrderHold: {
      fulfillmentOrder: { id: variables.id, status: "ON_HOLD" },
      userErrors: [],
    },
  },
});

function setup(
  order: GraphQLHandler,
  overrides: Record<string, GraphQLHandler> = {},
) {
  return createFakeAdmin({
    PreorderOrder: order,
    UpdatePreorderOrder: orderUpdateOk,
    HoldPreorderFulfillment: holdOk,
    ...overrides,
  });
}

describe("processPreorderOrder", () => {
  it("does nothing for an order with no preorder products", async () => {
    const fake = setup(orderQuery({
      products: [
        { id: "gid://shopify/Product/1" },
        { id: "gid://shopify/Product/2", rules: { version: 1, pickup_only: { enabled: true, message: "x" } } },
        null, // custom line item / deleted product
      ],
    }));

    const result = await processPreorderOrder(fake.admin, ORDER_ID);

    expect(result).toEqual({ processed: false, errors: [] });
    expect(fake.callsTo("UpdatePreorderOrder")).toHaveLength(0);
    expect(fake.callsTo("HoldPreorderFulfillment")).toHaveLength(0);
  });

  it("ignores preorder rules that are disabled or have no valid release date", async () => {
    const fake = setup(orderQuery({
      products: [
        { id: "gid://shopify/Product/1", rules: preorderRules("2027-01-15", false) },
        { id: "gid://shopify/Product/2", rules: preorderRules("") },
        { id: "gid://shopify/Product/3", rules: preorderRules("Jan 15 2027") },
      ],
    }));

    const result = await processPreorderOrder(fake.admin, ORDER_ID);

    expect(result).toEqual({ processed: false, errors: [] });
    expect(fake.callsTo("UpdatePreorderOrder")).toHaveLength(0);
  });

  it("tags the order, sets the expected date note, and holds fulfillment", async () => {
    const fake = setup(orderQuery({
      products: [{ id: "gid://shopify/Product/1", rules: preorderRules("2027-02-01") }],
      tags: ["Online"],
    }));

    const result = await processPreorderOrder(fake.admin, ORDER_ID);

    expect(result).toEqual({ processed: true, errors: [] });

    const [update] = fake.callsTo("UpdatePreorderOrder");
    expect(update.variables.input).toEqual({
      id: ORDER_ID,
      tags: ["Online", "Preorder 2027-02-11"],
      note: "Expected preorder delivery: 2027-02-11",
    });

    const holds = fake.callsTo("HoldPreorderFulfillment");
    expect(holds).toHaveLength(1);
    expect(holds[0].variables).toEqual({
      id: "gid://shopify/FulfillmentOrder/1",
      fulfillmentHold: {
        reason: "OTHER",
        reasonNotes: "Preorder release date: 2027-02-01",
        handle: "contrarian-product-rules-preorder",
      },
    });
  });

  it("uses the latest release date when the order has several preorder items", async () => {
    const fake = setup(orderQuery({
      products: [
        { id: "gid://shopify/Product/1", rules: preorderRules("2027-03-10") },
        { id: "gid://shopify/Product/2", rules: preorderRules("2027-05-20") },
        { id: "gid://shopify/Product/3", rules: preorderRules("2027-04-01") },
        { id: "gid://shopify/Product/4" }, // in-stock item in the same order
      ],
    }));

    await processPreorderOrder(fake.admin, ORDER_ID);

    const [update] = fake.callsTo("UpdatePreorderOrder");
    expect(update.variables.input).toMatchObject({
      tags: ["Preorder 2027-05-30"],
      note: "Expected preorder delivery: 2027-05-30",
    });
    expect(fake.callsTo("HoldPreorderFulfillment")[0].variables).toMatchObject({
      fulfillmentHold: { reasonNotes: "Preorder release date: 2027-05-20" },
    });
  });

  it("rolls the expected date over month and year boundaries", async () => {
    const fake = setup(orderQuery({
      products: [{ id: "gid://shopify/Product/1", rules: preorderRules("2026-12-25") }],
    }));

    await processPreorderOrder(fake.admin, ORDER_ID);

    expect(fake.callsTo("UpdatePreorderOrder")[0].variables.input).toMatchObject({
      tags: ["Preorder 2027-01-04"],
    });
  });

  it("reads rules stored as a raw metafield string", async () => {
    const fake = setup(orderQuery({
      products: [{ id: "gid://shopify/Product/1", rules: preorderRules("2027-02-01"), asString: true }],
    }));

    const result = await processPreorderOrder(fake.admin, ORDER_ID);

    expect(result.processed).toBe(true);
    expect(fake.callsTo("UpdatePreorderOrder")[0].variables.input).toMatchObject({
      tags: ["Preorder 2027-02-11"],
    });
  });

  it("keeps the customer's note and replaces an earlier expected-date line", async () => {
    const fake = setup(orderQuery({
      products: [{ id: "gid://shopify/Product/1", rules: preorderRules("2027-02-01") }],
      note: "Please hold at the counter\nExpected preorder delivery: 2027-01-01\nThanks!",
      tags: ["Preorder 2027-02-11"],
    }));

    await processPreorderOrder(fake.admin, ORDER_ID);

    expect(fake.callsTo("UpdatePreorderOrder")[0].variables.input).toEqual({
      id: ORDER_ID,
      // Already tagged (webhook redelivery): the tag is not duplicated.
      tags: ["Preorder 2027-02-11"],
      note: "Please hold at the counter\nThanks!\nExpected preorder delivery: 2027-02-11",
    });
  });

  it("only holds fulfillment orders that can still be fulfilled", async () => {
    const fake = setup(orderQuery({
      products: [{ id: "gid://shopify/Product/1", rules: preorderRules("2027-02-01") }],
      fulfillmentOrders: [
        { id: "gid://shopify/FulfillmentOrder/1", status: "OPEN" },
        { id: "gid://shopify/FulfillmentOrder/2", status: "CLOSED" },
        { id: "gid://shopify/FulfillmentOrder/3", status: "CANCELLED" },
        { id: "gid://shopify/FulfillmentOrder/4", status: "FULFILLED" },
        { id: "gid://shopify/FulfillmentOrder/5", status: "SCHEDULED" },
      ],
    }));

    const result = await processPreorderOrder(fake.admin, ORDER_ID);

    expect(result.errors).toEqual([]);
    expect(fake.callsTo("HoldPreorderFulfillment").map((call) => call.variables.id)).toEqual([
      "gid://shopify/FulfillmentOrder/1",
      "gid://shopify/FulfillmentOrder/5",
    ]);
  });

  it("reports a hold that Shopify did not put ON_HOLD", async () => {
    const fake = setup(
      orderQuery({
        products: [{ id: "gid://shopify/Product/1", rules: preorderRules("2027-02-01") }],
      }),
      {
        HoldPreorderFulfillment: (variables) => ({
          data: {
            fulfillmentOrderHold: {
              fulfillmentOrder: { id: variables.id, status: "OPEN" },
              userErrors: [],
            },
          },
        }),
      },
    );

    const result = await processPreorderOrder(fake.admin, ORDER_ID);

    expect(result.processed).toBe(true);
    expect(result.errors).toEqual([
      "Fulfillment order gid://shopify/FulfillmentOrder/1 returned status OPEN instead of ON_HOLD.",
    ]);
  });

  it("reports hold user errors and a missing hold result", async () => {
    const fake = setup(
      orderQuery({
        products: [{ id: "gid://shopify/Product/1", rules: preorderRules("2027-02-01") }],
        fulfillmentOrders: [
          { id: "gid://shopify/FulfillmentOrder/1", status: "OPEN" },
          { id: "gid://shopify/FulfillmentOrder/2", status: "OPEN" },
        ],
      }),
      {
        HoldPreorderFulfillment: (variables) =>
          variables.id === "gid://shopify/FulfillmentOrder/1"
            ? {
                data: {
                  fulfillmentOrderHold: {
                    fulfillmentOrder: null,
                    userErrors: [{ message: "Fulfillment order is not in a holdable state" }],
                  },
                },
              }
            : { errors: [{ message: "Throttled" }] },
      },
    );

    const result = await processPreorderOrder(fake.admin, ORDER_ID);

    expect(result.errors).toEqual([
      "Fulfillment order is not in a holdable state",
      "Fulfillment order gid://shopify/FulfillmentOrder/1 returned status unknown instead of ON_HOLD.",
      "Throttled",
      "Shopify did not return a fulfillment hold result.",
    ]);
  });

  it("reports order update errors but still holds fulfillment", async () => {
    const fake = setup(
      orderQuery({
        products: [{ id: "gid://shopify/Product/1", rules: preorderRules("2027-02-01") }],
      }),
      {
        UpdatePreorderOrder: () => ({
          data: { orderUpdate: { order: null, userErrors: [{ message: "Note is too long" }] } },
        }),
      },
    );

    const result = await processPreorderOrder(fake.admin, ORDER_ID);

    expect(result).toEqual({ processed: true, errors: ["Note is too long"] });
    expect(fake.callsTo("HoldPreorderFulfillment")).toHaveLength(1);
  });

  it("reports a missing order update result", async () => {
    const fake = setup(
      orderQuery({
        products: [{ id: "gid://shopify/Product/1", rules: preorderRules("2027-02-01") }],
      }),
      { UpdatePreorderOrder: () => ({ errors: [{ message: "Internal server error" }] }) },
    );

    const result = await processPreorderOrder(fake.admin, ORDER_ID);

    expect(result.errors).toEqual([
      "Internal server error",
      "Shopify did not return an order update result.",
    ]);
  });

  it("returns query errors without writing anything", async () => {
    const fake = setup(() => ({ errors: [{ message: "Access denied for order field" }] }));

    const result = await processPreorderOrder(fake.admin, ORDER_ID);

    expect(result).toEqual({ processed: false, errors: ["Access denied for order field"] });
    expect(fake.calls).toHaveLength(1);
  });

  it("reports an order that no longer exists", async () => {
    const fake = setup(() => ({ data: { order: null } }));

    const result = await processPreorderOrder(fake.admin, ORDER_ID);

    expect(result).toEqual({ processed: false, errors: ["Order not found."] });
    expect(fake.calls).toHaveLength(1);
  });
});
