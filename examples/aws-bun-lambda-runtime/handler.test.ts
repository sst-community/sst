import { describe, expect, it } from "bun:test";
import { handler } from "./handler";

describe("Function URL handler", () => {
  it("greets the name in a GET request", async () => {
    const response = await handler({
      rawPath: "/",
      queryStringParameters: { name: "Bun" },
      requestContext: { http: { method: "GET" } },
    });

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ message: "Hello, Bun!" });
  });

  it("returns a client error for invalid echo JSON", async () => {
    const response = await handler({
      rawPath: "/echo",
      body: "{",
      requestContext: { http: { method: "POST" } },
    });

    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body)).toEqual({ error: "Invalid JSON body" });
  });

  it("returns not found for an unknown route", async () => {
    const response = await handler({
      rawPath: "/missing",
      requestContext: { http: { method: "GET" } },
    });

    expect(response.statusCode).toBe(404);
  });
});
