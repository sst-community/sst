import fs from "fs";
import path from "path";
import crypto from "crypto";
import archiver from "archiver";
import { glob } from "glob";
import {
  ComponentResourceOptions,
  type Output,
  all,
  asset,
  interpolate,
  output,
  secret,
} from "@pulumi/pulumi";
import {
  cloudfront,
  cloudwatch,
  getCallerIdentityOutput,
  getPartitionOutput,
  getRegionOutput,
  iam,
  lambda,
  lambdaweb,
  s3,
} from "@pulumi/aws";
import {
  type ComponentArgs,
  component,
  many,
  named,
  optional,
} from "../parts-component";
import { type DevReport, context, devStub } from "../contract";
import type { Prettify } from "../component";
import { perRun } from "../../util/lazy";
import { Link } from "../link";
import type { Input } from "../input";
import { VisibleError } from "../error";
import { physicalName } from "../naming";
import { DurationMinutes, toSeconds } from "../duration";
import {
  notAnExistingPart,
  plain,
  plainDeep,
  withoutDependencies,
} from "../args";
import { callBinary } from "../rpc/binary";
import { inlinePolicies, noPermissionsFor } from "./helpers/iam";
import { createLinkPolicies } from "./helpers/link-policies";
import { type RouteArgs, routeOf } from "./helpers/router";
import { KvKeys } from "./resources/kv-keys";
import { KvRoutesUpdate } from "./resources/kv-routes-update";
import { linkEncryptionKey } from "./helpers/function-shared";
import { RETENTION } from "./logging";
import { Permission, permission } from "./permission";
import type { FunctionArgs } from "./function";
import type { Vpc } from "./vpc";
import { privateNetworkOf } from "./helpers/vpc";
import { Cdn, type CdnDomainArgs, cdnDomain } from "./cdn";

const parts = {
  /**
   * The CloudWatch log group the web function writes to.
   */
  logGroup: cloudwatch.LogGroup,
  /**
   * The log group Lambda writes to in the endpoint's HomeRegion, named after `logGroup`
   * with `.local` added. Its name and retention follow `logGroup`'s. Not created in `sst
   * dev`, unless `dev.live` is set or `dev` is `false`.
   */
  localLogGroup: cloudwatch.LogGroup,
  /**
   * The IAM role the web function runs with. In `sst dev`, the CLI assumes it to run
   * `dev.command`.
   *
   * A role you pass in `existing` is used as it is: your links' permissions aren't added
   * to it. It has to let the web function write to the log groups, and in `sst dev` trust
   * your AWS account for `dev.command` to run as it. With `dev.live`, it also has to let
   * the bridge use AppSync, which it reaches `sst dev` through.
   */
  role: iam.Role,
  /**
   * The managed policy of each group in `linkPermissions.managed`, by the group's name.
   */
  linkPolicy: many(iam.Policy),
  /**
   * What attaches each group's policy in `linkPermissions.managed` to the role, by the
   * group's name.
   */
  linkPolicyAttachment: many(iam.RolePolicyAttachment),
  /**
   * The S3 bucket the code is uploaded to. Lambda reads a revision's code by its version,
   * so the bucket is versioned, and only the web function's revisions can read it.
   */
  codeBucket: s3.Bucket,
  /**
   * The code bucket's versioning.
   */
  versioning: named(s3.BucketVersioning, "CodeVersioning"),
  /**
   * What blocks public access to the code bucket.
   */
  codePublicAccessBlock: s3.BucketPublicAccessBlock,
  /**
   * The zip of the code, under a key made from its hash, so a change uploads a new one.
   */
  codeObject: named(s3.BucketObjectv2, "Code"),
  /**
   * The web function. Its revision runs the code.
   */
  function: lambdaweb.Function,
  /**
   * The code bucket's policy, which lets the web function's revisions read the code.
   */
  codeBucketPolicy: s3.BucketPolicy,
  /**
   * The revision that runs the code, with its settings. A revision can't be changed, so
   * new code or settings replace it: the new one is created, the endpoint moves to it,
   * and the old one is deleted.
   */
  revision: lambdaweb.FunctionRevision,
  /**
   * The HTTPS endpoint, which sends every request to the revision.
   */
  endpoint: lambdaweb.FunctionEndpoint,
  /**
   * The IAM role Lambda uses to create the network connector's network interfaces in the
   * VPC. Only created when `vpc` is set, with the connector.
   */
  operatorRole: optional(iam.Role),
  /**
   * The Lambda network connector the revision sends its outbound traffic through.
   * Created when `vpc` is set, and not in `sst dev` unless `dev` is `false`.
   */
  networkConnector: optional(lambda.CoreNetworkConnector),
  /**
   * The origin access control the distribution signs its requests to the endpoint with.
   * Only created with `domain`.
   */
  originAccessControl: optional(cloudfront.OriginAccessControl),
  /**
   * The distribution's cache policy. Nothing is cached unless the server sends
   * `Cache-Control`. Only created with `domain`.
   */
  cachePolicy: optional(cloudfront.CachePolicy),
  /**
   * The CloudFront function that passes the viewer's host to the server in
   * `X-Forwarded-Host`. Only created with `domain`.
   */
  requestFunction: optional(cloudfront.Function),
  /**
   * The CloudFront distribution in front of the endpoint, which serves the custom domain.
   * Only created with `domain`, and in `sst dev` only with `dev.live` or `dev: false`.
   */
  cdn: optional(Cdn),
  /**
   * The web function's resource policy, which grants the distribution permission to
   * invoke the endpoint: its own with `domain`, or its router's with `router`. SST owns
   * it: to let other callers in, add statements to it with `transform.resourcePolicy`.
   */
  resourcePolicy: optional(lambdaweb.ResourcePolicy),
  /**
   * What the router needs to know to reach the endpoint, stored in the router's key
   * value store. Created with `router`, and in `sst dev` only with `dev.live` or
   * `dev: false`. When the router created the store, it's deleted together with the
   * store: removing both doesn't take it out of the store first.
   */
  routeKey: optional(KvKeys),
  /**
   * The entry for the endpoint in the router's list of routes. Created with `router`,
   * and in `sst dev` only with `dev.live` or `dev: false`. Deleted together with the
   * store, like `routeKey`.
   */
  routesUpdate: optional(KvRoutesUpdate),
};

