export function handler(event) {
  const method = event.requestContext?.http?.method ?? event.httpMethod;
  const path = event.rawPath ?? "/";

  if (method !== "GET") {
    return response(405, { error: "Method not allowed" }, { allow: "GET" });
  }

  if (path !== "/") {
    return response(404, { error: "Not found" });
  }

  const name = event.queryStringParameters?.name ?? "world";
  if (!name.trim()) {
    return response(400, { error: "name must not be empty" });
  }

  return response(200, { message: `Hello, ${name}!` });
}

function response(statusCode, body, headers = {}) {
  return {
    statusCode,
    headers: {
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  };
}
