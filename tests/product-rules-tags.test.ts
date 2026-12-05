import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  shopSettings: { findUnique: vi.fn(), upsert: vi.fn() },
}));
vi.mock("../app/db.server", () => ({ default: prismaMock }));

import {
  LIMIT_TAG,
  PICKUP_ONLY_TAG,
  PREORDER_TAG,
  clearShopSettingsCache,
  productRuleTag,
  reconcileRulesFromTags,
  syncProductRuleTags,
} from "../app/lib/product-rules.server";
import { clearShippingModelCache } from "../app/lib/pickup-checkout.server";
import type { ProductRulesV1 } from "../app/lib/product-rules";
import { createFakeAdmin, type GraphQLHandler } from "./fake-admin";

const SHOP = "contrarians.myshopify.com";
const PRODUCT_ID = "gid://shopify/Product/42";
const VARIANT_IDS = ["gid://shopify/ProductVariant/1", "gid://shopify/ProductVariant/2"];
const PICKUP_PROFILE = "gid://shopify/DeliveryProfile/pickup";
const DEFAULT_PROFILE = "gid://shopify/DeliveryProfile/default";
const PREORDER_COLLECTION = "gid://shopify/Collection/preorders";

function rules(overrides: Partial<ProductRulesV1> = {}): ProductRulesV1 {
  return {
    version: 1,
    pickup_only: { enabled: false, message: "Pickup in Vancouver only." },
    preorder: {
      enabled: false,
      releaseDate: "",
      message: "Preorder now available.",
      badgeText: "Preorder",
      showCountdown: false,
    },
    ...overrides,
  };
}

function productQuery({
  tags,
  rulesValue,
  legacyPickupOnly = false,
}: {
  tags: string[];
  rulesValue?: unknown;
  legacyPickupOnly?: boolean;
}): GraphQLHandler {
  return () => ({
    data: {
      product: {
        id: PRODUCT_ID,
        title: "Test product",
        tags,
        featuredImage: null,
        variants: { nodes: VARIANT_IDS.map((id) => ({ id })) },
        rulesMetafield:
          rulesValue === undefined
            ? null
            : { jsonValue: rulesValue, value: JSON.stringify(rulesValue) },
        legacyMetafield: legacyPickupOnly ? { value: "true" } : null,
      },
    },
  });
}

const saveOk: GraphQLHandler = (variables) => {
  const [metafield] = variables.metafields as Array<Record<string, string>>;
  return {
    data: {
      metafieldsSet: {
        metafields: [{ id: "gid://shopify/Metafield/1", ...metafield }],
        userErrors: [],
      },
    },
  };
};

const tagsOk = (field: "tagsAdd" | "tagsRemove"): GraphQLHandler => () => ({
  data: { [field]: { userErrors: [] } },
});

const profileUpdateOk: GraphQLHandler = (variables) => ({
  data: {
    deliveryProfileUpdate: {
      profile: { id: variables.profileId, name: "x" },
      userErrors: [],
    },
  },
});