export interface WebFunctionArgs extends ComponentArgs<typeof parts> {
  /**
   * The file that starts an HTTP server, relative to the project root. It doesn't need
   * to export a Lambda handler. Listen on the host and port in
   * `process.env.AWS_LAMBDA_HTTP_ENDPOINT`.
   *
   * SST bundles this file with esbuild. When `bundle` is set, this is instead a JavaScript
   * file relative to that directory, and SST doesn't bundle it.
   * Source files with different supported JavaScript or TypeScript extensions must use
   * distinct basenames in the same directory to avoid ambiguous file resolution.
   *
   * It's what the code is built from, so it has to be a plain value.
   * @example
   * ```js
   * {
   *   entrypoint: "src/server.ts"
   * }
   * ```
   */
  entrypoint: string;
  /**
   * An existing directory containing your deployment package. The `entrypoint` must be
   * inside it. Native dependencies must be built for Linux Arm64. SST writes the web
   * function's encrypted links to `.sst/<name>/resource.enc` inside the bundle and
   * includes only that managed file, excluding other functions' `.sst` directories.
   *
   * It's what the code is built from, so it has to be a plain value.
   * @default The entrypoint is bundled with esbuild.
   * @example
   * ```js
   * {
   *   bundle: "packages/api/dist",
   *   entrypoint: "server.mjs"
   * }
   * ```
   */
  bundle?: string;
  /**
   * Environment variables available to your server. Lambda's `AWS_LAMBDA_*` variables
   * and SST's `SST_RESOURCE_*` link variables can't be overridden.
   * Values are stored as Pulumi secrets. Empty values are rejected.
   * All keys and values, including SST's managed values, must fit in 32 KiB. Linked
   * resource properties are encrypted in the deployment package and don't use this limit.
   * @default `{}`
   * @example
   * ```js
   * {
   *   environment: {
   *     NODE_ENV: "production"
   *   }
   * }
   * ```
   */
  environment?: FunctionArgs["environment"];
  /**
   * [Link resources](/docs/linking/) to your server. Their properties are available
   * through `Resource` from the [SDK](/docs/reference/sdk/), and their permissions are
   * added to the role it creates. Deployed links use the same encrypted `resource.enc` format and
   * stage key as `Function`.
   * @default `[]`
   * @example
   * ```js
   * {
   *   link: [bucket, secret]
   * }
   * ```
   */
  link?: FunctionArgs["link"];
  /**
   * Permissions added to the role, in addition to linked resources'.
   * @default `[]`
   * @example
   * ```js
   * {
   *   permissions: [
   *     { actions: ["ses:SendEmail"], resources: [identity.arn] }
   *   ]
   * }
   * ```
   */
  permissions?: FunctionArgs["permissions"];
  /**
   * Move the grants of selected linked resources into named customer-managed IAM
   * policies, keeping the `Resource` bindings of every resource in `link`. This works
   * as it does in `Function`. It has to be a plain value, and so do its group names.
   *
   * A role's inline policies share IAM's 10,240-character limit. A web function that
   * links many resources can go over it. Each named group here becomes one managed
   * policy, attached to the execution role. Other linked grants, `permissions`, and the
   * grants SST adds for logs and `sst dev` stay inline. By default, all linked grants
   * stay inline.
   *
   * Use stable names made of letters and numbers, and the same resource objects as in
   * `link`. A resource can be in only one group. Policies aren't shared between
   * functions.
   *
   * Each group is limited to IAM's 6,144 characters per managed policy. If a group's
   * ARNs aren't known until deploy, it's checked at deploy, after the resources it
   * links have been created. Split a large group into smaller named groups. A role can
   * have 20 managed policies attached by default, adjustable up to 25.
   *
   * To switch without a gap in permissions, use two deploys.
   *
   * - **To opt in:** add the option with `retainInline: true` and deploy, so the
   *   managed policies are attached while the inline grants stay. Then remove
   *   `retainInline` and deploy.
   * - **To opt out:** set `retainInline: true` and deploy, then remove the option
   *   and deploy.
   * - **To move resources between groups:** do the same, with `retainInline: true`
   *   during the deploy that changes the groups.
   *
   * Each policy is attached with its own `aws.iam.RolePolicyAttachment`, so a policy
   * the app attaches to `nodes.role` the same way stays attached. It can't be used with
   * `managedPolicyArns` in `transform.role`, as a role that sets that list detaches
   * every policy not in it, nor with a role in `existing`, which is used as it is.
   *
   * The deploy role needs permission to create, update and delete IAM managed policies,
   * and to attach them to and detach them from roles.
   *
   * @default All linked grants are inline.
   * @example
   * ```js
   * {
   *   link: [jobs, events, realtime],
   *   linkPermissions: {
   *     managed: { Queues: [jobs, events] }
   *   }
   * }
   * ```
   */
  linkPermissions?: FunctionArgs["linkPermissions"];
  /**
   * Configure esbuild and dependencies, as with `Function`. When `sourcemap` is `true`,
   * source maps are included in the deployment package; they aren't uploaded separately
   * for the logs of SST's functions.
   *
   * It's what the code is built from, so it has to be a plain value.
   * @default `{ minify: true, format: "esm" }`
   * @example
   * ```js
   * {
   *   nodejs: {
   *     install: ["pg"],
   *     sourcemap: true
   *   }
   * }
   * ```
   */
  nodejs?: FunctionArgs["nodejs"];
  /**
   * Copy additional files into the deployment package, as with `Function`. SST's
   * managed resource file can't be replaced by a copied file.
   *
   * It's what the code is built from, so it has to be a plain value.
   * @default `[]`
   * @example
   * ```js
   * {
   *   copyFiles: [{ from: "assets", to: "public" }]
   * }
   * ```
   */
  copyFiles?: FunctionArgs["copyFiles"];
  /**
   * The time allowed for each request, between 3 and 900 seconds.
   * @default `"30 seconds"`
   * @example
   * ```js
   * {
   *   timeout: "2 minutes"
   * }
   * ```
   */
  timeout?: Input<DurationMinutes>;
  /**
   * Concurrent requests handled by each execution environment, between 1 and 128.
   * Your server must safely handle overlapping requests.
   * @default `64`
   * @example
   * ```js
   * {
   *   maxConcurrencyPerEnvironment: 32
   * }
   * ```
   */
  maxConcurrencyPerEnvironment?: Input<number>;
  /**
   * Optional endpoint limits. Omitting a limit removes a previously configured limit.
   * Account quotas still apply.
   * @default No limits of the web function's own.
   * @example
   * ```js
   * {
   *   scaling: {
   *     maxEnvironments: 20,
   *     rateLimit: 1000
   *   }
   * }
   * ```
   */
  scaling?: Input<{
    /**
     * The maximum execution environments, between 2 and 10000.
     * @default The account's service limit.
     * @example
     * ```js
     * {
     *   scaling: {
     *     maxEnvironments: 20
     *   }
     * }
     * ```
     */
    maxEnvironments?: Input<number>;
    /**
     * Requests per second: 0, 100 through 1000 in increments of 100, or 2000 through
     * 10000 in increments of 1000. 0 rejects new requests. Regional limits may differ.
     * @default The account's service limit.
     * @example
     * ```js
     * {
     *   scaling: {
     *     rateLimit: 1000
     *   }
     * }
     * ```
     */
    rateLimit?: Input<number>;
  }>;
  /**
   * Configure authorization for the HTTPS endpoint.
   * @default `{ authorization: "none" }`, or `{ authorization: "iam" }` with `domain` or `router`
   * @example
   * ```js
   * {
   *   url: {
   *     authorization: "iam"
   *   }
   * }
   * ```
   */
  url?: Input<{
    /**
     * `none` lets your application handle authorization. `iam` requires SigV4-signed
     * requests and the `lambda:InvokeWebFunctionEndpoint` permission. IAM requests must
     * include `X-Amz-Content-SHA256`, including the empty-payload hash for bodyless
     * requests.
     *
     * With `domain` or `router`, the endpoint takes `iam`, so CloudFront signs its
     * requests with origin access control. `"none"` can't be set with `domain` or
     * `router`.
     * @default `"none"`, or `"iam"` with `domain` or `router`
     * @example
     * ```js
     * {
     *   url: {
     *     authorization: "iam"
     *   }
     * }
     * ```
     */
    authorization?: Input<"none" | "iam">;
  }>;
  /**
   * Serve the server from a custom domain, through a CloudFront distribution in front of
   * the endpoint. A web function's endpoint doesn't take a custom domain itself.
   *
   * Domains hosted on Route 53, Cloudflare and Vercel are managed for you. For another
   * provider, pass in a `cert` that validates the domain, and add the DNS records
   * yourself. The certificate has to be in `us-east-1`, as CloudFront requires.
   *
   * The distribution calls the endpoint with origin access control: the endpoint takes
   * `iam` authorization, and the web function's resource policy grants this distribution
   * permission to invoke it. Other callers can still reach the endpoint's own domain,
   * `endpointUrl`, with SigV4-signed requests and the `lambda:InvokeWebFunctionEndpoint`
   * permission. Through the custom domain, clients don't sign requests or send
   * `X-Amz-Content-SHA256`, and your application's own `Authorization` header reaches
   * your server.
   *
   * The distribution doesn't cache a response unless your server sends `Cache-Control`.
   * The cache key has the `Authorization` header, the cookies and the query string. Your
   * server gets the viewer's host in `X-Forwarded-Host`. CloudFront waits up to 60
   * seconds for a response, even if `timeout` is longer: to wait longer, request a quota
   * increase and set the origin's `originReadTimeout` with `transform.cdn`.
   *
   * Requests can fail with `403` for a few minutes after the first deploy, until the
   * distribution is deployed. In `sst dev`, while your server runs locally, no
   * distribution is created and `url` is the local server's. With `dev.live`, the
   * distribution is created as in a deploy, and `url` is the domain's, which sends its
   * requests through the endpoint to your local server.
   *
   * It has to be a plain value: it decides whether the distribution is created.
   *
   * @example
   *
   * By default, the domain is taken to be hosted on Route 53.
   *
   * ```js
   * {
   *   domain: "api.example.com"
   * }
   * ```
   *
   * For a domain hosted on Cloudflare.
   *
   * ```js
   * {
   *   domain: {
   *     name: "api.example.com",
   *     dns: sst.cloudflare.dns()
   *   }
   * }
   * ```
   *
   * For a domain whose DNS you manage yourself, pass in a validated certificate from
   * `us-east-1`, and point a record at the distribution.
   *
   * ```js
   * {
   *   domain: {
   *     name: "api.example.com",
   *     dns: false,
   *     cert: "arn:aws:acm:us-east-1:112233445566:certificate/3a958790-8878-4cdc-a396-06d95064cf63"
   *   }
   * }
   * ```
   *
   * SST owns the web function's resource policy. To let other callers in, add statements
   * to it with `transform.resourcePolicy`, keeping the distribution's, rather than
   * creating another `ResourcePolicy`, which would replace this one.
   *
   * ```js
   * {
   *   transform: {
   *     resourcePolicy: (args) => {
   *       args.policy = $resolve([args.policy]).apply(([policy]) => {
   *         const document = JSON.parse(policy);
   *         document.Statement.push({
   *           Effect: "Allow",
   *           Principal: { AWS: "arn:aws:iam::123456789012:root" },
   *           Action: "lambda:InvokeWebFunctionEndpoint",
   *           Resource: "*"
   *         });
   *         return JSON.stringify(document);
   *       });
   *     }
   *   }
   * }
   * ```
   */
  domain?: string | Prettify<CdnDomainArgs>;
  /**
   * Serve the web function through a shared `Router`, in place of a CloudFront
   * distribution of its own with `domain`. It has to be a plain value, and so does its
   * `instance`.
   *
   * Use this for preview or personal stages that should reuse a permanent stage's Router
   * (with `Router.get`), so deploys stay fast and hostnames stay stable under a wildcard
   * like `*.dev.example.com`.
   *
   * It can't be set together with `domain`. The endpoint takes IAM authorization. The
   * route always signs with CloudFront's origin access control, with `always-amz-auth`,
   * so the Router doesn't need `protection: "oac"` for it. A Router with
   * `protection: "oac-with-edge-signing"` can't be used, because CloudFront refuses
   * Lambda@Edge origin triggers on web function origins with origin access control.
   *
   * The Router's cache policy has to key on the `Authorization` header, so that a
   * response that your server lets CloudFront cache isn't served to a caller with
   * another `Authorization`. A Router does from the version of SST that tags its
   * distribution `sst:ref:forwards-authorization`. For a Router that an older version
   * deployed, deploy the stage that owns it again. Until then, a web function that sets
   * `router` fails with an error that says so. Other stages that reference the Router
   * with `Router.get`, and routes that don't use `router`, aren't affected.
   *
   * The Router waits for the function's [`timeout`](#timeout) for a response, up to 60
   * seconds, as the distribution that `domain` creates does. Without that, a Router
   * waits 20 seconds. A `readTimeout` on `router` takes precedence.
   *
   * In `sst dev`, while your server runs locally, the route isn't written and `url` is
   * the local server's. With `dev.live`, the route is written as in a deploy, and `url`
   * is the router's, which sends its requests through the endpoint to your local server.
   *
   * :::caution
   * The Router's cache key leaves out cookies, which the distribution that `domain`
   * creates includes. If your server sends `Cache-Control` for a response that depends
   * on a cookie, CloudFront can serve it to another user. Send `Cache-Control: private`
   * or `no-store` for those responses.
   * :::
   *
   * The deploy role needs permission to update the Router's CloudFront key-value store
   * (`cloudfront-keyvaluestore`), and to create the web function's resource policy.
   *
   * @example
   *
   * ```ts title="sst.config.ts"
   * const router = new sst.aws.Router("MyRouter", {
   *   domain: {
   *     name: "dev.example.com",
   *     aliases: ["*.dev.example.com"],
   *   },
   *   protection: "oac",
   * });
   *
   * new sst.aws.WebFunction("Api", {
   *   entrypoint: "src/server.ts",
   *   router: {
   *     instance: router,
   *     domain: `${$app.stage}.dev.example.com`,
   *   },
   * });
   * ```
   */
  router?: RouteArgs;
  /**
   * Configure the log groups.
   * @default `{ retention: "1 month", applicationLogLevel: "INFO", systemLogLevel: "INFO" }`
   * @example
   * ```js
   * {
   *   logging: {
   *     retention: "1 week",
   *     applicationLogLevel: "WARN"
   *   }
   * }
   * ```
   */
  logging?: Input<{
    /**
     * How long both log groups keep the logs.
     * @default `"1 month"`
     * @example
     * ```js
     * {
     *   logging: {
     *     retention: "1 week"
     *   }
     * }
     * ```
     */
    retention?: Input<keyof typeof RETENTION>;
    /**
     * The minimum application log level Lambda collects.
     * @default `"INFO"`
     * @example
     * ```js
     * {
     *   logging: {
     *     applicationLogLevel: "WARN"
     *   }
     * }
     * ```
     */
    applicationLogLevel?: Input<
      "TRACE" | "DEBUG" | "INFO" | "WARN" | "ERROR" | "FATAL"
    >;
    /**
     * The minimum level of Lambda's own logs.
     * @default `"INFO"`
     * @example
     * ```js
     * {
     *   logging: {
     *     systemLogLevel: "WARN"
     *   }
     * }
     * ```
     */
    systemLogLevel?: Input<"DEBUG" | "INFO" | "WARN">;
  }>;
  /**
   * Send your server's outbound traffic through the private subnets of a VPC, so it can
   * reach private resources, like a database.
   *
   * Requests still come in through the HTTPS endpoint. Only outbound traffic goes through
   * the VPC, and it reaches the internet only through the VPC's NAT. Let the resources
   * your server calls take traffic from the security groups you give.
   *
   * This creates a Lambda network connector, which each revision is created with. Creating
   * it takes about 5 minutes. Adding, changing or removing `vpc` makes a new revision. In
   * `sst dev`, unless `dev` is `false`, your server runs locally and no connector is
   * created, so it reaches the VPC only through `sst tunnel`. That's so with `dev.live`
   * too, as the bridge deployed in place of your code doesn't need one.
   *
   * @example
   * Create a `Vpc` component, with a NAT if your server needs the internet.
   *
   * ```js title="sst.config.ts"
   * const myVpc = new sst.aws.Vpc("MyVpc", { nat: "ec2" });
   * ```
   *
   * And pass it in.
   *
   * ```js
   * {
   *   vpc: myVpc
   * }
   * ```
   *
   * Or pass in the subnets and security groups of an existing VPC.
   *
   * ```js
   * {
   *   vpc: {
   *     privateSubnets: ["subnet-0b6a2b73896dc8c4c", "subnet-021389ebee680c2f0"],
   *     securityGroups: ["sg-0399348378a4c256c"]
   *   }
   * }
   * ```
   */
  vpc?:
    | Vpc
    | Input<{
        /**
         * A list of VPC security group IDs.
         */
        securityGroups: Input<Input<string>[]>;
        /**
         * A list of VPC subnet IDs.
         */
        privateSubnets: Input<Input<string>[]>;
      }>;
  /**
   * Run your server locally in `sst dev`, in a pane of its own. By default no web
   * function is deployed. The command is given the links, the environment variables, AWS
   * credentials for the role, and `AWS_LAMBDA_HTTP_ENDPOINT` from `dev.url`.
   *
   * Set `live` to deploy the web function too, with a bridge that sends its requests to
   * your local server, so you can test the real integration.
   *
   * Set `false` to deploy the web function with your code in `sst dev`, as in a deploy,
   * with no local server. The role trusts your AWS account only while the server runs
   * locally.
   *
   * It decides which resources are created, so it has to be a plain value.
   * @default Runs locally in `sst dev`.
   * @example
   * ```js
   * {
   *   dev: {
   *     command: "tsx watch src/server.ts",
   *     url: "http://localhost:3000"
   *   }
   * }
   * ```
   */
  dev?:
    | false
    | {
        /**
         * A command that starts your server. Node.js 24 can run erasable TypeScript
         * syntax; for other TypeScript features, set a command such as
         * `"tsx watch src/server.ts"`.
         * @default `"node --watch ENTRYPOINT"`
         * @example
         * ```js
         * {
         *   dev: {
         *     command: "tsx watch src/server.ts"
         *   }
         * }
         * ```
         */
        command?: Input<string>;
        /**
         * The directory to run the command in, relative to the project root.
         * @default The bundle directory, or the project root.
         * @example
         * ```js
         * {
         *   dev: {
         *     directory: "packages/api"
         *   }
         * }
         * ```
         */
        directory?: Input<string>;
        /**
         * The local server's URL. Without `live`, it's what `url` gives in `sst dev`, with
         * its path and query. With `live`, `url` is the endpoint's, or the domain's.
         * `AWS_LAMBDA_HTTP_ENDPOINT` uses only the hostname and port, since an HTTP
         * listener can't bind to a URL path.
         * @default `"http://localhost:8080"`
         * @example
         * ```js
         * {
         *   dev: {
         *     url: "http://localhost:3000"
         *   }
         * }
         * ```
         */
        url?: Input<string>;
        /**
         * Deploy the web function in `sst dev` too, with a bridge in place of your code,
         * so its real HTTPS endpoint sends each request to your local server at `url` and
         * streams the response back. Use it to test the real integration: IAM
         * authorization, callers in AWS, webhooks, and anything else that needs the
         * endpoint. `url` and the links to this component are then the endpoint's, or with
         * `domain` the domain's. It only applies in `sst dev`; a deploy runs your code.
         *
         * Your server still runs locally, with the same links, environment and role. The
         * web function, its revision, endpoint, code bucket and log groups are created as
         * in a deploy, and billed as such. The bridge is the same on every deploy, so it
         * doesn't make a new revision while you work.
         *
         * Requests go to the scheme, host and port of `url`, with the request's path and
         * query; a path in `url` isn't used. While `sst dev` isn't running, the endpoint
         * answers with a `503` after 5 seconds. Once `sst dev` has a request, the
         * function's `timeout` limits it, as in a deploy. If `sst dev` stops answering it,
         * as when it exits, the request gets a `504` after 20 seconds.
         *
         * The endpoint takes the same `url.authorization` as in a deploy. With the default,
         * `none`, anyone with its URL can send requests to your local server, which runs
         * with the role's permissions, as your deployed code would. In `sst dev` the role
         * trusts your AWS account, so your local server can use it, as a `Function`'s role
         * does. `live` adds only the AppSync access the bridge needs to reach `sst dev`; a
         * role given in `existing` needs that access too. Set `url.authorization` to
         * `"iam"` to take only signed requests.
         *
         * With `vpc`, no network connector is created: the bridge doesn't need one, and
         * your local server reaches the VPC through `sst tunnel`.
         *
         * It works on a stage in AWS. A stage whose functions run on your machine, like an
         * emulator's, refuses it.
         * @default `false`
         * @example
         * ```js
         * {
         *   dev: {
         *     live: true,
         *     url: "http://localhost:3000"
         *   }
         * }
         * ```
         */
        live?: boolean;
        /**
         * Whether to start the command when `sst dev` starts.
         * @default `true`
         * @example
         * ```js
         * {
         *   dev: {
         *     autostart: false
         *   }
         * }
         * ```
         */
        autostart?: Input<boolean>;
      };
}

