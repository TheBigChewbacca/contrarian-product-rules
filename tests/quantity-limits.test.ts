import { beforeEach, describe, expect, it, vi } from "vitest";

type Ledger = {
  shop: string;
  orderId: string;
  productId: string;
  quantity: number;
  customerKey: string;
  email: string | null;
  orderedAt: Date;
};
type Reset = { shop: string; productId: string; customerKey: string | null; resetAt: Date };

// In-memory stand-in for the two Prisma models, supporting only the query
// shapes quantity-limits.server.ts uses.
const db = vi.hoisted(() => ({ ledger: [] as Ledger[], resets: [] as Reset[] }));

vi.mock("../app/db.server", () => ({
  default: {
    purchaseLedger: {
      createMany: async ({ data }: { data: Ledger[] }) => {
        let count = 0;
        for (const row of data) {
          if (db.ledger.some((r) => r.orderId === row.orderId && r.productId === row.productId)) continue;
          db.ledger.push(row);
          count += 1;
        }
        return { count };
      },
      findMany: async ({ where }: { where: { shop: string; customerKey?: string; productId: string | { in: string[] } } }) =>
        db.ledger.filter(
          (r) =>
            r.shop === where.shop &&
            (where.customerKey === undefined || r.customerKey === where.customerKey) &&
            (typeof where.productId === "string"
              ? r.productId === where.productId
              : where.productId.in.includes(r.productId)),
        ),
      deleteMany: async ({ where }: { where: { shop: string; orderId: string } }) => {
        db.ledger = db.ledger.filter((r) => !(r.shop === where.shop && r.orderId === where.orderId));
      },
    },
    limitReset: {
      create: async ({ data }: { data: Omit<Reset, "resetAt"> }) => {
        db.resets.push({ ...data, resetAt: new Date() });
      },
      findMany: async ({
        where,
      }: {
        where: { shop: string; productId: string | { in: string[] }; OR?: Array<{ customerKey: string | null }> };
      }) =>
        db.resets.filter(
          (r) =>
            r.shop === where.shop &&
            (typeof where.productId === "string" ? r.productId === where.productId : where.productId.in.includes(r.productId)) &&
            (!where.OR || where.OR.some((c) => c.customerKey === r.customerKey)),
        ),
    },
  },
}));

import {
  loadLimitedProducts,
  loadProductCustomerCounts,
  loadPurchasedCounts,
  recordOrderPurchases,
  removeOrderPurchases,
  resetLifetimeCount,
  clearLimitCache,
  resolveVariantProducts,
} from "../app/lib/quantity-limits.server";
import { customerKeyFor, evaluateLimits, parseCartItems } from "../app/lib/quantity-limits";
import { parseProductRules } from "../app/lib/product-rules";
import { createFakeAdmin } from "./fake-admin";

const SHOP = "contrarians.myshopify.com";

function order(id: number, customerId: number | null, lines: Array<[number, number]>, createdAt = "2026-12-01T10:00:00Z") {
  return {
    id,
    created_at: createdAt,
    email: "Fan@Example.com",
    customer: customerId === null ? null : { id: customerId },
    line_items: lines.map(([product_id, quantity]) => ({ product_id, quantity })),
  };
}

beforeEach(() => {
  db.ledger = [];
  db.resets = [];
  clearLimitCache();
});

describe("evaluateLimits", () => {
  const limited = new Map([["1", { title: "Booster Box", rule: { enabled: true, perOrder: 2, lifetime: 3 } }]]);

  it("allows a cart within both limits", () => {
    expect(evaluateLimits(parseCartItems("1:2"), limited, new Map())).toEqual([]);
  });

  it("blocks more than the per-order limit, summing lines of the same product", () => {
    expect(evaluateLimits(parseCartItems("1:1,1:2"), limited, new Map())).toHaveLength(1);
  });

  it("counts prior purchases against the lifetime limit", () => {
    const [partial] = evaluateLimits(parseCartItems("1:2"), limited, new Map([["1", 2]]));
    expect(partial.message).toContain("up to 1 more");
    const [maxed] = evaluateLimits(parseCartItems("1:1"), limited, new Map([["1", 3]]));
    expect(maxed.message).toContain("already bought 3");
  });

  it("applies only the per-order limit to guests", () => {
    expect(evaluateLimits(parseCartItems("1:2"), limited, null)).toEqual([]);
    expect(evaluateLimits(parseCartItems("1:3"), limited, null)).toHaveLength(1);
  });

  it("ignores products without a limit and drops malformed items", () => {
    expect(evaluateLimits(parseCartItems("9:50,abc:2,1:0"), limited, new Map())).toEqual([]);
  });

  it("keys customers by id, falling back to a lowercased email", () => {
    expect(customerKeyFor("123", "A@b.c")).toBe("123");
    expect(customerKeyFor(null, " A@B.c ")).toBe("a@b.c");
    expect(customerKeyFor(null, null)).toBeNull();
  });
});

