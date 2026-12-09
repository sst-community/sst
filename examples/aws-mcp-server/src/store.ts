import { randomBytes } from "node:crypto";
import { Resource } from "sst";
import {
  DynamoDBClient,
  TransactionCanceledException,
} from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));

/** An expected failure. Its message is safe to show to the model. */
export class ShopError extends Error {}

export interface Product {
  id: string;
  name: string;
  priceCents: number;
  stock: number;
}

export interface Order {
  id: string;
  user: string;
  productId: string;
  productName: string;
  quantity: number;
  totalCents: number;
  createdAt: string;
}

// One table, three kinds of items:
//   products  pk = "PRODUCT"      sk = <product id>
//   orders    pk = "USER#<user>"  sk = "ORDER#<order id>"
// Order ids start with the time in base 36, so they sort by creation time.
const productKey = (id: string) => ({ pk: "PRODUCT", sk: id });
const orderKey = (user: string, id: string) => ({
  pk: `USER#${user}`,
  sk: `ORDER#${id}`,
});

function toProduct(item: Record<string, any>): Product {
  return {
    id: item.sk,
    name: item.name,
    priceCents: item.priceCents,
    stock: item.stock,
  };
}

function toOrder(item: Record<string, any>): Order {
  return {
    id: item.sk.replace("ORDER#", ""),
    user: item.user,
    productId: item.productId,
    productName: item.productName,
    quantity: item.quantity,
    totalCents: item.totalCents,
    createdAt: item.createdAt,
  };
}

async function readProduct(id: string) {
  const result = await db.send(
    new GetCommand({
      TableName: Resource.CoffeeShop.name,
      Key: productKey(id),
      ConsistentRead: true,
    }),
  );
  return result.Item ? toProduct(result.Item) : undefined;
}

export async function listProducts() {
  const result = await db.send(
    new QueryCommand({
      TableName: Resource.CoffeeShop.name,
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: { ":pk": "PRODUCT" },
      ConsistentRead: true,
    }),
  );
  return (result.Items ?? []).map(toProduct);
}

export async function createOrder(
  user: string,
  productId: string,
  quantity: number,
) {
  const product = await readProduct(productId);
  if (!product) {
    const ids = (await listProducts()).map((p) => p.id).join(", ");
    throw new ShopError(`Unknown product "${productId}". Product ids: ${ids}.`);
  }

  const order: Order = {
    id: Date.now().toString(36) + randomBytes(4).toString("hex"),
    user,
    productId,
    productName: product.name,
    quantity,
    totalCents: product.priceCents * quantity,
    createdAt: new Date().toISOString(),
  };

  try {
    // One transaction: the stock goes down and the order is written, or
    // neither happens. The condition stops the stock from going below zero
    // when several orders arrive at the same time.
    await db.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: Resource.CoffeeShop.name,
              Key: productKey(productId),
              UpdateExpression: "SET stock = stock - :quantity",
              ConditionExpression: "stock >= :quantity",
              ExpressionAttributeValues: { ":quantity": quantity },
            },
          },
          {
            Put: {
              TableName: Resource.CoffeeShop.name,
              Item: {
                ...orderKey(user, order.id),
                user,
                productId,
                productName: order.productName,
                quantity,
                totalCents: order.totalCents,
                createdAt: order.createdAt,
              },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
        ],
      }),
    );
  } catch (error) {
    // The reasons come in the order of the items. The first one is the stock
    // update, so only its failed condition means that there is not enough stock.
    // Any other cancellation, such as throttling, is an unexpected error.
    if (
      error instanceof TransactionCanceledException &&
      error.CancellationReasons?.[0]?.Code === "ConditionalCheckFailed"
    ) {
      const left = (await readProduct(productId))?.stock ?? 0;
      throw new ShopError(
        `Not enough stock: ${product.name} has ${left} left, you asked for ${quantity}.`,
      );
    }
    throw error;
  }

  return order;
}

/** Only returns the order if it belongs to `user`. */
export async function getOrder(user: string, id: string) {
  const result = await db.send(
    new GetCommand({
      TableName: Resource.CoffeeShop.name,
      Key: orderKey(user, id),
      ConsistentRead: true,
    }),
  );
  if (!result.Item) throw new ShopError(`No order "${id}" found for you.`);
  return toOrder(result.Item);
}

export async function listOrders(user: string, limit: number) {
  const result = await db.send(
    new QueryCommand({
      TableName: Resource.CoffeeShop.name,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: { ":pk": `USER#${user}`, ":prefix": "ORDER#" },
      ScanIndexForward: false,
      Limit: limit,
      ConsistentRead: true,
    }),
  );
  return (result.Items ?? []).map(toOrder);
}