/**
 * The `WebFunction` component deploys an HTTP server to
 * [AWS Lambda web functions](https://docs.aws.amazon.com/lambda/latest/dg/web-functions.html).
 * It uses Node.js 24 on Arm64 and a HomeRegion HTTPS endpoint. With `vpc`, its outbound
 * traffic goes through a VPC. With `domain`, it's served from a custom domain through
 * CloudFront. MultiRegion endpoints, custom runtimes and event-source subscriptions
 * aren't supported.
 *
 * Unlike `Function`, your entrypoint starts an HTTP listener; Lambda doesn't call an
 * exported handler. Each environment can serve concurrent requests and stay active
 * across requests, so keep request state separate and don't assume one invocation at a
 * time.
 *
 * SST uploads the code under a key made from its hash, to a bucket of its own, and
 * creates a revision from it. The endpoint sends all traffic to that revision; a deploy
 * moves it to the new revision before deleting the old one. This isn't a health-checked
 * rollout, and there's no automatic rollback of your application.
 *
 * The role you deploy with needs permission to manage Lambda web functions, revisions
 * and endpoints, and the IAM, S3 and CloudWatch Logs resources. The provider creates the
 * web function through Cloud Control, so it also needs `cloudformation:CreateResource`
 * and `cloudformation:GetResourceRequestStatus`. With `vpc`, it also needs permission to
 * create, update and delete Lambda network connectors, `lambda:PassNetworkConnector` to
 * give a revision its connector, and `iam:PassRole` on the operator role. With `domain`,
 * it also needs permission to manage CloudFront distributions, origin access controls,
 * cache policies and CloudFront Functions, the web function's resource policy, an ACM
 * certificate in `us-east-1`, and the DNS records. These are for the role you deploy
 * with, not the role the web function runs with.
 *
 * The web function and its code bucket keep their names across deploys. SST manages
 * both log groups with the retention you give, and the role it creates may write only to
 * them.
 * The web function gets the provider's default tags, SST's app and stage tags
 * included, and its revisions and endpoint inherit them.
 *
 * :::caution
 * A deploy doesn't check that your server starts listening. Lambda can report the
 * revision and endpoint as active even when your application fails to start. Send a
 * test request and check the logs after a deploy.
 * :::
 *
 * @example
 *
 * #### Minimal example
 *
 * ```ts title="sst.config.ts"
 * const server = new sst.aws.WebFunction("Server", {
 *   entrypoint: "src/server.ts",
 *   dev: { command: "tsx watch src/server.ts" }
 * });
 *
 * return { url: server.url };
 * ```
 *
 * ```ts title="src/server.ts"
 * import { createServer } from "node:http";
 *
 * const endpoint = new URL(`http://${process.env.AWS_LAMBDA_HTTP_ENDPOINT}`);
 * createServer((_request, response) => response.end("Hello world"))
 *   .listen(Number(endpoint.port), endpoint.hostname);
 * ```
 *
 * #### Switch from SST 4's `sst.aws.WebFunction`
 *
 * Keep the name, and `sst migrate` moves it. The web function, its revision, its
 * endpoint and URL, its code and code bucket, its role, its log groups and its network
 * connector are kept, and with `domain` its distribution, certificate and DNS records,
 * and nothing is updated.
 *
 * A few things work differently:
 *
 * - In `sst dev`, SST 4's `WebFunction` created a component for the pane `sst dev`
 *   shows. SST 5's tells `sst dev` itself, so a deploy in `sst dev` drops that
 *   component. It has nothing in AWS behind it. The pane is named after the web
 *   function, `Server` where it was `ServerDev`, and that's the name `SST_CHILD` takes.
 * - `entrypoint`, `bundle`, `nodejs`, `copyFiles` and `dev` are plain values, not
 *   outputs.
 * - `transform` takes every part: the `.local` log group, the code bucket, its
 *   versioning, its public access block, its policy and the code's zip too.
 * - `nodes` also has the code bucket's public access block. In `sst dev`, reading a
 *   part that isn't created there throws an error that says the server runs locally,
 *   where SST 4's `WebFunction` gave `undefined`. `arn`, `endpointArn` and
 *   `revisionArn` are still `undefined` there.
 * - A role can be given in `existing`.
 * - `domain` is a plain value, not an output. Its `transform.cdn` transforms SST 5's
 *   [`Cdn`](/docs/component/aws/cdn), as the `transform` of any part does.
 */
