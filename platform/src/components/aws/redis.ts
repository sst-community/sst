import type { Vpc } from "./vpc";
import {
  all,
  ComponentResourceOptions,
  interpolate,
  jsonStringify,
  Output,
  output,
} from "@pulumi/pulumi";
import { RandomPassword } from "@pulumi/random";
import { elasticache, secretsmanager } from "@pulumi/aws";
import {
  type ComponentArgs,
  type LinkInclude,
  component,
  optional,
} from "../parts-component";
import { ifSet, mapArg, notAnExistingPart, plain, withDefault, onlyExisting, getArgs } from "../args";
import type { Input } from "../input";
import { VisibleError } from "../error";
import { firstVersion } from "../sst4";
import { toGBs } from "../size";
import { context } from "../contract";
import { subnetsAndSecurityGroupsOf } from "./helpers/vpc";
import {
  devValue,
  localPassword,
  localServerPane,
} from "./helpers/local-server";
import { secretField, tagOf } from "./helpers/secret";
import { permission } from "./permission";

const parts = {
  /**
   * The random password clients authenticate with. A serverless cache with
   * `password: false` or `public` has none.
   */
  authToken: optional(RandomPassword),
  /**
   * The Secrets Manager secret that stores the auth token of a cluster. Next to an
   * existing `cluster`, the auth token is read from the one given here, or from the one
   * the cluster is tagged with.
   */
  secret: optional(secretsmanager.Secret),
  /**
   * The version of the secret holding the current auth token.
   */
  secretVersion: optional(secretsmanager.SecretVersion),
  /**
   * The ElastiCache subnet group of a cluster.
   */
  subnetGroup: optional(elasticache.SubnetGroup),
  /**
   * The ElastiCache parameter group of a cluster.
   */
  parameterGroup: optional(elasticache.ParameterGroup),
  /**
   * The ElastiCache replication group. There's none when `serverless` is set.
   */
  cluster: optional(elasticache.ReplicationGroup),
  /**
   * The ElastiCache serverless cache, when `serverless` is set. It can't be one you
   * already have: SST can't find the password of a cache it didn't create.
   */
  serverlessCache: optional(elasticache.ServerlessCache),
  /**
   * The `default` user of a serverless cache, which has the password. It can't be one you
   * already have. A cache with `password: false` has none, and neither does a public cache:
   * it uses the `default.iam-user` that ElastiCache manages.
   */
  user: optional(elasticache.User),
  /**
   * The user group a serverless cache takes its passwords from. It can't be one you
   * already have. A cache with `password: false` has none, and neither does a public cache:
   * it uses the `default.iam-user-group` that ElastiCache manages.
   */
  userGroup: optional(elasticache.UserGroup),
};

// The user and the user group that ElastiCache manages for IAM authentication.
// A cache with a public endpoint only takes users that authenticate with IAM.
const IAM_USER = "default.iam-user";
const IAM_USER_GROUP = "default.iam-user-group";