describe("purchase ledger", () => {
  it("records per product per order and ignores a repeated webhook", async () => {
    await recordOrderPurchases(SHOP, order(1, 55, [[1, 1], [1, 1], [2, 4]]));
    await recordOrderPurchases(SHOP, order(1, 55, [[1, 1], [1, 1], [2, 4]]));

    expect(db.ledger).toHaveLength(2);
    expect(await loadPurchasedCounts(SHOP, "55", ["1", "2"])).toEqual(new Map([["1", 2], ["2", 4]]));
  });

  it("keys guest orders by lowercased email and skips orders with no customer at all", async () => {
    await recordOrderPurchases(SHOP, order(2, null, [[1, 1]]));
    expect(db.ledger[0].customerKey).toBe("fan@example.com");

    expect(await recordOrderPurchases(SHOP, { id: 3, line_items: [{ product_id: 1, quantity: 1 }] })).toBe(0);
  });

  it("gives quantity back when an order is cancelled", async () => {
    await recordOrderPurchases(SHOP, order(1, 55, [[1, 2]]));
    await recordOrderPurchases(SHOP, order(2, 55, [[1, 1]]));
    await removeOrderPurchases(SHOP, "1");

    expect((await loadPurchasedCounts(SHOP, "55", ["1"])).get("1")).toBe(1);
  });
});

describe("resetting lifetime counts", () => {
  beforeEach(async () => {
    await recordOrderPurchases(SHOP, order(1, 55, [[1, 2]], "2026-11-01T00:00:00Z"));
    await recordOrderPurchases(SHOP, order(2, 66, [[1, 3]], "2026-11-01T00:00:00Z"));
  });

  it("resets one customer without touching others", async () => {
    await resetLifetimeCount(SHOP, "1", "55");

    expect((await loadPurchasedCounts(SHOP, "55", ["1"])).get("1")).toBeUndefined();
    expect((await loadPurchasedCounts(SHOP, "66", ["1"])).get("1")).toBe(3);
    expect(await loadProductCustomerCounts(SHOP, "1")).toEqual([
      { customerKey: "66", email: "fan@example.com", quantity: 3 },
    ]);
  });

  it("resets everyone on one product only", async () => {
    await recordOrderPurchases(SHOP, order(3, 55, [[2, 1]], "2026-11-01T00:00:00Z"));
    await resetLifetimeCount(SHOP, "1", null);

    expect((await loadPurchasedCounts(SHOP, "55", ["1", "2"]))).toEqual(new Map([["2", 1]]));
    expect(await loadProductCustomerCounts(SHOP, "1")).toEqual([]);
  });

  it("counts purchases made after a reset", async () => {
    await resetLifetimeCount(SHOP, "1", "55");
    await recordOrderPurchases(SHOP, order(4, 55, [[1, 1]], new Date(Date.now() + 60_000).toISOString()));

    expect((await loadPurchasedCounts(SHOP, "55", ["1"])).get("1")).toBe(1);
  });
});

describe("loadLimitedProducts", () => {
  const rules = (limit: unknown) => JSON.stringify({ version: 1, pickup_only: { enabled: false, message: "" }, limit });

  it("returns only products with an active limit rule, and caches the lookup", async () => {
    const admin = createFakeAdmin({
      LimitedProducts: () => ({
        data: {
          nodes: [
            { id: "gid://shopify/Product/1", title: "Box", rulesMetafield: { jsonValue: null, value: rules({ enabled: true, perOrder: 2, lifetime: 0 }) } },
            { id: "gid://shopify/Product/2", title: "Off", rulesMetafield: { jsonValue: null, value: rules({ enabled: false, perOrder: 2, lifetime: 0 }) } },
            { id: "gid://shopify/Product/3", title: "None", rulesMetafield: null },
          ],
        },
      }),
    });

    const first = await loadLimitedProducts(admin.admin, SHOP, ["1", "2", "3"]);
    expect(Array.from(first.keys())).toEqual(["1"]);
    await loadLimitedProducts(admin.admin, SHOP, ["1", "2", "3"]);
    expect(admin.calls).toHaveLength(1);
  });

  it("keeps the limit when rules are parsed (so Pickup/Preorder saves preserve it)", () => {
    expect(parseProductRules(rules({ enabled: true, perOrder: "2", lifetime: 5 }))?.limit).toEqual({
      enabled: true,
      perOrder: 2,
      lifetime: 5,
    });
  });
});

describe("resolveVariantProducts", () => {
  it("maps add-to-cart variant ids to product ids and caches them", async () => {
    const admin = createFakeAdmin({
      VariantProducts: () => ({
        data: { nodes: [{ id: "gid://shopify/ProductVariant/222", product: { id: "gid://shopify/Product/111" } }, null] },
      }),
    });

    expect(await resolveVariantProducts(admin.admin, ["222", "999"])).toEqual(new Map([["222", "111"]]));
    expect(await resolveVariantProducts(admin.admin, ["222"])).toEqual(new Map([["222", "111"]]));
    expect(admin.calls).toHaveLength(1);
  });
});