export class WebFunction extends component("sst:aws:WebFunction", parts) {
  private readonly run: {
    /** The endpoint's URL, or the local server's in `sst dev` unless it's deployed. */
    url: Output<string>;
    /** Whether it's deployed: always, but in `sst dev` without `dev.live`. */
    deployed: boolean;
  };

  constructor(
    name: string,
    args: WebFunctionArgs,
    opts: ComponentResourceOptions = {},
  ) {
    if (args?.entrypoint === undefined || args.entrypoint === null)
      throw new VisibleError(`The "${name}" web function needs an entrypoint.`);
    super(name, args, opts);

    const self = this;
    const owner = `the "${name}" web function`;
    const option = (arg: string) =>
      `The "${arg}" of the "${name}" web function`;
    const existing = args.existing ?? {};
    for (const [keys, instead] of [
      [
        ["logGroup", "localLogGroup"],
        `It creates the log group it writes to, and the ".local" one named after it. Change them in "transform".`,
      ],
      [
        [
          "codeBucket",
          "versioning",
          "codePublicAccessBlock",
          "codeObject",
          "codeBucketPolicy",
        ],
        `It keeps its code in a versioned bucket of its own, which only its revisions can read. Change it in "transform".`,
      ],
      [
        ["function", "revision", "endpoint"],
        `It creates the web function, its revision and its endpoint from its code. Change them in "transform".`,
      ],
      [
        ["operatorRole", "networkConnector"],
        `It creates its network connector, and the role Lambda creates the connector's network interfaces with, from "vpc". Change them in "transform".`,
      ],
      [
        [
          "originAccessControl",
          "cachePolicy",
          "requestFunction",
          "cdn",
          "resourcePolicy",
          "routeKey",
          "routesUpdate",
        ],
        `It creates the distribution it's served from on "domain", or its route through "router", and what they need. Change them in "transform".`,
      ],
    ] as const)
      for (const key of keys) notAnExistingPart(existing, key, owner, instead);
    noPermissionsFor(existing.role, args.permissions, "role", owner);
    const linkConfig = plain(args.linkPermissions, option("linkPermissions"));
    if (linkConfig !== undefined && existing.role !== undefined)
      throw new VisibleError(
        `The "${name}" web function is given a role, which it uses as it is, and "linkPermissions", which change its role. Attach the policies to the role itself.`,
      );
    // A role that sets its list of managed policies detaches every policy not
    // in it, the link policies too
    const roleTransform = args.transform?.role;
    if (
      linkConfig !== undefined &&
      roleTransform &&
      typeof roleTransform === "object" &&
      "managedPolicyArns" in roleTransform
    )
      throw new VisibleError(
        `The "${name}" web function can't set "managedPolicyArns" in "transform.role" with "linkPermissions": the role would detach the link policies. Attach other policies with their own "aws.iam.RolePolicyAttachment".`,
      );

    const isBuilt = "It's what the code is built from.";
    const entrypoint = plain(args.entrypoint, option("entrypoint"), isBuilt);
    const bundle = plain(args.bundle, option("bundle"), isBuilt);
    const nodejs = plainDeep(args.nodejs, option("nodejs"), isBuilt);
    const copyFiles =
      plainDeep(args.copyFiles, option("copyFiles"), isBuilt) ?? [];
    const devArgs = plain(args.dev, option("dev"));
    const dev = devArgs !== false && context().dev;
    // With `dev.live` the web function is deployed in `sst dev` too, with a
    // bridge in place of the code that sends its requests to the local server
    const live = dev && devArgs?.live === true;
    const deployed = !dev || live;
    const root = context().paths.root;
    const domain = plain(args.domain, option("domain"));
    cdnDomain(domain, owner);
    const router = plain(args.router, option("router"));
    if (domain && router)
      throw new VisibleError(
        `The "${name}" web function can't set both "domain" and "router". Use "router" to share a Router across stages, or "domain" for a distribution of its own.`,
      );
    // CloudFront calls the endpoint, and signs its requests
    const behindCloudFront = Boolean(domain || router);

    validateEntrypoint(entrypoint);
    if (typeof args.timeout === "string") validateTimeout(args.timeout);
    if (typeof args.maxConcurrencyPerEnvironment === "number")
      integer(
        "maxConcurrencyPerEnvironment",
        args.maxConcurrencyPerEnvironment,
        1,
        128,
      );
    if (isPlainRecord(args.environment)) validateEnvironment(args.environment);
    if (behindCloudFront && isPlainRecord(args.url))
      validateDomainAuthorization(args.url.authorization);
    if (isPlainRecord(args.scaling)) {
      if (typeof args.scaling.maxEnvironments === "number")
        integer(
          "scaling.maxEnvironments",
          args.scaling.maxEnvironments,
          2,
          10000,
        );
      if (typeof args.scaling.rateLimit === "number")
        validateRateLimit(args.scaling.rateLimit);
    }
    if (!dev) {
      if (bundle === undefined) validateSource(path.resolve(root, entrypoint));
      else validateBundle(bundle);
      for (const item of copyFiles) validateCopyFile(item.from, item.to);
    }

    const region = getRegionOutput({}, { parent: this }).region;
    const environment = all([
      args.environment ?? {},
      Link.getInclude<{
        type: "environment";
        env: Input<Record<string, Input<string>>>;
      }>("environment", args.link),
    ]).apply(([environment, includes]) => {
      validateEnvironment(environment);
      return all(includes.map((include) => output(include.env))).apply(
        (included) => {
          for (const value of included) validateEnvironment(value);
          return {
            ...environment,
            ...Object.assign({}, ...included),
            SST_RESOURCE_App: JSON.stringify({
              name: context().app.name,
              stage: context().app.stage,
            }),
          };
        },
      );
    });
    const settings = all([
      args.timeout,
      args.maxConcurrencyPerEnvironment,
      args.scaling,
      args.url,
      args.logging,
    ]).apply(([timeout, concurrency, scaling, url, logging]) => {
      const seconds = validateTimeout(timeout ?? "30 seconds");
      const maximum = integer(
        "maxConcurrencyPerEnvironment",
        concurrency ?? 64,
        1,
        128,
      );
      const maxEnvironments = scaling?.maxEnvironments;
      if (maxEnvironments !== undefined)
        integer("scaling.maxEnvironments", maxEnvironments, 2, 10000);
      const rateLimit = scaling?.rateLimit;
      if (rateLimit !== undefined) validateRateLimit(rateLimit);
      if (
        url?.authorization !== undefined &&
        !["none", "iam"].includes(url.authorization)
      )
        throw new VisibleError(
          `The "url.authorization" of the "${name}" web function must be "none" or "iam".`,
        );
      if (behindCloudFront) validateDomainAuthorization(url?.authorization);
      if (logging?.retention !== undefined && !(logging.retention in RETENTION))
        throw new VisibleError(
          `The "logging.retention" of the "${name}" web function isn't one CloudWatch takes.`,
        );
      return {
        seconds,
        maximum,
        maxEnvironments,
        rateLimit,
        authType:
          url?.authorization === "iam" || behindCloudFront
            ? "IamAuth"
            : "ApplicationManaged",
        logging: logging ?? {},
      };
    });

    const logGroup = this.part(
      "logGroup",
      {
        name: `/aws/lambda/web/${physicalName(64, name)}`,
        retentionInDays: settings.apply(
          ({ logging }) => RETENTION[logging.retention ?? "1 month"],
        ),
      },
      { ignoreChanges: ["name"] },
    );
    const localLogGroup = !deployed
      ? undefined
      : this.part(
          "localLogGroup",
          {
            name: interpolate`${logGroup.name}.local`,
            retentionInDays: logGroup.retentionInDays,
          },
          { ignoreChanges: ["name"] },
        );
    // `linkPermissions`: a managed policy for each group, and what stays
    // inline, as #312 does for SST 4's
    const linked =
      linkConfig === undefined
        ? undefined
        : createLinkPolicies({
            name,
            owner,
            link: args.link,
            config: linkConfig,
            option,
            parent: this,
            part: (group, policyArgs, opts) =>
              this.part("linkPolicy", group, policyArgs, opts),
          });
    if (linked && linked.groups.length > 25)
      throw new VisibleError(
        `The role of ${owner} would have ${linked.groups.length} managed policies, and IAM takes 25 at most. Put the links in fewer groups.`,
      );
    const roleArgs: iam.RoleArgs = {
      assumeRolePolicy: iam.getPolicyDocumentOutput(
        {
          statements: [
            {
              actions: ["sts:AssumeRole", "sts:TagSession"],
              principals: [
                { type: "Service", identifiers: ["lambda.amazonaws.com"] },
              ],
            },
            // Only while the server runs locally, so the CLI can run it as
            // the role
            ...(dev
              ? [
                  {
                    actions: ["sts:AssumeRole"],
                    principals: [
                      {
                        type: "AWS",
                        identifiers: [
                          getCallerIdentityOutput({}, { parent: this })
                            .accountId,
                        ],
                      },
                    ],
                  },
                ]
              : []),
          ],
        },
        { parent: this },
      ).json,
      inlinePolicies: inlinePolicies(
        [
          args.permissions,
          // Unlike a `Function`'s, this needs no copy of a grouped grant: the
          // log grants below keep the inline policy from ever being empty
          linked?.inline ??
            Link.getInclude<Permission>("aws.permission", args.link),
          // With `dev.live`, the bridge reaches `sst dev` through the
          // stage's transport
          live ? output(devStub()).apply((stub) => stub.permissions) : [],
          [
            {
              actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
              resources: [
                interpolate`${logGroup.arn}:*`,
                ...(localLogGroup ? [interpolate`${localLogGroup.arn}:*`] : []),
              ],
            },
          ],
        ],
        this,
      ),
    };
    const role = this.part("role", roleArgs);
    // A transform function changes the role's args in place, so what it set
    // is read here, as #312 reads SST 4's after its transform
    if (linked && roleArgs.managedPolicyArns !== undefined)
      throw new VisibleError(
        `The "${name}" web function can't set "managedPolicyArns" in "transform.role" with "linkPermissions": the role would detach the link policies. Attach other policies with their own "aws.iam.RolePolicyAttachment".`,
      );
    // Each group's policy is attached by an attachment of its own, which
    // takes the policy's ARN: it's deleted, detaching the policy, before the
    // policy is, and the role's list of managed policies is left alone
    const linkAttachments = (linked?.groups ?? []).map((group, i) =>
      this.part("linkPolicyAttachment", group, {
        role: role.name,
        policyArn: linked!.policies[i].arn,
      }),
    );

    // In `sst dev`, the server runs on the user's machine, as the role, in
    // place of the web function, or with `dev.live` behind it
    let devReport: DevReport | undefined;
    let localUrl: Output<string> | undefined;
    if (dev) {
      const config = args.dev || {};
      const url = output(config.url ?? "http://localhost:8080").apply(
        (value) => {
          const url = new URL(value);
          if (
            !["http:", "https:"].includes(url.protocol) ||
            url.username ||
            url.password
          )
            throw new VisibleError(
              `The "dev.url" of the "${name}" web function must be an HTTP URL without credentials.`,
            );
          return value;
        },
      );
      localUrl = url;
      devReport = {
        title: name,
        autostart: config.autostart,
        directory: config.directory ?? bundle,
        command:
          config.command ??
          output(config.directory).apply((directory) => {
            const source = path.resolve(root, bundle ?? ".", entrypoint);
            const working = path.resolve(root, directory ?? bundle ?? ".");
            const relative = path.relative(working, source);
            return `node --watch '${relative.replaceAll("'", "'\"'\"'")}'`;
          }),
        // The command is given the links' properties by `sst dev`
        link: args.link,
        environment: all([environment, region, url]).apply(
          ([environment, region, value]) => {
            const url = new URL(value);
            return {
              ...environment,
              AWS_REGION: region,
              AWS_LAMBDA_HTTP_ENDPOINT: `${url.hostname}:${
                url.port || (url.protocol === "https:" ? "443" : "80")
              }`,
            };
          },
        ),
        aws: { role: role.arn },
      };
      if (!live) {
        this.run = { url, deployed: false };
        this.report({ dev: devReport, hint: url });
        this.runsLocally();
        return;
      }
    }

    const codeBucket = this.part("codeBucket", { forceDestroy: true });
    const versioning = this.part("versioning", {
      bucket: codeBucket.bucket,
      versioningConfiguration: { status: "Enabled" },
    });
    const publicAccessBlock = this.part("codePublicAccessBlock", {
      bucket: codeBucket.bucket,
      blockPublicAcls: true,
      blockPublicPolicy: true,
      ignorePublicAcls: true,
      restrictPublicBuckets: true,
    });

    // The code: the server, built, or with `dev.live` the bridge
    const { zip, cloudEnvironment } = live ? bridgeCode() : serverCode();
    // A key for each zip: a revision reads its code by the object's version,
    // and the old one is deleted after the endpoint has moved. The bridge's
    // zip is the same on every deploy, so it keeps its key.
    const codeObject = this.part(
      "codeObject",
      {
        bucket: codeBucket.bucket,
        key: interpolate`code/${zip.hash}.zip`,
        source: zip.path.apply((file) => new asset.FileArchive(file)),
        sourceHash: zip.hash,
      },
      {
        dependsOn: [versioning, publicAccessBlock],
        deleteBeforeReplace: false,
      },
    );
    // The name is filled in from the component's, as for any part
    const fn = this.part("function", { functionName: "" });
    // The bridge doesn't need the VPC, and the local server reaches it through
    // `sst tunnel`
    const networkConnector = live ? undefined : createNetworkConnector();
    const codeBucketPolicy = this.part(
      "codeBucketPolicy",
      {
        bucket: codeBucket.bucket,
        policy: all([
          codeBucket.arn,
          fn.arn,
          getCallerIdentityOutput({}, { parent: this }).accountId,
        ]).apply(([bucketArn, functionArn, account]) =>
          JSON.stringify({
            Version: "2012-10-17",
            Statement: [
              {
                Sid: "AllowLambdaWebFunctionCodeAccess",
                Effect: "Allow",
                Principal: { Service: "lambda.amazonaws.com" },
                Action: ["s3:GetObject", "s3:GetObjectVersion"],
                Resource: `${bucketArn}/code/*`,
                Condition: {
                  StringEquals: { "aws:SourceAccount": account },
                  ArnLike: {
                    "aws:SourceArn": `${functionArn}/revision/*`,
                  },
                },
              },
            ],
          }),
        ),
      },
      { dependsOn: [publicAccessBlock] },
    );
    const revision = this.part(
      "revision",
      {
        functionName: fn.functionName,
        buildConfig: {
          codeConfig: {
            s3Object: {
              bucket: codeObject.bucket,
              key: codeObject.key,
              versionId: codeObject.versionId,
            },
          },
          runtimeConfig: { runtime: "nodejs24.x" },
        },
        serviceConfig: {
          executionRoleArn: role.arn,
          // A revision takes a version of the connector: a change to the
          // connector publishes a new one, and makes a new revision
          egressNetworkConnectorArn: networkConnector?.latestVersionArn,
          environmentVariables: secret(cloudEnvironment),
          timeoutSeconds: settings.seconds,
          maxConcurrencyPerEnvironment: settings.maximum,
          telemetryConfig: {
            loggingConfig: {
              logGroup: logGroup.name,
              applicationLogLevel: settings.logging.apply(
                (logging) => logging.applicationLogLevel ?? "INFO",
              ),
              systemLogLevel: settings.logging.apply(
                (logging) => logging.systemLogLevel ?? "INFO",
              ),
            },
          },
        },
      },
      // The new revision is created before the endpoint moves to it. It serves
      // with the role as soon as it's deployed, so with the link policies
      // attached.
      {
        dependsOn: [codeBucketPolicy, ...linkAttachments],
        deleteBeforeReplace: false,
      },
    );
    const endpoint = this.part("endpoint", {
      functionName: fn.functionName,
      endpointName: "default",
      endpointType: "HomeRegion",
      authType: settings.authType,
      autoDeploymentMode: "Disabled",
      revisionWeights: [{ revisionId: revision.revisionId, weight: 100 }],
      scalingConfig: settings.apply(({ maxEnvironments }) =>
        maxEnvironments === undefined ? undefined : { maxEnvironments },
      ),
      throttleConfig: settings.apply(({ rateLimit }) =>
        rateLimit === undefined ? undefined : { rateLimit },
      ),
    });
    const cdn = createDistribution();
    const routedUrl = createRoute();
    this.run = {
      url: cdn
        ? cdn.domainUrl.apply((url) => url!)
        : routedUrl ?? interpolate`https://${endpoint.domainName}`,
      deployed: true,
    };
    this.report({
      hint: this.run.url,
      // With `dev.live`, the local server's pane, and where `sst dev` sends
      // the bridge's requests
      ...(live ? { dev: devReport, webFunction: { url: localUrl! } } : {}),
    });

    // The server's code, built, and the environment it runs with
    function serverCode() {
      const encryptionKey = linkEncryptionKey().base64;
      // What's built is files on this machine. It's given the links, and a
      // link's name is read from the component that's linked, so without this
      // the code would depend on every resource of every linked component: a
      // router that routes to the web function, or a subscriber of a linked
      // queue that links it back, would have it wait for itself.
      const build = withoutDependencies(
        all([encryptionKey, Link.getProperties(args.link)]).apply(
          async ([encryptionKey, links]) => {
            const files = copyFiles.map((item) =>
              validateCopyFile(item.from, item.to),
            );
            let bundleDir: string | undefined;
            let handler: string;
            if (bundle !== undefined) {
              ({ bundleDir, handler } = validateBundle(bundle));
            } else {
              const entry = path.resolve(root, entrypoint);
              validateSource(entry);
              handler =
                entry.slice(0, entry.length - path.extname(entry).length) +
                ".main";
            }
            const install = Array.isArray(nodejs?.install)
              ? Object.fromEntries(nodejs.install.map((value) => [value, "*"]))
              : nodejs?.install;
            const result = await callBinary<{
              out: string;
              handler: string;
              errors: string[];
              sourcemaps: string[];
            }>("Runtime.Build", {
              functionID: name,
              handler,
              bundle: bundleDir,
              runtime: "nodejs24.x",
              encryptionKey,
              links,
              copyFiles: files,
              dev: false,
              properties: {
                ...nodejs,
                install,
                minify: nodejs?.minify ?? true,
                format: nodejs?.format ?? "esm",
                architecture: "arm64",
              },
            });
            if (result.errors.length)
              throw new VisibleError(result.errors.join("\n"));
            return {
              directory: result.out,
              entrypoint: bundleDir
                ? handler
                : result.handler.slice(
                    0,
                    -path.extname(result.handler).length,
                  ) + (nodejs?.format === "cjs" ? ".cjs" : ".mjs"),
              resourceFile: bundleDir
                ? `.sst/${name}/resource.enc`
                : "resource.enc",
              sourcemaps: nodejs?.sourcemap ? [] : result.sourcemaps,
              copyFiles: files,
            };
          },
        ),
      );
      const cloudEnvironment = all([environment, encryptionKey, build]).apply(
        ([environment, key, build]) => ({
          ...environment,
          SST_KEY: key,
          SST_KEY_FILE: build.resourceFile,
          AWS_LAMBDA_NODEJS_ENTRYPOINT: build.entrypoint,
        }),
      );
      const zip = all([build, cloudEnvironment]).apply(
        async ([
          { directory, entrypoint, resourceFile, sourcemaps, copyFiles },
          variables,
        ]) => {
          let environmentSize = 0;
          for (const [key, value] of Object.entries(variables)) {
            if (typeof value !== "string" || value.length === 0)
              throw new VisibleError(
                `The environment variable "${key}" of the "${name}" web function must be a non-empty string.`,
              );
            environmentSize +=
              Buffer.byteLength(key, "utf8") + Buffer.byteLength(value, "utf8");
          }
          if (environmentSize > 32 * 1024)
            throw new VisibleError(
              `The environment variables of the "${name}" web function, with SST's own, are over 32 KiB.`,
            );
          if (!fs.existsSync(path.join(directory, entrypoint)))
            throw new VisibleError(
              `The build of the "${name}" web function didn't write "${entrypoint}".`,
            );
          const zipPath = path.join(
            context().paths.work,
            "artifacts",
            `${name}-web-function`,
            "code.zip",
          );
          await fs.promises.mkdir(path.dirname(zipPath), { recursive: true });
          const files = new Map<string, string>();
          const bundled = await glob("**", {
            cwd: directory,
            dot: true,
            follow: false,
            ignore: [
              ".git/**",
              "**/sst-env.d.ts",
              ...sourcemaps.map((file) =>
                path.relative(directory, file).split(path.sep).join("/"),
              ),
            ],
          });
          for (const file of bundled) {
            const source = path.join(directory, file);
            // Only this web function's resource file, not another function's
            // that wrote into the same bundle
            if (
              file !== resourceFile &&
              (file === "resource.enc" || file.startsWith(".sst/"))
            )
              continue;
            if (!(await fs.promises.lstat(source)).isDirectory())
              files.set(file, source);
          }
          // A build to deploy doesn't copy the files, so they're added here, to
          // what was built or the bundle given; a later one replaces an earlier
          // one, as with `Function`
          for (const copy of copyFiles) {
            const entries = copy.isDir
              ? await glob("**", { cwd: copy.from, dot: true, follow: false })
              : [""];
            for (const relative of entries) {
              const source = path.join(copy.from, relative);
              if ((await fs.promises.lstat(source)).isDirectory()) continue;
              const destination = path
                .join(copy.to, relative)
                .split(path.sep)
                .join("/");
              if (
                destination === "resource.enc" ||
                destination === "sst-env.d.ts" ||
                destination.endsWith("/sst-env.d.ts") ||
                destination.startsWith(".git/") ||
                destination.startsWith(".sst/")
              )
                continue;
              files.set(destination, source);
            }
          }
          const resourcePath = path.join(directory, resourceFile);
          if (
            !fs.existsSync(resourcePath) ||
            !fs.statSync(resourcePath).isFile()
          )
            throw new VisibleError(
              `The build of the "${name}" web function didn't write its encrypted resource file.`,
            );
          files.set(resourceFile, resourcePath);
          for (const [destination, source] of files) {
            if (!(await fs.promises.lstat(source)).isSymbolicLink()) continue;
            const target = await fs.promises.readlink(source);
            const resolved = path.posix.normalize(
              path.posix.join(path.posix.dirname(destination), target),
            );
            if (
              path.isAbsolute(target) ||
              resolved === ".." ||
              resolved.startsWith("../") ||
              (!files.has(resolved) &&
                ![...files.keys()].some((entry) =>
                  entry.startsWith(`${resolved}/`),
                ))
            )
              throw new VisibleError(
                `The symlink "${destination}" of the "${name}" web function must point to a relative path inside its code.`,
              );
          }
          if (!files.has(entrypoint))
            throw new VisibleError(
              `The "entrypoint" of the "${name}" web function is left out of its code.`,
            );
          // statConcurrency and the fixed dates keep the zip, and its hash, the
          // same when nothing changed, so no new revision is made
          await new Promise<void>((resolve, reject) => {
            const stream = fs.createWriteStream(zipPath);
            const archive = archiver("zip", { statConcurrency: 1 });
            archive.on("warning", reject);
            archive.on("error", reject);
            stream.on("error", reject);
            stream.once("close", resolve);
            archive.pipe(stream);
            for (const [file, source] of [...files].sort(([a], [b]) =>
              a.localeCompare(b),
            ))
              archive.file(source, { name: file, date: new Date(0) });
            archive.finalize().catch(reject);
          });
          return {
            path: zipPath,
            hash: crypto
              .createHash("sha256")
              .update(await fs.promises.readFile(zipPath))
              .digest("hex"),
          };
        },
      );
      return { zip, cloudEnvironment };
    }

    // The bridge `dev.live` deploys in place of the code, which sends the
    // requests to `sst dev`, and the environment it reaches `sst dev` with.
    // Neither changes from one deploy to the next, so the revision doesn't.
    function bridgeCode() {
      const cloudEnvironment = all([region, devStub()]).apply(
        ([region, stub]) => {
          // A stage whose functions run on this machine, like an
          // emulator's, reaches `sst dev` over HTTP, which AWS can't
          if (!stub.environment.SST_APPSYNC_HTTP)
            throw new VisibleError(
              `The "dev.live" of the "${name}" web function only works on a stage in AWS, as its bridge reaches \`sst dev\` over AppSync.`,
            );
          return {
            SST_APP: context().app.name,
            SST_STAGE: context().app.stage,
            SST_FUNCTION_ID: name,
            // `sst dev`'s AppSync is in its own region, as for a function
            SST_REGION: process.env.SST_AWS_REGION || region,
            ...stub.environment,
            AWS_LAMBDA_NODEJS_ENTRYPOINT: "index.mjs",
            ...(process.env.SST_FUNCTION_TIMEOUT
              ? { SST_FUNCTION_TIMEOUT: process.env.SST_FUNCTION_TIMEOUT }
              : {}),
            // CloudFront sets `X-Forwarded-Host`, so the bridge keeps it;
            // without a domain, it drops a caller's
            ...(behindCloudFront ? { SST_WEB_FUNCTION_DOMAIN: "true" } : {}),
          };
        },
      );
      return { zip: output(bridgeZip()), cloudEnvironment };
    }

    // As AWS has it in "Restricting access to a Lambda web function origin"
    function createDistribution() {
      if (!domain) return;
      const originAccessControl = self.part("originAccessControl", {
        // The component names it after the app and stage
        name: "",
        originAccessControlOriginType: "lambda",
        // The only signing a web function origin takes. CloudFront signs with
        // an unsigned payload, and passes the viewer's `Authorization` on.
        signingBehavior: "always-amz-auth",
        signingProtocol: "sigv4",
      });
      const cachePolicy = self.part("cachePolicy", {
        comment: "SST web function cache policy",
        // Nothing is cached unless the server sends `Cache-Control`
        defaultTtl: 0,
        maxTtl: 31536000,
        minTtl: 0,
        parametersInCacheKeyAndForwardedToOrigin: {
          // CloudFront forwards `Authorization` on GET and HEAD only when it's
          // in the cache policy. Keyed on it, the cookies and the query string,
          // a cached response doesn't reach another user.
          headersConfig: {
            headerBehavior: "whitelist",
            headers: { items: ["authorization", "x-forwarded-host"] },
          },
          cookiesConfig: { cookieBehavior: "all" },
          queryStringsConfig: { queryStringBehavior: "all" },
          enableAcceptEncodingBrotli: true,
          enableAcceptEncodingGzip: true,
        },
      });
      const requestFunction = self.part("requestFunction", {
        runtime: "cloudfront-js-2.0",
        // The endpoint needs its own domain as `Host`, so the viewer's is
        // passed on
        code: [
          `function handler(event) {`,
          `  var request = event.request;`,
          `  request.headers["x-forwarded-host"] = { value: request.headers.host.value };`,
          `  return request;`,
          `}`,
        ].join("\n"),
      });
      const cdn = self.part("cdn", {
        comment: `${name} web function`,
        domain,
        origins: [
          {
            originId: "default",
            domainName: endpoint.domainName,
            originAccessControlId: originAccessControl.id,
            customOriginConfig: {
              httpPort: 80,
              httpsPort: 443,
              originProtocolPolicy: "https-only",
              originSslProtocols: ["TLSv1.2"],
              // CloudFront's default limit; longer needs a quota increase
              originReadTimeout: settings.seconds.apply((seconds) =>
                Math.min(seconds, 60),
              ),
            },
          },
        ],
        defaultCacheBehavior: {
          targetOriginId: "default",
          viewerProtocolPolicy: "redirect-to-https",
          allowedMethods: [
            "DELETE",
            "GET",
            "HEAD",
            "OPTIONS",
            "PATCH",
            "POST",
            "PUT",
          ],
          cachedMethods: ["GET", "HEAD"],
          compress: true,
          cachePolicyId: cachePolicy.id,
          // CloudFront's managed AllViewerExceptHostHeader policy. The endpoint
          // answers 404 to any `Host` but its own domain.
          originRequestPolicyId: "b689b0a8-53d0-40ab-baf2-68738e2966ac",
          // A web function origin takes no Lambda@Edge origin trigger, so only
          // a CloudFront Function runs here
          functionAssociations: [
            {
              eventType: "viewer-request",
              functionArn: requestFunction.arn,
            },
          ],
        },
      });
      self.part("resourcePolicy", {
        resourceArn: fn.arn,
        policy: all([endpoint.arn, cdn.nodes.distribution.arn]).apply(
          ([endpointArn, distributionArn]) =>
            JSON.stringify({
              Version: "2012-10-17",
              Statement: [
                {
                  Sid: "AllowCloudFrontInvoke",
                  Effect: "Allow",
                  Principal: { Service: "cloudfront.amazonaws.com" },
                  Action: "lambda:InvokeWebFunctionEndpoint",
                  Resource: endpointArn,
                  Condition: {
                    StringEquals: { "aws:SourceArn": distributionArn },
                  },
                },
              ],
            }),
        ),
      });
      return cdn;
    }

    // Its route through a shared router, as #306 does for SST 4's: its entry
    // in the router's key-value store and list of routes, and the resource
    // policy that lets the router's distribution call the endpoint. The router's
    // URL, with the route's domain and path.
    function createRoute() {
      if (!router) return;
      const { route, deletedWith } = routeOf(router, option("router.instance"));
      // The router is checked before anything is written: each part reads
      // from what's checked
      const checked = route.apply((route) =>
        all([route.routerProtection, route.routerForwardsAuthorization]).apply(
          ([protection, forwardsAuthorization]) => {
            if (!forwardsAuthorization)
              throw new VisibleError(
                `The "${name}" web function can't be served through its router yet: the router's cache policy doesn't key on the "Authorization" header, as the stage that owns it was deployed with an earlier version of SST. Deploy that stage again, then this one.`,
              );
            if (protection?.mode === "oac-with-edge-signing")
              throw new VisibleError(
                `The "${name}" web function can't be served through a router with the protection "oac-with-edge-signing": CloudFront refuses a Lambda@Edge origin trigger on a web function origin with origin access control. Use "oac", or no protection.`,
              );
            return route;
          },
        ),
      );
      // A `Function`'s route hashes `app-stage-name`, so a web function's has
      // its type in it too, and a function and a web function of the same name
      // don't write the same key
      const routeNamespace = crypto
        .createHash("md5")
        .update(
          `${context().app.name}-${context().app.stage}-WebFunction-${name}`,
        )
        .digest("hex")
        .substring(0, 4);
      self.part(
        "routeKey",
        {
          store: checked.routerKvStoreArn,
          namespace: routeNamespace,
          entries: all([endpoint.domainName, checked, settings.seconds]).apply(
            ([domainName, route, seconds]) => ({
              metadata: JSON.stringify({
                host: domainName,
                rewrite: route.rewrite,
                origin: {
                  // Signed whatever the router's protection, keeping the
                  // viewer's `Authorization`
                  originAccessControlConfig: {
                    enabled: true,
                    signingBehavior: "always-amz-auth",
                    signingProtocol: "sigv4",
                    originType: "lambda",
                  },
                  connectionAttempts: route.connectionAttempts,
                  // As long as the web function can run, up to 60 seconds, as
                  // the distribution of `domain` waits
                  timeouts: {
                    connectionTimeout: route.connectionTimeout
                      ? toSeconds(route.connectionTimeout)
                      : undefined,
                    readTimeout: route.readTimeout
                      ? toSeconds(route.readTimeout)
                      : Math.min(seconds, 60),
                    keepAliveTimeout: route.keepAliveTimeout
                      ? toSeconds(route.keepAliveTimeout)
                      : undefined,
                  },
                },
              }),
            }),
          ),
          purge: false,
        },
        { deletedWith },
      );
      self.part(
        "routesUpdate",
        {
          store: checked.routerKvStoreArn,
          namespace: checked.routerKvNamespace,
          key: "routes",
          entry: checked.apply((route) =>
            ["url", routeNamespace, route.hostPattern, route.pathPrefix].join(
              ",",
            ),
          ),
        },
        { deletedWith },
      );
      self.part("resourcePolicy", {
        resourceArn: fn.arn,
        policy: all([endpoint.arn, checked.routerDistributionArn]).apply(
          ([endpointArn, distributionArn]) =>
            JSON.stringify({
              Version: "2012-10-17",
              Statement: [
                {
                  Sid: "AllowCloudFrontInvoke",
                  Effect: "Allow",
                  Principal: { Service: "cloudfront.amazonaws.com" },
                  Action: "lambda:InvokeWebFunctionEndpoint",
                  Resource: endpointArn,
                  Condition: {
                    StringEquals: { "aws:SourceArn": distributionArn },
                  },
                },
              ],
            }),
        ),
      });
      return checked.routerUrl;
    }

    function validateDomainAuthorization(authorization: unknown) {
      if (authorization === "none")
        throw new VisibleError(
          `The "url.authorization" of the "${name}" web function can't be "none" with "domain" or "router". Its endpoint takes IAM authorization, so CloudFront signs its requests with origin access control.`,
        );
    }

    function createNetworkConnector() {
      if (!args.vpc) return;
      // The subnets and security groups the connector puts the server's
      // outbound traffic through
      const vpc = privateNetworkOf(
        args.vpc,
        owner,
        (id) =>
          `\nWarning: The "${name}" web function is in the "${id}" VPC, which does not have a NAT gateway. Its server can't reach the internet. To let it, set the "nat" prop on the "Vpc" component.\n`,
      );
      const partition = getPartitionOutput({}, { parent: self }).partition;

      const operatorRole = self.part("operatorRole", {
        assumeRolePolicy: iam.assumeRolePolicyForPrincipal({
          Service: "network-connectors.lambda.amazonaws.com",
        }),
        inlinePolicies: [
          {
            name: "inline",
            policy: iam.getPolicyDocumentOutput(
              {
                statements: [
                  {
                    actions: ["ec2:CreateNetworkInterface"],
                    resources: [
                      interpolate`arn:${partition}:ec2:*:*:network-interface/*`,
                      interpolate`arn:${partition}:ec2:*:*:subnet/*`,
                      interpolate`arn:${partition}:ec2:*:*:security-group/*`,
                    ],
                  },
                  {
                    actions: ["ec2:CreateTags"],
                    resources: [
                      interpolate`arn:${partition}:ec2:*:*:network-interface/*`,
                    ],
                    conditions: [
                      {
                        test: "StringEquals",
                        variable: "ec2:ManagedResourceOperator",
                        values: ["network-connectors.lambda.amazonaws.com"],
                      },
                    ],
                  },
                ],
              },
              { parent: self },
            ).json,
          },
        ],
      });

      return self.part("networkConnector", {
        configuration: {
          vpcEgressConfiguration: {
            associatedComputeResourceTypes: ["WebFunction"],
            networkProtocol: "IPv4",
            subnetIds: vpc.privateSubnets,
            securityGroupIds: vpc.securityGroups,
          },
        },
        // Lambda checks the operator role as soon as the connector is
        // created. A role IAM hasn't finished propagating fails that check,
        // and leaves a FAILED connector behind, so wait until the role is 20
        // seconds old.
        operatorRole: all([operatorRole.arn, operatorRole.createDate]).apply(
          async ([arn, created]) => {
            const wait = Date.parse(created) + 20_000 - Date.now();
            if (wait > 0) await new Promise((r) => setTimeout(r, wait));
            return arn;
          },
        ),
      });
    }

    function integer(
      property: string,
      value: number,
      min: number,
      max: number,
    ) {
      if (!Number.isInteger(value) || value < min || value > max)
        throw new VisibleError(
          `The "${property}" of the "${name}" web function must be a whole number from ${min} to ${max}.`,
        );
      return value;
    }
    function validateRateLimit(value: number) {
      if (
        !(
          Number.isInteger(value) &&
          (value === 0 ||
            (value >= 100 && value <= 1000 && value % 100 === 0) ||
            (value >= 2000 && value <= 10000 && value % 1000 === 0))
        )
      )
        throw new VisibleError(
          `The "scaling.rateLimit" of the "${name}" web function isn't a rate Lambda takes: 0, 100 to 1000 in steps of 100, or 2000 to 10000 in steps of 1000.`,
        );
    }
    function validateBundle(bundle: string) {
      const bundleDir = path.resolve(root, bundle);
      const entry = path.resolve(bundleDir, entrypoint);
      if (
        !isWithin(bundleDir, entry) ||
        !fs.existsSync(entry) ||
        !fs.statSync(entry).isFile()
      )
        throw new VisibleError(
          `The "entrypoint" of the "${name}" web function must be a file inside its bundle, "${bundle}".`,
        );
      if (!/[.](mjs|cjs|js)$/.test(entrypoint))
        throw new VisibleError(
          `The "entrypoint" of the "${name}" web function must be a JavaScript file, as it has a "bundle".`,
        );
      return {
        bundleDir,
        handler: path.relative(bundleDir, entry).split(path.sep).join("/"),
      };
    }
    function validateSource(entry: string) {
      if (!fs.existsSync(entry) || !fs.statSync(entry).isFile())
        throw new VisibleError(
          `The "${name}" web function can't find its entrypoint at "${entry}".`,
        );
      const stem = entry.slice(0, entry.length - path.extname(entry).length);
      const siblings = [
        ".ts",
        ".tsx",
        ".mts",
        ".cts",
        ".js",
        ".jsx",
        ".mjs",
        ".cjs",
      ].filter((extension) => fs.existsSync(stem + extension));
      if (!siblings.includes(path.extname(entry)))
        throw new VisibleError(
          `The "entrypoint" of the "${name}" web function must be a JavaScript or TypeScript file.`,
        );
      if (siblings.length > 1)
        throw new VisibleError(
          `The "entrypoint" of the "${name}" web function is ambiguous: files with its basename (${siblings.join(
            ", ",
          )}) exist. Give them different basenames.`,
        );
    }
    function validateCopyFile(fromValue: string, toValue?: string) {
      const from = path.resolve(root, fromValue);
      const to = toValue ?? fromValue;
      if (
        path.isAbsolute(to) ||
        !isWithin("/bundle", path.resolve("/bundle", to))
      )
        throw new VisibleError(
          `A "copyFiles" destination of the "${name}" web function must be inside its code.`,
        );
      if (!fs.existsSync(from))
        throw new VisibleError(
          `The "${name}" web function can't find the "copyFiles" source "${fromValue}".`,
        );
      const stats = fs.statSync(from);
      if (!stats.isFile() && !stats.isDirectory())
        throw new VisibleError(
          `A "copyFiles" source of the "${name}" web function must be a file or a directory.`,
        );
      return { from, to, isDir: stats.isDirectory() };
    }
    function validateTimeout(value: DurationMinutes) {
      if (!/^\d+ (seconds?|minutes?)$/.test(value))
        throw new VisibleError(
          `The "timeout" of the "${name}" web function must be a whole number of seconds or minutes.`,
        );
      const seconds = toSeconds(value);
      if (!Number.isInteger(seconds) || seconds < 3 || seconds > 900)
        throw new VisibleError(
          `The "timeout" of the "${name}" web function is ${value}: it has to be from 3 seconds to 15 minutes.`,
        );
      return seconds;
    }
    function validateEntrypoint(value: string) {
      if (typeof value !== "string" || !value.trim())
        throw new VisibleError(
          `The "entrypoint" of the "${name}" web function can't be empty.`,
        );
    }
    function validateEnvironment(value: Record<string, unknown>) {
      for (const key of Object.keys(value)) {
        if (
          key.startsWith("AWS_LAMBDA_") ||
          key.startsWith("SST_RESOURCE_") ||
          [
            "AWS_ACCESS_KEY",
            "AWS_ACCESS_KEY_ID",
            "AWS_SECRET_ACCESS_KEY",
            "AWS_SECRET_KEY",
            "AWS_SECURITY_TOKEN",
            "AWS_SESSION_TOKEN",
            "AWS_REGION",
            "AWS_DEFAULT_REGION",
            "AWS_EXECUTION_ENV",
            "LAMBDA_TASK_ROOT",
            "LAMBDA_RUNTIME_DIR",
            "SST_KEY",
            "SST_KEY_FILE",
          ].includes(key)
        )
          throw new VisibleError(
            `The environment variable "${key}" of the "${name}" web function is one Lambda or SST sets.`,
          );
        if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(key))
          throw new VisibleError(
            `The environment variable "${key}" of the "${name}" web function isn't a valid name: a letter, then letters, digits and underscores.`,
          );
      }
    }
  }

  /**
   * The URL of the endpoint, with `https://`, or with `domain` the custom domain's. In
   * `sst dev`, the local server's, `dev.url`, unless the web function is deployed there
   * with `dev.live` or `dev: false`.
   */
  public get url(): Output<string> {
    return this.run.url;
  }

  /**
   * The URL of the endpoint's own domain, with `https://`. With `domain`, a request to it
   * has to be signed. `undefined` in `sst dev`, unless `dev.live` is set or `dev` is
   * `false`.
   */
  public get endpointUrl(): Output<string> | undefined {
    return this.run.deployed
      ? interpolate`https://${this.nodes.endpoint.domainName}`
      : undefined;
  }

  /**
   * The ARN of the web function. `undefined` in `sst dev`, unless `dev.live` is set or
   * `dev` is `false`.
   */
  public get arn(): Output<string> | undefined {
    return this.run.deployed ? this.nodes.function.arn : undefined;
  }

  /**
   * The ARN of the endpoint. `undefined` in `sst dev`, unless `dev.live` is set or `dev`
   * is `false`.
   */
  public get endpointArn(): Output<string> | undefined {
    return this.run.deployed ? this.nodes.endpoint.arn : undefined;
  }

  /**
   * The ARN of the revision. `undefined` in `sst dev`, unless `dev.live` is set or `dev`
   * is `false`. With `dev.live`, it's the bridge's revision.
   */
  public get revisionArn(): Output<string> | undefined {
    return this.run.deployed ? this.nodes.revision.arn : undefined;
  }

  /**
   * Linking a `WebFunction` gives the linked resource its `url`, and once it's deployed,
   * its `arn` and `endpointArn`, and lets it call an endpoint that takes `iam`
   * authorization.
   */
  public link() {
    if (!this.run.deployed) return { properties: { url: this.run.url } };
    const endpointArn = this.nodes.endpoint.arn;
    return {
      properties: {
        url: this.run.url,
        arn: this.nodes.function.arn,
        endpointArn,
      },
      include: [
        permission({
          actions: ["lambda:InvokeWebFunctionEndpoint"],
          resources: [endpointArn],
        }),
      ],
    };
  }
}