export interface RedisArgs extends ComponentArgs<typeof parts> {
  /**
   * The Redis engine to use. The following engines are supported:
   *
   * - `"redis"`: The open-source version of Redis.
   * - `"valkey"`: [Valkey](https://valkey.io/) is a Redis-compatible in-memory key-value store.
   *
   * :::danger
   * Changing the engine will cause the database to be destroyed and recreated.
   * :::
   *
   * @default `"redis"`, or `"valkey"` with `serverless.public`
   */
  engine?: Input<"redis" | "valkey">;
  /**
   * The version of Redis.
   *
   * The default is `"7.1"` for the `"redis"` engine and `"7.2"` for the `"valkey"` engine.
   * With `serverless.public` it is `"9"`.
   *
   * Check out the [supported versions](https://docs.aws.amazon.com/AmazonElastiCache/latest/red-ug/supported-engine-versions.html).
   *
   * :::caution
   * Changing the version will cause the instance to restart on the next `sst deploy`,
   * causing downtime. Learn more about [upgrading databases](/docs/upgrade-aws-databases/).
   * :::
   *
   * @default `"7.1"` for Redis, `"7.2"` for Valkey, `"9"` with `serverless.public`
   * @example
   * ```js
   * {
   *   version: "6.2"
   * }
   * ```
   */
  version?: Input<string>;
  /**
   * The type of instance to use for the nodes of the Redis instance. Check out the [supported instance types](https://docs.aws.amazon.com/AmazonElastiCache/latest/red-ug/CacheNodes.SupportedTypes.html).
   *
   * :::caution
   * Changing the instance type will cause the instance to restart on the next `sst deploy`,
   * causing downtime. Learn more about [upgrading databases](/docs/upgrade-aws-databases/).
   * :::
   *
   * @default `"t4g.micro"`
   * @example
   * ```js
   * {
   *   instance: "m7g.xlarge"
   * }
   * ```
   */
  instance?: Input<string>;
  /**
   * Configure cluster mode for Redis.
   *
   * @default `{ nodes: 1 }`
   * @example
   * Disable cluster mode.
   * ```js
   * {
   *   cluster: false
   * }
   * ```
   */
  cluster?: Input<
    | boolean
    | {
        /**
         * The number of nodes to use for the Redis cluster.
         *
         * @default `1`
         * @example
         * ```js
         * {
         *   nodes: 4
         * }
         * ```
         */
        nodes: Input<number>;
      }
  >;
  /**
   * Key-value pairs that define custom parameters for the Redis's parameter group.
   * These values override the defaults set by AWS.
   *
   * @example
   * ```js
   * {
   *   parameters: {
   *     "maxmemory-policy": "noeviction"
   *   }
   * }
   * ```
   */
  parameters?: Input<Record<string, Input<string>>>;
  /**
   * Use [Amazon ElastiCache Serverless](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/WhatIs.serverless.html)
   * instead of a provisioned cluster. It scales with your usage and you pay for the data
   * stored and the compute you use.
   *
   * A serverless cache needs `version` 7 or later, which the defaults are. A lower `version`
   * fails with an error. Only the major part of `version` is used, so `"7.2"` is sent as `"7"`
   * and ElastiCache picks the minor version.
   *
   * When this is set, `instance`, `cluster` and `parameters` are ignored, and the subnet
   * group, parameter group and cluster aren't created, so their transforms don't run. Use
   * `transform.serverlessCache` instead. The password is set through an ElastiCache user
   * and user group that SST creates for the cache.
   *
   * This has to be a plain value, not an output: it decides which resources are created.
   *
   * :::danger
   * Turning this on or off for an existing Redis replaces it with a different kind of cache,
   * and its data is lost.
   * :::
   *
   * A serverless cache always uses TLS. By default SST also gives it a generated password for
   * the `default` user, like a provisioned cluster, so the linked resource has the same `host`,
   * `port`, `username` and `password`, and the code that connects to it doesn't change. Turn it
   * off with `password: false`.
   *
   * :::note
   * `Redis.get` only works with provisioned clusters.
   * :::
   *
   * With `public: true` the cache has a public endpoint and no VPC. It then uses IAM
   * authentication instead of a password.
   *
   * @default `false`
   * @example
   * Use the default limits.
   * ```js
   * {
   *   serverless: true
   * }
   * ```
   *
   * Give the cache a public endpoint, so it needs no VPC.
   * ```js
   * {
   *   serverless: {
   *     public: true
   *   }
   * }
   * ```
   *
   * Set your own limits. These cap how far the cache scales, and so what it can cost.
   * ```js
   * {
   *   serverless: {
   *     storage: { maximum: "100 GB" },
   *     ecpuPerSecond: { maximum: 50000 }
   *   }
   * }
   * ```
   */
  serverless?:
    | boolean
    | {
        /**
         * Give the cache a [public endpoint](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/serverless-public-endpoints-chapter.html),
         * so it can be reached over the internet and needs no VPC. Don't pass in a `vpc` with it.
         *
         * :::caution
         * A public cache is reachable from anywhere. IAM authentication is the only thing
         * that protects it, so be careful with who gets `elasticache:Connect` on it.
         * :::
         *
         * A public cache needs the `"valkey"` engine and `version` 9 or later. These are the
         * defaults when this is set, and another `engine` or a lower `version` fails with an
         * error.
         *
         * Every connection uses TLS 1.3 and IAM authentication, there is no password. So
         * `password` is off, and setting it to `true` fails with an error. Clients connect as
         * the `default.iam-user` that ElastiCache manages, with a short-lived token that's signed
         * with their AWS credentials as the password. SST creates no user or user group for it.
         *
         * Linked resources get `host`, `port`, `username` and `cacheName`, and the
         * `elasticache:Connect` permission for the cache. Use the `cacheName` to sign the token,
         * with [Valkey GLIDE](https://glide.valkey.io/) or the
         * [Developer Toolkit for ElastiCache](https://github.com/aws/developer-toolkit-elasticache).
         *
         * This has to be a plain value, not an output: it decides which resources are created.
         *
         * :::danger
         * This can't be changed for an existing cache. Turning it on or off replaces the cache,
         * and its data is lost.
         * :::
         *
         * @default `false`
         * @example
         * ```js
         * {
         *   serverless: {
         *     public: true
         *   }
         * }
         * ```
         */
        public?: boolean;
        /**
         * Protect the cache with a password. SST generates one for the `default` user and links
         * it as `password`, like a provisioned cluster. Without a password, anything that can
         * reach the cache inside the VPC can read and write it.
         *
         * Set this to `false` for a cache with no password. Then the link has `host`, `port` and
         * `username`, and no `password`.
         *
         * Linked resources get the password, and `sst shell` has it in `Resource.MyRedis.password`.
         *
         * With a password, the deploy role needs these ElastiCache actions, on top of the ones for
         * the cache: `elasticache:CreateUser`, `elasticache:DescribeUsers`, `elasticache:DeleteUser`,
         * `elasticache:CreateUserGroup`, `elasticache:DescribeUserGroups` and
         * `elasticache:DeleteUserGroup`. Changing a setting later may also call the matching
         * `Modify` actions.
         *
         * This has to be a plain value, not an output: it decides which resources are created.
         *
         * :::danger
         * Turning this on or off for an existing cache changes how clients connect, so apps
         * that were linked before have to be deployed again.
         * :::
         *
         * This is off with `public`, where the cache uses IAM authentication instead.
         *
         * @default `true`, or `false` with `public`
         */
        password?: boolean;
        /**
         * The amount of data the cache can store, in whole GB. A fraction is rounded up. A
         * `minimum` and a `maximum` have to be at least `1 GB`, and the `minimum` can't be above
         * the `maximum`.
         *
         * @default `{ maximum: "10 GB" }`
         * @example
         * ```js
         * {
         *   storage: { minimum: "1 GB", maximum: "100 GB" }
         * }
         * ```
         */
        storage?: Input<{
          /**
           * The smallest amount of storage the cache keeps available.
           */
          minimum?: Input<`${number} GB`>;
          /**
           * The most data the cache can store.
           */
          maximum?: Input<`${number} GB`>;
        }>;
        /**
         * The ElastiCache Processing Units (ECPU) the cache can use per second. A `minimum` and
         * a `maximum` have to be at least `1`, and the `minimum` can't be above the `maximum`.
         *
         * @default `{ maximum: 5000 }`
         * @example
         * ```js
         * {
         *   ecpuPerSecond: { minimum: 1000, maximum: 50000 }
         * }
         * ```
         */
        ecpuPerSecond?: Input<{
          /**
           * The smallest number of ECPUs per second the cache keeps available.
           */
          minimum?: Input<number>;
          /**
           * The most ECPUs per second the cache can use.
           */
          maximum?: Input<number>;
        }>;
      };
  /**
   * The VPC to use for the Redis instance. This is required, unless `serverless.public` is
   * set. A public serverless cache is not in a VPC, and passing one in fails with an error.
   *
   * @example
   * Create a `Vpc` component.
   *
   * ```js
   * const myVpc = new sst.aws.Vpc("MyVpc");
   * ```
   *
   * And pass it in. The cluster is in its private subnets.
   *
   * ```js
   * {
   *   vpc: myVpc
   * }
   * ```
   *
   * Or pass in a custom VPC configuration.
   *
   * ```js
   * {
   *   vpc: {
   *     subnets: ["subnet-0db7376a7ad4db5fd", "subnet-06fc7ee8319b2c0ce"],
   *     securityGroups: ["sg-0399348378a4c256c"]
   *   }
   * }
   * ```
   */
  vpc?:
    | Vpc
    | Input<{
        /**
         * A list of subnet IDs in the VPC to deploy the Redis instance in.
         */
        subnets: Input<Input<string>[]>;
        /**
         * A list of VPC security group IDs.
         */
        securityGroups: Input<Input<string>[]>;
      }>;
  /**
   * Configure how this component works in `sst dev`.
   *
   * By default, your Redis instance is deployed in `sst dev`. But if you want to instead
   * connect to a locally running Redis server, you can configure the `dev` prop.
   *
   * :::note
   * By default, this creates a new Redis ElastiCache instance even in `sst dev`.
   * :::
   *
   * This will skip deploying a Redis ElastiCache instance and link to the locally running
   * Redis server instead. `sst dev` shows what the local server has to be set up with, in a
   * pane of its own.
   *
   * This has to be a plain value, not an output: it decides whether the cluster is
   * deployed. The values inside it can be outputs.
   *
   * @example
   *
   * Setting the `dev` prop also means that any linked resources will connect to the right
   * Redis instance both in `sst dev` and `sst deploy`.
   *
   * ```ts
   * {
   *   dev: {
   *     host: "localhost",
   *     port: 6379
   *   }
   * }
   * ```
   */
  dev?: {
    /**
     * The host of the local Redis server to connect to when running in dev.
     * @default `"localhost"`
     */
    host?: Input<string>;
    /**
     * The port of the local Redis server when running in dev.
     * @default `6379`
     */
    port?: Input<number>;
    /**
     * The username of the local Redis server to connect to when running in dev.
     * @default `"default"`
     */
    username?: Input<string>;
    /**
     * The password of the local Redis server to connect to when running in dev.
     * @default No password
     */
    password?: Input<string>;
  };
}

