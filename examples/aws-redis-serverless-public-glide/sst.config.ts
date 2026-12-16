/// <reference path="./.sst/platform/config.d.ts" />

/**
 * ## AWS Redis serverless public with Valkey GLIDE
 *
 * In this example, we create an [ElastiCache Serverless](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/WhatIs.serverless.html)
 * cache with a [public endpoint](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/serverless-public-endpoints-chapter.html)
 * and connect to it from a function with [Valkey GLIDE](https://glide.valkey.io/). There is
 * no VPC. The cache uses Valkey 9.
 *
 * A public cache has no password. It uses IAM authentication, where the password is a
 * short-lived token that's signed with the function's AWS credentials. Linking the cache
 * to the function lets it connect. GLIDE signs the token and refreshes it.
 *
 * ```ts title="index.ts"
 * const client = await GlideClusterClient.createClient({
 *   addresses: [{ host: Resource.MyRedis.host, port: Resource.MyRedis.port }],
 *   useTLS: true,
 *   credentials: {
 *     username: Resource.MyRedis.username,
 *     iamConfig: {
 *       clusterName: Resource.MyRedis.cacheName,
 *       service: ServiceType.Elasticache,
 *       region: process.env.AWS_REGION!,
 *     },
 *   },
 * });
 * ```
 *
 * GLIDE has a native binary for each platform. So we install it in the function package,
 * instead of bundling it.
 *
 * ```ts title="sst.config.ts"
 * nodejs: { install: ["@valkey/valkey-glide"] }
 * ```
 *
 * The cache is reachable from your machine too, so `sst dev` works without a tunnel.
 */
export default $config({
  app(input) {
    return {
      name: "aws-redis-serverless-public-glide",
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
      nodejs: { install: ["@valkey/valkey-glide"] },
    });

    return {
      url: app.url,
    };
  },
});
