import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";

// A stand-in for the Admin GraphQL client. Each handler is keyed by the
// operation name in the query (`query ProductRulesProduct(...)` ->
// "ProductRulesProduct") and returns the JSON body Shopify would send back.
// Every call is recorded so tests can assert on what was (and wasn't) written.

export type GraphQLBody = {
  data?: unknown;
  errors?: Array<{ message: string }>;
};

export type GraphQLHandler = (
  variables: Record<string, unknown>,
) => GraphQLBody | Promise<GraphQLBody>;

export type RecordedCall = {
  operation: string;
  query: string;
  variables: Record<string, unknown>;
};

export function operationName(query: string): string {
  const match = query.match(/\b(?:query|mutation)\s+(\w+)/);
  if (!match) throw new Error(`No operation name in query: ${query}`);
  return match[1];
}

export function createFakeAdmin(handlers: Record<string, GraphQLHandler>) {
  const calls: RecordedCall[] = [];

  const graphql = async (
    query: string,
    options?: { variables?: Record<string, unknown> },
  ) => {
    const operation = operationName(query);
    const variables = options?.variables ?? {};
    calls.push({ operation, query, variables });
    const handler = handlers[operation];
    if (!handler) throw new Error(`Unexpected GraphQL operation: ${operation}`);
    const body = await handler(variables);
    return { json: async () => body };
  };

  return {
    admin: { graphql } as unknown as AdminApiContext,
    calls,
    callsTo(operation: string): RecordedCall[] {
      return calls.filter((call) => call.operation === operation);
    },
  };
}
