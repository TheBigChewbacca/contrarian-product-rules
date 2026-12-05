import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import {
  createDefaultPreorderRule,
  isLimitActive,
  normalizeProductRules,
  parseProductRules,
  PICKUP_ONLY_TAG,
  PREORDER_TAG,
  type ProductRulesV1,
} from "./product-rules";
import { TtlCache, parseTtlMs } from "./ttl-cache.server";
import { isMarketDrivenShipping } from "./pickup-checkout.server";

const NAMESPACE = "contrarian_product_rules";
const KEY = "rules";

// Mirrors each rule's enabled state onto a product tag so the dashboard can
// filter with a native Shopify `tag:` search instead of paging the whole
// catalog into memory. The metafield stays the source of truth; tags are a
// best-effort index kept in sync on save and repairable via backfillProductRuleTags.
// The tag values live in the shared module so the UI can show them too.
export { PICKUP_ONLY_TAG, PREORDER_TAG };
// Mirrors an active quantity limit so limited products can be listed with a
// native Shopify tag: query. Only written outward: adding this tag by hand
// does not create a limit (it has no numbers), see reconcileRulesFromTags.
export const LIMIT_TAG = "cpr-quantity-limit";

export function productRuleTag(ruleKey: "pickup_only" | "preorder"): string {
  return ruleKey === "preorder" ? PREORDER_TAG : PICKUP_ONLY_TAG;
}

export type GraphQLUserError = { field?: string[]; message: string };
type GraphQLError = { message: string };
const SHIPPING_RETRY_DELAYS_MS = [250, 750];

function graphQLErrors(result: { errors?: GraphQLError[] }): GraphQLUserError[] {
  return (result.errors ?? []).map((error) => ({ message: error.message }));
}

function isThrottled(error: unknown): boolean {
  const message = error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : "";
  return message.toLowerCase().includes("throttled");
}

async function withShippingRetry(
  operation: () => Promise<GraphQLUserError[]>,
): Promise<GraphQLUserError[]> {
  for (let attempt = 0; attempt <= SHIPPING_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      const errors = await operation();
      if (!errors.some((error) => isThrottled(error.message))) return errors;
      if (attempt === SHIPPING_RETRY_DELAYS_MS.length) return errors;
    } catch (error) {
      if (!isThrottled(error) || attempt === SHIPPING_RETRY_DELAYS_MS.length) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, SHIPPING_RETRY_DELAYS_MS[attempt]));
  }
  return [{ message: "Shopify throttled the shipping profile update." }];
}

function shippingProfileError(error: unknown): GraphQLUserError {
  const message = error instanceof Error ? error.message : "Unknown Shopify API error";
  const normalizedMessage = message.toLowerCase();
  if (
    normalizedMessage.includes("shipping profile access is not authorized") ||
    normalizedMessage.includes("access denied")
  ) {
    console.error("Shopify denied delivery profile access", { error: message });
    return {
      message:
        "Shopify denied access to this merchant shipping profile. Check that the app has shipping access approved in the Partner Dashboard, then reinstall. Pickup Only is still enforced at checkout if the Pickup Only checkout rule is turned on.",
    };
  }
  console.error("Unable to update the Shopify delivery profile", { error: message });
  return { message: `Unable to update the shipping profile: ${message}` };
}

export type ProductRuleProduct = {
  id: string;
  title: string;
  featuredImage: { url: string; altText: string | null } | null;
  variantIds: string[];
  rulesValue: unknown;
  legacyPickupOnly: boolean;
  tags: string[];
};

export type DeliveryProfile = { id: string; name: string; default: boolean };

export type ProductRuleSummary = Pick<
  ProductRuleProduct,
  "id" | "title" | "featuredImage" | "rulesValue" | "legacyPickupOnly"
> & { variantIds: string[]; tags: string[] };

export type ProductRulePageInfo = {
  hasNextPage: boolean;
  endCursor: string | null;
};

// ShopSettings is a single row per shop that only changes when the merchant
// picks a profile or collection in the app, but it was being read on every
// webhook delivery and every page load. Those reads were part of what kept the
// Neon compute from ever autosuspending, so they are served from a
// process-local cache and invalidated by the two writers below.
type CachedShopSettings = {
  pickupShippingProfileId: string | null;
  preorderCollectionId: string | null;
} | null;

const SHOP_SETTINGS_TTL_MS = parseTtlMs(
  process.env.SHOP_SETTINGS_CACHE_TTL_MS,
  30 * 60 * 1000,
);
const shopSettingsCache = new TtlCache<CachedShopSettings>(SHOP_SETTINGS_TTL_MS);

async function loadShopSettings(shop: string): Promise<CachedShopSettings> {
  const cached = shopSettingsCache.get(shop);
  if (cached) return cached.value;

  const settings = await prisma.shopSettings.findUnique({ where: { shop } });
  const value: CachedShopSettings = settings
    ? {
        pickupShippingProfileId: settings.pickupShippingProfileId,
        preorderCollectionId: settings.preorderCollectionId,
      }
    : null;
  // A missing row is cached too: it is the normal state before the merchant
  // configures anything, and both writers invalidate the entry.
  shopSettingsCache.set(shop, value);
  return value;
}

