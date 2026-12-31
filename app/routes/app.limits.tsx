import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useNavigate } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import {
  LIMIT_TAG,
  loadProduct,
  loadProductRuleSummaries,
  resolveProductRules,
  saveProductRules,
} from "../lib/product-rules.server";
import { createDefaultLimitRule, normalizeProductRules, type LimitRule } from "../lib/product-rules";
import { numericId } from "../lib/quantity-limits";
import {
  clearLimitCache,
  loadProductCustomerCounts,
  resetLifetimeCount,
} from "../lib/quantity-limits.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const productId = new URL(request.url).searchParams.get("productId");
  const product = productId ? await loadProduct(admin, productId) : null;
  const rules = product ? resolveProductRules(product).rules : normalizeProductRules(null);
  const [counts, limitedPage] = await Promise.all([
    product ? loadProductCustomerCounts(session.shop, numericId(product.id)) : Promise.resolve([]),
    loadProductRuleSummaries(admin, `tag:'${LIMIT_TAG}'`),
  ]);
  return {
    product,
    limit: rules.limit ?? createDefaultLimitRule(),
    counts: counts.slice(0, 200),
    limitedProducts: limitedPage.products.map((p) => ({ id: p.id, title: p.title })),
  };
};

function wholeNumber(value: FormDataEntryValue | null): number {
  const parsed = Number(String(value ?? "").trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = String(formData.get("intent") || "save");
  const productId = String(formData.get("productId") || "");
  if (!productId) return { ok: false, message: "Select a product first." };

  if (intent === "resetCustomer" || intent === "resetAll") {
    const customerKey = intent === "resetCustomer" ? String(formData.get("customerKey") || "") : null;
    if (intent === "resetCustomer" && !customerKey) return { ok: false, message: "Customer is required." };
    await resetLifetimeCount(session.shop, numericId(productId), customerKey);
    return { ok: true, message: customerKey ? "Lifetime count reset for that customer." : "Lifetime counts reset for everyone on this product." };
  }

  const product = await loadProduct(admin, productId);
  if (!product) return { ok: false, message: "Product not found." };
  const existing = resolveProductRules(product).rules;
  const limit: LimitRule = {
    enabled: formData.get("enabled") === "true",
    perOrder: wholeNumber(formData.get("perOrder")),
    lifetime: wholeNumber(formData.get("lifetime")),
  };
  if (limit.enabled && limit.perOrder === 0 && limit.lifetime === 0) {
    return { ok: false, message: "Enter a per-order limit, a lifetime limit, or both." };
  }
  const errors = await saveProductRules(admin, productId, { ...existing, limit });
  clearLimitCache();
  return errors.length > 0
    ? { ok: false, message: errors.map((error) => error.message).join(" ") }
    : { ok: true, message: "Quantity limit saved." };
};

function productFromPicker(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const id = (value as { id?: unknown }).id;
  return typeof id === "string" ? id : null;
}

export default function LimitsPage() {
  const initial = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const resetFetcher = useFetcher<typeof action>();
  const navigate = useNavigate();
  const shopify = useAppBridge();
  const [enabled, setEnabled] = useState(initial.limit.enabled);
  const [perOrder, setPerOrder] = useState(initial.limit.perOrder ? String(initial.limit.perOrder) : "");
  const [lifetime, setLifetime] = useState(initial.limit.lifetime ? String(initial.limit.lifetime) : "");

  useEffect(() => {
    setEnabled(initial.limit.enabled);
    setPerOrder(initial.limit.perOrder ? String(initial.limit.perOrder) : "");
    setLifetime(initial.limit.lifetime ? String(initial.limit.lifetime) : "");
  }, [initial]);

  useEffect(() => {
    if (fetcher.data?.ok) shopify.toast.show("Quantity limit saved");
  }, [fetcher.data, shopify]);
  useEffect(() => {
    if (resetFetcher.data?.ok) shopify.toast.show("Lifetime count reset");
  }, [resetFetcher.data, shopify]);

  const product = initial.product;
  const isSaving = fetcher.state !== "idle";
  const lifetimeLimit = initial.limit.lifetime;
  const message = fetcher.data?.ok === false ? fetcher.data.message : resetFetcher.data?.ok === false ? resetFetcher.data.message : null;

  const selectProduct = async () => {
    const selection = await shopify.resourcePicker({ type: "product", action: "select", multiple: false });
    const id = productFromPicker(selection?.[0]);
    if (id) navigate(`/app/limits?productId=${encodeURIComponent(id)}`);
  };

  return (
    <s-page heading="Quantity limits">
      <s-link slot="breadcrumb-actions" href="/app">Product rules</s-link>
      <s-button
        slot="primary-action"
        variant="primary"
        disabled={!product || isSaving}
        loading={isSaving}
        onClick={() => fetcher.submit({ intent: "save", productId: product?.id ?? "", enabled: String(enabled), perOrder, lifetime }, { method: "post" })}
      >
        Save limit
      </s-button>

      {message && <s-banner tone="critical">{message}</s-banner>}

      <s-section heading="Product">
        <s-stack direction="block" gap="base">
          <s-button onClick={selectProduct} disabled={isSaving}>Select product</s-button>
          {product ? <s-heading>{product.title}</s-heading> : <s-paragraph>Select a product to set how many one customer can buy.</s-paragraph>}
          {initial.limitedProducts.length > 0 && (
            <s-stack direction="block" gap="small-200">
              <s-text type="strong">Products with a limit</s-text>
              {initial.limitedProducts.map((p) => (
                <s-link key={p.id} href={`/app/limits?productId=${encodeURIComponent(p.id)}`}>{p.title}</s-link>
              ))}
            </s-stack>
          )}
        </s-stack>
      </s-section>

      <s-section heading="Limit settings">
        <s-stack direction="block" gap="base">
          <s-checkbox label="Enable quantity limit" checked={enabled} onChange={(event) => setEnabled((event.target as HTMLInputElement).checked)} disabled={!product || isSaving} />
          <s-text-field label="Max per order" details="Most of this product one order can contain. Leave blank for no per-order limit." value={perOrder} onInput={(event) => setPerOrder((event.target as HTMLInputElement).value)} disabled={!product || isSaving} />
          <s-text-field label="Max per customer, lifetime" details="Most one customer can ever buy, counted from orders placed after this app started tracking. Leave blank for no lifetime limit." value={lifetime} onInput={(event) => setLifetime((event.target as HTMLInputElement).value)} disabled={!product || isSaving} />
          <s-banner tone="info">
            Limits are enforced on the storefront (product page and cart) and cannot stop checkout itself on this Shopify plan. The lifetime limit only applies to logged-in customers, and is counted per customer account (or email, for guest orders). Use the counts below to spot anyone over the limit.
          </s-banner>
        </s-stack>
      </s-section>

      {product && (
        <s-section heading="Lifetime counts">
          <s-stack direction="block" gap="base">
            <s-paragraph>
              Counts only include orders placed since lifetime tracking started, and cancelled orders give their quantity back.
            </s-paragraph>
            {initial.counts.length === 0 ? (
              <s-paragraph>No counted purchases of this product yet.</s-paragraph>
            ) : (
              <s-table>
                <s-table-header-row>
                  <s-table-header>Customer</s-table-header>
                  <s-table-header>Bought</s-table-header>
                  <s-table-header>Status</s-table-header>
                  <s-table-header>Reset</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {initial.counts.map((count) => (
                    <s-table-row key={count.customerKey}>
                      <s-table-cell>{count.email ?? `Customer ${count.customerKey}`}</s-table-cell>
                      <s-table-cell>{count.quantity}</s-table-cell>
                      <s-table-cell>
                        {lifetimeLimit > 0 && count.quantity >= lifetimeLimit ? (
                          <s-badge tone={count.quantity > lifetimeLimit ? "critical" : "warning"}>
                            {count.quantity > lifetimeLimit ? "Over limit" : "At limit"}
                          </s-badge>
                        ) : ""}
                      </s-table-cell>
                      <s-table-cell>
                        <s-button
                          variant="tertiary"
                          disabled={resetFetcher.state !== "idle"}
                          onClick={() => resetFetcher.submit({ intent: "resetCustomer", productId: product.id, customerKey: count.customerKey }, { method: "post" })}
                        >
                          Reset
                        </s-button>
                      </s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
            )}
            <s-button
              tone="critical"
              disabled={resetFetcher.state !== "idle" || initial.counts.length === 0}
              onClick={() => {
                if (window.confirm("Reset the lifetime count for everyone on this product?")) {
                  resetFetcher.submit({ intent: "resetAll", productId: product.id }, { method: "post" });
                }
              }}
            >
              Reset everyone on this product
            </s-button>
          </s-stack>
        </s-section>
      )}
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