/** What the rest of the app reads from the cluster, deployed or local. */
interface Connection {
  clusterId: Output<string>;
  host: Output<string>;
  port: Output<number>;
  username: Output<string>;
  /** A serverless cache with `password: false` or `public: true` has none. */
  password?: Output<string>;
  /** What a public cache's IAM token is signed with. Only a public cache has one. */
  cacheName?: Output<string>;
  /** What a linked resource is allowed to do with the cache. */
  include?: LinkInclude[];
}

/**
 * The `Redis` component lets you add a Redis cluster to your app using
 * [Amazon ElastiCache](https://docs.aws.amazon.com/AmazonElastiCache/latest/red-ug/WhatIs.html).
 *
 * It's built from parts, so every resource it creates can be transformed, is available in
 * `nodes`, and can be swapped for one you already have.
 *
 * @example
 *
 * #### Create the cluster
 *
 * ```js title="sst.config.ts"
 * const vpc = new sst.aws.Vpc("MyVpc");
 * const redis = new sst.aws.Redis("MyRedis", { vpc });
 * ```
 *
 * #### Create a serverless Redis
 *
 * You can also create a serverless Redis instance that automatically scales based on usage.
 * It connects with the same `username` and `password` as a provisioned Redis.
 *
 * ```js title="sst.config.ts"
 * const vpc = new sst.aws.Vpc("MyVpc");
 * const redis = new sst.aws.Redis("MyRedis", {
 *   vpc,
 *   serverless: true
 * });
 * ```
 *
 * Configure serverless limits.
 *
 * ```js title="sst.config.ts"
 * const redis = new sst.aws.Redis("MyRedis", {
 *   vpc,
 *   serverless: {
 *     storage: { maximum: "100 GB" },
 *     ecpuPerSecond: { maximum: 50000 }
 *   }
 * });
 * ```
 *
 * #### Create a public serverless cache
 *
 * A serverless cache can have a [public endpoint](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/serverless-public-endpoints-chapter.html).
 * Then it needs no VPC, and it's reachable from functions that aren't in one and from your
 * local machine in `sst dev`.
 *
 * ```js title="sst.config.ts"
 * const redis = new sst.aws.Redis("MyRedis", {
 *   serverless: {
 *     public: true
 *   }
 * });
 * ```
 *
 * A public cache is different from one in a VPC in a few ways.
 *
 * - It's not in a VPC, so don't pass in a `vpc`.
 * - It uses the Valkey engine, version 9 or later. That's the default here.
 * - It has no password. Every connection uses TLS 1.3 and
 *   [IAM authentication](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/connecting-public-endpoint.html),
 *   where the password is a short-lived token that's signed with AWS credentials.
 * - It can't be turned into a cache in a VPC later, or the other way around. Changing
 *   `public` replaces the cache.
 *
 * :::caution
 * A public cache is reachable from anywhere. IAM authentication is the only thing that
 * protects it.
 * :::
 *
 * #### Connect to a public cache
 *
 * Link the cache to a function. It doesn't need to be in a VPC.
 *
 * ```ts title="sst.config.ts" {3}
 * new sst.aws.Function("MyFunction", {
 *   handler: "index.handler",
 *   link: [redis]
 * });
 * ```
 *
 * The link gives the function the `elasticache:Connect` permission for the cache, and the
 * `cacheName` to sign a token with. Here we sign it with the
 * [Developer Toolkit for ElastiCache](https://github.com/aws/developer-toolkit-elasticache)
 * and connect with `ioredis`.
 *
 * ```ts title="index.ts" {5-8,19,20}
 * import { Resource } from "sst";
 * import { Cluster } from "ioredis";
 * import { generateIamAuthToken } from "@aws/developer-toolkit-elasticache";
 *
 * const token = await generateIamAuthToken({
 *   serverlessCacheName: Resource.MyRedis.cacheName,
 *   userId: Resource.MyRedis.username
 * });
 *
 * const client = new Cluster(
 *   [{
 *     host: Resource.MyRedis.host,
 *     port: Resource.MyRedis.port
 *   }],
 *   {
 *     dnsLookup: (address, callback) => callback(null, address),
 *     redisOptions: {
 *       tls: {},
 *       username: Resource.MyRedis.username,
 *       password: token
 *     }
 *   }
 * );
 * ```
 *
 * The `dnsLookup` makes `ioredis` connect to the nodes by their hostname, which is what the
 * TLS certificate is for.
 *
 * A token lasts 15 minutes. A connection that's open stays open, but a new one needs a token
 * that hasn't expired. So make a new client with a new token before then, every 10 minutes
 * or so.
 *
 * Or use [Valkey GLIDE](https://glide.valkey.io/), which signs the token and refreshes it.
 *
 * ```ts title="index.ts" {8-13}
 * import { Resource } from "sst";
 * import { GlideClusterClient, ServiceType } from "@valkey/valkey-glide";
 *
 * const client = await GlideClusterClient.createClient({
 *   addresses: [{ host: Resource.MyRedis.host, port: Resource.MyRedis.port }],
 *   useTLS: true,
 *   credentials: {
 *     username: Resource.MyRedis.username,
 *     iamConfig: {
 *       clusterName: Resource.MyRedis.cacheName,
 *       service: ServiceType.Elasticache,
 *       region: process.env.AWS_REGION!
 *     }
 *   }
 * });
 * ```
 *
 * GLIDE has a native binary, so install it in the function package with
 * [`nodejs.install`](/docs/component/aws/function/#nodejs-install).
 *
 * To connect from somewhere that isn't linked, allow `elasticache:Connect` on the cache and
 * on the `default.iam-user` user in its IAM policy.
 *
 * #### Link to a resource
 *
 * You can link your cluster to other resources, like a function or your Next.js app.
 *
 * ```ts title="sst.config.ts"
 * new sst.aws.Nextjs("MyWeb", {
 *   link: [redis],
 *   vpc
 * });
 * ```
 *
 * Once linked, you can connect to it from your function code.
 *
 * ```ts title="app/page.tsx" {1,6,7,12,13}
 * import { Resource } from "sst";
 * import { Cluster } from "ioredis";
 *
 * const client = new Cluster(
 *   [{
 *     host: Resource.MyRedis.host,
 *     port: Resource.MyRedis.port
 *   }],
 *   {
 *     redisOptions: {
 *       tls: { checkServerIdentity: () => undefined },
 *       username: Resource.MyRedis.username,
 *       password: Resource.MyRedis.password
 *     }
 *   }
 * );
 * ```
 *
 * #### Running locally
 *
 * By default, your Redis cluster is deployed in `sst dev`. But let's say you are running Redis
 * locally.
 *
 * ```bash
 * docker run \
 *   --rm \
 *   -p 6379:6379 \
 *   -v $(pwd)/.sst/storage/redis:/data \
 *   redis:latest
 * ```
 *
 * You can connect to it in `sst dev` by configuring the `dev` prop.
 *
 * ```ts title="sst.config.ts" {3-6}
 * const redis = new sst.aws.Redis("MyRedis", {
 *   vpc,
 *   dev: {
 *     host: "localhost",
 *     port: 6379
 *   }
 * });
 * ```
 *
 * This will skip deploying a Redis ElastiCache cluster and link to the locally running Redis
 * server instead.
 *
 * #### Switch from SST 4's `sst.aws.Redis`
 *
 * Keep the name, and `sst migrate` moves it. The cluster or serverless
 * cache you've deployed is kept, and so is its password.
 *
 * A few things work differently:
 *
 * - The deprecated `nodes` is gone. Where `cluster` isn't set, pass the same number as
 *   `cluster.nodes`. Where `cluster` or `serverless` is set, SST 4's `Redis` ignored it, so
 *   remove it. Either way nothing in AWS changes.
 * - A `transform.cluster` function is given what SST 4's `Redis` gave it: plain values for
 *   `clusterMode`, `numNodeGroups`, `replicasPerNodeGroup` and `automaticFailoverEnabled`,
 *   and outputs for `engine`, `engineVersion`, `nodeType` and `dataTieringEnabled`. Where
 *   `cluster` is an output, the first four are outputs too, where SST 4's `Redis` gave the
 *   values it resolved to: a function that reads one of them to decide what to set has to
 *   decide inside an `apply`, or from your own config.
 * - With `dev` set, SST 4's `Redis` created a component for the pane `sst dev` shows, in
 *   every deploy. SST 5's tells `sst dev` itself, so a deploy drops that component. It
 *   has nothing in AWS behind it.
 * - `nodes.cluster` is the cluster, not an output of it. `nodes.cluster` and
 *   `nodes.serverlessCache` are `undefined` when the other kind is deployed, where
 *   SST 4's `Redis` threw an error. `nodes` also has what else SST creates for the cache: a
 *   cluster's auth token, its secret, the subnet group and the parameter group, and a
 *   serverless cache's auth token, user and user group when it has a password. A serverless
 *   cache with `public` or with `password: false` has none of those three.
 * - If you set `tags` on the cluster with an object in `transform`, it keeps the tags SST
 *   sets next to yours. They're added back when you switch.
 * - SST 4's `Redis.v1` has no 5.0 form.
 *
 * ---
 *
 * ### Cost
 *
 * By default this component uses _On-demand nodes_ with a single `cache.t4g.micro` instance.
 *
 * The default `redis` engine costs $0.016 per hour. That works out to $0.016 x 24 x 30 or **$12 per month**.
 *
 * If the `valkey` engine is used, the cost is $0.0128 per hour. That works out to $0.0128 x 24 x 30 or **$9 per month**.
 *
 * Adjust this for the `instance` type and number of `cluster.nodes` you are using.
 *
 * With `serverless`, you pay for the data stored and the ECPUs used instead. A serverless cache
 * is billed for at least 1 GB of storage, even when idle, and setting a `minimum` raises that floor.
 * The `maximum` limits cap what it can cost. Check out the
 * [ElastiCache Serverless pricing](https://aws.amazon.com/elasticache/pricing/).
 *
 * A public endpoint doesn't cost extra. And without a VPC, there's no NAT gateway to pay for.
 *
 * The above are rough estimates for _us-east-1_, check out the
 * [ElastiCache pricing](https://aws.amazon.com/elasticache/pricing/) for more details.
 */
