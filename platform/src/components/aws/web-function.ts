import fs from "fs";
import path from "path";
import crypto from "crypto";
import archiver from "archiver";
import { glob } from "glob";
import {
  ComponentResourceOptions,
  Output,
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
import { Component, Prettify, Transform, transform } from "../component.js";
import { Cdn, CdnArgs } from "./cdn.js";
import { DurationMinutes, toSeconds } from "../duration.js";
import { VisibleError } from "../error.js";
import { DevCommand } from "../experimental/dev-command.js";
import { Input } from "../input.js";
import { Link } from "../link.js";
import { physicalName } from "../naming.js";
import { rpc } from "../rpc/rpc.js";
import { Function, FunctionArgs } from "./function.js";
import { functionEncryptionKey } from "./function-encryption-key.js";
import {
  createManagedLinkPermissions,
  managedPolicyAttachments,
} from "./helpers/managed-link-permissions.js";
import { RETENTION } from "./logging.js";
import { Permission, permission } from "./permission.js";
import { KvKeys } from "./providers/kv-keys.js";
import { KvRoutesUpdate } from "./providers/kv-routes-update.js";
import {
  normalizeRouteArgs,
  routerKvDeletedWith,
  RouterRouteArgs,
} from "./router.js";
import { Vpc } from "./vpc.js";
import { warnOnce } from "../../util/warn.js";

export interface WebFunctionArgs {
  /**
   * The file that starts an HTTP server, relative to the project root. It does not need
   * to export a Lambda handler. Listen on the host and port in
   * `process.env.AWS_LAMBDA_HTTP_ENDPOINT`.
   *
   * SST bundles this file with esbuild. When `bundle` is set, this is instead a JavaScript
   * file relative to that directory and SST does not bundle it.
   * Source files with different supported JavaScript or TypeScript extensions must use
   * distinct basenames in the same directory to avoid ambiguous file resolution.
   * @default Required; no default.
   * @example
   * ```js
   * { entrypoint: "src/server.ts" }
   * ```
   */
  entrypoint: Input<string>;
  /**
   * An existing directory containing your deployment package. The `entrypoint` must be
   * inside it. Native dependencies must be built for Linux Arm64. SST writes this
   * function's encrypted links to `.sst/<name>/resource.enc` inside the bundle and
   * includes only that managed file, excluding other functions' `.sst` directories.
   * @default The entrypoint is bundled with esbuild.
   * @example
   * ```js
   * { bundle: "packages/api/dist", entrypoint: "server.mjs" }
   * ```
   */
  bundle?: Input<string>;
  /**
   * Environment variables available to your server. Lambda's `AWS_LAMBDA_*` variables
   * and SST's `SST_RESOURCE_*` link variables cannot be overridden.
   * Values are stored as Pulumi secrets. Empty values are rejected.
   * All keys and values, including SST's managed values, must fit in 32 KiB. Linked
   * resource properties are encrypted in the deployment package and do not use this limit.
   * @default `{}`
   * @example
   * ```js
   * { environment: { NODE_ENV: "production" } }
   * ```
   */
  environment?: FunctionArgs["environment"];
  /**
   * Link resources to your server. Their properties are available through `Resource`
   * from the `sst` SDK and their permissions are added to the execution role. Deployed
   * links use the same encrypted `resource.enc` format and stage key as `Function`.
   * @default `[]`
   * @example
   * ```js
   * { link: [bucket, secret] }
   * ```
   */
  link?: FunctionArgs["link"];
  /**
   * Move the grants of selected linked resources into named customer-managed IAM
   * policies, keeping the `Resource` bindings of every resource in `link`. This works
   * as it does in `Function`.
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
   * every policy not in it.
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
   * Permissions added to the execution role, in addition to linked resources.
   * @default `[]`
   * @example
   * ```js
   * { permissions: [{ actions: ["ses:SendEmail"], resources: [identity.arn] }] }
   * ```
   */
  permissions?: FunctionArgs["permissions"];
  /**
   * Configure esbuild and dependencies, as with `Function`. When `sourcemap` is `true`,
   * source maps are included in the deployment package; they are not uploaded separately
   * for SST's event-function log integration.
   * @default `{ minify: true, format: "esm" }`
   * @example
   * ```js
   * { nodejs: { install: ["pg"], sourcemap: true } }
   * ```
   */
  nodejs?: FunctionArgs["nodejs"];
  /**
   * Copy additional files into the deployment package, as with `Function`. SST's
   * managed resource file cannot be replaced by a copied file.
   * @default `[]`
   * @example
   * ```js
   * { copyFiles: [{ from: "assets", to: "public" }] }
   * ```
   */
  copyFiles?: FunctionArgs["copyFiles"];
  /**
   * The time allowed for each request, between 3 and 900 seconds.
   * @default `"30 seconds"`
   * @example
   * ```js
   * { timeout: "2 minutes" }
   * ```
   */
  timeout?: Input<DurationMinutes>;
  /**
   * Concurrent requests handled by each execution environment, between 1 and 128.
   * Your server must safely handle overlapping requests.
   * @default `64`
   * @example
   * ```js
   * { maxConcurrencyPerEnvironment: 32 }
   * ```
   */
  maxConcurrencyPerEnvironment?: Input<number>;
  /**
   * Optional endpoint limits. Omitting a limit removes a previously configured limit.
   * Account quotas still apply.
   * @default No component-specific limits.
   * @example
   * ```js
   * { scaling: { maxEnvironments: 20, rateLimit: 1000 } }
   * ```
   */
  scaling?: Input<{
    /**
     * The maximum execution environments, between 2 and 10000.
     * @default The account's service limit.
     * @example
     * ```js
     * { scaling: { maxEnvironments: 20 } }
     * ```
     */
    maxEnvironments?: Input<number>;
    /**
     * Requests per second: 0, 100 through 1000 in increments of 100, or 2000 through
     * 10000 in increments of 1000. 0 rejects new requests. Regional limits may differ.
     * @default The account's service limit.
     * @example
     * ```js
     * { scaling: { rateLimit: 1000 } }
     * ```
     */
    rateLimit?: Input<number>;
  }>;
  /**
   * Configure authorization for the HTTPS endpoint.
   * @default `{ authorization: "none" }`, or `{ authorization: "iam" }` with `domain` or `router`.
   * @example
   * ```js
   * { url: { authorization: "iam" } }
   * ```
   */
  url?: Input<{
    /**
     * `none` lets your application handle authorization. `iam` requires SigV4-signed
     * requests and `lambda:InvokeWebFunctionEndpoint` permission. IAM requests must
     * include `X-Amz-Content-SHA256`, including the empty-payload hash for bodyless requests.
     *
     * With `domain` or `router`, the endpoint uses `iam`, so CloudFront signs its
     * requests with origin access control. `"none"` can't be set together with `domain`
     * or `router`.
     * @default `"none"`, or `"iam"` with `domain` or `router`.
     * @example
     * ```js
     * { url: { authorization: "iam" } }
     * ```
     */
    authorization?: Input<"none" | "iam">;
  }>;
  /**
   * Serve your server from a custom domain, through a CloudFront distribution in front of
   * the endpoint. Lambda web function endpoints don't support custom domains themselves.
   *
   * Automatically manages domains hosted on AWS Route 53, Cloudflare, and Vercel. For other
   * providers, pass in a `cert` that validates domain ownership and add the DNS records.
   * The certificate must be in `us-east-1`, as CloudFront requires.
   *
   * Cannot be set together with [`router`](#router), which serves the function through
   * a shared `Router` instead.
   *
   * The distribution calls the endpoint with origin access control. The endpoint uses
   * `iam` authorization, and SST adds a resource policy to the function that grants this
   * distribution permission to invoke it. Other callers can still reach the endpoint's own
   * domain directly, with SigV4-signed requests and `lambda:InvokeWebFunctionEndpoint`
   * permission. Through the domain, clients don't sign requests or send
   * `X-Amz-Content-SHA256`, and your application's own `Authorization` header reaches your
   * server.
   *
   * SST owns the function's resource policy. To allow other callers, add statements to it
   * with `transform.resourcePolicy` rather than creating another `ResourcePolicy`, which
   * would replace this one.
   *
   * The distribution doesn't cache responses unless your server sends `Cache-Control`.
   * The cache key includes the `Authorization` header, cookies and the query string. Your
   * server receives the viewer's host in `X-Forwarded-Host`. CloudFront waits up to 60
   * seconds for a response by default, even if `timeout` is longer. To wait longer,
   * request a quota increase and set the origin's `originReadTimeout` with
   * `transform.cdn`.
   *
   * Requests can fail with `403` for a few minutes after the first deploy, until the
   * distribution has deployed. In `sst dev`, while your server runs locally, no
   * distribution is created and `url` is the local URL. With `dev.live`, the
   * distribution is created as in a deploy, and `url` is the domain's, which sends
   * its requests through the endpoint to your local server.
   *
   * @example
   *
   * By default this assumes the domain is hosted on Route 53.
   *
   * ```js
   * {
   *   domain: "api.example.com"
   * }
   * ```
   *
   * For domains hosted on Cloudflare.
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
   * `us-east-1` and point a record at the distribution.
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
   */
  domain?: CdnArgs["domain"];
  /**
   * Serve this web function through a shared `Router` instead of creating a
   * standalone CloudFront distribution with `domain`.
   *
   * Use this for preview / personal stages that should reuse a permanent-stage
   * Router (via `Router.get`) so deploys stay fast and hostnames stay stable
   * under a wildcard like `*.dev.example.com`.
   *
   * Cannot be set together with `domain`. The endpoint uses IAM authorization.
   * Route metadata always enables CloudFront OAC with `always-amz-auth`, so the
   * shared Router does not need `protection: "oac"` for this path. A Router with
   * `protection: "oac-with-edge-signing"` can't be used, because CloudFront
   * rejects Lambda@Edge origin triggers on web function origins with OAC.
   *
   * The Router's cache policy has to include the `Authorization` header, so that a
   * response that your server lets CloudFront cache isn't served to a caller with
   * another `Authorization`. The Router does this from the version of SST that adds
   * the `sst:ref:forwards-authorization` tag to its distribution. For a Router that
   * an older version deployed, redeploy the stage that owns it. Until then, a stage
   * that sets `router` on its web function fails with an error that says so. Other
   * stages that reference the Router with `Router.get`, and routes that don't use
   * `router`, are not affected.
   *
   * Once the stage that owns the Router is redeployed, `Authorization` is part of
   * the cache key of all of that Router's lazy routes, not only this one.
   *
   * The Router waits for the function's [`timeout`](#timeout) for a response, up
   * to 60 seconds, like the distribution that `domain` creates. Without that, a
   * Router waits 20 seconds. A `readTimeout` on `router` takes precedence.
   *
   * :::caution
   * The Router's cache key leaves out cookies, which the distribution that `domain`
   * creates includes. If your server sends `Cache-Control` for a response that
   * depends on a cookie, CloudFront can serve it to another user. Send
   * `Cache-Control: private` or `no-store` for those responses.
   * :::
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
  router?: Prettify<RouterRouteArgs>;
  /**
   * Configure the central and HomeRegion-local CloudWatch log groups.
   * @default `{ retention: "1 month", applicationLogLevel: "INFO", systemLogLevel: "INFO" }`
   * @example
   * ```js
   * { logging: { retention: "1 week", applicationLogLevel: "WARN" } }
   * ```
   */
  logging?: Input<{
    /**
     * Retention for both managed log groups.
     * @default `"1 month"`
     * @example
     * ```js
     * { logging: { retention: "1 week" } }
     * ```
     */
    retention?: Input<keyof typeof RETENTION>;
    /**
     * The minimum application log level collected by Lambda.
     * @default `"INFO"`
     * @example
     * ```js
     * { logging: { applicationLogLevel: "WARN" } }
     * ```
     */
    applicationLogLevel?: Input<
      "TRACE" | "DEBUG" | "INFO" | "WARN" | "ERROR" | "FATAL"
    >;
    /**
     * The minimum Lambda system log level.
     * @default `"INFO"`
     * @example
     * ```js
     * { logging: { systemLogLevel: "WARN" } }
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
   * This creates a Lambda network connector, which each revision is created with.
   * Creating one takes a few minutes. Adding, changing or removing `vpc` makes a new
   * revision. In `sst dev`, unless `dev` is `false`, your server runs locally and no
   * connector is created, so it reaches the VPC only through `sst tunnel`. That's so
   * with `dev.live` too, as the bridge deployed in place of your code doesn't need one.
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
   * Run your server locally in `sst dev`. By default no web function is deployed. The
   * command receives links, environment variables, AWS credentials for the execution
   * role, and `AWS_LAMBDA_HTTP_ENDPOINT` derived from `url`.
   *
   * Set `live: true` to also deploy the web function, with a bridge that sends its
   * requests to your local server, so you can test the real integration.
   *
   * Set `false` to deploy the web function with your code in `sst dev`, as in a deploy,
   * with no local server. The local execution role trusts your AWS account only when
   * local development is enabled.
   * @default Runs locally in `sst dev`.
   * @example
   * ```js
   * { dev: { command: "tsx watch src/server.ts", url: "http://localhost:3000" } }
   * ```
   */
  dev?:
    | false
    | {
        /**
         * A command that starts your server. Node.js 24 can run erasable TypeScript syntax;
         * for other TypeScript features, set a command such as `"tsx watch src/server.ts"`.
         * @default `"node --watch ENTRYPOINT"`
         * @example
         * ```js
         * { dev: { command: "tsx watch src/server.ts" } }
         * ```
         */
        command?: Input<string>;
        /**
         * The directory to run the command in, relative to the project root.
         * @default The bundle directory, or the project root.
         * @example
         * ```js
         * { dev: { directory: "packages/api" } }
         * ```
         */
        directory?: Input<string>;
        /**
         * The URL of your local server. Without `live`, it's also the URL this component
         * returns, with its path and query preserved. With `live`, the component returns
         * the endpoint's URL instead, or the domain's with `domain` / `router`.
         * `AWS_LAMBDA_HTTP_ENDPOINT` uses only the hostname
         * and port, since an HTTP listener cannot bind to a URL path.
         * @default `"http://localhost:8080"`
         * @example
         * ```js
         * { dev: { url: "http://localhost:3000" } }
         * ```
         */
        url?: Input<string>;
        /**
         * Deploy the web function in `sst dev` too, with a bridge in place of your code,
         * so its real HTTPS endpoint sends each request to your local server at `url`
         * and streams the response back. It only applies in `sst dev`; a deploy always
         * runs your code. Use it to test the real integration: IAM
         * authorization, callers in AWS, webhooks, and anything else that needs the
         * endpoint. `url` and the links to this component are then the endpoint's.
         *
         * Your server still runs locally, with the same links, environment and role.
         * The deployed web function, revision, endpoint, code bucket and log groups are
         * the same as in a deploy, and are billed as such. The bridge is the same on
         * every deploy, so it doesn't make a new revision while you work.
         *
         * Requests go to the scheme, host and port of `url`, with the path and query
         * of the request; a path in `url` isn't used. Without `sst dev` running, the
         * endpoint answers with a `503` after 5 seconds. Once `sst dev` has a request,
         * the function's `timeout` limits it, as in a deploy. If `sst dev` stops
         * answering it, as when it exits, the request gets a `504` after 20 seconds.
         *
         * The endpoint takes the same `url.authorization` as in a deploy. With the
         * default, `none`, anyone with its URL can send requests to your local server,
         * which runs with the execution role's permissions, as your deployed code would.
         * That role is the one `sst dev` always makes, which your AWS account can assume
         * so your local server can use it, as a `Function`'s can in `sst dev`; `live`
         * adds only the AppSync access the bridge needs. Set `url.authorization` to
         * `"iam"` to accept only signed requests.
         *
         * With `vpc`, no network
         * connector is created: the bridge doesn't need one, and your local server reaches
         * the VPC through `sst tunnel`.
         * @default `false`
         * @example
         * ```js
         * { dev: { live: true, url: "http://localhost:3000" } }
         * ```
         */
        live?: boolean;
        /**
         * Whether to start the command automatically in the multiplexer.
         * @default `true`
         * @example
         * ```js
         * { dev: { autostart: false } }
         * ```
         */
        autostart?: Input<boolean>;
      };
  /**
   * Transform the underlying resources.
   * @default No transforms.
   * @example
   * ```js
   * { transform: { endpoint: { description: "HTTP API" } } }
   * ```
   */
  transform?: {
    /**
     * Transform the execution role.
     * @default No transform.
     * @example
     * ```js
     * { transform: { role: { description: "HTTP server role" } } }
     * ```
     */
    role?: Transform<iam.RoleArgs>;
    /**
     * Transform the central group. The local group's name and retention follow it.
     * @default No transform.
     * @example
     * ```js
     * { transform: { logGroup: { retentionInDays: 7 } } }
     * ```
     */
    logGroup?: Transform<cloudwatch.LogGroupArgs>;
    /**
     * Transform the web function.
     * @default No transform.
     * @example
     * ```js
     * { transform: { function: { tags: { team: "api" } } } }
     * ```
     */
    function?: Transform<lambdaweb.FunctionArgs>;
    /**
     * Transform the immutable revision. Changing its build or service configuration replaces it.
     * @default No transform.
     * @example
     * ```js
     * { transform: { revision: { description: "HTTP server revision" } } }
     * ```
     */
    revision?: Transform<lambdaweb.FunctionRevisionArgs>;
    /**
     * Transform the HTTPS endpoint.
     * @default No transform.
     * @example
     * ```js
     * { transform: { endpoint: { description: "HTTP API" } } }
     * ```
     */
    endpoint?: Transform<lambdaweb.FunctionEndpointArgs>;
    /**
     * Transform the Lambda network connector, created when `vpc` is set.
     * @default No transform.
     * @example
     * ```js
     * { transform: { networkConnector: { timeouts: { create: "20m" } } } }
     * ```
     */
    networkConnector?: Transform<lambda.CoreNetworkConnectorArgs>;
    /**
     * Transform the IAM role Lambda uses to create the network connector's network
     * interfaces in the VPC, created when `vpc` is set.
     * @default No transform.
     * @example
     * ```js
     * { transform: { operatorRole: { description: "Connects the HTTP server" } } }
     * ```
     */
    operatorRole?: Transform<iam.RoleArgs>;
    /**
     * Transform the CloudFront distribution, created when `domain` is set. It has no
     * effect with `router`, which doesn't create a distribution.
     * @default No transform.
     * @example
     * ```js
     * { transform: { cdn: (args) => { args.wait = false; } } }
     * ```
     */
    cdn?: Transform<CdnArgs>;
    /**
     * Transform the function's resource policy, created when `domain` or `router` is
     * set. To allow other callers, add statements to it and keep the distribution's.
     * @default No transform.
     * @example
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
    resourcePolicy?: Transform<lambdaweb.ResourcePolicyArgs>;
  };
}

/**
 * The `WebFunction` component deploys an HTTP server to AWS Lambda web functions. It
 * uses Node.js 24 on Arm64 and a HomeRegion HTTPS endpoint. With `vpc`, its outbound
 * traffic goes through a VPC. With `domain`, it's served from a custom domain through
 * CloudFront. With `router`, it reuses a shared `Router` distribution instead.
 * MultiRegion endpoints, custom runtimes, and event-source subscriptions are not
 * supported by this component.
 *
 * Unlike `Function`, your entrypoint starts an HTTP listener; Lambda does not call an
 * exported handler. Each environment can serve concurrent requests and remain active
 * across requests, so keep request state separate and do not assume one invocation at
 * a time.
 *
 * SST uploads code under a content-hashed S3 key and uses the native `@pulumi/aws`
 * resources to create a revision. The endpoint explicitly routes all traffic to that
 * revision; Pulumi updates it before deleting the replaced revision. This is not a
 * health-checked rollout and does not provide automatic application rollback.
 * The deployment role needs permission to manage Lambda web functions, revisions, and
 * endpoints, plus IAM, S3, and Logs resources. The provider internally creates the bare
 * function through Cloud Control, so the deployment role also needs
 * `cloudformation:CreateResource` and `cloudformation:GetResourceRequestStatus`.
 * With `vpc`, it also needs permission to create, update and delete Lambda network
 * connectors, `lambda:PassNetworkConnector` to give a revision its connector, and
 * `iam:PassRole` on the operator role.
 * With `domain`, it also needs permission to manage CloudFront distributions, origin
 * access controls, cache policies and CloudFront Functions, the function's resource
 * policy, an ACM certificate in `us-east-1`, and the DNS records.
 * With `router`, it also needs permission to update the Router's CloudFront key-value
 * store (`cloudfront-keyvaluestore` / `KvKeys` and `KvRoutesUpdate`) and to create the
 * function's resource policy granting the shared distribution
 * `lambda:InvokeWebFunctionEndpoint`. Routers with `protection:
 * "oac-with-edge-signing"` are rejected for this path.
 * These permissions belong to the deployment role, not the application execution role.
 * The function and code bucket names are retained across ordinary deployments.
 * SST manages both the central CloudWatch group and its HomeRegion `.local` group with
 * the configured retention, and grants the execution role access only to those groups.
 * The function receives the provider's default tags, including SST's app and stage tags.
 * AWS revisions and endpoints inherit these tags from their function.
 *
 * :::caution
 * Resource readiness does not check that your server starts listening. Lambda can
 * report the revision and endpoint as Active even when application initialization fails.
 * Send a test request and check the application logs after deployment.
 * :::
 *
 * @example
 * ```ts title="sst.config.ts"
 * const server = new sst.aws.WebFunction("Server", {
 *   entrypoint: "src/server.ts",
 *   dev: { command: "tsx watch src/server.ts" }
 * });
 * return { url: server.url };
 * ```
 *
 * ```ts title="src/server.ts"
 * import { createServer } from "node:http";
 * const endpoint = new URL(`http://${process.env.AWS_LAMBDA_HTTP_ENDPOINT}`);
 * createServer((_request, response) => response.end("Hello world"))
 *   .listen(Number(endpoint.port), endpoint.hostname);
 * ```
 */
export class WebFunction extends Component implements Link.Linkable {
  private readonly function?: lambdaweb.Function;
  private readonly revision?: lambdaweb.FunctionRevision;
  private readonly endpoint?: lambdaweb.FunctionEndpoint;
  private readonly codeBucket?: s3.Bucket;
  private readonly codeObject?: s3.BucketObjectv2;
  private readonly versioning?: s3.BucketVersioning;
  private readonly codeBucketPolicy?: s3.BucketPolicy;
  private readonly role: iam.Role;
  private readonly logGroup: cloudwatch.LogGroup;
  private readonly localLogGroup?: cloudwatch.LogGroup;
  private readonly devUrl?: Output<string>;
  private readonly networkConnector?: lambda.CoreNetworkConnector;
  private readonly operatorRole?: iam.Role;
  private readonly cdn?: Cdn;
  private readonly originAccessControl?: cloudfront.OriginAccessControl;
  private readonly resourcePolicy?: lambdaweb.ResourcePolicy;
  private readonly routerUrl?: Output<string>;

  constructor(
    name: string,
    args: WebFunctionArgs,
    opts: ComponentResourceOptions = {},
  ) {
    if (!args)
      throw new VisibleError(`The "${name}" WebFunction needs an entrypoint.`);
    if (args.entrypoint === undefined || args.entrypoint === null)
      throw new VisibleError(`The "${name}" WebFunction needs an entrypoint.`);
    if (typeof args.entrypoint === "string")
      validateEntrypoint(args.entrypoint);
    if (typeof args.timeout === "string") validateTimeout(args.timeout);
    if (typeof args.maxConcurrencyPerEnvironment === "number")
      integer(
        "maxConcurrencyPerEnvironment",
        args.maxConcurrencyPerEnvironment,
        1,
        128,
      );
    if (isPlainRecord(args.environment)) validateEnvironment(args.environment);
    if (args.domain && args.router)
      throw new VisibleError(
        `The "${name}" WebFunction can't set both "domain" and "router". Use "router" to share a Router across stages, or "domain" for a dedicated distribution.`,
      );
    if ((args.domain || args.router) && isPlainRecord(args.url))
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
    if (!($dev && args.dev !== false)) {
      if (args.bundle === undefined && typeof args.entrypoint === "string")
        validateSource(path.resolve($cli.paths.root, args.entrypoint));
      if (Array.isArray(args.copyFiles))
        for (const item of args.copyFiles) {
          if (!isPlainRecord(item)) continue;
          if (
            typeof item.from === "string" &&
            (item.to === undefined || typeof item.to === "string")
          )
            validateCopyFile(item.from, item.to);
        }
    }
    super(__pulumiType, name, args, opts);

    const self = this;
    const dev = $dev && args.dev !== false;
    // Live, the web function is deployed with a bridge to the local server.
    const live = dev && isPlainRecord(args.dev) && args.dev.live === true;
    const deployed = !dev || live;
    const region = getRegionOutput({}, opts).region;
    const links = Link.getProperties(args.link);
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
              name: $app.name,
              stage: $app.stage,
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
          `The "${name}" WebFunction's "url.authorization" must be "none" or "iam".`,
        );
      if (args.domain || args.router)
        validateDomainAuthorization(url?.authorization);
      if (logging?.retention !== undefined && !(logging.retention in RETENTION))
        throw new VisibleError(
          `The "${name}" WebFunction's "logging.retention" is invalid.`,
        );
      return {
        seconds,
        maximum,
        maxEnvironments,
        rateLimit,
        authType:
          url?.authorization === "iam" || args.domain || args.router
            ? "IamAuth"
            : "ApplicationManaged",
        logging: logging ?? {},
      };
    });
    const logGroup = new cloudwatch.LogGroup(
      ...transform(
        args.transform?.logGroup,
        `${name}LogGroup`,
        {
          name: `/aws/lambda/web/${physicalName(64, name)}`,
          retentionInDays: settings.apply(
            ({ logging }) => RETENTION[logging.retention ?? "1 month"],
          ),
        },
        { parent: self, ignoreChanges: ["name"] },
      ),
    );
    this.logGroup = logGroup;
    const localLogGroup = !deployed
      ? undefined
      : new cloudwatch.LogGroup(
          `${name}LocalLogGroup`,
          {
            name: interpolate`${logGroup.name}.local`,
            retentionInDays: logGroup.retentionInDays,
          },
          { parent: self, ignoreChanges: ["name"] },
        );
    this.localLogGroup = localLogGroup;

    const codeBucket = !deployed
      ? undefined
      : new s3.Bucket(
          `${name}CodeBucket`,
          {
            forceDestroy: true,
          },
          { parent: self },
        );
    this.codeBucket = codeBucket;
    const versioning =
      codeBucket &&
      new s3.BucketVersioning(
        `${name}CodeVersioning`,
        {
          bucket: codeBucket.bucket,
          versioningConfiguration: { status: "Enabled" },
        },
        { parent: self },
      );
    this.versioning = versioning;
    const publicAccessBlock =
      codeBucket &&
      new s3.BucketPublicAccessBlock(
        `${name}CodePublicAccessBlock`,
        {
          bucket: codeBucket.bucket,
          blockPublicAcls: true,
          blockPublicPolicy: true,
          ignorePublicAcls: true,
          restrictPublicBuckets: true,
        },
        { parent: self },
      );
    const managedLinks = args.linkPermissions
      ? createManagedLinkPermissions(name, args.link, args.linkPermissions, {
          parent: self,
        })
      : undefined;
    const [roleName, roleArgs, roleOpts] = transform(
      args.transform?.role,
      `${name}Role`,
      {
        assumeRolePolicy: iam.getPolicyDocumentOutput({
          statements: [
            {
              actions: ["sts:AssumeRole", "sts:TagSession"],
              principals: [
                { type: "Service", identifiers: ["lambda.amazonaws.com"] },
              ],
            },
            ...(dev
              ? [
                  {
                    actions: ["sts:AssumeRole"],
                    principals: [
                      {
                        type: "AWS",
                        identifiers: [
                          getCallerIdentityOutput({}, opts).accountId,
                        ],
                      },
                    ],
                  },
                ]
              : []),
          ],
        }).json,
        inlinePolicies: [
          {
            name: "inline",
            policy: all([
              args.permissions ?? [],
              // Unlike Function, this needs no managedLinks.fallback: the log
              // grants below keep the policy from ever being empty, so the old
              // one is always replaced and keeps no unlinked resource's grants.
              managedLinks?.inline ??
                Link.getInclude<Permission>("aws.permission", args.link),
              live ? Function.appsync() : undefined,
            ]).apply(
              ([permissions, links, appsync]) =>
                iam.getPolicyDocumentOutput({
                  statements: [
                    ...permissions,
                    ...links,
                    // the bridge talks to sst dev over AppSync
                    ...(appsync
                      ? [
                          {
                            actions: ["appsync:*"],
                            resources: Function.appsyncResources(appsync),
                          },
                        ]
                      : []),
                    {
                      actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
                      resources: [
                        interpolate`${logGroup.arn}:*`,
                        ...(localLogGroup
                          ? [interpolate`${localLogGroup.arn}:*`]
                          : []),
                      ],
                    },
                  ].map((item) => ({
                    effect:
                      ("effect" in item ? item.effect : "allow") === "deny"
                        ? "Deny"
                        : "Allow",
                    actions: item.actions,
                    resources: item.resources,
                    conditions:
                      "conditions" in item ? item.conditions : undefined,
                  })),
                }).json,
            ),
          },
        ],
      },
      { parent: self },
    );
    // The link policies are attached one by one, so the role's list of managed
    // policies stays unmanaged and a policy attached to it some other way, such as
    // a RolePolicyAttachment in the app, stays attached. A role that sets the list
    // detaches every policy not in it, so the two can't be combined.
    if (managedLinks && roleArgs.managedPolicyArns !== undefined)
      throw new VisibleError(
        `The "${name}" WebFunction can't set "managedPolicyArns" in "transform.role" with "linkPermissions": the role would detach the link policies. Attach other policies with an "aws.iam.RolePolicyAttachment" on "nodes.role" instead.`,
      );
    const role = new iam.Role(roleName, roleArgs, roleOpts);
    this.role = role;
    // Each attachment takes its policy's ARN, so Pulumi deletes it, detaching the
    // policy, before the policy, and opting out or removing the stage doesn't fail
    // with DeleteConflict.
    const linkAttachments = args.linkPermissions
      ? managedPolicyAttachments(
          name,
          Object.keys(args.linkPermissions.managed).sort(),
          "WebFunction",
        ).map(
          (group, i) =>
            new iam.RolePolicyAttachment(
              `${name}Link${group}PolicyAttachment`,
              { role: role.name, policyArn: managedLinks!.policies[i].arn },
              { parent: self },
            ),
        )
      : [];

    // The local server's URL in sst dev. Live, `url` is the endpoint's instead.
    let localUrl: Output<string> | undefined;
    if (dev) {
      const config = args.dev || {};
      localUrl = output(config.url ?? "http://localhost:8080").apply(
        (value) => {
          const url = new URL(value);
          if (
            !["http:", "https:"].includes(url.protocol) ||
            url.username ||
            url.password
          )
            throw new VisibleError(
              `The "${name}" WebFunction's "dev.url" must be an HTTP URL without credentials.`,
            );
          return value;
        },
      );
      if (!live) this.devUrl = localUrl;
      new DevCommand(
        `${name}Dev`,
        {
          link: args.link,
          dev: {
            title: name,
            autostart: config.autostart ?? true,
            directory: config.directory ?? args.bundle,
            command:
              config.command ??
              all([args.entrypoint, args.bundle, config.directory]).apply(
                ([entrypoint, bundle, directory]) => {
                  const source = path.resolve(
                    $cli.paths.root,
                    bundle ?? ".",
                    entrypoint,
                  );
                  const working = path.resolve(
                    $cli.paths.root,
                    directory ?? bundle ?? ".",
                  );
                  const relative = path.relative(working, source);
                  return `node --watch '${relative.replaceAll(
                    "'",
                    "'\"'\"'",
                  )}'`;
                },
              ),
          },
          environment: all([
            environment,
            Link.propertiesToEnv(links),
            region,
            localUrl,
          ]).apply(([environment, linkedEnvironment, region, value]) => {
            const url = new URL(value);
            return {
              ...environment,
              ...linkedEnvironment,
              AWS_REGION: region,
              AWS_LAMBDA_HTTP_ENDPOINT: `${url.hostname}:${
                url.port || (url.protocol === "https:" ? "443" : "80")
              }`,
            };
          }),
          aws: { role: role.arn },
        },
        // the local server runs with the role as soon as it starts
        { parent: self, dependsOn: linkAttachments },
      );
      if (!live) {
        this.registerOutputs({ _hint: this.url });
        return;
      }
    }

    const { zip, cloudEnvironment } = live
      ? createBridgeCode()
      : createServerCode();
    const codeObject = new s3.BucketObjectv2(
      `${name}Code`,
      {
        bucket: codeBucket!.bucket,
        key: interpolate`code/${zip.hash}.zip`,
        source: zip.path.apply((file) => new asset.FileArchive(file)),
        sourceHash: zip.hash,
      },
      {
        parent: self,
        dependsOn: [versioning!, publicAccessBlock!],
        deleteBeforeReplace: false,
      },
    );
    this.codeObject = codeObject;
    const fn = new lambdaweb.Function(
      ...transform(
        args.transform?.function,
        `${name}Function`,
        {
          // Component supplies the app/stage-prefixed name before provider registration.
          functionName: "",
        },
        { parent: self },
      ),
    );
    this.function = fn;
    const codeBucketPolicy = new s3.BucketPolicy(
      `${name}CodeBucketPolicy`,
      {
        bucket: codeBucket!.bucket,
        policy: all([
          codeBucket!.arn,
          fn.arn,
          getCallerIdentityOutput({}, opts).accountId,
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
      { parent: self, dependsOn: [publicAccessBlock!] },
    );
    this.codeBucketPolicy = codeBucketPolicy;
    // The bridge doesn't need the VPC, and the local server reaches it through
    // `sst tunnel`.
    const network = live ? undefined : createNetworkConnector();
    this.networkConnector = network?.connector;
    this.operatorRole = network?.operatorRole;
    const revision = new lambdaweb.FunctionRevision(
      ...transform(
        args.transform?.revision,
        `${name}Revision`,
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
            egressNetworkConnectorArn: network?.connector.latestVersionArn,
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
        {
          parent: self,
          // a revision serves with the role as soon as it's deployed
          dependsOn: [codeBucketPolicy, ...linkAttachments],
          deleteBeforeReplace: false,
        },
      ),
    );
    this.revision = revision;
    const endpoint = new lambdaweb.FunctionEndpoint(
      ...transform(
        args.transform?.endpoint,
        `${name}Endpoint`,
        {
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
        },
        { parent: self },
      ),
    );
    this.endpoint = endpoint;
    const domain = createDomain();
    const router = createRouter();
    this.cdn = domain?.cdn;
    this.originAccessControl = domain?.originAccessControl;
    this.resourcePolicy = domain?.resourcePolicy ?? router?.resourcePolicy;
    this.routerUrl = router?.url;

    this.registerOutputs({
      _hint: this.url,
      // sst dev sends the bridge's requests to the local server
      ...(live ? { _webFunction: { url: localUrl } } : {}),
    });

    // The server's code, built, and the environment it runs with.
    function createServerCode() {
      const encryptionKey = functionEncryptionKey().base64;
      const build = all([
        args.entrypoint,
        args.bundle,
        args.nodejs,
        args.copyFiles ?? [],
        encryptionKey,
        links,
      ]).apply(
        async ([
          entrypoint,
          customBundle,
          nodejs,
          copyFiles,
          encryptionKey,
          links,
        ]) => {
          validateEntrypoint(entrypoint);
          const files = copyFiles.map((item) =>
            validateCopyFile(item.from, item.to),
          );
          let bundle: string | undefined;
          let handler: string;
          if (customBundle !== undefined) {
            bundle = path.resolve($cli.paths.root, customBundle);
            const entry = path.resolve(bundle, entrypoint);
            if (
              !isWithin(bundle, entry) ||
              !fs.existsSync(entry) ||
              !fs.statSync(entry).isFile()
            )
              throw new VisibleError(
                `The "${name}" WebFunction's entrypoint must be a file inside its bundle.`,
              );
            if (!/[.](mjs|cjs|js)$/.test(entrypoint))
              throw new VisibleError(
                `The "${name}" WebFunction's bundled entrypoint must be a JavaScript file.`,
              );
            handler = path.relative(bundle, entry).split(path.sep).join("/");
          } else {
            const entry = path.resolve($cli.paths.root, entrypoint);
            validateSource(entry);
            handler =
              entry.slice(0, entry.length - path.extname(entry).length) +
              ".main";
          }
          const install = Array.isArray(nodejs?.install)
            ? Object.fromEntries(nodejs.install.map((value) => [value, "*"]))
            : nodejs?.install;
          const result = await rpc.call<{
            out: string;
            handler: string;
            errors: string[];
            sourcemaps: string[];
          }>("Runtime.Build", {
            functionID: name,
            handler,
            bundle,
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
            entrypoint: bundle
              ? handler
              : result.handler.slice(0, -path.extname(result.handler).length) +
                (nodejs?.format === "cjs" ? ".cjs" : ".mjs"),
            resourceFile: bundle ? `.sst/${name}/resource.enc` : "resource.enc",
            sourcemaps: nodejs?.sourcemap ? [] : result.sourcemaps,
            copyFiles: files,
          };
        },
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
                `The "${name}" WebFunction's environment variable "${key}" must be a non-empty string.`,
              );
            environmentSize +=
              Buffer.byteLength(key, "utf8") + Buffer.byteLength(value, "utf8");
          }
          if (environmentSize > 32 * 1024)
            throw new VisibleError(
              `The "${name}" WebFunction's environment variables exceed 32 KiB, including SST's managed values.`,
            );
          if (!fs.existsSync(path.join(directory, entrypoint)))
            throw new VisibleError(
              `The "${name}" WebFunction's build did not produce "${entrypoint}".`,
            );
          const zipPath = path.join(
            $cli.paths.work,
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
            if (
              file !== resourceFile &&
              (file === "resource.enc" || file.startsWith(".sst/"))
            )
              continue;
            if (!(await fs.promises.lstat(source)).isDirectory())
              files.set(file, source);
          }
          // Deployment-mode Runtime.Build does not copy files. Overlay both built and
          // prebuilt packages here; later entries override earlier ones, as in Function.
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
              `The "${name}" WebFunction's build did not produce its encrypted resource file.`,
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
                `The "${name}" WebFunction's symlink "${destination}" must point to an existing relative target inside the deployment package.`,
              );
          }
          if (!files.has(entrypoint))
            throw new VisibleError(
              `The "${name}" WebFunction's entrypoint is excluded from its deployment package.`,
            );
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
              archive.file(source, {
                name: file,
                date: new Date(0),
              });
            archive.finalize().catch(reject);
          });
          // Hashed through a Uint8Array view of the same bytes, as in Function
          const zipBytes = await fs.promises.readFile(zipPath);
          return {
            path: zipPath,
            hash: crypto
              .createHash("sha256")
              .update(
                new Uint8Array(
                  zipBytes.buffer,
                  zipBytes.byteOffset,
                  zipBytes.byteLength,
                ),
              )
              .digest("hex"),
            entrypoint,
          };
        },
      );
      return { zip, cloudEnvironment };
    }

    // The bridge that sends the requests to sst dev, and the environment it finds
    // sst dev with. Neither changes from one deploy to the next, so the revision
    // doesn't either.
    function createBridgeCode() {
      const cloudEnvironment = all([region, Function.appsync()]).apply(
        ([region, appsync]) => ({
          SST_APP: $app.name,
          SST_STAGE: $app.stage,
          SST_FUNCTION_ID: name,
          // sst dev's AppSync is in its own region, as for a function
          SST_REGION: process.env.SST_AWS_REGION || region,
          SST_APPSYNC_HTTP: appsync.http,
          SST_APPSYNC_REALTIME: appsync.realtime,
          AWS_LAMBDA_NODEJS_ENTRYPOINT: "index.mjs",
          ...(process.env.SST_FUNCTION_TIMEOUT
            ? { SST_FUNCTION_TIMEOUT: process.env.SST_FUNCTION_TIMEOUT }
            : {}),
          // CloudFront sets X-Forwarded-Host, so the bridge keeps it; without a
          // domain, it drops a caller's
          ...(args.domain || args.router
            ? { SST_WEB_FUNCTION_DOMAIN: "true" }
            : {}),
        }),
      );
      return { zip: output(bridgeZip()), cloudEnvironment };
    }

    function createDomain() {
      if (!args.domain) return;

      const originAccessControl = new cloudfront.OriginAccessControl(
        `${name}OriginAccessControl`,
        {
          // Component supplies the app/stage-prefixed name.
          name: "",
          originAccessControlOriginType: "lambda",
          // The only signing behavior a web function origin accepts. CloudFront
          // signs with an unsigned payload and passes on the viewer's `Authorization`.
          signingBehavior: "always-amz-auth",
          signingProtocol: "sigv4",
        },
        { parent: self },
      );
      const cachePolicy = new cloudfront.CachePolicy(
        `${name}CachePolicy`,
        {
          comment: "SST web function cache policy",
          // Nothing is cached unless the server sends `Cache-Control`.
          defaultTtl: 0,
          maxTtl: 31536000,
          minTtl: 0,
          parametersInCacheKeyAndForwardedToOrigin: {
            // CloudFront forwards `Authorization` on GET and HEAD only when it's in
            // the cache policy. Keying on it, the cookies and the query string also
            // keeps a cached response from reaching another user.
            headersConfig: {
              headerBehavior: "whitelist",
              headers: { items: ["authorization", "x-forwarded-host"] },
            },
            cookiesConfig: { cookieBehavior: "all" },
            queryStringsConfig: { queryStringBehavior: "all" },
            enableAcceptEncodingBrotli: true,
            enableAcceptEncodingGzip: true,
          },
        },
        { parent: self },
      );
      const requestFunction = new cloudfront.Function(
        `${name}RequestFunction`,
        {
          runtime: "cloudfront-js-2.0",
          // The endpoint needs its own domain as `Host`, so pass the viewer's on.
          code: [
            `function handler(event) {`,
            `  var request = event.request;`,
            `  request.headers["x-forwarded-host"] = { value: request.headers.host.value };`,
            `  return request;`,
            `}`,
          ].join("\n"),
        },
        { parent: self },
      );
      const cdn = new Cdn(
        ...transform(
          args.transform?.cdn,
          `${name}Cdn`,
          {
            comment: `${name} web function`,
            domain: args.domain,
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
                  // CloudFront's default limit; longer needs a quota increase.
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
              // returns 404 for any `Host` other than its own domain.
              originRequestPolicyId: "b689b0a8-53d0-40ab-baf2-68738e2966ac",
              // Lambda@Edge origin triggers aren't supported with a web function
              // origin, so only a CloudFront Function runs here.
              functionAssociations: [
                {
                  eventType: "viewer-request",
                  functionArn: requestFunction.arn,
                },
              ],
            },
          },
          { parent: self },
        ),
      );
      const resourcePolicy = new lambdaweb.ResourcePolicy(
        ...transform(
          args.transform?.resourcePolicy,
          `${name}ResourcePolicy`,
          {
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
          },
          { parent: self },
        ),
      );
      return { cdn, originAccessControl, resourcePolicy };
    }

    function createRouter() {
      if (!args.router) return;

      const normalized = normalizeRouteArgs(args.router);
      if (!normalized) return;

      // Check the Router before anything is written. The KV entries, the route
      // and the resource policy all read from `route`, so none of them is created
      // when it rejects.
      const route = normalized.apply((route) =>
        all([route.routerProtection, route.routerForwardsAuthorization]).apply(
          ([protection, forwardsAuthorization]) => {
            // The Router's cache policy has to include `authorization`. A Router
            // that an older version of SST deployed doesn't have the tag that says so.
            if (!forwardsAuthorization)
              throw new VisibleError(
                `The "${name}" WebFunction can't use this Router yet. Its cache policy doesn't include the "Authorization" header, because the stage that owns the Router was last deployed with an older version of SST. Redeploy that stage, then deploy this one.`,
              );
            // The route metadata sets `always-amz-auth` OAC itself, so a Router with
            // protection "none" still signs. Edge signing doesn't work: CloudFront
            // rejects a Lambda@Edge origin trigger on a web function origin with OAC.
            if (protection?.mode === "oac-with-edge-signing")
              throw new VisibleError(
                `The "${name}" WebFunction can't use a Router with protection "oac-with-edge-signing". CloudFront rejects Lambda@Edge origin triggers on web function origins with OAC. Use protection "oac" or omit protection (route metadata still enables always-amz-auth OAC).`,
              );
            return route;
          },
        ),
      );

      // A classic Function hashes `app-stage-name` for its route, so this one has its
      // type in it too, and a Function and a WebFunction of the same name don't write
      // the same KV key.
      const routeNamespace = crypto
        .createHash("md5")
        .update(`${$app.name}-${$app.stage}-WebFunction-${name}`)
        .digest("hex")
        .substring(0, 4);

      new KvKeys(
        `${name}RouteKey`,
        {
          store: route.routerKvStoreArn,
          namespace: routeNamespace,
          entries: all([endpoint.domainName, route, settings.seconds]).apply(
            ([domainName, route, seconds]) => {
              // The Router waits 20 seconds for a response unless told otherwise.
              // Wait as long as the function can run, up to 60 seconds, like the
              // distribution that `domain` creates. An explicit `readTimeout` on the
              // route wins.
              const timeouts = {
                connectionTimeout: route.connectionTimeout
                  ? toSeconds(route.connectionTimeout)
                  : undefined,
                readTimeout: route.readTimeout
                  ? toSeconds(route.readTimeout)
                  : Math.min(seconds, 60),
                keepAliveTimeout: route.keepAliveTimeout
                  ? toSeconds(route.keepAliveTimeout)
                  : undefined,
              };
              return {
                metadata: JSON.stringify({
                  host: domainName,
                  rewrite: route.rewrite,
                  origin: {
                    originAccessControlConfig: {
                      enabled: true,
                      signingBehavior: "always-amz-auth",
                      signingProtocol: "sigv4",
                      originType: "lambda",
                    },
                    connectionAttempts: route.connectionAttempts,
                    timeouts,
                  },
                }),
              };
            },
          ),
          purge: false,
        },
        { parent: self, deletedWith: routerKvDeletedWith(args.router) },
      );
      new KvRoutesUpdate(
        `${name}RoutesUpdate`,
        {
          store: route.routerKvStoreArn,
          namespace: route.routerKvNamespace,
          key: "routes",
          entry: route.apply((route) =>
            ["url", routeNamespace, route.hostPattern, route.pathPrefix].join(
              ",",
            ),
          ),
        },
        { parent: self, deletedWith: routerKvDeletedWith(args.router) },
      );

      const resourcePolicy = new lambdaweb.ResourcePolicy(
        ...transform(
          args.transform?.resourcePolicy,
          `${name}ResourcePolicy`,
          {
            resourceArn: fn.arn,
            policy: all([endpoint.arn, route.routerDistributionArn]).apply(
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
          },
          { parent: self },
        ),
      );

      return { url: route.routerUrl, resourcePolicy };
    }

    function normalizeVpc() {
      if (!args.vpc) return;
      if (args.vpc instanceof Vpc) {
        const result = {
          privateSubnets: args.vpc.privateSubnets,
          securityGroups: args.vpc.securityGroups,
        };
        return all([
          args.vpc.id,
          args.vpc.nodes.natGateways,
          args.vpc.nodes.natInstances,
        ]).apply(([id, natGateways, natInstances]) => {
          if (natGateways.length === 0 && natInstances.length === 0)
            warnOnce(
              `\nWarning: The "${name}" WebFunction is in the "${id}" VPC, which does not have a NAT gateway. Its server can't reach the internet. To let it, set the "nat" prop on the "Vpc" component.\n`,
            );
          return result;
        });
      }
      return output(args.vpc);
    }

    function createNetworkConnector() {
      const vpc = normalizeVpc();
      if (!vpc) return;
      const partition = getPartitionOutput({}, opts).partition;

      const operatorRole = new iam.Role(
        ...transform(
          args.transform?.operatorRole,
          `${name}OperatorRole`,
          {
            assumeRolePolicy: iam.assumeRolePolicyForPrincipal({
              Service: "network-connectors.lambda.amazonaws.com",
            }),
            inlinePolicies: [
              {
                name: "inline",
                policy: iam.getPolicyDocumentOutput({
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
                }).json,
              },
            ],
          },
          { parent: self },
        ),
      );

      const connector = new lambda.CoreNetworkConnector(
        ...transform(
          args.transform?.networkConnector,
          `${name}NetworkConnector`,
          {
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
            // and leaves a FAILED connector behind, so wait until the role is
            // 20 seconds old.
            operatorRole: all([
              operatorRole.arn,
              operatorRole.createDate,
            ]).apply(async ([arn, created]) => {
              const wait = Date.parse(created) + 20_000 - Date.now();
              if (wait > 0) await new Promise((r) => setTimeout(r, wait));
              return arn;
            }),
          },
          { parent: self },
        ),
      );
      return { connector, operatorRole };
    }

    function validateDomainAuthorization(authorization: unknown) {
      if (authorization === "none")
        throw new VisibleError(
          `The "${name}" WebFunction can't set "url.authorization" to "none" with "domain" or "router". Its endpoint uses IAM authorization, so that CloudFront signs its requests with origin access control.`,
        );
    }
    function integer(
      property: string,
      value: number,
      min: number,
      max: number,
    ) {
      if (!Number.isInteger(value) || value < min || value > max)
        throw new VisibleError(
          `The "${name}" WebFunction's "${property}" must be an integer between ${min} and ${max}.`,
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
          `The "${name}" WebFunction's "scaling.rateLimit" is not a supported request rate.`,
        );
    }
    function validateSource(entry: string) {
      if (!fs.existsSync(entry) || !fs.statSync(entry).isFile())
        throw new VisibleError(
          `The "${name}" WebFunction can't find its entrypoint at "${entry}".`,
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
          `The "${name}" WebFunction's entrypoint must be a JavaScript or TypeScript source file.`,
        );
      if (siblings.length > 1)
        throw new VisibleError(
          `The "${name}" WebFunction's entrypoint is ambiguous: files with the same basename (${siblings.join(
            ", ",
          )}) exist. Rename them to distinct basenames.`,
        );
    }
    function validateCopyFile(fromValue: string, toValue?: string) {
      const from = path.resolve($cli.paths.root, fromValue);
      const to = toValue ?? fromValue;
      if (
        path.isAbsolute(to) ||
        !isWithin("/bundle", path.resolve("/bundle", to))
      )
        throw new VisibleError(
          `The "${name}" WebFunction's copyFiles destination must stay inside the bundle.`,
        );
      if (!fs.existsSync(from))
        throw new VisibleError(
          `The "${name}" WebFunction can't find copyFiles source "${fromValue}".`,
        );
      const stats = fs.statSync(from);
      if (!stats.isFile() && !stats.isDirectory())
        throw new VisibleError(
          `The "${name}" WebFunction's copyFiles source must be a file or directory.`,
        );
      return { from, to, isDir: stats.isDirectory() };
    }
    function validateTimeout(value: DurationMinutes) {
      if (!/^\d+ (seconds?|minutes?)$/.test(value))
        throw new VisibleError(
          `The "${name}" WebFunction's "timeout" must be a whole number of seconds or minutes.`,
        );
      return integer("timeout", toSeconds(value), 3, 900);
    }
    function validateEntrypoint(value: string) {
      if (typeof value !== "string" || !value.trim())
        throw new VisibleError(
          `The "${name}" WebFunction needs a non-empty entrypoint.`,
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
            `The "${name}" WebFunction's environment variable "${key}" is reserved.`,
          );
        if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(key))
          throw new VisibleError(
            `The "${name}" WebFunction's environment variable "${key}" has an invalid name.`,
          );
      }
    }
  }

  /**
   * The full HTTPS URL (including `https://`). With `domain`, this is that custom
   * domain's URL. With `router`, it's the Router URL for the route (the route's
   * `domain` if set, otherwise the Router's own URL, plus any path prefix). In
   * `sst dev`, it's the local URL, unless a web function is deployed there with
   * `dev.live` or `dev: false`; then it's the endpoint's, or that routed /
   * domain URL.
   */
  public get url(): Output<string> {
    return (
      this.devUrl ??
      this.routerUrl ??
      (this.cdn
        ? this.cdn.domainUrl.apply((url) => url!)
        : interpolate`https://${this.endpoint!.domainName}`)
    );
  }
  /**
   * The URL of the endpoint's own domain. With `domain` or `router`, requests to it need
   * to be signed. Not available in `sst dev`, unless `dev.live` is set or `dev` is
   * `false`.
   */
  public get endpointUrl() {
    return this.endpoint && interpolate`https://${this.endpoint.domainName}`;
  }
  /**
   * The web function ARN. Not available in `sst dev`, unless `dev.live` is set or `dev`
   * is `false`.
   */
  public get arn() {
    return this.function?.arn;
  }
  /**
   * The endpoint ARN. Not available in `sst dev`, unless `dev.live` is set or `dev` is
   * `false`.
   */
  public get endpointArn() {
    return this.endpoint?.arn;
  }
  /**
   * The immutable revision ARN. Not available in `sst dev`, unless `dev.live` is set or
   * `dev` is `false`. With `dev.live`, it's the bridge's revision.
   */
  public get revisionArn() {
    return this.revision?.arn;
  }
  /**
   * The underlying resources. Deployment resources are absent in `sst dev`, unless
   * `dev.live` is set or `dev` is `false`.
   */
  public get nodes() {
    return {
      function: this.function,
      revision: this.revision,
      endpoint: this.endpoint,
      codeBucket: this.codeBucket,
      codeObject: this.codeObject,
      versioning: this.versioning,
      codeBucketPolicy: this.codeBucketPolicy,
      role: this.role,
      logGroup: this.logGroup,
      localLogGroup: this.localLogGroup,
      /**
       * The Lambda network connector. Only created when `vpc` is set, and not in
       * `sst dev` while the server runs locally.
       */
      networkConnector: this.networkConnector,
      /**
       * The IAM role Lambda uses to create the network connector's network interfaces.
       * Only created with the network connector.
       */
      operatorRole: this.operatorRole,
      /**
       * The CloudFront distribution in front of the endpoint. Only created when
       * `domain` is set. Not created when routing through `router`.
       */
      cdn: this.cdn,
      /**
       * The origin access control the distribution signs requests with. Only created
       * when `domain` is set. Not created when routing through `router` (the Router
       * configures OAC via `updateRequestOrigin`).
       */
      originAccessControl: this.originAccessControl,
      /**
       * The function's resource policy, which grants the distribution permission to
       * invoke the endpoint. Created when `domain` or `router` is set.
       */
      resourcePolicy: this.resourcePolicy,
    };
  }
  /** @internal */
  public getSSTLink() {
    return {
      properties: {
        url: this.url,
        ...(this.endpoint
          ? {
              arn: this.arn,
              endpointArn: this.endpointArn,
            }
          : {}),
      },
      ...(this.endpoint
        ? {
            include: [
              permission({
                actions: ["lambda:InvokeWebFunctionEndpoint"],
                resources: [this.endpointArn!],
              }),
            ],
          }
        : {}),
    };
  }
}

let bridgeZipPromise: Promise<{ path: string; hash: string }> | undefined;

/**
 * The package of the bridge a web function runs live in `sst dev`, made once for
 * every web function. It's the same from one deploy to the next, so its key, and the
 * revision, don't change.
 * @internal
 */
export function bridgeZip() {
  bridgeZipPromise ??= (async () => {
    const directory = path.join($cli.paths.platform, "dist", "web-bridge");
    const zipPath = path.join(
      $cli.paths.work,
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
      // the bridge is run by index.mjs, so it keeps its mode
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
    // Hashed through a Uint8Array view of the same bytes, as in Function
    const zipBytes = await fs.promises.readFile(zipPath);
    return {
      path: zipPath,
      hash: crypto
        .createHash("sha256")
        .update(
          new Uint8Array(
            zipBytes.buffer,
            zipBytes.byteOffset,
            zipBytes.byteLength,
          ),
        )
        .digest("hex"),
    };
  })();
  return bridgeZipPromise;
}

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

const __pulumiType = "sst:aws:WebFunction";
// @ts-expect-error
WebFunction.__pulumiType = __pulumiType;
