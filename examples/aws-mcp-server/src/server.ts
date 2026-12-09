import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import {
  ShopError,
  createOrder,
  getOrder,
  listOrders,
  listProducts,
} from "./store.js";

function text(value: unknown, isError = false) {
  return {
    content: [
      {
        type: "text" as const,
        text:
          typeof value === "string" ? value : JSON.stringify(value, null, 2),
      },
    ],
    isError,
  };
}

// A tool that fails returns a result with `isError: true`, so the model can
// read the message and try again. It does not fail the whole request.
async function run(fn: () => Promise<unknown>) {
  try {
    return text(await fn());
  } catch (error) {
    if (error instanceof ShopError) return text(error.message, true);
    console.error(error);
    return text("Something went wrong on the server. Try again later.", true);
  }
}

/** A new server for each request, acting for the authenticated `user`. */
export function createServer(user: string) {
  const server = new McpServer({ name: "coffee-shop", version: "1.0.0" });

  server.registerTool(
    "list_products",
    {
      description:
        "List the products on the menu with their id, price in cents and the number left in stock.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    () => run(() => listProducts()),
  );

  server.registerTool(
    "create_order",
    {
      description:
        "Order a quantity of one product for the current user. Takes the product id from list_products. Fails if there is not enough stock.",
      inputSchema: z.object({
        productId: z.string().describe("The id of a product, e.g. espresso"),
        quantity: z.number().int().min(1).max(20).describe("How many to order"),
      }),
    },
    ({ productId, quantity }) =>
      run(() => createOrder(user, productId, quantity)),
  );

  server.registerTool(
    "get_order",
    {
      description: "Look up one of the current user's orders by its order id.",
      inputSchema: z.object({
        orderId: z.string().describe("The id returned by create_order"),
      }),
      annotations: { readOnlyHint: true },
    },
    ({ orderId }) => run(() => getOrder(user, orderId)),
  );

  server.registerTool(
    "list_my_orders",
    {
      description: "List the current user's most recent orders, newest first.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(10)
          .describe("How many orders to return"),
      }),
      annotations: { readOnlyHint: true },
    },
    ({ limit }) => run(() => listOrders(user, limit)),
  );

  return server;
}