// The zip of the bridge `dev.live` deploys, made once a run for every web
// function. The platform's build makes the bridge; the same bridge makes the
// same zip, so its key, and the revision, stay the same from one deploy to the
// next.
const bridgeZip = perRun(async () => {
  const directory = path.join(context().paths.platform, "dist", "web-bridge");
  const zipPath = path.join(
    context().paths.work,
    "artifacts",
    "web-bridge",
    "code.zip",
  );
  await fs.promises.mkdir(path.dirname(zipPath), { recursive: true });
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createWriteStream(zipPath);
    const archive = archiver("zip", { statConcurrency: 1 });
    archive.on("warning", reject);
    archive.on("error", reject);
    stream.on("error", reject);
    stream.once("close", resolve);
    archive.pipe(stream);
    // index.mjs starts the bridge, so it keeps its mode
    for (const [file, mode] of [
      ["bootstrap", 0o755],
      ["index.mjs", 0o644],
    ] as const)
      archive.file(path.join(directory, file), {
        name: file,
        date: new Date(0),
        mode,
      });
    archive.finalize().catch(reject);
  });
  return {
    path: zipPath,
    hash: crypto
      .createHash("sha256")
      .update(await fs.promises.readFile(zipPath))
      .digest("hex"),
  };
});

function isWithin(directory: string, file: string) {
  const relative = path.relative(path.resolve(directory), path.resolve(file));
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && Object.getPrototypeOf(value) === Object.prototype;
}
