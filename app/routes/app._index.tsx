import { useState, type FormEvent } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useNavigate, useSearchParams } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import {
  createDefaultPreorderRule,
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
  const rule = url.searchParams.get("rule") === "preorder" ? "preorder" : "pickup";
  const search = url.searchParams.get("search") ?? "";
  const cursor = url.searchParams.get("cursor") || undefined;
  const activeOnly = url.searchParams.get("active") === "true";
  const ruleKey = rule === "preorder" ? "preorder" : "pickup_only";

  // "Show only active" filters with a native Shopify tag: query instead of
  // paging the whole catalog into memory (see syncProductRuleTags).
  const shopifySearch = activeOnly
    ? [search, `tag:'${productRuleTag(ruleKey)}'`].filter(Boolean).join(" ")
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
  const rule = formData.get("rule") === "preorder" ? "preorder" : "pickup";

  if (!productId) return { ok: false, message: "A product is required." };

  const product = await loadProduct(admin, productId);
  if (!product) return { ok: false, message: "Product not found." };
  const existing = resolveProductRules(product).rules;
  const enabled = formData.get("enabled") === "true";
  const rules: ProductRulesV1 = rule === "preorder"
    ? { ...existing, preorder: { ...(existing.preorder ?? createDefaultPreorderRule()), enabled } }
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
  const activeRule = rule === "preorder" ? "preorder" : "pickup";

  const changeRule = (nextRule: "pickup" | "preorder") => {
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

  const ruleKey = activeRule === "preorder" ? "preorder" : "pickup_only";
  const isEnabled = (product: (typeof products)[number]) =>
    isRuleActive(normalizeProductRules(product.rulesValue, product.legacyPickupOnly), ruleKey);

  const mismatches = auditFetcher.data?.mismatches ?? [];

  return (
    <s-page heading="Product rules">
      <s-section>
        <div className="rule-tabs" role="tablist" aria-label="Product rules">
          <button className={activeRule === "pickup" ? "rule-tab active" : "rule-tab"} onClick={() => changeRule("pickup")} role="tab" aria-selected={activeRule === "pickup"}>Pickup Only</button>
          <button className={activeRule === "preorder" ? "rule-tab active" : "rule-tab"} onClick={() => changeRule("preorder")} role="tab" aria-selected={activeRule === "preorder"}>Preorder</button>
        </div>
      </s-section>
      <s-section>
        <div className="rule-toolbar">
          <form onSubmit={submitSearch} className="rule-search">
            <input value={searchValue} onChange={(event) => setSearchValue(event.target.value)} placeholder="Search product title" aria-label="Search product title" />
            <button type="submit">Search</button>
          </form>
          <label className="rule-active-filter">
            <input type="checkbox" checked={activeOnly} onChange={(event) => toggleActiveOnly(event.target.checked)} />
            Show only active
          </label>
          <button
            type="button"
            className="edit-button"
            disabled={tagSyncFetcher.state !== "idle"}
            title="Repairs the tags 'Show only active' filters on, for products enabled before this feature or via the legacy pickup metafield."
            onClick={() => tagSyncFetcher.submit({ action: "syncTags" }, { method: "post" })}
          >
            {tagSyncFetcher.state !== "idle" ? "Syncing tags…" : "Sync tags"}
          </button>
          <div className="rule-actions">
            {activeRule === "pickup" && !marketDrivenShipping && (
              <>
                <s-select label="Pickup Shipping Profile" value={pickupShippingProfileId} onChange={(event) => fetcher.submit({ action: "profile", profileId: (event.target as HTMLSelectElement).value }, { method: "post" })}>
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
              </>
            )}
            <s-link href={activeRule === "preorder" ? "/app/preorder" : "/app/pickup"}>Add product with this rule</s-link>
          </div>
        </div>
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
                      {mismatch.title} — {mismatch.type === "missing_from_pickup"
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
        <p className="rule-count">
          Showing {products.length} {activeOnly ? "active " : ""}product{products.length === 1 ? "" : "s"}
        </p>
        <div className="rule-table-wrap">
          <table className="rule-table">
            <thead><tr><th scope="col">Product title</th>{activeRule === "preorder" && <th scope="col">Release date</th>}<th scope="col">Rule</th><th scope="col">Status</th><th scope="col">Action</th></tr></thead>
            <tbody>
              {products.map((product) => {
                const enabled = isEnabled(product);
                const rules = normalizeProductRules(product.rulesValue, product.legacyPickupOnly);
                return <tr key={product.id}>
                  <th scope="row"><span className="product-cell">{product.featuredImage && <img src={product.featuredImage.url} alt="" />}{product.title}</span></th>
                  {activeRule === "preorder" && <td>{rules.preorder?.releaseDate || "Not set"}</td>}
                  <td>{activeRule === "preorder" ? "Preorder" : "Pickup only"}</td>
                  <td><button className={enabled ? "status on" : "status off"} aria-label={`${enabled ? "Disable" : "Enable"} ${activeRule} for ${product.title}`} disabled={fetcher.state !== "idle"} onClick={() => fetcher.submit({ productId: product.id, rule: activeRule, enabled: String(!enabled) }, { method: "post" })}>{enabled ? "ON" : "OFF"}</button></td>
                  <td className="actions"><button type="button" className="edit-button" onClick={() => navigate(`${activeRule === "preorder" ? "/app/preorder" : "/app/pickup"}?productId=${encodeURIComponent(product.id)}`)}>Edit</button></td>
                </tr>;
              })}
            </tbody>
          </table>
        </div>
        {(pageInfo.hasNextPage || searchParams.has("cursor")) && <div className="pagination">
          {searchParams.has("cursor") && <button onClick={goToFirstPage}>First page</button>}
          {pageInfo.hasNextPage && <button onClick={goToNextPage}>Next page</button>}
        </div>}
        {fetcher.data?.message && <s-banner tone="critical">{fetcher.data.message}</s-banner>}
        {fetcher.data?.ok && !fetcher.data?.auditMessage && <s-banner tone="success">Rule updated.</s-banner>}
      </s-section>
    </s-page>
  );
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
      <s-banner tone="warning">
        <p>
          Your store uses market-driven shipping, so shipping profiles no longer keep Pickup Only products from
          shipping. Set up your shipping rates so they skip Pickup Only products:
        </p>
        <MarketsPickupSetupSteps />
        <p>Turning Pickup Only on or off in this app adds or removes the {PICKUP_ONLY_TAG} tag, so the collection stays up to date.</p>
      </s-banner>
    ) : (
      <s-banner tone="info">
        <p>
          Pickup Only products are kept off shipping by the pickup shipping profile. When your store moves to
          market-driven shipping, shipping profiles go away, and you&apos;ll set this up in Markets instead:
        </p>
        <MarketsPickupSetupSteps />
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
