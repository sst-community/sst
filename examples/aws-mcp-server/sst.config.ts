/// <reference path="./.sst/platform/config.d.ts" />

/**
 * ## AWS Lambda MCP server
 *
 * A remote [MCP](https://modelcontextprotocol.io) server on Lambda. It is a coffee shop
 * with four tools that an AI client can call: `list_products`, `create_order`,
 * `get_order` and `list_my_orders`. Products and orders are stored in a DynamoDB table.
 *
 * The server is a [Hono](https://hono.dev) app on a regular Lambda function with a
 * function URL. It uses `createMcpHandler` from `@modelcontextprotocol/server`, which
 * builds a new MCP server for every request. There are no sessions, so any Lambda
 * instance can answer any request. The tools are plain request and response, so there is
 * nothing to stream and `sst.aws.WebFunction` is not needed.
 *
 * ```ts title="src/app.ts"
 * const mcp = createMcpHandler((ctx) => {
 *   if (!ctx.authInfo) throw new Error("The request has no authInfo");
 *   return createServer(ctx.authInfo.clientId);
 * });
 *
 * app.all("/mcp", (c) =>
 *   mcp.fetch(c.req.raw, {
 *     authInfo: { token: c.get("token"), clientId: c.get("user"), scopes: [] },
 *   }),
 * );
 * ```
 *
 * Each tool describes its input with a Zod schema. A tool that fails, for example an
 * order for more than the stock, returns a result with `isError: true` so the model can
 * read the message and try again.
 *
 * `create_order` takes the stock down and writes the order in one DynamoDB transaction.
 * The condition `stock >= :quantity` stops the stock from going below zero when orders
 * arrive at the same time.
 *
 * ### Authentication
 *
 * Requests need a bearer token. The tokens are in the `McpToken` secret as `user:token`
 * pairs separated by commas. A request without a token, or with one that is not in the
 * secret, gets a `401` before any MCP code runs. The user name of the token is
 * the user of the orders, so `list_my_orders` and `get_order` only return that user's
 * orders. A user name can't contain a colon and a token can't contain a comma.
 *
 * ```bash
 * sst secret set McpToken "alice:$(openssl rand -hex 24),bob:$(openssl rand -hex 24)"
 * ```
 *
 * This is a static token. It does not implement OAuth 2.1 with dynamic client
 * registration, which is what the "add integration" screen in Claude needs. Use a client
 * that sends a header, like the ones below.
 *
 * ### Deploy
 *
 * Install the dependencies, set the secret and deploy. The output has the URL.
 *
 * ```bash
 * npm install
 * sst deploy
 * ```
 *
 * The products are added to the table once. A later deploy does not change their
 * stock, price or name.
 *
 * ### Try it
 *
 * Run the small client in this example with Node 22.18 or later. It lists the tools,
 * orders two espressos and reads the order back. `MCP_TOKEN` is the token only, without
 * the user name.
 *
 * ```bash
 * MCP_URL=https://<id>.lambda-url.us-east-1.on.aws/mcp MCP_TOKEN=<token> npm run client
 * ```
 *
 * Or use the [MCP Inspector](https://github.com/modelcontextprotocol/inspector).
 *
 * ```bash
 * npx @modelcontextprotocol/inspector --cli https://<id>.lambda-url.us-east-1.on.aws/mcp \
 *   --transport http --header "Authorization: Bearer <token>" --method tools/list
 * ```
 *
 * ### Claude Desktop
 *
 * Claude Desktop starts local servers from its config file. To use a remote server with
 * a header, run it through [`mcp-remote`](https://www.npmjs.com/package/mcp-remote),
 * which is a local proxy to the remote URL. In Claude Desktop, open Settings, Developer
 * and edit the config. Put the token in `env`, because some clients mangle spaces in
 * `args`.
 *
 * ```json title="claude_desktop_config.json"
 * {
 *   "mcpServers": {
 *     "coffee-shop": {
 *       "command": "npx",
 *       "args": [
 *         "mcp-remote",
 *         "https://<id>.lambda-url.us-east-1.on.aws/mcp",
 *         "--no-oauth",
 *         "--header",
 *         "Authorization:${AUTH_HEADER}"
 *       ],
 *       "env": { "AUTH_HEADER": "Bearer <token>" }
 *     }
 *   }
 * }
 * ```
 *
 * `--no-oauth` makes a `401` an error instead of opening a browser sign-in.
 */
export default $config({
  app(input) {
    return {
      name: "aws-mcp-server",
      removal: input?.stage === "production" ? "retain" : "remove",
      home: "aws",
      providers: { aws: { region: "us-east-1" } },
    };
  },
  async run() {
    const token = new sst.Secret("McpToken");

    // Products are stored as `PRODUCT` / <id>. Orders are stored as
    // `USER#<user>` / `ORDER#<id>`.
    const table = new sst.aws.Dynamo("CoffeeShop", {
      fields: { pk: "string", sk: "string" },
      primaryIndex: { hashKey: "pk", rangeKey: "sk" },
    });

    // The croissants have a small stock, to try the out of stock error.
    const products = [
      { id: "espresso", name: "Espresso", priceCents: 300, stock: 50 },
      { id: "cappuccino", name: "Cappuccino", priceCents: 450, stock: 50 },
      { id: "croissant", name: "Croissant", priceCents: 350, stock: 5 },
    ];
    for (const product of products) {
      // `ignoreChanges` adds the product once. A later deploy does not reset the stock.
      new aws.dynamodb.TableItem(
        `Product-${product.id}`,
        {
          tableName: table.name,
          hashKey: "pk",
          rangeKey: "sk",
          item: JSON.stringify({
            pk: { S: "PRODUCT" },
            sk: { S: product.id },
            name: { S: product.name },
            priceCents: { N: String(product.priceCents) },
            stock: { N: String(product.stock) },
          }),
        },
        { ignoreChanges: ["item"] },
      );
    }

    const server = new sst.aws.Function("McpServer", {
      url: true,
      link: [table, token],
      handler: "src/lambda.handler",
    });

    return { mcp: $interpolate`${server.url}mcp` };
  },
});
