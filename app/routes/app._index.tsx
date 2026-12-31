import { useState, type FormEvent } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useNavigate, useSearchParams } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import {
  createDefaultLimitRule,
  createDefaultPreorderRule,
  isLimitActive,
  isRuleActive,
  normalizeProductRules,
  PICKUP_ONLY_TAG,
  type ProductRulesV1,
} from "../lib/product-rules";
import {
  auditPickupDeliveryProfile,
  fixPickupDeliveryProfileMismatches,
  loadProduct,
  loadDeliveryProfiles,
  loadEnabledPickupVariantIds,
  loadPickupShippingProfile,
  loadProductRuleSummaries,
  productRuleTag,
  reassignPickupProfileVariants,
  resolveDefaultDeliveryProfileId,
  resolveProductRules,
  savePickupShippingProfile,
  saveProductRules,
  syncPickupShipping,
  backfillProductRuleTags,
  LIMIT_TAG,
  type GraphQLUserError,
  type PickupProfileMismatch,
} from "../lib/product-rules.server";
import {
  canRunAppFunctions,
  enablePickupCheckout,
  isMarketDrivenShipping,
  loadPickupCheckoutStatus,
} from "../lib/pickup-checkout.server";
import "../styles/rule-dashboard.css";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const url = new URL(request.url);
  const ruleParam = url.searchParams.get("rule");
  const rule = ruleParam === "preorder" ? "preorder" : ruleParam === "limits" ? "limits" : "pickup";
  const search = url.searchParams.get("search") ?? "";
  const cursor = url.searchParams.get("cursor") || undefined;
  const activeOnly = url.searchParams.get("active") === "true";

  // "Show only active" filters with a native Shopify tag: query instead of
  // paging the whole catalog into memory (see syncProductRuleTags).
  const shopifySearch = activeOnly
    ? [search, `tag:'${rule === "limits" ? LIMIT_TAG : productRuleTag(rule === "preorder" ? "preorder" : "pickup_only")}'`].filter(Boolean).join(" ")
    : search;

  // Merchant delivery profiles don't exist on market-driven shops, so the
  // profile picker and assignment audit only load on legacy shops.
  // Both read the same cached shop query, so the second costs no API call.
  const marketDrivenShipping = await isMarketDrivenShipping(admin, session.shop);
  const appFunctionsRun = await canRunAppFunctions(admin, session.shop);
  const [productsPage, deliveryProfiles, pickupShippingProfileId, checkoutStatus] = await Promise.all([
    loadProductRuleSummaries(admin, shopifySearch, cursor),
    marketDrivenShipping ? Promise.resolve([]) : loadDeliveryProfiles(admin),
    loadPickupShippingProfile(session.shop),
    loadPickupCheckoutStatus(admin),
  ]);
  return {
    ...productsPage,
    deliveryProfiles,
    pickupShippingProfileId,
    marketDrivenShipping,
    appFunctionsRun,
    checkoutStatus,
    rule,
    search,
    cursor,
    activeOnly,
  };
};

function auditErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown Shopify API error";
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const formData = await request.formData();
  const actionType = String(formData.get("action") || "toggle");

  if (actionType === "enableCheckout") {
    const errors = await enablePickupCheckout(admin);
    return errors.length > 0
      ? { ok: false, message: errors.map((error) => error.message).join(" ") }
      : { ok: true, checkoutMessage: "Pickup Only checkout rule is on." };
  }

  if (
    (actionType === "profile" || actionType === "audit" || actionType === "fix") &&
    (await isMarketDrivenShipping(admin, session.shop))
  ) {
    return {
      ok: false,
      message: "Your store uses market-driven shipping, so there are no shipping profiles to manage. Pickup Only is enforced by the checkout rule instead.",
    };
  }

  if (actionType === "profile") {
    const profileId = String(formData.get("profileId") || "");
    const previousProfileId = await loadPickupShippingProfile(session.shop);
    if (previousProfileId !== profileId) {
      try {
        const variantIds = await loadEnabledPickupVariantIds(admin);
        const errors = await reassignPickupProfileVariants(admin, previousProfileId, profileId, variantIds);
        if (errors.length > 0) return { ok: false, message: errors.map((error) => error.message).join(" ") };
      } catch (error) {
        // The catalog scan can fail outright (throttling, cost). Leave the
        // stored profile untouched so the next attempt starts from a known
        // state rather than from a half-moved set of variants.
        return { ok: false, message: `Could not move products to the new profile: ${auditErrorMessage(error)}` };
      }
    }
    await savePickupShippingProfile(session.shop, profileId);
    return { ok: true };
  }

  // auditPickupDeliveryProfile throws if Shopify rejects either half of the
  // comparison, because a partial read would make every pickup-only product
  // look mis-assigned. Report that instead of showing a confident wrong answer.
  if (actionType === "audit") {
    const pickupProfileId = await loadPickupShippingProfile(session.shop);
    if (!pickupProfileId) {
      return { ok: true, mismatches: [] as PickupProfileMismatch[], auditMessage: "No pickup shipping profile is configured yet." };
    }
    try {
      const mismatches = await auditPickupDeliveryProfile(admin, pickupProfileId);
      return {
        ok: true,
        mismatches,
        auditMessage:
          mismatches.length === 0
            ? "All pickup-only products are correctly assigned."
            : `Found ${mismatches.length} product${mismatches.length === 1 ? "" : "s"} out of sync.`,
      };
    } catch (error) {
      return { ok: false, message: `Could not check assignments: ${auditErrorMessage(error)}` };
    }
  }

  if (actionType === "fix") {
    const pickupProfileId = await loadPickupShippingProfile(session.shop);
    if (!pickupProfileId) {
      return { ok: false, message: "No pickup shipping profile is configured yet." };
    }
    const deliveryProfiles = await loadDeliveryProfiles(admin);
    const defaultProfileId = resolveDefaultDeliveryProfileId(deliveryProfiles);
    let mismatches: PickupProfileMismatch[];
    try {
      mismatches = await auditPickupDeliveryProfile(admin, pickupProfileId);
    } catch (error) {
      return { ok: false, message: `Could not check assignments: ${auditErrorMessage(error)}` };
    }
    const errors = await fixPickupDeliveryProfileMismatches(admin, mismatches, pickupProfileId, defaultProfileId);
    return errors.length > 0
      ? { ok: false, message: errors.map((error) => error.message).join(" ") }
      : {
          ok: true,
          mismatches: [] as PickupProfileMismatch[],
          auditMessage: `Fixed ${mismatches.length} product${mismatches.length === 1 ? "" : "s"}.`,
        };
  }

  if (actionType === "syncTags") {
    // Scans the whole catalog via the strict loader, so a failed page throws
    // rather than silently backfilling a subset of the products.
    try {
      const { synced, errors } = await backfillProductRuleTags(admin);
      return errors.length > 0
        ? { ok: false, message: errors.map((error) => error.message).join(" ") }
        : { ok: true, tagSyncMessage: `Synced tags for ${synced} product${synced === 1 ? "" : "s"}.` };
    } catch (error) {
      return { ok: false, message: `Could not sync tags: ${auditErrorMessage(error)}` };
    }
  }

  const productId = String(formData.get("productId") || "");
  const ruleField = formData.get("rule");
  const rule = ruleField === "preorder" ? "preorder" : ruleField === "limits" ? "limits" : "pickup";

  if (!productId) return { ok: false, message: "A product is required." };

  const product = await loadProduct(admin, productId);
  if (!product) return { ok: false, message: "Product not found." };
  const existing = resolveProductRules(product).rules;
  const enabled = formData.get("enabled") === "true";
  if (rule === "limits" && enabled && !isLimitActive({ ...(existing.limit ?? createDefaultLimitRule()), enabled })) {
    return { ok: false, message: "Set a per-order or lifetime limit before turning this on." };
  }
  const rules: ProductRulesV1 = rule === "preorder"
    ? { ...existing, preorder: { ...(existing.preorder ?? createDefaultPreorderRule()), enabled } }
    : rule === "limits"
      ? { ...existing, limit: { ...(existing.limit ?? createDefaultLimitRule()), enabled } }
      : { ...existing, pickup_only: { ...existing.pickup_only, enabled } };
  const errors = await saveProductRules(admin, productId, rules);

  let profileErrors: GraphQLUserError[] = [];
  if (rule === "pickup") {
    profileErrors = await syncPickupShipping(admin, session.shop, product.variantIds, enabled);
  }

  const allErrors = [...errors, ...profileErrors];
  return allErrors.length > 0
    ? { ok: false, message: allErrors.map((error) => error.message).join(" ") }
    : { ok: true };
};

