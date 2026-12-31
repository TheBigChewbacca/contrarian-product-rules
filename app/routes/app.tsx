import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { isRouteErrorResponse, Link, Outlet, useLoaderData, useRevalidator, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";

import { authenticate } from "../shopify.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);

  // eslint-disable-next-line no-undef
  return { apiKey: process.env.SHOPIFY_API_KEY || "" };
};

export default function App() {
  const { apiKey } = useLoaderData<typeof loader>();

  return (
    <AppProvider embedded apiKey={apiKey}>
      <s-app-nav>
        <s-link href="/app">Product rules</s-link>
        <s-link href="/app/pickup">Pickup Only</s-link>
        <s-link href="/app/preorder">Preorder</s-link>
        <s-link href="/app/limits">Quantity limits</s-link>
      </s-app-nav>
      <Outlet />
    </AppProvider>
  );
}

// Shopify needs React Router to catch some thrown responses, so that their headers are included in the response.
//
// Thrown responses (auth bounces, 401 retries) must still go through Shopify's
// boundary. Anything else is a failed loader, e.g. a Shopify API or database
// hiccup while going back to a page. Rendering the bare error left the whole app
// dead until the tab was refreshed, so show a retry instead.
export function ErrorBoundary() {
  const error = useRouteError();
  const revalidator = useRevalidator();
  if (isRouteErrorResponse(error)) return boundary.error(error);

  console.error(error);
  const busy = revalidator.state !== "idle";
  return (
    <div style={{ padding: "2rem", fontFamily: "system-ui, sans-serif" }}>
      <h1 style={{ fontSize: "1.25rem" }}>This page didn&apos;t load</h1>
      <p>Something went wrong while loading it. Retrying usually fixes it.</p>
      <p>
        <button type="button" onClick={() => revalidator.revalidate()} disabled={busy}>
          {busy ? "Retrying..." : "Try again"}
        </button>{" "}
        <Link to="/app">Back to Product rules</Link>
      </p>
    </div>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