function setup({
  product,
  marketDrivenShipping = false,
  collectionMembers = [] as string[],
  overrides = {} as Record<string, GraphQLHandler>,
}: {
  product: GraphQLHandler;
  marketDrivenShipping?: boolean;
  collectionMembers?: string[];
  overrides?: Record<string, GraphQLHandler>;
}) {
  return createFakeAdmin({
    ProductRulesProduct: product,
    ProductRulesSave: saveOk,
    ProductRuleTagsAdd: tagsOk("tagsAdd"),
    ProductRuleTagsRemove: tagsOk("tagsRemove"),
    // Mirrors the real query, which reads the plan alongside the shipping
    // model and treats a response without either as "unknown -> legacy".
    ShopShippingModel: () => ({
      data: {
        shop: {
          features: { marketDrivenShipping },
          plan: { shopifyPlus: false, partnerDevelopment: false },
        },
      },
    }),
    ProductRulesDeliveryProfiles: () => ({
      data: {
        deliveryProfiles: {
          nodes: [
            { id: DEFAULT_PROFILE, name: "General profile", default: true },
            { id: PICKUP_PROFILE, name: "Pickup only", default: false },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    }),
    AssignProductToDeliveryProfile: profileUpdateOk,
    RemoveProductFromDeliveryProfile: profileUpdateOk,
    PreorderCollectionProducts: () => ({
      data: {
        collection: { products: { nodes: collectionMembers.map((id) => ({ id })) } },
      },
    }),
    SyncPreorderCollection: () => ({
      data: {
        collectionAddProducts: { userErrors: [] },
        collectionRemoveProducts: { userErrors: [] },
      },
    }),
    ...overrides,
  });
}

function savedRules(fake: ReturnType<typeof createFakeAdmin>): ProductRulesV1 {
  const [save] = fake.callsTo("ProductRulesSave");
  const [metafield] = save.variables.metafields as Array<{ value: string }>;
  return JSON.parse(metafield.value);
}

function mockShopSettings(settings: {
  pickupShippingProfileId?: string | null;
  preorderCollectionId?: string | null;
} | null) {
  prismaMock.shopSettings.findUnique.mockResolvedValue(
    settings
      ? {
          shop: SHOP,
          pickupShippingProfileId: settings.pickupShippingProfileId ?? null,
          preorderCollectionId: settings.preorderCollectionId ?? null,
        }
      : null,
  );
}

beforeEach(() => {
  clearShopSettingsCache();
  clearShippingModelCache();
  prismaMock.shopSettings.findUnique.mockReset();
  mockShopSettings(null);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("productRuleTag", () => {
  it("maps each rule to its mirror tag", () => {
    expect(productRuleTag("pickup_only")).toBe("cpr-pickup-only");
    expect(productRuleTag("preorder")).toBe("cpr-preorder");
  });
});

describe("syncProductRuleTags", () => {
  it("adds tags for enabled rules and removes tags for disabled ones", async () => {
    const fake = setup({ product: productQuery({ tags: [] }) });

    await syncProductRuleTags(fake.admin, PRODUCT_ID, rules({
      pickup_only: { enabled: true, message: "" },
    }));

    expect(fake.callsTo("ProductRuleTagsAdd")[0].variables).toEqual({
      id: PRODUCT_ID,
      tags: [PICKUP_ONLY_TAG],
    });
    expect(fake.callsTo("ProductRuleTagsRemove")[0].variables).toEqual({
      id: PRODUCT_ID,
      tags: [PREORDER_TAG, LIMIT_TAG],
    });
  });

  it("mirrors an active quantity limit as a tag, but not a limit with no numbers", async () => {
    const fake = setup({ product: productQuery({ tags: [] }) });
    await syncProductRuleTags(fake.admin, PRODUCT_ID, rules({ limit: { enabled: true, perOrder: 2, lifetime: 0 } }));
    expect(fake.callsTo("ProductRuleTagsAdd")[0].variables.tags).toEqual([LIMIT_TAG]);

    const empty = setup({ product: productQuery({ tags: [] }) });
    await syncProductRuleTags(empty.admin, PRODUCT_ID, rules({ limit: { enabled: true, perOrder: 0, lifetime: 0 } }));
    expect(empty.callsTo("ProductRuleTagsAdd")).toHaveLength(0);
  });

  it("skips the add call when no rule is enabled", async () => {
    const fake = setup({ product: productQuery({ tags: [] }) });

    await syncProductRuleTags(fake.admin, PRODUCT_ID, rules());

    expect(fake.callsTo("ProductRuleTagsAdd")).toHaveLength(0);
    expect(fake.callsTo("ProductRuleTagsRemove")[0].variables.tags).toEqual([
      PICKUP_ONLY_TAG,
      PREORDER_TAG,
      LIMIT_TAG,
    ]);
  });

  it("returns GraphQL and user errors from both calls", async () => {
    const fake = setup({
      product: productQuery({ tags: [] }),
      overrides: {
        ProductRuleTagsAdd: () => ({ errors: [{ message: "Throttled" }] }),
        ProductRuleTagsRemove: () => ({
          data: { tagsRemove: { userErrors: [{ field: ["id"], message: "Product does not exist" }] } },
        }),
      },
    });

    const errors = await syncProductRuleTags(fake.admin, PRODUCT_ID, rules({
      preorder: { ...rules().preorder!, enabled: true },
    }));

    expect(errors).toEqual([
      { message: "Throttled" },
      { field: ["id"], message: "Product does not exist" },
    ]);
  });
});

describe("reconcileRulesFromTags", () => {
  it("does nothing when the tags already match the rules", async () => {
    const fake = setup({
      product: productQuery({
        tags: [PICKUP_ONLY_TAG, "Board Games"],
        rulesValue: rules({ pickup_only: { enabled: true, message: "x" } }),
      }),
    });

    const errors = await reconcileRulesFromTags(fake.admin, SHOP, PRODUCT_ID);

    expect(errors).toEqual([]);
    expect(fake.calls.map((call) => call.operation)).toEqual(["ProductRulesProduct"]);
  });

  it("does nothing when the product no longer exists", async () => {
    const fake = setup({ product: () => ({ data: { product: null } }) });

    expect(await reconcileRulesFromTags(fake.admin, SHOP, PRODUCT_ID)).toEqual([]);
    expect(fake.calls).toHaveLength(1);
  });

  it("treats the legacy pickup metafield as the current rule", async () => {
    // No rules metafield, legacy custom.in_store_pickup_only = true, and the
    // tag is present: already in sync, so nothing is written.
    const fake = setup({
      product: productQuery({ tags: [PICKUP_ONLY_TAG], legacyPickupOnly: true }),
    });

    expect(await reconcileRulesFromTags(fake.admin, SHOP, PRODUCT_ID)).toEqual([]);
    expect(fake.callsTo("ProductRulesSave")).toHaveLength(0);
  });

  it("enables Preorder from the tag with default settings when the product had none", async () => {
    mockShopSettings({ preorderCollectionId: PREORDER_COLLECTION });
    const fake = setup({ product: productQuery({ tags: [PREORDER_TAG] }) });

    const errors = await reconcileRulesFromTags(fake.admin, SHOP, PRODUCT_ID);

    expect(errors).toEqual([]);
    expect(savedRules(fake)).toEqual({
      version: 1,
      pickup_only: { enabled: false, message: expect.any(String) },
      preorder: {
        enabled: true,
        releaseDate: "",
        message: "Preorder now available.",
        badgeText: "Preorder",
        showCountdown: false,
      },
    });
    // Preorder only: no shipping work.
    expect(fake.callsTo("ShopShippingModel")).toHaveLength(0);
    expect(fake.callsTo("SyncPreorderCollection")[0].variables).toEqual({
      id: PREORDER_COLLECTION,
      productIds: [PRODUCT_ID],
    });
    expect(fake.callsTo("SyncPreorderCollection")[0].query).toContain("collectionAddProducts");
  });

  it("keeps the existing release date and wording when the preorder tag is re-added", async () => {
    const existing = rules({
      preorder: {
        enabled: false,
        releaseDate: "2027-03-14",
        message: "Ships mid-March",
        badgeText: "Coming soon",
        showCountdown: true,
      },
    });
    const fake = setup({ product: productQuery({ tags: [PREORDER_TAG], rulesValue: existing }) });

    await reconcileRulesFromTags(fake.admin, SHOP, PRODUCT_ID);

    expect(savedRules(fake).preorder).toEqual({ ...existing.preorder, enabled: true });
    // No collection configured for the shop, so collection sync is skipped.
    expect(fake.callsTo("PreorderCollectionProducts")).toHaveLength(0);
  });

  it("disables Preorder and removes the product from the preorder collection", async () => {
    mockShopSettings({ preorderCollectionId: PREORDER_COLLECTION });
    const fake = setup({
      product: productQuery({
        tags: [],
        rulesValue: rules({ preorder: { ...rules().preorder!, enabled: true, releaseDate: "2027-01-10" } }),
      }),
      collectionMembers: [PRODUCT_ID],
    });

    const errors = await reconcileRulesFromTags(fake.admin, SHOP, PRODUCT_ID);

    expect(errors).toEqual([]);
    expect(savedRules(fake).preorder).toMatchObject({ enabled: false, releaseDate: "2027-01-10" });
    expect(fake.callsTo("SyncPreorderCollection")[0].query).toContain("collectionRemoveProducts");
  });

  it("enables Pickup Only from the tag and moves variants to the pickup profile", async () => {
    mockShopSettings({ pickupShippingProfileId: PICKUP_PROFILE });
    const fake = setup({ product: productQuery({ tags: [PICKUP_ONLY_TAG], rulesValue: rules() }) });

    const errors = await reconcileRulesFromTags(fake.admin, SHOP, PRODUCT_ID);

    expect(errors).toEqual([]);
    expect(savedRules(fake).pickup_only).toEqual({ enabled: true, message: "Pickup in Vancouver only." });
    expect(fake.callsTo("AssignProductToDeliveryProfile").map((call) => call.variables)).toEqual([
      { profileId: PICKUP_PROFILE, variantIds: VARIANT_IDS },
    ]);
    expect(fake.callsTo("RemoveProductFromDeliveryProfile")).toHaveLength(0);
    // Preorder didn't change, so its collection is left alone.
    expect(fake.callsTo("PreorderCollectionProducts")).toHaveLength(0);
  });

  it("disables Pickup Only and moves variants back to the default profile", async () => {
    mockShopSettings({ pickupShippingProfileId: PICKUP_PROFILE });
    const fake = setup({
      product: productQuery({
        tags: [],
        rulesValue: rules({ pickup_only: { enabled: true, message: "Pickup in Vancouver only." } }),
      }),
    });

    await reconcileRulesFromTags(fake.admin, SHOP, PRODUCT_ID);

    expect(savedRules(fake).pickup_only.enabled).toBe(false);
    expect(fake.callsTo("RemoveProductFromDeliveryProfile")[0].variables).toEqual({
      profileId: PICKUP_PROFILE,
      variantIds: VARIANT_IDS,
    });
    expect(fake.callsTo("AssignProductToDeliveryProfile")[0].variables).toEqual({
      profileId: DEFAULT_PROFILE,
      variantIds: VARIANT_IDS,
    });
  });

  it("skips delivery profiles on market-driven shipping shops", async () => {
    mockShopSettings({ pickupShippingProfileId: PICKUP_PROFILE });
    const fake = setup({
      product: productQuery({ tags: [PICKUP_ONLY_TAG], rulesValue: rules() }),
      marketDrivenShipping: true,
    });

    const errors = await reconcileRulesFromTags(fake.admin, SHOP, PRODUCT_ID);

    expect(errors).toEqual([]);
    expect(savedRules(fake).pickup_only.enabled).toBe(true);
    expect(fake.callsTo("ProductRulesDeliveryProfiles")).toHaveLength(0);
    expect(fake.callsTo("AssignProductToDeliveryProfile")).toHaveLength(0);
  });

  it("applies both rules when both tags change at once", async () => {
    mockShopSettings({ pickupShippingProfileId: PICKUP_PROFILE, preorderCollectionId: PREORDER_COLLECTION });
    const fake = setup({
      product: productQuery({ tags: [PICKUP_ONLY_TAG, PREORDER_TAG], rulesValue: rules() }),
    });

    const errors = await reconcileRulesFromTags(fake.admin, SHOP, PRODUCT_ID);

    expect(errors).toEqual([]);
    expect(savedRules(fake)).toMatchObject({
      pickup_only: { enabled: true },
      preorder: { enabled: true },
    });
    expect(fake.callsTo("ProductRulesSave")).toHaveLength(1);
    expect(fake.callsTo("AssignProductToDeliveryProfile")).toHaveLength(1);
    expect(fake.callsTo("SyncPreorderCollection")).toHaveLength(1);
  });

  it("stops before side effects when the rule save fails", async () => {
    mockShopSettings({ pickupShippingProfileId: PICKUP_PROFILE });
    const fake = setup({
      product: productQuery({ tags: [PICKUP_ONLY_TAG], rulesValue: rules() }),
      overrides: {
        ProductRulesSave: () => ({
          data: {
            metafieldsSet: {
              metafields: null,
              userErrors: [{ field: ["metafields", "0", "value"], message: "Value is invalid JSON" }],
            },
          },
        }),
      },
    });

    const errors = await reconcileRulesFromTags(fake.admin, SHOP, PRODUCT_ID);

    expect(errors).toEqual([
      { field: ["metafields", "0", "value"], message: "Value is invalid JSON" },
    ]);
    expect(fake.callsTo("ProductRuleTagsAdd")).toHaveLength(0);
    expect(fake.callsTo("AssignProductToDeliveryProfile")).toHaveLength(0);
  });

  it("reports a configured preorder collection that was deleted", async () => {
    mockShopSettings({ preorderCollectionId: PREORDER_COLLECTION });
    const fake = setup({
      product: productQuery({ tags: [PREORDER_TAG], rulesValue: rules() }),
      overrides: { PreorderCollectionProducts: () => ({ data: { collection: null } }) },
    });

    const errors = await reconcileRulesFromTags(fake.admin, SHOP, PRODUCT_ID);

    expect(savedRules(fake).preorder?.enabled).toBe(true);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toMatch(/preorder collection no longer exists/);
  });

  it("treats a tag sync failure after a good save as non-fatal", async () => {
    const fake = setup({
      product: productQuery({ tags: [PREORDER_TAG], rulesValue: rules() }),
      overrides: {
        ProductRuleTagsAdd: () => {
          throw new Error("network down");
        },
      },
    });

    expect(await reconcileRulesFromTags(fake.admin, SHOP, PRODUCT_ID)).toEqual([]);
    expect(savedRules(fake).preorder?.enabled).toBe(true);
  });
});