export class Redis extends component("sst:aws:Redis", parts) {
  /**
   * @internal
   * @deprecated SST 4's first version of the `Redis`, which SST 5 doesn't have.
   */
  static get v1(): never {
    return firstVersion("sst.aws.Redis");
  }

  private connection: Connection;

  constructor(name: string, args: RedisArgs, opts?: ComponentResourceOptions) {
    super(name, args, opts);

    const self = this;
    const owner = `the "${name}" Redis cluster`;

    // `sst.aws.Redis` also took the number of nodes as `nodes`, when neither
    // `cluster` nor `serverless` was set. Left in, it would be ignored and
    // the cluster resharded, so it's refused, with what keeps the cluster.
    const nodes = (args as { nodes?: unknown }).nodes;
    if (nodes !== undefined)
      throw new VisibleError(
        args.cluster !== undefined || args.serverless || nodes === 0
          ? `The "nodes" of ${owner} is gone, and sst.aws.Redis ignored it here. Remove it; nothing in AWS changes.`
          : `The "nodes" of ${owner} is "cluster.nodes" now. Pass the same number as "cluster: { nodes }"; nothing in AWS changes.`,
      );

    // A serverless cache takes its password from the user and the user group
    // it creates. One given in their place would leave the cache without the
    // password it links, and SST can't read the password of a cache it
    // didn't create.
    notAnExistingPart(
      args.existing,
      "serverlessCache",
      owner,
      `SST can't find the password of a serverless cache it didn't create. Link it with an "sst.Linkable" that has its endpoint and password.`,
    );
    for (const key of ["user", "userGroup"])
      notAnExistingPart(
        args.existing,
        key,
        owner,
        `A serverless cache's password is set through the "user" and the "userGroup" it creates. To set up its users yourself, set "serverless.password" to false and change the cache in "transform.serverlessCache".`,
      );
    // Given a cluster that's already deployed, it uses the secret with its
    // auth token, and creates nothing else
    if (args.existing?.cluster !== undefined)
      onlyExisting(args.existing, ["cluster", "secret"], owner);

    // In `sst dev`, a Redis server on the user's machine stands in for the
    // cluster, one that's already deployed too. This is the only place the
    // component handles dev mode.
    const dev = plain(args.dev, `The "dev" of ${owner}`);
    if (dev && context().dev) {
      this.runsLocally();
      this.connection = runLocally(dev);
      return;
    }

    // A cluster that's already deployed
    const existing = this.existingPart("cluster");
    if (existing) {
      this.connection = connectTo(existing, authTokenOf(existing));
      return;
    }

    const serverless = plain(args.serverless, `The "serverless" of ${owner}`);
    const serverlessOptions =
      serverless === true ? {} : serverless || undefined;
    // A public serverless cache has no VPC, and authenticates with IAM
    const isPublic =
      plain(
        serverlessOptions?.public,
        `The "serverless.public" of ${owner}`,
      ) === true;

    const engine = withDefault(args.engine, isPublic ? "valkey" : "redis");
    const version = mapArg(
      [engine, args.version],
      ([engine, v]) =>
        v ?? (isPublic ? "9" : engine === "redis" ? "7.1" : "7.2"),
    );

    if (isPublic && args.vpc)
      throw new VisibleError(
        `The "vpc" of ${owner} can't be used with "serverless.public": a public cache isn't in a VPC. Remove the "vpc".`,
      );
    if (serverlessOptions) {
      this.connection = createServerless(
        serverlessOptions,
        isPublic ? undefined : inVpc(),
      );
      return;
    }

    const vpc = inVpc();

    const instance = withDefault(args.instance, "t4g.micro");
    const clustered = mapArg(args.cluster, (v) => {
      if (v === false) return undefined;
      if (v === true || v === undefined) return { nodes: 1 };
      return v;
    });

    const authToken = this.part("authToken", {
      length: 32,
      special: true,
      overrideSpecial: "!&#$^<>-",
    }).result;

    const secret = this.part("secret", { recoveryWindowInDays: 0 });
    this.part("secretVersion", {
      secretId: secret.id,
      secretString: jsonStringify({ authToken }),
    });

    const subnetGroup = this.part("subnetGroup", {
      description: "Managed by SST",
      subnetIds: vpc.subnets,
    });

    const parameterGroup = this.part(
      "parameterGroup",
      {
        description: "Managed by SST",
        family: all([engine, version]).apply(([engine, version]) => {
          const majorVersion = version.split(".")[0];
          const defaultFamily = `${engine}${majorVersion}`;
          return (
            {
              redis4: "redis4.0",
              redis5: "redis5.0",
              redis6: "redis6.x",
            }[defaultFamily] ?? defaultFamily
          );
        }),
        parameters: all([args.parameters ?? {}, clustered]).apply(
          ([parameters, clustered]) => [
            {
              name: "cluster-enabled",
              value: clustered ? "yes" : "no",
            },
            ...Object.entries(parameters).map(([name, value]) => ({
              name,
              value,
            })),
          ],
        ),
      },
      {
        // Necessary for the parameter group to be deleted AFTER upgrading the instance.
        // This is either a Pulumi bug or an undocumented feature.
        deleteBeforeReplace: false,
      },
    );

    const cluster = this.part("cluster", {
      description: "Managed by SST",
      engine,
      engineVersion: version,
      nodeType: mapArg(instance, (v) => `cache.${v}`),
      dataTieringEnabled: mapArg(instance, (v) => v.startsWith("r6gd.")),
      port: 6379,
      clusterMode: mapArg(clustered, (v) => (v ? "enabled" : "disabled")),
      numNodeGroups: mapArg(clustered, (v) => (v ? v.nodes : undefined)),
      replicasPerNodeGroup: mapArg(clustered, (v) => (v ? 0 : undefined)),
      automaticFailoverEnabled: mapArg(clustered, (v) => (v ? true : undefined)),
      multiAzEnabled: false,
      applyImmediately: true,
      autoMinorVersionUpgrade: false,
      atRestEncryptionEnabled: true,
      transitEncryptionEnabled: true,
      transitEncryptionMode: "required",
      authTokenUpdateStrategy: "ROTATE",
      authToken,
      subnetGroupName: subnetGroup.name,
      parameterGroupName: parameterGroup.name,
      securityGroupIds: vpc.securityGroups,
      tags: {
        // The same value `sst.aws.Redis` writes, so either component can
        // reference a cluster the other created
        "sst:component-version": "2",
        "sst:ref:secret": secret.id,
      },
    });
    this.connection = connectTo(cluster, authToken);

    // A serverless cache in place of the cluster, with a password by default.
    // It takes the password from a user group, which needs a user named
    // "default". A public one has no VPC and no password: it takes the user
    // group ElastiCache manages for IAM authentication.
    function createServerless(
      options: Exclude<NonNullable<RedisArgs["serverless"]>, boolean>,
      vpc: ReturnType<typeof subnetsAndSecurityGroupsOf> | undefined,
    ): Connection {
      const withPassword = plain(
        options.password,
        `The "serverless.password" of ${owner}`,
      );
      if (isPublic && withPassword)
        throw new VisibleError(
          `The "serverless.password" of ${owner} can't be used with "serverless.public": a public cache uses IAM authentication and has no password. Remove "password".`,
        );
      const password =
        withPassword ?? !isPublic
          ? self.part("authToken", {
              length: 32,
              special: true,
              overrideSpecial: "!&#$^<>-",
            }).result
          : undefined;
      const userGroup = password
        ? self.part("userGroup", {
            // Named by SST: an empty id is filled in from the part's name
            userGroupId: "",
            engine,
            userIds: [
              self.part("user", {
                userId: "",
                userName: "default",
                engine,
                accessString: "on ~* +@all",
                authenticationMode: { type: "password", passwords: [password] },
              }).userId,
            ],
          })
        : undefined;

      const limits = serverlessLimits(owner, options);
      const cache = self.part("serverlessCache", {
        description: "Managed by SST",
        engine: mapArg(engine, (v) => {
          if (isPublic && v !== "valkey")
            throw new VisibleError(
              `The "engine" of ${owner} is "${v}". A serverless cache with "serverless.public" needs "valkey".`,
            );
          return v;
        }),
        majorEngineVersion: mapArg(version, (v) => {
          const major = v.split(".")[0];
          if (isPublic && parseInt(major) < 9)
            throw new VisibleError(
              `The "version" of ${owner} is "${v}". A serverless cache with "serverless.public" needs version 9 or later.`,
            );
          if (parseInt(major) < 7)
            throw new VisibleError(
              `The "version" of ${owner} is "${v}". A serverless cache needs version 7 or later.`,
            );
          return major;
        }),
        cacheUsageLimits: all([limits.storage, limits.ecpuPerSecond]).apply(
          ([storage, ecpu]) => ({
            dataStorage: {
              minimum: storage.minimum,
              maximum: storage.maximum,
              unit: "GB",
            },
            ecpuPerSeconds: [{ minimum: ecpu.minimum, maximum: ecpu.maximum }],
          }),
        ),
        ...(vpc
          ? {
              securityGroupIds: vpc.securityGroups,
              subnetIds: vpc.subnets,
              userGroupId: userGroup?.userGroupId,
            }
          : { connectionType: "public", userGroupId: IAM_USER_GROUP }),
        tags: { "sst:component-version": "2" },
      });

      return {
        clusterId: cache.id,
        username: output(isPublic ? IAM_USER : "default"),
        password,
        host: cache.endpoints.apply((endpoints) => {
          const address = endpoints?.[0]?.address;
          if (!address)
            throw new VisibleError(
              `The serverless cache of ${owner} has no endpoint address yet.`,
            );
          return address;
        }),
        port: cache.endpoints.apply(
          (endpoints) => endpoints?.[0]?.port ?? 6379,
        ),
        ...(isPublic
          ? {
              cacheName: cache.name,
              // Connecting with IAM authentication needs the cache and the user
              include: [
                permission({
                  actions: ["elasticache:Connect"],
                  resources: [
                    cache.arn,
                    cache.arn.apply((arn) =>
                      arn.replace(/:serverlesscache:.*$/, `:user:${IAM_USER}`),
                    ),
                  ],
                }),
              ],
            }
          : {}),
      };
    }

    // The subnets and security groups of the VPC the cache is in. Only a
    // public serverless cache isn't in one.
    function inVpc() {
      if (!args.vpc)
        throw new VisibleError(
          `The "${name}" Redis cluster needs a "vpc". Only a serverless cache with "serverless.public" works without one.`,
        );
      return subnetsAndSecurityGroupsOf(args.vpc, owner);
    }

    function connectTo(
      cluster: elasticache.ReplicationGroup,
      authToken: Output<string>,
    ): Connection {
      return {
        clusterId: cluster.id,
        username: output("default"),
        password: authToken,
        host: cluster.clusterEnabled.apply((enabled) =>
          enabled
            ? cluster.configurationEndpointAddress
            : cluster.primaryEndpointAddress,
        ),
        port: cluster.port.apply((v) => v!),
      };
    }

    // The auth token of a cluster that's already deployed: in the secret the
    // user gave, or in the one a cluster created by this component, or by
    // `sst.aws.Redis`, is tagged with
    function authTokenOf(cluster: elasticache.ReplicationGroup) {
      const secret = self.existingPart("secret");
      return secretField(
        secret
          ? secret.id
          : tagOf(
              cluster,
              "sst:ref:secret",
              `The "${name}" Redis cluster can't find its auth token: its cluster has no "sst:ref:secret" tag, which names the secret that holds it. Pass the secret in "existing.secret".`,
            ),
        "authToken",
        self,
      );
    }

    // What `sst dev` connects to, and the pane that says how the local server
    // has to be set up
    function runLocally(dev: NonNullable<RedisArgs["dev"]>): Connection {
      const local = {
        clusterId: output("placeholder"),
        host: devValue(dev.host, "localhost"),
        port: devValue(dev.port, 6379),
        username: devValue(dev.username, "default"),
        password: localPassword(dev.password, undefined),
      };

      self.report({
        dev: localServerPane(
          "Redis server",
          { username: local.username, password: local.password },
          interpolate`${local.host}:${local.port}`,
        ),
      });

      return local;
    }
  }

