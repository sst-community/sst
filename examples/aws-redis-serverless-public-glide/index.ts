import { GlideClusterClient, ServiceType } from "@valkey/valkey-glide";
import { Resource } from "sst";

// GLIDE signs the IAM token with the function's AWS credentials and refreshes it
const client = await GlideClusterClient.createClient({
  addresses: [
    {
      host: Resource.MyRedis.host,
      port: Resource.MyRedis.port,
    },
  ],
  useTLS: true,
  credentials: {
    username: Resource.MyRedis.username,
    iamConfig: {
      clusterName: Resource.MyRedis.cacheName,
      service: ServiceType.Elasticache,
      region: process.env.AWS_REGION!,
    },
  },
});

export async function handler() {
  await client.set("foo", `bar-public-${Date.now()}`);
  return {
    statusCode: 200,
    body: JSON.stringify({
      foo: await client.get("foo"),
    }),
  };
}
