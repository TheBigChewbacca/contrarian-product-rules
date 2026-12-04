import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";

const mocks = vi.hoisted(() => ({ reconcileRulesFromTags: vi.fn() }));
vi.mock("../app/lib/product-rules.server", () => ({
  reconcileRulesFromTags: mocks.reconcileRulesFromTags,
}));

import {
  clearReconciledTagState,
  productTagSignature,
  respondToProductTagWebhook,
} from "../app/lib/product-rule-tag-webhook.server";

const SHOP = "contrarians.myshopify.com";
const PRODUCT_ID = "gid://shopify/Product/42";
const admin = {} as AdminApiContext;

function deliver(tags: unknown, loadAdmin = vi.fn().mockResolvedValue(admin)) {
  return {
    loadAdmin,
    response: respondToProductTagWebhook({
      shop: SHOP,
      topic: "PRODUCTS_UPDATE",
      productId: PRODUCT_ID,
      payload: { tags },
      loadAdmin,
    }),
  };
}

beforeEach(() => {
  clearReconciledTagState();
  mocks.reconcileRulesFromTags.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("productTagSignature", () => {
  it("normalizes case, whitespace, order, and duplicates", () => {
    expect(productTagSignature({ tags: " cpr-Preorder, Board Games ,cpr-preorder,," })).toBe(
      "board games,cpr-preorder",
    );
  });

  it("returns null when the payload has no tag string", () => {
    expect(productTagSignature({})).toBeNull();
    expect(productTagSignature({ tags: ["cpr-preorder"] })).toBeNull();
  });
});

describe("respondToProductTagWebhook", () => {
  it("reconciles and returns 200 on success", async () => {
    mocks.reconcileRulesFromTags.mockResolvedValue([]);

    const { response } = deliver("cpr-preorder");

    expect((await response).status).toBe(200);
    expect(mocks.reconcileRulesFromTags).toHaveBeenCalledWith(admin, SHOP, PRODUCT_ID);
  });

  it("skips the repeat delivery when the tags haven't changed", async () => {
    mocks.reconcileRulesFromTags.mockResolvedValue([]);
    await deliver("cpr-preorder, Board Games").response;

    const second = deliver("Board Games,cpr-preorder");

    expect((await second.response).status).toBe(200);
    expect(second.loadAdmin).not.toHaveBeenCalled();
    expect(mocks.reconcileRulesFromTags).toHaveBeenCalledTimes(1);
  });

  it("reconciles again when the tags change", async () => {
    mocks.reconcileRulesFromTags.mockResolvedValue([]);
    await deliver("cpr-preorder").response;
    await deliver("cpr-preorder, cpr-pickup-only").response;

    expect(mocks.reconcileRulesFromTags).toHaveBeenCalledTimes(2);
  });

  it("returns 500 for retryable errors and does not cache the failure", async () => {
    mocks.reconcileRulesFromTags.mockResolvedValueOnce([{ message: "Throttled" }]);
    expect((await deliver("cpr-preorder").response).status).toBe(500);

    mocks.reconcileRulesFromTags.mockResolvedValueOnce([]);
    await deliver("cpr-preorder").response;
    expect(mocks.reconcileRulesFromTags).toHaveBeenCalledTimes(2);
  });

  it("returns 200 for permanent errors so Shopify stops retrying", async () => {
    mocks.reconcileRulesFromTags.mockResolvedValue([
      { message: "The configured preorder collection no longer exists." },
    ]);

    expect((await deliver("cpr-preorder").response).status).toBe(200);
  });

  it("returns 500 when reconciliation throws", async () => {
    mocks.reconcileRulesFromTags.mockRejectedValue(new Error("fetch failed"));

    expect((await deliver("cpr-preorder").response).status).toBe(500);
  });

  it("always reconciles when the payload has no tag string", async () => {
    mocks.reconcileRulesFromTags.mockResolvedValue([]);
    await deliver(undefined).response;
    await deliver(undefined).response;

    expect(mocks.reconcileRulesFromTags).toHaveBeenCalledTimes(2);
  });
});
