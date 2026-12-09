// A small MCP client for trying the server from a terminal.
//
//   MCP_URL=https://<id>.lambda-url.us-east-1.on.aws/mcp MCP_TOKEN=<token> npm run client
//
// It connects, lists the tools, orders two espressos and reads the order back.
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";

const url = process.env.MCP_URL;
const token = process.env.MCP_TOKEN;
if (!url || !token) {
  console.error(
    "Set MCP_URL and MCP_TOKEN. MCP_TOKEN is the token only, not user:token.",
  );
  process.exit(1);
}

const client = new Client({ name: "example-client", version: "1.0.0" });
await client.connect(
  new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }),
);

const { tools } = await client.listTools();
console.log("tools:", tools.map((tool) => tool.name).join(", "));

const show = (result: Awaited<ReturnType<typeof client.callTool>>) =>
  ((result.content ?? []) as { type: string; text?: string }[])
    .map((part) => part.text)
    .join("\n");

const order = await client.callTool({
  name: "create_order",
  arguments: { productId: "espresso", quantity: 2 },
});
console.log("create_order:", show(order));
if (order.isError) {
  // A tool that fails returns its message as a result, for example when
  // there is not enough stock.
  await client.close();
  process.exit(1);
}

const { id } = JSON.parse(show(order));
console.log(
  "get_order:",
  show(
    await client.callTool({ name: "get_order", arguments: { orderId: id } }),
  ),
);

await client.close();
