import { Cluster } from "ioredis";
import { Resource } from "sst";
import { generateIamAuthToken } from "@aws/developer-toolkit-elasticache";

// A token lasts 15 minutes, and every new connection needs one that hasn't expired.
// ioredis takes a fixed password, so make a new client with a new token before then.
const MAX_AGE = 10 * 60 * 1000;

let cached: { client: Cluster; createdAt: number } | undefined;

async function connect() {
  if (cached && Date.now() - cached.createdAt < MAX_AGE) return cached.client;
  cached?.client.disconnect();

  // Signed with the function's AWS credentials, in its region
  const token = await generateIamAuthToken({
    serverlessCacheName: Resource.MyRedis.cacheName,
    userId: Resource.MyRedis.username,
  });

  const client = new Cluster(
    [
      {
        host: Resource.MyRedis.host,
        port: Resource.MyRedis.port,
      },
    ],
    {
      // Connect to the nodes by their hostname instead of their IP, which the TLS
      // certificate doesn't cover
      dnsLookup: (address, callback) => callback(null, address),
      redisOptions: {
        tls: {},
        username: Resource.MyRedis.username,
        password: token,
      },
    }
  );
  cached = { client, createdAt: Date.now() };
  return client;
}

export async function handler() {
  const client = await connect();
  await client.set("foo", `bar-public-${Date.now()}`);
  return {
    statusCode: 200,
    body: JSON.stringify({
      foo: await client.get("foo"),
    }),
  };
}