// Exported so the uninstall webhook can drop a shop's cached settings, and so
// tests can start from a clean cache.
export function clearShopSettingsCache(shop?: string): void {
  if (shop) shopSettingsCache.delete(shop);
  else shopSettingsCache.clear();
}

export async function loadPickupShippingProfile(shop: string): Promise<string> {
  const settings = await loadShopSettings(shop);
  return settings?.pickupShippingProfileId ?? "";
}

export async function savePickupShippingProfile(
  shop: string,
  profileId: string,
): Promise<void> {
  await prisma.shopSettings.upsert({
    where: { shop },
    create: { shop, pickupShippingProfileId: profileId || null },
    update: { pickupShippingProfileId: profileId || null },
  });
  shopSettingsCache.delete(shop);
}

export async function loadPreorderCollectionId(shop: string): Promise<string> {
  const settings = await loadShopSettings(shop);
  return settings?.preorderCollectionId ?? "";
}

export async function savePreorderCollectionId(
  shop: string,
  collectionId: string,
): Promise<void> {
  await prisma.shopSettings.upsert({
    where: { shop },
    create: { shop, preorderCollectionId: collectionId || null },
    update: { preorderCollectionId: collectionId || null },
  });
  shopSettingsCache.delete(shop);
}

export type PreorderCollection = { id: string; title: string };

