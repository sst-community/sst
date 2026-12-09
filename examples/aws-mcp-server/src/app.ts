import { createHash, timingSafeEqual } from "node:crypto";
import { Resource } from "sst";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createServer } from "./server.js";

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * The `McpToken` secret holds one or more `user:token` pairs separated by
 * commas. Returns the user whose token matches, if any.
 */
function userForToken(token: string) {
  const candidate = digest(token);
  let found: string | undefined;
  // Check every entry so the time taken doesn't depend on which one matches.
  for (const entry of Resource.McpToken.value.split(",")) {
    const i = entry.indexOf(":");
    if (i < 1 || i === entry.length - 1) continue;
    const match = timingSafeEqual(digest(entry.slice(i + 1).trim()), candidate);
    if (match) found = entry.slice(0, i).trim();
  }
  return found;
}

type Env = { Variables: { user: string; token: string } };

const auth = createMiddleware<Env>(async (c, next) => {
  const token = c.req.header("authorization")?.match(/^Bearer +(\S+)$/i)?.[1];
  const user = token && userForToken(token);
  if (!user) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  c.set("user", user);
  c.set("token", token);
  await next();
});

// A new server for every request, acting for the user the token belongs to.
// There are no sessions, so any Lambda instance can answer any request.
const mcp = createMcpHandler((ctx) => {
  // The route below passes `authInfo` on every request it hands to the handler.
  if (!ctx.authInfo) throw new Error("The request has no authInfo");
  return createServer(ctx.authInfo.clientId);
});

const app = new Hono<Env>();

app.use("/mcp", auth);

app.all("/mcp", (c) =>
  mcp.fetch(c.req.raw, {
    authInfo: { token: c.get("token"), clientId: c.get("user"), scopes: [] },
  }),
);

export default app;