  /**
   * The ID of the Redis cluster, or of the serverless cache when `serverless` is set.
   * `Redis.get` only works with the ID of a cluster.
   */
  public get clusterId() {
    return this.connection.clusterId;
  }

  /**
   * The username to connect to the Redis cluster. This is `default.iam-user` for a serverless
   * cache with `public: true`.
   */
  public get username() {
    return this.connection.username;
  }

  /**
   * The password to connect to the Redis cluster. This is `undefined` for a serverless
   * cache with `password: false` or `public: true`.
   */
  public get password(): Output<string> | undefined {
    return this.connection.password;
  }

  /**
   * The name of the serverless cache, to sign an IAM authentication token with. This is only
   * set for a serverless cache with `public: true`, and is `undefined` otherwise.
   */
  public get cacheName(): Output<string> | undefined {
    return this.connection.cacheName;
  }

  /**
   * The host to connect to the Redis cluster.
   */
  public get host() {
    return this.connection.host;
  }

  /**
   * The port to connect to the Redis cluster.
   */
  public get port() {
    return this.connection.port;
  }

  /**
   * Linking a cluster gives the linked resource its host, port, username and
   * password, if it has one. A public serverless cache gives its `cacheName` in
   * place of a password, and lets the resource connect with IAM authentication.
   */
  public link() {
    return {
      properties: {
        host: this.host,
        port: this.port,
        username: this.username,
        ...(this.password ? { password: this.password } : {}),
        ...(this.cacheName ? { cacheName: this.cacheName } : {}),
      },
      include: this.connection.include,
    };
  }