export async function loadCollections(
  admin: AdminApiContext,
): Promise<PreorderCollection[]> {
  const collections: PreorderCollection[] = [];
  let after: string | undefined;
  let hasNextPage = true;

  while (hasNextPage) {
    const response = await admin.graphql(
      `#graphql
        query ProductRulesCollections($after: String) {
          collections(first: 100, after: $after, sortKey: TITLE) {
            nodes { id title }
            pageInfo { hasNextPage endCursor }
          }
        }`,
      { variables: { after } },
    );
    const result = (await response.json()) as {
      data?: { collections?: {
        nodes: PreorderCollection[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      } };
      errors?: GraphQLError[];
    };
    const errors = graphQLErrors(result);
    if (errors.length > 0) {
      console.error("Unable to load Shopify collections", { errors });
      return collections;
    }

    const page = result.data?.collections;
    collections.push(...(page?.nodes ?? []));
    hasNextPage = page?.pageInfo.hasNextPage ?? false;
    after = page?.pageInfo.endCursor ?? undefined;
  }

  return collections;
}

export type ProductRuleSummaryPage = {
  products: ProductRuleSummary[];
  pageInfo: ProductRulePageInfo;
};

const EMPTY_SUMMARY_PAGE: ProductRuleSummaryPage = {
  products: [],
  pageInfo: { hasNextPage: false, endCursor: null },
};

// `strict` decides what a GraphQL error means to the caller.
//
// The dashboard renders one page at a time and degrades quietly: a failure
// logs and shows an empty table, which is how it behaved before. Callers that
// compare the whole catalog against something else cannot afford that — a
// short catalog would make the pickup audit report healthy products as
// mis-assigned, or make a profile change move only some of the variants — so
// they go through loadAllProductRuleSummaries, which propagates the failure.
async function loadProductRuleSummaryPage(
  admin: AdminApiContext,
  search: string,
  after: string | undefined,
  strict: boolean,
): Promise<ProductRuleSummaryPage> {
  const response = await admin.graphql(
    `#graphql
      query ProductRulesProducts($query: String, $after: String) {
        products(first: 50, after: $after, query: $query, sortKey: TITLE) {
          nodes {
            id
            title
            tags
            featuredImage { url altText }
            variants(first: 100) { nodes { id } }
            rulesMetafield: metafield(namespace: "${NAMESPACE}", key: "${KEY}") {
              jsonValue
              value
            }
            legacyMetafield: metafield(namespace: "custom", key: "in_store_pickup_only") {
              value
            }
          }
          pageInfo { hasNextPage endCursor }
        }
      }`,
    { variables: { query: search.trim() || undefined, after: after || undefined }, tries: 3 },
  );
  const context = "Unable to load products from Shopify";
  const result = (await response.json()) as {
    data?: {
      products?: {
        nodes: Array<{
          id: string;
          title: string;
          tags: string[];
          featuredImage: { url: string; altText: string | null } | null;
          variants: { nodes: Array<{ id: string }> };
          rulesMetafield: { jsonValue: unknown; value: string } | null;
          legacyMetafield: { value: string } | null;
        }>;
        pageInfo: ProductRulePageInfo;
      };
    };
    errors?: GraphQLError[];
  };
  if (strict) {
    assertNoGraphQLErrors(result, context);
  } else {
    const errors = graphQLErrors(result);
    if (errors.length > 0) {
      console.error(context, { errors });
      return EMPTY_SUMMARY_PAGE;
    }
  }

  const products = (result.data?.products?.nodes ?? []).map((product) => ({
      id: product.id,
      title: product.title,
      tags: product.tags,
      featuredImage: product.featuredImage,
      variantIds: product.variants.nodes.map((variant) => variant.id),
      rulesValue: product.rulesMetafield?.jsonValue ?? product.rulesMetafield?.value,
      legacyPickupOnly: product.legacyMetafield?.value.toLowerCase() === "true",
    }));
  return {
    products,
    pageInfo: result.data?.products?.pageInfo ?? { hasNextPage: false, endCursor: null },
  };
}

// One page, for the dashboard. Degrades quietly to an empty page.
export async function loadProductRuleSummaries(
  admin: AdminApiContext,
  search = "",
  after?: string,
): Promise<ProductRuleSummaryPage> {
  return loadProductRuleSummaryPage(admin, search, after, false);
}

// The whole catalog, for callers that reconcile it against delivery profiles
// or tags. Throws rather than returning a short list.
export async function loadAllProductRuleSummaries(
  admin: AdminApiContext,
  search = "",
): Promise<ProductRuleSummary[]> {
  const products: ProductRuleSummary[] = [];
  let after: string | undefined;
  let pageInfo: ProductRulePageInfo = { hasNextPage: true, endCursor: null };

  while (pageInfo.hasNextPage) {
    const page = await loadProductRuleSummaryPage(admin, search, after, true);
    products.push(...page.products);
    pageInfo = page.pageInfo;
    after = pageInfo.endCursor ?? undefined;
    if (pageInfo.hasNextPage && !after) {
      throw new Error("Shopify reported another page of products without a cursor.");
    }
  }

  return products;
}

export async function loadProduct(
  admin: AdminApiContext,
  productId: string,
): Promise<ProductRuleProduct | null> {
  const response = await admin.graphql(
    `#graphql
      query ProductRulesProduct($id: ID!) {
        product(id: $id) {
          id
          title
          tags
          featuredImage { url altText }
          variants(first: 100) { nodes { id } }
          rulesMetafield: metafield(namespace: "${NAMESPACE}", key: "${KEY}") {
            jsonValue
            value
          }
          legacyMetafield: metafield(namespace: "custom", key: "in_store_pickup_only") {
            value
          }
        }
      }`,
    { variables: { id: productId } },
  );
  const result = (await response.json()) as {
    data?: {
      product: {
        id: string;
        title: string;
        tags: string[];
        featuredImage: { url: string; altText: string | null } | null;
        variants: { nodes: Array<{ id: string }> };
        rulesMetafield: { jsonValue: unknown; value: string } | null;
        legacyMetafield: { value: string } | null;
      } | null;
    };
  };
  const product = result.data?.product;
  if (!product) return null;

  return {
    id: product.id,
    title: product.title,
    tags: product.tags,
    featuredImage: product.featuredImage,
    variantIds: product.variants.nodes.map((variant) => variant.id),
    rulesValue:
      product.rulesMetafield?.jsonValue ?? product.rulesMetafield?.value,
    legacyPickupOnly: product.legacyMetafield?.value.toLowerCase() === "true",
  };
}

export async function loadDeliveryProfiles(
  admin: AdminApiContext,
): Promise<DeliveryProfile[]> {
  // Legacy shipping model only. Merchant delivery profiles don't exist on
  // shops using market-driven shipping, so callers check
  // isMarketDrivenShipping first. Treat an empty result as unavailable rather
  // than as proof that no profile exists.
  try {
    const profiles: DeliveryProfile[] = [];
    let after: string | undefined;
    let hasNextPage = true;

    while (hasNextPage) {
      const response = await admin.graphql(
        `#graphql
          query ProductRulesDeliveryProfiles($after: String) {
            deliveryProfiles(first: 50, after: $after) {
              nodes { id name default }
              pageInfo { hasNextPage endCursor }
            }
          }`,
        { variables: { after } },
      );
      const result = (await response.json()) as {
        data?: { deliveryProfiles?: {
          nodes: DeliveryProfile[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        } };
        errors?: GraphQLError[];
      };
      const errors = graphQLErrors(result);
      if (errors.length > 0) throw new Error(errors.map((error) => error.message).join("; "));

      const page = result.data?.deliveryProfiles;
      profiles.push(...(page?.nodes ?? []));
      hasNextPage = page?.pageInfo.hasNextPage ?? false;
      after = page?.pageInfo.endCursor ?? undefined;
    }

    return profiles;
  } catch (error) {
    console.error("Unable to load Shopify delivery profiles", {
      error: error instanceof Error ? error.message : error,
    });
    return [];
  }
}

export function resolveProductRules(product: ProductRuleProduct): {
  rules: ProductRulesV1;
  usedLegacyFallback: boolean;
} {
  const rules = parseProductRules(product.rulesValue);
  if (rules) return { rules, usedLegacyFallback: false };
  return {
    rules: normalizeProductRules(null, product.legacyPickupOnly),
    usedLegacyFallback: product.legacyPickupOnly,
  };
}

// The preorder collection is configured per shop (ShopSettings.preorderCollectionId).
// An empty ID means the merchant has not opted into collection sync, which is a
// valid state, not an error — the preorder rule itself still saves.
export async function syncPreorderCollection(
  admin: AdminApiContext,
  productId: string,
  enabled: boolean,
  collectionId: string,
): Promise<GraphQLUserError[]> {
  if (!collectionId) return [];

  const collectionResponse = await admin.graphql(
    `#graphql
      query PreorderCollectionProducts($id: ID!) {
        collection(id: $id) {
          products(first: 250) {
            nodes { id }
          }
        }
      }`,
    { variables: { id: collectionId } },
  );
  const collectionResult = (await collectionResponse.json()) as {
    data?: { collection?: { products: { nodes: Array<{ id: string }> } } | null };
    errors?: Array<{ message: string }>;
  };
  const collectionErrors = graphQLErrors(collectionResult);
  if (collectionErrors.length > 0) return collectionErrors;
  if (!collectionResult.data?.collection) {
    return [{
      message:
        "The configured preorder collection no longer exists. Pick a different collection on the Preorder page, or clear the setting to turn off collection sync.",
    }];
  }

  const isMember = collectionResult.data.collection.products.nodes.some(
    (product) => product.id === productId,
  );
  if (isMember === enabled) return [];

  const mutation = enabled ? "collectionAddProducts" : "collectionRemoveProducts";
  const response = await admin.graphql(
    `#graphql
      mutation SyncPreorderCollection($id: ID!, $productIds: [ID!]!) {
        ${mutation}(id: $id, productIds: $productIds) {
          userErrors { field message }
        }
      }`,
    { variables: { id: collectionId, productIds: [productId] } },
  );
  const result = (await response.json()) as {
    data?: Record<string, { userErrors: GraphQLUserError[] }>;
    errors?: Array<{ message: string }>;
  };
  return [
    ...graphQLErrors(result),
    ...(result.data?.[mutation]?.userErrors ?? []),
  ];
}

export async function saveProductRules(
  admin: AdminApiContext,
  productId: string,
  rules: ProductRulesV1,
): Promise<GraphQLUserError[]> {
  const serializedRules = JSON.stringify(rules);

  const response = await admin.graphql(
    `#graphql
      mutation ProductRulesSave($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) {
          metafields {
            id
            namespace
            key
            type
            value
          }
          userErrors {
            field
            message
            code
          }
        }
      }`,
    {
      variables: {
        metafields: [
          {
            ownerId: productId,
            namespace: NAMESPACE,
            key: KEY,
            type: "json",
            value: serializedRules,
          },
        ],
      },
    },
  );

  const result = (await response.json()) as {
    data?: {
      metafieldsSet?: {
        metafields: Array<{
          id: string;
          namespace: string;
          key: string;
          type: string;
          value: string;
        }> | null;
        userErrors: Array<{
          field?: string[];
          message: string;
          code?: string;
        }>;
      };
    };
    errors?: Array<{ message: string }>;
  };

  const errors: GraphQLUserError[] = [
    ...(result.errors ?? []).map((error) => ({
      message: error.message,
    })),
    ...(result.data?.metafieldsSet?.userErrors ?? []),
  ];

  // Only failures are logged. Logging the full rule payload on every save was
  // pure noise in Cloud Logging, and log volume is billed.
  if (errors.length > 0) {
    console.error("Product rules metafield save failed", {
      productId,
      namespace: NAMESPACE,
      key: KEY,
      errors,
    });
  }

  if (
    errors.length === 0 &&
    !result.data?.metafieldsSet?.metafields?.length
  ) {
    return [
      {
        message:
          "Shopify returned no errors, but did not return a saved metafield.",
      },
    ];
  }

  if (errors.length === 0) {
    // Best-effort: the metafield write already succeeded and is the source
    // of truth, so a tag sync failure here is logged rather than surfaced as
    // a save failure. backfillProductRuleTags can repair drift later.
    await syncProductRuleTags(admin, productId, rules).catch((error) => {
      console.error("Product rule tag sync failed", { productId, error });
    });
  }

  return errors;
}

// Adds/removes the tag mirroring each rule's enabled state. Idempotent, so
// it's safe to call on every save regardless of the product's current tags.
export async function syncProductRuleTags(
  admin: AdminApiContext,
  productId: string,
  rules: ProductRulesV1,
): Promise<GraphQLUserError[]> {
  const tagsToAdd: string[] = [];
  const tagsToRemove: string[] = [];
  (rules.pickup_only.enabled ? tagsToAdd : tagsToRemove).push(PICKUP_ONLY_TAG);
  (rules.preorder?.enabled ? tagsToAdd : tagsToRemove).push(PREORDER_TAG);
  (isLimitActive(rules.limit) ? tagsToAdd : tagsToRemove).push(LIMIT_TAG);

  const errors: GraphQLUserError[] = [];

  if (tagsToAdd.length > 0) {
    const response = await admin.graphql(
      `#graphql
        mutation ProductRuleTagsAdd($id: ID!, $tags: [String!]!) {
          tagsAdd(id: $id, tags: $tags) {
            userErrors { field message }
          }
        }`,
      { variables: { id: productId, tags: tagsToAdd }, tries: 3 },
    );
    const result = (await response.json()) as {
      data?: { tagsAdd?: { userErrors: GraphQLUserError[] } };
      errors?: GraphQLError[];
    };
    errors.push(...graphQLErrors(result), ...(result.data?.tagsAdd?.userErrors ?? []));
  }

  if (tagsToRemove.length > 0) {
    const response = await admin.graphql(
      `#graphql
        mutation ProductRuleTagsRemove($id: ID!, $tags: [String!]!) {
          tagsRemove(id: $id, tags: $tags) {
            userErrors { field message }
          }
        }`,
      { variables: { id: productId, tags: tagsToRemove }, tries: 3 },
    );
    const result = (await response.json()) as {
      data?: { tagsRemove?: { userErrors: GraphQLUserError[] } };
      errors?: GraphQLError[];
    };
    errors.push(...graphQLErrors(result), ...(result.data?.tagsRemove?.userErrors ?? []));
  }

  return errors;
}

// One-time/on-demand repair for products whose tags don't reflect their
// current rule state yet (tagged products created before this sync existed,
// or products whose only rule signal is the legacy metafield). Scans the
// full catalog once, so this is meant to be triggered explicitly rather than
// run on every page load.
export async function backfillProductRuleTags(
  admin: AdminApiContext,
): Promise<{ synced: number; errors: GraphQLUserError[] }> {
  const products = await loadAllProductRuleSummaries(admin);
  const errors: GraphQLUserError[] = [];
  let synced = 0;

  for (const product of products) {
    const rules = normalizeProductRules(product.rulesValue, product.legacyPickupOnly);
    const tagSet = new Set(product.tags);
    const wantsPickupTag = rules.pickup_only.enabled;
    const wantsPreorderTag = rules.preorder?.enabled === true;
    const hasCorrectTags =
      tagSet.has(PICKUP_ONLY_TAG) === wantsPickupTag &&
      tagSet.has(PREORDER_TAG) === wantsPreorderTag &&
      tagSet.has(LIMIT_TAG) === isLimitActive(rules.limit);
    if (hasCorrectTags) continue;

    const productErrors = await syncProductRuleTags(admin, product.id, rules);
    if (productErrors.length > 0) {
      errors.push(...productErrors);
    } else {
      synced += 1;
    }
  }

  return { synced, errors };
}

// Mirrors a tag change back onto the rule: if a merchant (or another app)
// adds/removes cpr-pickup-only or cpr-preorder directly on the product, this
// applies the same effect as toggling the rule in the app — including the
// delivery profile reassignment / preorder collection membership — so the
// tag behaves as a real on/off control, not just a display label.
//
// Called from the products/update webhook. Safe to call on every update: it
// only writes when the tag state and rule state actually disagree, so the
// follow-up webhook fired by that write's own tag/metafield confirmation
// sees everything already in sync and no-ops.
export async function reconcileRulesFromTags(
  admin: AdminApiContext,
  shop: string,
  productId: string,
): Promise<GraphQLUserError[]> {
  const product = await loadProduct(admin, productId);
  if (!product) return [];

  const { rules: currentRules } = resolveProductRules(product);
  const tagSet = new Set(product.tags);
  const wantsPickup = tagSet.has(PICKUP_ONLY_TAG);
  const wantsPreorder = tagSet.has(PREORDER_TAG);

  const pickupChanged = wantsPickup !== currentRules.pickup_only.enabled;
  const preorderChanged = wantsPreorder !== (currentRules.preorder?.enabled === true);
  if (!pickupChanged && !preorderChanged) return [];

  const nextRules: ProductRulesV1 = {
    ...currentRules,
    pickup_only: pickupChanged
      ? { ...currentRules.pickup_only, enabled: wantsPickup }
      : currentRules.pickup_only,
    preorder: preorderChanged
      ? { ...(currentRules.preorder ?? createDefaultPreorderRule()), enabled: wantsPreorder }
      : currentRules.preorder,
  };

  const errors = await saveProductRules(admin, productId, nextRules);
  if (errors.length > 0) return errors;

  const sideEffectErrors: GraphQLUserError[] = [];

  if (pickupChanged) {
    sideEffectErrors.push(...(await syncPickupShipping(admin, shop, product.variantIds, wantsPickup)));
  }

  if (preorderChanged) {
    const preorderCollectionId = await loadPreorderCollectionId(shop);
    sideEffectErrors.push(
      ...(await syncPreorderCollection(admin, productId, wantsPreorder, preorderCollectionId)),
    );
  }

  return sideEffectErrors;
}

export async function assignProductToDeliveryProfile(
  admin: AdminApiContext,
  profileId: string,
  variantIds: string[],
): Promise<GraphQLUserError[]> {
  if (!profileId) return [];
  if (variantIds.length === 0) {
    return [{ message: "The selected product has no variants." }];
  }

  // Compliance note: deliveryProfileUpdate is the supported delivery-profile
  // mutation for variant association. It preserves the merchant's existing
  // profile zones and rates; it does not recreate legacy shipping rates.
  // Legacy shipping model only: callers skip this on market-driven shops.
  try {
    return await withShippingRetry(async () => {
      const response = await admin.graphql(
        `#graphql
          mutation AssignProductToDeliveryProfile($profileId: ID!, $variantIds: [ID!]!) {
            deliveryProfileUpdate(
              id: $profileId
              profile: { variantsToAssociate: $variantIds }
            ) {
              profile { id name }
              userErrors { field message }
            }
          }`,
        { variables: { profileId, variantIds } },
      );
      const result = (await response.json()) as {
        data?: { deliveryProfileUpdate?: { userErrors: GraphQLUserError[] } };
        errors?: Array<{ message: string }>;
      };
      return [
        ...graphQLErrors(result),
        ...(result.data?.deliveryProfileUpdate?.userErrors ?? []),
      ];
    });
  } catch (error) {
    return [shippingProfileError(error)];
  }
}

export async function removeProductFromDeliveryProfile(
  admin: AdminApiContext,
  profileId: string,
  variantIds: string[],
): Promise<GraphQLUserError[]> {
  if (!profileId || variantIds.length === 0) return [];

  // Compliance note: dissociation remains a delivery-profile operation and
  // avoids deprecated shipping-zone or carrier-service endpoints. The selected
  // profile's existing delivery zones, locations, and rates remain untouched.
  try {
    return await withShippingRetry(async () => {
      const response = await admin.graphql(
        `#graphql
          mutation RemoveProductFromDeliveryProfile($profileId: ID!, $variantIds: [ID!]!) {
            deliveryProfileUpdate(
              id: $profileId
              profile: { variantsToDissociate: $variantIds }
            ) {
              profile { id name }
              userErrors { field message }
            }
          }`,
        { variables: { profileId, variantIds } },
      );
      const result = (await response.json()) as {
        data?: { deliveryProfileUpdate?: { userErrors: GraphQLUserError[] } };
        errors?: Array<{ message: string }>;
      };
      return [
        ...graphQLErrors(result),
        ...(result.data?.deliveryProfileUpdate?.userErrors ?? []),
      ];
    });
  } catch (error) {
    return [shippingProfileError(error)];
  }
}

export function resolveDefaultDeliveryProfileId(profiles: DeliveryProfile[]): string {
  return profiles.find((profile) => profile.default)?.id ?? "";
}

// Moves a product's variants between the pickup profile and the default
// profile based on whether the Pickup Only rule is enabled.
export async function syncProductPickupProfile(
  admin: AdminApiContext,
  variantIds: string[],
  enabled: boolean,
  pickupProfileId: string,
  defaultProfileId: string,
): Promise<GraphQLUserError[]> {
  const errors: GraphQLUserError[] = [];

  if (enabled) {
    if (pickupProfileId) {
      errors.push(...(await assignProductToDeliveryProfile(admin, pickupProfileId, variantIds)));
    }
  } else {
    if (pickupProfileId) {
      errors.push(...(await removeProductFromDeliveryProfile(admin, pickupProfileId, variantIds)));
    }
    if (defaultProfileId) {
      errors.push(...(await assignProductToDeliveryProfile(admin, defaultProfileId, variantIds)));
    }
  }

  return errors.filter((error) => error.message);
}

// Applies a Pickup Only change to the shop's shipping setup. On legacy shops
// that means moving the variants between the merchant's pickup profile and
// the default profile. Shops on market-driven shipping have no merchant
// profiles to move between, so nothing is written there: the
// pickup-only-delivery checkout function enforces the rule from the product
// tag instead.
export async function syncPickupShipping(
  admin: AdminApiContext,
  shop: string,
  variantIds: string[],
  enabled: boolean,
): Promise<GraphQLUserError[]> {
  if (await isMarketDrivenShipping(admin, shop)) return [];
  const [pickupProfileId, deliveryProfiles] = await Promise.all([
    loadPickupShippingProfile(shop),
    loadDeliveryProfiles(admin),
  ]);
  const defaultProfileId = resolveDefaultDeliveryProfileId(deliveryProfiles);
  return syncProductPickupProfile(admin, variantIds, enabled, pickupProfileId, defaultProfileId);
}

export type DeliveryProfileAssignment = {
  productId: string;
  title: string;
  variantIds: string[];
};

// Verified against the 2026-07 Admin schema: DeliveryProfile.profileItems is a
// DeliveryProfileItemConnection! taking (first, after, …), and each
// DeliveryProfileItem exposes product: Product! and
// variants: ProductVariantConnection!.
//
// The page sizes matter. A single Admin GraphQL query may not exceed a
// calculated cost of 1,000 points, and a connection is sized by its `first`
// argument times the cost of each node. The previous shape asked for
// profileItems(first: 100) each containing variants(first: 250) — on the order
// of 25,000 nodes — so Shopify rejected the whole request on cost. Because the
// old code read `result.data?…` without ever inspecting `errors`, that
// rejection surfaced as an empty assignment list, and the audit then reported
// every pickup-only product as missing from the profile. Hence both the
// smaller pages below and the hard failures throughout this function.
const PROFILE_ITEM_PAGE_SIZE = 40;
const PROFILE_ITEM_VARIANT_PAGE_SIZE = 20;
const PROFILE_ITEM_VARIANT_OVERFLOW_PAGE_SIZE = 250;

type ProfileItemVariants = {
  nodes: Array<{ id: string }>;
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
};

function assertNoGraphQLErrors(
  result: { errors?: GraphQLError[] },
  context: string,
): void {
  const errors = graphQLErrors(result);
  if (errors.length === 0) return;
  const message = errors.map((error) => error.message).join("; ");
  console.error(context, { errors });
  throw new Error(`${context}: ${message}`);
}

// Resumes one profile item's variant list when it has more variants than a
// single page of the main query carries. `itemAfter` is the cursor of the item
// *before* the one being resumed, so `profileItems(first: 1, after: itemAfter)`
// re-selects exactly that item at a cost of roughly 255 points.
async function loadRemainingProfileItemVariants(
  admin: AdminApiContext,
  profileId: string,
  itemAfter: string | undefined,
  expectedProductId: string,
  firstVariantCursor: string | null,
): Promise<string[]> {
  const variantIds: string[] = [];
  let variantAfter = firstVariantCursor;

  while (variantAfter) {
    const response = await admin.graphql(
      `#graphql
        query DeliveryProfileItemVariants(
          $id: ID!
          $itemAfter: String
          $variantAfter: String
          $variants: Int!
        ) {
          deliveryProfile(id: $id) {
            profileItems(first: 1, after: $itemAfter) {
              nodes {
                product { id }
                variants(first: $variants, after: $variantAfter) {
                  nodes { id }
                  pageInfo { hasNextPage endCursor }
                }
              }
            }
          }
        }`,
      {
        variables: {
          id: profileId,
          itemAfter: itemAfter || undefined,
          variantAfter,
          variants: PROFILE_ITEM_VARIANT_OVERFLOW_PAGE_SIZE,
        },
        tries: 3,
      },
    );
    const result = (await response.json()) as {
      data?: {
        deliveryProfile?: {
          profileItems?: {
            nodes: Array<{
              product: { id: string } | null;
              variants: ProfileItemVariants;
            }>;
          } | null;
        } | null;
      };
      errors?: GraphQLError[];
    };
    assertNoGraphQLErrors(
      result,
      `Unable to page the variants of product ${expectedProductId} in delivery profile ${profileId}`,
    );

    const node = result.data?.deliveryProfile?.profileItems?.nodes?.[0];
    if (!node) {
      throw new Error(
        `Delivery profile ${profileId} returned no item while paging the variants of product ${expectedProductId}.`,
      );
    }
    // profileItems is re-paged across requests, so guard against the list
    // shifting underneath us rather than silently attributing another
    // product's variants to this one.
    if (node.product?.id !== expectedProductId) {
      throw new Error(
        `Delivery profile ${profileId} items changed while paging variants (expected ${expectedProductId}, got ${node.product?.id ?? "nothing"}). Re-run the check.`,
      );
    }

    variantIds.push(...node.variants.nodes.map((variant) => variant.id));
    variantAfter = node.variants.pageInfo.hasNextPage
      ? node.variants.pageInfo.endCursor
      : null;
  }

  return variantIds;
}

// Throws rather than returning a partial list: an empty result here is
// indistinguishable from "the profile is empty", and the audit built on top of
// it would report every pickup-only product as mis-assigned.
export async function loadDeliveryProfileProductAssignments(
  admin: AdminApiContext,
  profileId: string,
): Promise<DeliveryProfileAssignment[]> {
  if (!profileId) return [];
  const assignments: DeliveryProfileAssignment[] = [];
  let after: string | undefined;
  let previousItemCursor: string | undefined;
  let hasNextPage = true;

  // DeliveryProfile.profileItems is used instead of legacy shipping zones.
  // Variant-level membership matters because a product can be partially
  // associated with a profile; product-level membership alone is inaccurate.
  // TODO: Confirm whether each configured profile covers all fulfillment
  // locations required by the merchant before applying this product rule.
  while (hasNextPage) {
    const response = await admin.graphql(
      `#graphql
        query DeliveryProfileAssignments(
          $id: ID!
          $after: String
          $items: Int!
          $variants: Int!
        ) {
          deliveryProfile(id: $id) {
            id
            profileItems(first: $items, after: $after) {
              edges {
                cursor
                node {
                  product { id title }
                  variants(first: $variants) {
                    nodes { id }
                    pageInfo { hasNextPage endCursor }
                  }
                }
              }
              pageInfo { hasNextPage endCursor }
            }
          }
        }`,
      {
        variables: {
          id: profileId,
          after: after || undefined,
          items: PROFILE_ITEM_PAGE_SIZE,
          variants: PROFILE_ITEM_VARIANT_PAGE_SIZE,
        },
        tries: 3,
      },
    );
    const result = (await response.json()) as {
      data?: {
        deliveryProfile?: {
          id: string;
          profileItems?: {
            edges: Array<{
              cursor: string;
              node: {
                product: { id: string; title: string } | null;
                variants: ProfileItemVariants;
              };
            }>;
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
          } | null;
        } | null;
      };
      errors?: GraphQLError[];
    };
    assertNoGraphQLErrors(
      result,
      `Unable to read the product assignments of delivery profile ${profileId}`,
    );

    const profile = result.data?.deliveryProfile;
    if (!profile) {
      throw new Error(
        `Delivery profile ${profileId} was not found. Pick the pickup shipping profile again on the Product rules page.`,
      );
    }
    const items = profile.profileItems;
    if (!items) {
      throw new Error(
        `Shopify returned no profileItems connection for delivery profile ${profileId}.`,
      );
    }

    for (const edge of items.edges) {
      const product = edge.node.product;
      if (product) {
        const variantIds = edge.node.variants.nodes.map((variant) => variant.id);
        if (edge.node.variants.pageInfo.hasNextPage) {
          variantIds.push(
            ...(await loadRemainingProfileItemVariants(
              admin,
              profileId,
              previousItemCursor,
              product.id,
              edge.node.variants.pageInfo.endCursor,
            )),
          );
        }
        assignments.push({ productId: product.id, title: product.title, variantIds });
      }
      previousItemCursor = edge.cursor;
    }

    hasNextPage = items.pageInfo.hasNextPage;
    after = items.pageInfo.endCursor ?? undefined;
    if (hasNextPage && !after) {
      throw new Error(
        `Delivery profile ${profileId} reported another page of items without a cursor.`,
      );
    }
  }

  return assignments;
}

export type PickupProfileMismatch =
  | { type: "missing_from_pickup"; productId: string; title: string; variantIds: string[] }
  | { type: "unexpected_in_pickup"; productId: string; title: string; variantIds: string[] };

// Compares which products SHOULD be in the pickup profile (based on the rule
// metafield) against which products actually ARE in it.
export async function auditPickupDeliveryProfile(
  admin: AdminApiContext,
  pickupProfileId: string,
): Promise<PickupProfileMismatch[]> {
  if (!pickupProfileId) return [];

  const [products, assignments] = await Promise.all([
    loadAllProductRuleSummaries(admin),
    loadDeliveryProfileProductAssignments(admin, pickupProfileId),
  ]);

  const assignedVariantIds = new Set(
    assignments.flatMap((assignment) => assignment.variantIds),
  );
  const mismatches: PickupProfileMismatch[] = [];

  for (const product of products) {
    const rules = normalizeProductRules(product.rulesValue, product.legacyPickupOnly);
    const shouldBeAssigned = rules.pickup_only.enabled;
    const assignedVariantCount = product.variantIds.filter((variantId) =>
      assignedVariantIds.has(variantId),
    ).length;
    const isAssigned = assignedVariantCount === product.variantIds.length;
    const hasAnyAssignedVariant = assignedVariantCount > 0;

    if (shouldBeAssigned && !isAssigned) {
      mismatches.push({
        type: "missing_from_pickup",
        productId: product.id,
        title: product.title,
        variantIds: product.variantIds,
      });
    } else if (!shouldBeAssigned && hasAnyAssignedVariant) {
      mismatches.push({
        type: "unexpected_in_pickup",
        productId: product.id,
        title: product.title,
        variantIds: product.variantIds,
      });
    }
  }

  return mismatches;
}

// Uses the variantIds already captured on each mismatch (from the catalog
// scan in auditPickupDeliveryProfile) instead of re-fetching each product
// individually, which would otherwise be one extra GraphQL round-trip per
// mismatched product.
export async function fixPickupDeliveryProfileMismatches(
  admin: AdminApiContext,
  mismatches: PickupProfileMismatch[],
  pickupProfileId: string,
  defaultProfileId: string,
): Promise<GraphQLUserError[]> {
  const errors: GraphQLUserError[] = [];

  for (const mismatch of mismatches) {
    if (mismatch.variantIds.length === 0) continue;

    if (mismatch.type === "missing_from_pickup") {
      errors.push(...(await assignProductToDeliveryProfile(admin, pickupProfileId, mismatch.variantIds)));
    } else {
      errors.push(...(await removeProductFromDeliveryProfile(admin, pickupProfileId, mismatch.variantIds)));
      if (defaultProfileId) {
        errors.push(...(await assignProductToDeliveryProfile(admin, defaultProfileId, mismatch.variantIds)));
      }
    }
  }

  return errors.filter((error) => error.message);
}

const DELIVERY_PROFILE_VARIANT_BATCH_SIZE = 250;

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

// Collects variant IDs for every product that currently has Pickup Only
// enabled, across the whole catalog (paginated).
export async function loadEnabledPickupVariantIds(
  admin: AdminApiContext,
): Promise<string[]> {
  const products = await loadAllProductRuleSummaries(admin);
  return products
    .filter((product) => normalizeProductRules(product.rulesValue, product.legacyPickupOnly).pickup_only.enabled)
    .flatMap((product) => product.variantIds);
}

// Moves a batch of variants from one delivery profile to another in chunks,
// instead of one deliveryProfileUpdate call per product. Chunks are applied
// sequentially (not in parallel) because concurrent deliveryProfileUpdate
// calls against the same profile can race.
export async function reassignPickupProfileVariants(
  admin: AdminApiContext,
  previousProfileId: string,
  nextProfileId: string,
  variantIds: string[],
): Promise<GraphQLUserError[]> {
  if (previousProfileId === nextProfileId || variantIds.length === 0) return [];

  const errors: GraphQLUserError[] = [];
  for (const batch of chunkArray(variantIds, DELIVERY_PROFILE_VARIANT_BATCH_SIZE)) {
    if (previousProfileId) {
      errors.push(...(await removeProductFromDeliveryProfile(admin, previousProfileId, batch)));
    }
    if (nextProfileId) {
      errors.push(...(await assignProductToDeliveryProfile(admin, nextProfileId, batch)));
    }
    if (errors.length > 0) break;
  }

  return errors;
}
