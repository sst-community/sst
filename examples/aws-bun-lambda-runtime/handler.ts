import type { invocationContext } from "./context";

type FunctionUrlEvent = {
  body?: string | null;
  rawPath?: string;
  queryStringParameters?: Record<string, string | undefined> | null;
  requestContext?: {
    http?: {
      method?: string;
    };
  };
};

type FunctionUrlResponse = {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
};

type InvocationContext = ReturnType<typeof invocationContext>;

function json(statusCode: number, value: unknown): FunctionUrlResponse {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(value),
  };
}

export async function handler(
  event: FunctionUrlEvent,
  _context?: InvocationContext,
): Promise<FunctionUrlResponse> {
  const method = event.requestContext?.http?.method ?? "GET";
  const path = event.rawPath ?? "/";

  if (method === "GET" && path === "/") {
    const name = event.queryStringParameters?.name || "world";
    return json(200, { message: `Hello, ${name}!` });
  }

  if (method === "POST" && path === "/echo") {
    try {
      const body: unknown = JSON.parse(event.body ?? "");
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(400, { error: "Expected a JSON object" });
      }
      return json(200, { echo: body });
    } catch {
      return json(400, { error: "Invalid JSON body" });
    }
  }

  return json(404, { error: "Not found" });
}