  /**
   * Reference an existing Redis cluster with the given cluster name. This is useful when you
   * create a Redis cluster in one stage and want to share it in another. It avoids having to
   * create a new Redis cluster in the other stage.
   *
   * :::tip
   * You can use the `static get` method to share Redis clusters across stages.
   * :::
   *
   * :::caution
   * This only works with a provisioned cluster. The `clusterId` of a cache created with
   * `serverless` can't be used here: it fails with an error that says the cluster can't
   * be found.
   * :::
   *
   * @param name The name of the component.
   * @param clusterId The id of the existing Redis cluster.
   * @param opts Resource options.
   *
   * @example
   * Imagine you create a cluster in the `dev` stage. And in your personal stage `frank`,
   * instead of creating a new cluster, you want to share the same cluster from `dev`.
   *
   * ```ts title="sst.config.ts"
   * const redis = $app.stage === "frank"
   *   ? sst.aws.Redis.get("MyRedis", "app-dev-myredis")
   *   : new sst.aws.Redis("MyRedis", { vpc });
   * ```
   *
   * Here `app-dev-myredis` is the ID of the cluster created in the `dev` stage.
   * You can find this by outputting the cluster ID in the `dev` stage.
   *
   * ```ts title="sst.config.ts"
   * return {
   *   cluster: redis.clusterId
   * };
   * ```
   */
  public static get(
    name: string,
    clusterId: Input<string>,
    opts?: ComponentResourceOptions,
  ) {
    return new Redis(
      name,
      getArgs({ existing: { cluster: clusterId } }) as RedisArgs,
      opts,
    );
  }
}