export default function Index() {
  const {
    products,
    pageInfo,
    deliveryProfiles,
    pickupShippingProfileId,
    marketDrivenShipping,
    appFunctionsRun,
    checkoutStatus,
    rule,
    search,
    activeOnly,
  } = useLoaderData<typeof loader>();
  const [searchParams, setSearchParams] = useSearchParams();
  const fetcher = useFetcher<typeof action>();
  const auditFetcher = useFetcher<typeof action>();
  const tagSyncFetcher = useFetcher<typeof action>();
  const checkoutFetcher = useFetcher<typeof action>();
  const navigate = useNavigate();
  const [searchValue, setSearchValue] = useState(search);
  const activeRule = rule;

  const changeRule = (nextRule: "pickup" | "preorder" | "limits") => {
    const next = new URLSearchParams(searchParams);
    next.set("rule", nextRule);
    next.delete("cursor");
    setSearchParams(next);
  };

  const toggleActiveOnly = (checked: boolean) => {
    const next = new URLSearchParams(searchParams);
    if (checked) next.set("active", "true");
    else next.delete("active");
    next.delete("cursor");
    setSearchParams(next);
  };

  const submitSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const next = new URLSearchParams(searchParams);
    if (searchValue.trim()) next.set("search", searchValue.trim());
    else next.delete("search");
    next.delete("cursor");
    setSearchParams(next);
  };

  const goToNextPage = () => {
    if (!pageInfo.endCursor) return;
    const next = new URLSearchParams(searchParams);
    next.set("cursor", pageInfo.endCursor);
    setSearchParams(next);
  };

  const goToFirstPage = () => {
    const next = new URLSearchParams(searchParams);
    next.delete("cursor");
    setSearchParams(next);
  };

  const isEnabled = (product: (typeof products)[number]) => {
    const productRules = normalizeProductRules(product.rulesValue, product.legacyPickupOnly);
    if (activeRule === "limits") return isLimitActive(productRules.limit);
    return isRuleActive(productRules, activeRule === "preorder" ? "preorder" : "pickup_only");
  };

  const mismatches = auditFetcher.data?.mismatches ?? [];
  const ruleName = activeRule === "preorder" ? "Preorder" : activeRule === "limits" ? "Quantity limit" : "Pickup Only";
  const editPath = activeRule === "preorder" ? "/app/preorder" : activeRule === "limits" ? "/app/limits" : "/app/pickup";
  const addLabel = activeRule === "limits" ? "Add a quantity limit" : `Add product to ${ruleName}`;
  const ruleSummary = activeRule === "preorder"
    ? "Shows a preorder badge and release date on the product page. Orders with these products get tagged and held until release."
    : activeRule === "limits"
      ? "Caps how many of a product one customer can buy, per order and over their lifetime. Enforced on the storefront product page and cart."
      : "Shows a pickup notice on the product page and keeps these products from shipping.";
  const showShippingProfile = activeRule === "pickup" && !marketDrivenShipping;
  const busy = fetcher.state !== "idle";
  const hasFilters = Boolean(search) || activeOnly;

  return (
    <s-page heading="Product rules">
      <s-button slot="primary-action" variant="primary" href={editPath}>
        {addLabel}
      </s-button>

      <s-section>
        <div className="rule-tabs" role="tablist" aria-label="Product rules">
          <button className={activeRule === "pickup" ? "rule-tab active" : "rule-tab"} onClick={() => changeRule("pickup")} role="tab" aria-selected={activeRule === "pickup"}>Pickup Only</button>
          <button className={activeRule === "preorder" ? "rule-tab active" : "rule-tab"} onClick={() => changeRule("preorder")} role="tab" aria-selected={activeRule === "preorder"}>Preorder</button>
          <button className={activeRule === "limits" ? "rule-tab active" : "rule-tab"} onClick={() => changeRule("limits")} role="tab" aria-selected={activeRule === "limits"}>Quantity limits</button>
        </div>
        <p className="rule-summary">{ruleSummary}</p>
      </s-section>

      {activeRule === "pickup" && (
        <PickupCheckoutBanner
          marketDrivenShipping={marketDrivenShipping}
          appFunctionsRun={appFunctionsRun}
          status={checkoutStatus}
          submitting={checkoutFetcher.state !== "idle"}
          result={checkoutFetcher.data}
          onEnable={() => checkoutFetcher.submit({ action: "enableCheckout" }, { method: "post" })}
        />
      )}
      {activeRule === "pickup" && auditFetcher.data?.ok === false && (
        <s-banner tone="critical">
          <p>{auditFetcher.data.message}</p>
        </s-banner>
      )}
      {activeRule === "pickup" && auditFetcher.data?.auditMessage && (
        <s-banner tone={mismatches.length > 0 ? "warning" : "success"}>
          <p>{auditFetcher.data.auditMessage}</p>
          {mismatches.length > 0 && (
            <>
              <ul>
                {mismatches.map((mismatch) => (
                  <li key={mismatch.productId}>
                    {mismatch.title}: {mismatch.type === "missing_from_pickup"
                      ? "should be assigned to the pickup profile"
                      : "should be moved back to the default profile"}
                  </li>
                ))}
              </ul>
              <button
                type="button"
                className="edit-button"
                disabled={auditFetcher.state !== "idle"}
                onClick={() => auditFetcher.submit({ action: "fix" }, { method: "post" })}
              >
                Fix all
              </button>
            </>
          )}
        </s-banner>
      )}
      {tagSyncFetcher.data && "tagSyncMessage" in tagSyncFetcher.data && (
        <s-banner tone="success">
          <p>{tagSyncFetcher.data.tagSyncMessage}</p>
        </s-banner>
      )}
      {tagSyncFetcher.data?.ok === false && (
        <s-banner tone="critical">
          <p>{tagSyncFetcher.data.message}</p>
        </s-banner>
      )}
      {fetcher.data?.message && <s-banner tone="critical">{fetcher.data.message}</s-banner>}

      <s-section padding="none" accessibilityLabel={`${ruleName} products`}>
        <div className="rule-toolbar">
          <form onSubmit={submitSearch} className="rule-search">
            <input value={searchValue} onChange={(event) => setSearchValue(event.target.value)} placeholder="Search products by title" aria-label="Search products by title" />
            <button type="submit">Search</button>
          </form>
          <label className="rule-active-filter">
            <input type="checkbox" checked={activeOnly} onChange={(event) => toggleActiveOnly(event.target.checked)} />
            Only products with {ruleName} on
          </label>
        </div>
        <p className="rule-count" aria-live="polite">
          {products.length} product{products.length === 1 ? "" : "s"} on this page
          {activeOnly ? `, ${ruleName} on` : ""}
        </p>

        {products.length === 0 ? (
          <div className="rule-empty">
            <p className="rule-empty__title">{hasFilters ? "No products match" : `No products use ${ruleName} yet`}</p>
            <p>
              {hasFilters
                ? "Try a different search, or clear the filter above."
                : `Choose ${addLabel} to turn it on for your first product.`}
            </p>
          </div>
        ) : (
          <div className="rule-table-wrap">
            <table className="rule-table">
              <thead>
                <tr>
                  <th scope="col">Product</th>
                  {activeRule === "preorder" && <th scope="col">Release date</th>}
                  {activeRule === "limits" && <th scope="col">Limits</th>}
                  <th scope="col">{ruleName}</th>
                  <th scope="col"><span className="visually-hidden">Edit</span></th>
                </tr>
              </thead>
              <tbody>
                {products.map((product) => {
                  const enabled = isEnabled(product);
                  const rules = normalizeProductRules(product.rulesValue, product.legacyPickupOnly);
                  return (
                    <tr key={product.id}>
                      <th scope="row">
                        <span className="product-cell">
                          {product.featuredImage ? <img src={product.featuredImage.url} alt="" /> : <span className="product-cell__blank" aria-hidden="true" />}
                          {product.title}
                        </span>
                      </th>
                      {activeRule === "preorder" && <td>{rules.preorder?.releaseDate || <span className="rule-muted">Not set</span>}</td>}
                      {activeRule === "limits" && <td>{limitSummary(rules.limit)}</td>}
                      <td>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={enabled}
                          className={enabled ? "rule-switch on" : "rule-switch"}
                          aria-label={`${ruleName} for ${product.title}`}
                          disabled={busy || (activeRule === "limits" && !enabled && !isLimitActive({ ...(rules.limit ?? createDefaultLimitRule()), enabled: true }))}
                          onClick={() => fetcher.submit({ productId: product.id, rule: activeRule, enabled: String(!enabled) }, { method: "post" })}
                        >
                          <span className="rule-switch__track" aria-hidden="true"><span className="rule-switch__thumb" /></span>
                          {enabled ? "On" : "Off"}
                        </button>
                      </td>
                      <td className="actions"><button type="button" className="edit-button" onClick={() => navigate(`${editPath}?productId=${encodeURIComponent(product.id)}`)}>Edit</button></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {(pageInfo.hasNextPage || searchParams.has("cursor")) && <div className="pagination">
          {searchParams.has("cursor") && <button onClick={goToFirstPage}>First page</button>}
          {pageInfo.hasNextPage && <button onClick={goToNextPage}>Next page</button>}
        </div>}
      </s-section>

      <s-section heading="Maintenance">
        <details className="rule-maintenance">
          <summary>Fix tags{showShippingProfile ? " and shipping assignments" : ""}</summary>
          <div className="rule-maintenance__body">
            <div>
              <p><strong>Sync tags.</strong> Repairs the tags that &quot;Only products with a rule on&quot; relies on, for products enabled before tags existed or through the old pickup metafield.</p>
              <button
                type="button"
                className="edit-button"
                disabled={tagSyncFetcher.state !== "idle"}
                onClick={() => tagSyncFetcher.submit({ action: "syncTags" }, { method: "post" })}
              >
                {tagSyncFetcher.state !== "idle" ? "Syncing tags…" : "Sync tags"}
              </button>
            </div>
            {showShippingProfile && (
              <div>
                <p><strong>Pickup shipping profile.</strong> Products with Pickup Only on are moved into this profile so they can&apos;t be shipped.</p>
                <s-select label="Pickup shipping profile" value={pickupShippingProfileId} onChange={(event) => fetcher.submit({ action: "profile", profileId: (event.target as HTMLSelectElement).value }, { method: "post" })}>
                  <s-option value="">No profile</s-option>
                  {deliveryProfiles.map((profile) => <s-option key={profile.id} value={profile.id}>{profile.name}{profile.default ? " (default)" : ""}</s-option>)}
                </s-select>
                <button
                  type="button"
                  className="edit-button"
                  disabled={auditFetcher.state !== "idle"}
                  onClick={() => auditFetcher.submit({ action: "audit" }, { method: "post" })}
                >
                  {auditFetcher.state !== "idle" ? "Checking…" : "Check assignments"}
                </button>
              </div>
            )}
          </div>
        </details>
      </s-section>
    </s-page>
  );
}

function limitSummary(limit: ReturnType<typeof normalizeProductRules>["limit"]) {
  const parts: string[] = [];
  if (limit?.perOrder) parts.push(`${limit.perOrder} per order`);
  if (limit?.lifetime) parts.push(`${limit.lifetime} lifetime`);
  return parts.length > 0 ? parts.join(", ") : <span className="rule-muted">Not set</span>;
}

type PickupCheckoutBannerProps = {
  marketDrivenShipping: boolean;
  appFunctionsRun: boolean;
  status: Awaited<ReturnType<typeof loadPickupCheckoutStatus>>;
  submitting: boolean;
  result: { ok: boolean; message?: string; checkoutMessage?: string } | undefined;
  onEnable: () => void;
};

// Steps for keeping Pickup Only products off shipping with Markets settings.
// This works on every plan, because it needs no Shopify Function: shipping
// rates only apply to products in a collection that leaves out the Pickup Only
// tag, and the app keeps that tag in sync with each product's rule.
function MarketsPickupSetupSteps() {
  return (
    <ol>
      <li>
        In <strong>Products &gt; Collections</strong>, create an automated collection with the condition{" "}
        <strong>Product tag is not equal to {PICKUP_ONLY_TAG}</strong>. You can remove it from the Online Store so
        customers don&apos;t see it.
      </li>
      <li>
        In <strong>Settings &gt; Markets</strong>, open each market&apos;s shipping options and change the product
        condition on every shipping and local delivery option from all products to that collection.
      </li>
      <li>Keep local pickup turned on at your store location.</li>
    </ol>
  );
}

// Pickup Only is enforced at checkout by the pickup-only-delivery function
// where the shop's plan lets it run (Plus and development stores, because this
// is a custom app). Elsewhere the banner points to the Markets setup instead
// of offering a rule that would never run. On legacy shops the profile sync
// still applies either way.
function PickupCheckoutBanner({ marketDrivenShipping, appFunctionsRun, status, submitting, result, onEnable }: PickupCheckoutBannerProps) {
  if (!appFunctionsRun) {
    return marketDrivenShipping ? (
      <s-banner tone="warning" heading="Set up Markets shipping so Pickup Only products can't ship">
        <p>
          Your store uses market-driven shipping, so shipping profiles no longer keep these products from shipping.
          Turning Pickup Only on or off here adds or removes the {PICKUP_ONLY_TAG} tag, and your shipping rates follow that tag.
        </p>
        <details className="rule-steps">
          <summary>Show setup steps</summary>
          <MarketsPickupSetupSteps />
        </details>
      </s-banner>
    ) : (
      <s-banner tone="info" heading="Pickup Only products are kept off shipping by the pickup shipping profile">
        <details className="rule-steps">
          <summary>What changes when your store moves to market-driven shipping</summary>
          <p>Shipping profiles go away, and you&apos;ll set this up in Markets instead:</p>
          <MarketsPickupSetupSteps />
        </details>
      </s-banner>
    );
  }
  if (result?.ok && result.checkoutMessage) {
    return <s-banner tone="success"><p>{result.checkoutMessage}</p></s-banner>;
  }
  if (status.available && status.enabled) {
    return (
      <s-banner tone="success">
        <p>
          Pickup Only checkout rule is on. Shipping and delivery options are hidden for carts with Pickup Only products.
          {marketDrivenShipping ? " Your store uses market-driven shipping, so shipping profiles aren't used." : ""}
        </p>
      </s-banner>
    );
  }
  return (
    <s-banner tone={marketDrivenShipping ? "warning" : "info"}>
      <p>
        {marketDrivenShipping
          ? "Your store uses market-driven shipping, so Pickup Only can no longer use a shipping profile. Turn on the checkout rule so Pickup Only products can't be shipped."
          : "Turn on the Pickup Only checkout rule to hide shipping options for Pickup Only products at checkout. It keeps working when your store moves to market-driven shipping."}
      </p>
      {!status.available && <p>Unavailable right now: {status.message}</p>}
      {result?.ok === false && result.message && <p>{result.message}</p>}
      <button type="button" className="edit-button" disabled={submitting || !status.available} onClick={onEnable}>
        {submitting ? "Turning on…" : "Turn on checkout rule"}
      </button>
    </s-banner>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
