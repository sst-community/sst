/// <reference path="./.sst/platform/config.d.ts" />

/**
 * ## AWS Redis serverless public with ioredis
 *
 * In this example, we create an [ElastiCache Serverless](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/WhatIs.serverless.html)
 * cache with a [public endpoint](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/serverless-public-endpoints-chapter.html)
 * and connect to it from a function. There is no VPC. The cache uses Valkey 9.
 *
 * A public cache has no password. It uses IAM authentication, where the password is a
 * short-lived token that's signed with the function's AWS credentials. Linking the cache
 * to the function lets it connect. We sign the token with the
 * [Developer Toolkit for ElastiCache](https://github.com/aws/developer-toolkit-elasticache).
 *
 * ```ts title="index.ts"
 * const token = await generateIamAuthToken({
 *   serverlessCacheName: Resource.MyRedis.cacheName,
 *   userId: Resource.MyRedis.username,
 * });
 *
 * const client = new Cluster(
 *   [{ host: Resource.MyRedis.host, port: Resource.MyRedis.port }],
 *   {
 *     dnsLookup: (address, callback) => callback(null, address),
 *     redisOptions: {
 *       tls: {},
 *       username: Resource.MyRedis.username,
 *       password: token,
 *     },
 *   }
 * );
 * ```
 *
 * A token lasts 15 minutes and ioredis takes a fixed password. So the function makes a new
 * client with a new token every 10 minutes. The
 * [Valkey GLIDE example](/docs/examples/#aws-redis-serverless-public-with-valkey-glide)
 * has a client that signs and refreshes the token itself.
 *
 * The cache is reachable from your machine too, so `sst dev` works without a tunnel.
 */
export default $config({
  app(input) {
    return {
      name: "aws-redis-serverless-public-ioredis",
      removal: input?.stage === "production" ? "retain" : "remove",
      home: "aws",
    };
  },
  async run() {
    const redis = new sst.aws.Redis("MyRedis", {
      serverless: {
        public: true,
        storage: { maximum: "10 GB" },
        ecpuPerSecond: { maximum: 5000 },
      },
    });
    const app = new sst.aws.Function("MyApp", {
      handler: "index.handler",
      url: true,
      link: [redis],
    });

    return {
      url: app.url,
    };
  },
});