/**
 * The usage limits of a serverless cache, checked: storage in whole GB, 10 at
 * most by default, and ECPUs per second, 5,000 at most by default. They can be
 * outputs, so they're read once known.
 */
function serverlessLimits(
  owner: string,
  options: Exclude<NonNullable<RedisArgs["serverless"]>, boolean>,
) {
  return {
    storage: output(options.storage)
      .apply((v) => all([v?.minimum, v?.maximum]))
      .apply(([min, max]) => {
        const minimum = min ? Math.ceil(toGBs(min)) : undefined;
        const maximum = max ? Math.ceil(toGBs(max)) : 10;
        checkRange(owner, "storage", "GB", minimum, maximum, !max);
        return { minimum, maximum };
      }),
    ecpuPerSecond: output(options.ecpuPerSecond)
      .apply((v) => all([v?.minimum, v?.maximum]))
      .apply(([min, max]) => {
        const minimum = min;
        const maximum = max ?? 5000;
        checkRange(
          owner,
          "ecpuPerSecond",
          "",
          minimum,
          maximum,
          max === undefined,
        );
        return { minimum, maximum };
      }),
  };
}

function checkRange(
  owner: string,
  key: string,
  unit: string,
  minimum: number | undefined,
  maximum: number,
  maximumIsDefault: boolean,
) {
  const suffix = unit ? ` ${unit}` : "";
  for (const [limit, value] of [
    ["minimum", minimum],
    ["maximum", maximum],
  ] as const) {
    if (value !== undefined && value < 1)
      throw new VisibleError(
        `The "serverless.${key}.${limit}" of ${owner} is ${value}${suffix}. It has to be at least 1${suffix}.`,
      );
  }
  if (minimum !== undefined && minimum > maximum)
    throw new VisibleError(
      `The "serverless.${key}.minimum" of ${owner} (${minimum}${suffix}) is above its "serverless.${key}.maximum" (${maximum}${suffix}${maximumIsDefault ? ", the default" : ""}). Set a "maximum" that is at least the "minimum".`,
    );
}
