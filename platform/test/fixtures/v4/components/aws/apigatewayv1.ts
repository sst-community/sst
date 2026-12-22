import { ApiGatewayLambdaHandler } from "./helpers/apigateway-lambda-handler";
import {
  ComponentResourceOptions,
  Output,
  all,
  interpolate,
  output,
} from "@pulumi/pulumi";
import {
  Component,
  outputId,
  Prettify,
  Transform,
  transform,
} from "../../../../../src/components/component";
import { Link } from "../../../../../src/components/link";
import type { Input } from "../../../../../src/components/input";
import { Function, FunctionArgs, FunctionArn } from "./function.js";
import { hashStringToPrettyString, physicalName, logicalName } from "../../../../../src/components/naming";
import { VisibleError } from "../../../../../src/components/error";
import { RETENTION } from "../../../../../src/components/aws/logging";
import { ApiGatewayV1LambdaRoute } from "./apigatewayv1-lambda-route";
import { ApiGatewayV1Authorizer } from "./apigatewayv1-authorizer";
import { setupApiGatewayAccount } from "../../../../../src/components/aws/helpers/apigateway-account";
import { apigateway, cloudwatch, getRegionOutput } from "@pulumi/aws";
import { Dns } from "../../../../../src/components/dns";
import { dns as awsDns } from "../../../../../src/components/aws/dns";
import { DnsValidatedCertificate } from "./dns-validated-certificate";
import { ApiGatewayV1IntegrationRoute } from "./apigatewayv1-integration-route";
import { ApiGatewayV1UsagePlan } from "./apigatewayv1-usage-plan";
import { useProvider } from "../../../../../src/components/aws/helpers/provider";
import { rpc } from "../../../../../src/components/rpc/rpc";
import crypto from "crypto";

export interface ApiGatewayV1DomainArgs {
  /**
   * Use an existing API Gateway domain name.
   *
   * By default, a new API Gateway domain name is created. If you'd like to use an existing
   * domain name, set the `nameId` to the ID of the domain name and **do not** pass in `name`.
   *
   * @example
   * ```js
   * {
   *   domain: {
   *     nameId: "example.com"
   *   }
   * }
   * ```
   */
  nameId?: Input<string>;
  /**
   * The custom domain you want to use.
   *
   * @example
   * ```js
   * {
   *   domain: {
   *     name: "example.com"
   *   }
   * }
   * ```
   *
   * Can also include subdomains based on the current stage.
   *
   * ```js
   * {
   *   domain: {
   *     name: `${$app.stage}.example.com`
   *   }
   * }
   * ```
   */
  name: Input<string>;
  /**
   * The base mapping for the custom domain. This adds a suffix to the URL of the API.
   *
   * @example
   *
   * Given the following base path and domain name.
   *
   * ```js
   * {
   *   domain: {
   *     name: "api.example.com",
   *     path: "v1"
   *   }
   * }
   * ```
   *
   * The full URL of the API will be `https://api.example.com/v1/`.
   *
   * :::note
   * There's an extra trailing slash when a base path is set.
   * :::
   *
   * By default there is no base path, so if the `name` is `api.example.com`, the full URL will be `https://api.example.com`.
   */
  path?: Input<string>;
  /**
   * The ARN of an ACM (AWS Certificate Manager) certificate that proves ownership of the
   * domain. By default, a certificate is created and validated automatically.
   *
   * :::tip
   * You need to pass in a `cert` for domains that are not hosted on supported `dns` providers.
   * :::
   *
   * To manually set up a domain on an unsupported provider, you'll need to:
   *
   * 1. [Validate that you own the domain](https://docs.aws.amazon.com/acm/latest/userguide/domain-ownership-validation.html) by creating an ACM certificate. You can either validate it by setting a DNS record or by verifying an email sent to the domain owner.
   * 2. Once validated, set the certificate ARN as the `cert` and set `dns` to `false`.
   * 3. Add the DNS records in your provider to point to the API Gateway URL.
   *
   * @example
   * ```js
   * {
   *   domain: {
   *     name: "example.com",
   *     dns: false,
   *     cert: "arn:aws:acm:us-east-1:112233445566:certificate/3a958790-8878-4cdc-a396-06d95064cf63"
   *   }
   * }
   * ```
   */
  cert?: Input<string>;
  /**
   * The DNS provider to use for the domain. Defaults to the AWS.
   *
   * Takes an adapter that can create the DNS records on the provider. This can automate
   * validating the domain and setting up the DNS routing.
   *
   * Supports Route 53, Cloudflare, and Vercel adapters. For other providers, you'll need
   * to set `dns` to `false` and pass in a certificate validating ownership via `cert`.
   *
   * @default `sst.aws.dns`
   *
   * @example
   *
   * Specify the hosted zone ID for the Route 53 domain.
   *
   * ```js
   * {
   *   domain: {
   *     name: "example.com",
   *     dns: sst.aws.dns({
   *       zone: "Z2FDTNDATAQYW2"
   *     })
   *   }
   * }
   * ```
   *
   * Use a domain hosted on Cloudflare, needs the Cloudflare provider.
   *
   * ```js
   * {
   *   domain: {
   *     name: "example.com",
   *     dns: sst.cloudflare.dns()
   *   }
   * }
   * ```
   *
   * Use a domain hosted on Vercel, needs the Vercel provider.
   *
   * ```js
   * {
   *   domain: {
   *     name: "example.com",
   *     dns: sst.vercel.dns()
   *   }
   * }
   * ```
   */
  dns?: Input<false | (Dns & {})>;
}

export interface ApiGatewayV1Args {
  /**
   * Set a custom domain for your REST API.
   *
   * Automatically manages domains hosted on AWS Route 53, Cloudflare, and Vercel. For other
   * providers, you'll need to pass in a `cert` that validates domain ownership and add the
   * DNS records.
   *
   * :::tip
   * Built-in support for AWS Route 53, Cloudflare, and Vercel. And manual setup for other
   * providers.
   * :::
   *
   * @example
   *
   * By default this assumes the domain is hosted on Route 53.
   *
   * ```js
   * {
   *   domain: "example.com"
   * }
   * ```
   *
   * For domains hosted on Cloudflare.
   *
   * ```js
   * {
   *   domain: {
   *     name: "example.com",
   *     dns: sst.cloudflare.dns()
   *   }
   * }
   * ```
   */
  domain?: Input<string | Prettify<ApiGatewayV1DomainArgs>>;
  /**
   * Configure the type of API Gateway REST API endpoint.
   *
   * - `edge`: The default; it creates a CloudFront distribution for the API.
   *   Useful for cases where requests are geographically distributed.
   * - `regional`: Endpoints are deployed in specific AWS regions and are
   *   intended to be accessed directly by clients within or near that region.
   * - `private`: Endpoints allows access to the API only from within a specified
   *   Amazon VPC (Virtual Private Cloud) using VPC endpoints. These do not expose
   *   the API to the public internet.
   *
   * Learn more about the [different types of endpoints](https://docs.aws.amazon.com/apigateway/latest/developerguide/api-gateway-api-endpoint-types.html).
   *
   * @default `{type: "edge"}`
   * @example
   *
   * For example, to create a regional endpoint.
   * ```js
   * {
   *   endpoint: {
   *     type: "regional"
   *   }
   * }
   * ```
   *
   * And to create a private endpoint.
   * ```js
   * {
   *   endpoint: {
   *     type: "private",
   *     vpcEndpointIds: ["vpce-0dccab6fb1e828f36"]
   *   }
   * }
   * ```
   */
  endpoint?: Input<{
    /**
     * The type of the API Gateway REST API endpoint.
     */
    type: "edge" | "regional" | "private";
    /**
     * The VPC endpoint IDs for the `private` endpoint.
     */
    vpcEndpointIds?: Input<Input<string>[]>;
  }>;
  /**
   * Enable the CORS or Cross-origin resource sharing for your API.
   * @default `true`
   * @example
   * Disable CORS.
   * ```js
   * {
   *   cors: false
   * }
   * ```
   */
  cors?: Input<boolean>;
  /**
   * Configure the [API Gateway logs](https://docs.aws.amazon.com/apigateway/latest/developerguide/view-cloudwatch-log-events-in-cloudwatch-console.html) in CloudWatch. By default, access logs are enabled and retained for 1 month.
   * @default `{retention: "1 month"}`
   * @example
   * ```js
   * {
   *   accessLog: {
   *     retention: "forever"
   *   }
   * }
   * ```
   */
  accessLog?: Input<{
    /**
     * The duration the API Gateway logs are retained in CloudWatch.
     * @default `1 month`
     */
    retention?: Input<keyof typeof RETENTION>;
  }>;
  /**
   * [Transform](/docs/components#transform) how this component creates its underlying
   * resources.
   */
  transform?: {
    /**
     * Transform the API Gateway REST API resource.
     */
    api?: Transform<apigateway.RestApiArgs>;
    /**
     * Transform the API Gateway REST API stage resource.
     */
    stage?: Transform<apigateway.StageArgs>;
    /**
     * Transform the API Gateway REST API deployment resource.
     */
    deployment?: Transform<apigateway.DeploymentArgs>;
    /**
     * Transform the CloudWatch LogGroup resource used for access logs.
     */
    accessLog?: Transform<cloudwatch.LogGroupArgs>;
    /**
     * Transform the API Gateway REST API domain name resource.
     */
    domainName?: Transform<apigateway.DomainNameArgs>;
    /**
     * Transform the routes. This is called for every route that is added.
     *
     * :::note
     * This is applied right before the resource is created.
     * :::
     *
     * You can use this to set any default props for all the routes and their handler function.
     * Like the other transforms, you can either pass in an object or a callback.
     *
     * @example
     *
     * Here we are setting a default memory of `2048 MB` for our routes.
     *
     * ```js
     * {
     *   transform: {
     *     route: {
     *       handler: (args, opts) => {
     *         // Set the default if it's not set by the route
     *         args.memory ??= "2048 MB";
     *       }
     *     }
     *   }
     * }
     * ```
     *
     * Defaulting to IAM auth for all our routes.
     *
     * ```js
     * {
     *   transform: {
     *     route: {
     *       args: (props) => {
     *         // Set the default if it's not set by the route
     *         props.auth ??= { iam: true };
     *       }
     *     }
     *   }
     * }
     * ```
     */
    route?: {
      /**
       * Transform the handler function of the route.
       */
      handler?: Transform<FunctionArgs>;
      /**
       * Transform the arguments for the route.
       */
      args?: Transform<ApiGatewayV1RouteArgs>;
    };
  };
}

export interface ApiGatewayV1AuthorizerArgs {
  /**
   * The name of the authorizer.
   * @example
   * ```js
   * {
   *   name: "myAuthorizer"
   * }
   * ```
   */
  name: string;
  /**
   * The Lambda token authorizer function. Takes the handler path or the function args.
   * @example
   * ```js
   * {
   *   tokenFunction: "src/authorizer.index"
   * }
   * ```
   */
  tokenFunction?: Input<string | FunctionArgs>;
  /**
   * The Lambda request authorizer function. Takes the handler path or the function args.
   * @example
   * ```js
   * {
   *   requestFunction: "src/authorizer.index"
   * }
   * ```
   */
  requestFunction?: Input<string | FunctionArgs>;
  /**
   * A list of user pools used as the authorizer.
   * @example
   * ```js
   * {
   *   name: "myAuthorizer",
   *   userPools: [userPool.arn]
   * }
   * ```
   *
   * Where `userPool` is:
   *
   * ```js
   * const userPool = new aws.cognito.UserPool();
   * ```
   */
  userPools?: Input<Input<string>[]>;
  /**
   * Time to live for cached authorizer results in seconds.
   * @default `300`
   * @example
   * ```js
   * {
   *   ttl: 30
   * }
   * ```
   */
  ttl?: Input<number>;
  /**
   * Specifies where to extract the authorization token from the request.
   * @default `"method.request.header.Authorization"`
   * @example
   * ```js
   * {
   *   identitySource: "method.request.header.AccessToken"
   * }
   * ```
   */
  identitySource?: Input<string>;
  /**
   * [Transform](/docs/components#transform) how this component creates its underlying
   * resources.
   */
  transform?: {
    /**
     * Transform the API Gateway authorizer resource.
     */
    authorizer?: Transform<apigateway.AuthorizerArgs>;
  };
}

export interface ApiGatewayV1UsagePlanArgs {
  /**
   * Configure rate limits to protect your API from being overwhelmed by too many
   * requests at once.
   *
   * @example
   * ```js
   * {
   *   throttle: {
   *     rate: 100,
   *     burst: 200
   *   }
   * }
   * ```
   */
  throttle?: Input<{
    /**
     * The maximum number of requests permitted in a short-term spike beyond the
     * rate limit.
     */
    burst?: Input<number>;
    /**
     * The steady-state maximum number of requests allowed per second.
     */
    rate?: Input<number>;
  }>;
  /**
   * Configure a cap on the total number of requests allowed within a specified time
   * period.
   * @example
   * ```js
   * {
   *   quota: {
   *     limit: 1000,
   *     period: "month",
   *     offset: 0
   *   }
   * }
   * ```
   */
  quota?: Input<{
    /**
     * The maximum number of requests that can be made in the specified period of
     * time.
     */
    limit: Input<number>;
    /**
     * The time period for which the quota applies.
     */
    period: Input<"day" | "week" | "month">;
    /**
     * The number of days into the period when the quota counter is reset.
     *
     * For example, this resets the quota at the beginning of each month.
     *
     * ```js
     * {
     *   period: "month",
     *   offset: 0
     * }
     * ```
     */
    offset?: Input<number>;
  }>;
}

export interface ApiGatewayV1ApiKeyArgs {
  /**
   * The value of the API key. If not provided, it will be generated automatically.
   * @example
   * ```js
   * {
   *   value: "d41d8cd98f00b204e9800998ecf8427e"
   * }
   * ```
   */
  value?: Input<string>;
}

export interface ApiGatewayV1RouteArgs {
  /**
   * Enable auth for your REST API. By default, auth is disabled.
   * @default `false`
   * @example
   * ```js
   * {
   *   auth: {
   *     iam: true
   *   }
   * }
   * ```
   */
  auth?: Input<
    | false
    | {
      /**
       * Enable IAM authorization for a given API route.
       *
       * When IAM auth is enabled, clients need to use Signature Version 4 to sign their requests with their AWS credentials.
       */
      iam?: Input<boolean>;
      /**
       * Enable custom Lambda authorization for a given API route. Pass in the authorizer ID.
       * @example
       * ```js
       * {
       *   auth: {
       *     custom: myAuthorizer.id
       *   }
       * }
       * ```
       *
       * Where `myAuthorizer` is:
       *
       * ```js
       * const userPool = new aws.cognito.UserPool();
       * const myAuthorizer = api.addAuthorizer({
       *   name: "MyAuthorizer",
       *   userPools: [userPool.arn]
       * });
       * ```
       */
      custom?: Input<string>;
      /**
       * Enable Cognito User Pool authorization for a given API route.
       *
       * @example
       * You can configure JWT auth.
       *
       * ```js
       * {
       *   auth: {
       *     cognito: {
       *       authorizer: myAuthorizer.id,
       *       scopes: ["read:profile", "write:profile"]
       *     }
       *   }
       * }
       * ```
       *
       * Where `myAuthorizer` is:
       *
       * ```js
       * const userPool = new aws.cognito.UserPool();
       *
       * const myAuthorizer = api.addAuthorizer({
       *   name: "MyAuthorizer",
       *   userPools: [userPool.arn]
       * });
       * ```
       */
      cognito?: Input<{
        /**
         * Authorizer ID of the Cognito User Pool authorizer.
         */
        authorizer: Input<string>;
        /**
         * Defines the permissions or access levels that the authorization token grants.
         */
        scopes?: Input<Input<string>[]>;
      }>;
    }
  >;
  /**
   * Specify if an API key is required for the route. By default, an API key is not
   * required.
   * @default `false`
   * @example
   * ```js
   * {
   *   apiKey: true
   * }
   * ```
   */
  apiKey?: Input<boolean>;
  /**
   * @deprecated Set `streaming: true` on the function definition passed to `api.route()` instead.
   */
  streaming?: Input<boolean>;
  /**
   * The name of the route.
   *
   * By default, SST generates a unique suffix from the route path. Setting `name` gives
   * you a stable, human-readable name like `MyApiRouteGetUserHandler`.
   *
   * Must be unique across all routes.
   *
   * @example
   * ```js
   * {
   *   name: "GetUser"
   * }
   * ```
   */
  name?: string;
  /**
   * [Transform](/docs/components#transform) how this component creates its underlying
   * resources.
   */
  transform?: {
    /**
     * Transform the API Gateway REST API method resource.
     */
    method?: Transform<apigateway.MethodArgs>;
    /**
     * Transform the API Gateway REST API integration resource.
     */
    integration?: Transform<apigateway.IntegrationArgs>;
  };

  /**
   * An existing API Gateway resource to add the route under. This is a path in the
   * REST API, not a Pulumi parent.
   *
   * By default, the route's path starts at the root of the API and the component creates
   * a resource for each segment. With `parent`, the route's path is relative to the
   * parent's path, and the component creates only the segments below it. Use this when
   * another app owns the REST API and the resource, and this app adds its own routes
   * under it.
   *
   * The parent's `path` is needed when the config runs, so it's a plain string. Look the
   * resource up with `aws.apigateway.getResource`, or pass its `id` and `path` yourself.
   *
   * A route is named by its full path: `GET /hello` under `/svc` gets the same name as
   * `GET /svc/hello`.
   *
   * A path in the API is either a `parent` or a resource this component creates, not
   * both. The component refuses a route without `parent` whose path goes through a
   * parent's path, and a `parent` at a path that one of its routes creates, whichever
   * route is declared first. A parent at `/`, the API's root, is always allowed.
   *
   * :::caution
   * Don't move this component's own routes under a `parent`. If no route of this
   * component creates that path anymore, the component deletes the resource it created
   * there, and API Gateway deletes the resources and methods below it too. The stage
   * keeps serving its current deployment, so the routes stop answering only after the
   * next one. `parent` is for resources that another app owns.
   * :::
   *
   * :::note
   * The component has to be on the REST API that contains the parent. Import that API
   * with `transform.api`, as in the example. This app then creates its own deployment and
   * stage on it, named after its stage, so it needs a stage name that the other app
   * doesn't use, or a different `stageName` through `transform.stage`.
   * :::
   *
   * :::caution
   * A route at `/` with a `parent`, like `POST /`, puts its method on the parent
   * resource itself, and with CORS on, the component also adds an `OPTIONS` method
   * there. If the other app already has an `OPTIONS` method on that resource, which it
   * does when it has a route there with CORS on, the deploy fails with a
   * `ConflictException`. Set `cors: false` on this component in that case.
   * :::
   *
   * @example
   * Add `GET /svc/items` to a REST API that another app created, under its `/svc`
   * resource.
   *
   * ```js title="sst.config.ts"
   * const restApiId = "abc123";
   * const svc = await aws.apigateway.getResource({ restApiId, path: "/svc" });
   *
   * const api = new sst.aws.ApiGatewayV1("MyApi", {
   *   transform: {
   *     api: (args, opts) => {
   *       // The REST API's name, so the import matches it.
   *       args.name = "other-app-api";
   *       opts.import = restApiId;
   *       // Keep the other app's API when this app runs `sst remove`.
   *       opts.retainOnDelete = true;
   *     }
   *   }
   * });
   *
   * api.route("GET /items", "src/items.handler", { parent: svc });
   * api.deploy();
   * ```
   *
   * Or pass the resource's `id` and `path` yourself.
   *
   * ```js
   * {
   *   parent: { id: "a1b2c3", path: "/svc" }
   * }
   * ```
   */
  parent?: {
    /**
     * The ID of the API Gateway resource.
     */
    id: Input<string>;
    /**
     * The resource's full path in the REST API, like `/svc`.
     */
    path: string;
  };
}

export interface ApiGatewayV1IntegrationArgs {
  /**
   * The type of the API Gateway REST API integration.
   */
  type: Input<"aws" | "aws-proxy" | "mock" | "http" | "http-proxy">;
  /**
   * The URI of the API Gateway REST API integration.
   */
  uri?: Input<string>;
  /**
   * The credentials to use to call the AWS service.
   */
  credentials?: Input<string>;
  /**
   * The HTTP method to use to call the integration.
   */
  integrationHttpMethod?: Input<
    "GET" | "POST" | "PUT" | "DELETE" | "HEAD" | "OPTIONS" | "ANY" | "PATCH"
  >;
  /**
   * Map of request query string parameters and headers that should be passed to the backend responder.
   */
  requestParameters?: Input<Record<string, Input<string>>>;
  /**
   * Map of the integration's request templates.
   */
  requestTemplates?: Input<Record<string, Input<string>>>;
  /**
   * The passthrough behavior to use to call the integration.
   *
   * Required if `requestTemplates` is set.
   */
  passthroughBehavior?: Input<"when-no-match" | "never" | "when-no-templates">;
}

/**
 * The `ApiGatewayV1` component lets you add an [Amazon API Gateway REST API](https://docs.aws.amazon.com/apigateway/latest/developerguide/apigateway-rest-api.html) to your app.
 *
 * @example
 *
 * #### Create the API
 *
 * ```ts title="sst.config.ts"
 * const api = new sst.aws.ApiGatewayV1("MyApi");
 * ```
 *
 * #### Add routes
 *
 * ```ts title="sst.config.ts"
 * api.route("GET /", "src/get.handler");
 * api.route("POST /", "src/post.handler");
 *
 * api.deploy();
 * ```
 *
 * :::note
 * You need to call `deploy` after you've added all your routes.
 * :::
 *
 * #### Configure the routes
 *
 * ```ts title="sst.config.ts"
 * api.route("GET /", "src/get.handler", {
 *   auth: { iam: true }
 * });
 * ```
 *
 * #### Configure the route handler
 *
 * You can configure the Lambda function that'll handle the route.
 *
 * ```ts title="sst.config.ts"
 * api.route("POST /", {
 *   handler: "src/post.handler",
 *   memory: "2048 MB"
 * });
 * ```
 *
 * #### Default props for all routes
 *
 * You can use a `transform` to set some default props for all your routes. For
 * example, instead of setting the `memory` for each route.
 *
 * ```ts title="sst.config.ts"
 * api.route("GET /", { handler: "src/get.handler", memory: "2048 MB" });
 * api.route("POST /", { handler: "src/post.handler", memory: "2048 MB" });
 * ```
 *
 * You can set it through the `transform`.
 *
 * ```ts title="sst.config.ts" {6}
 * const api = new sst.aws.ApiGatewayV1("MyApi", {
 *   transform: {
 *     route: {
 *       handler: (args, opts) => {
 *         // Set the default if it's not set by the route
 *         args.memory ??= "2048 MB";
 *       }
 *     }
 *   }
 * });
 *
 * api.route("GET /", "src/get.handler");
 * api.route("POST /", "src/post.handler");
 * ```
 *
 * With this we set the `memory` if it's not overridden by the route.
 */
export class ApiGatewayV1 extends Component implements Link.Linkable {
  private constructorName: string;
  private constructorArgs: ApiGatewayV1Args;
  private constructorOpts: ComponentResourceOptions;
  private api: apigateway.RestApi;
  private apigDomain?: Output<apigateway.DomainName>;
  private apiMapping?: Output<apigateway.BasePathMapping>;
  private region: Output<string>;
  private resources: Record<string, Output<string>> = {};
  // The paths that this component creates a resource for, and the paths of the existing
  // resources that routes use as their `parent`, each with the first route that needs
  // it. A path can't be in both: see `claimPaths`.
  private ownPaths: Record<string, RoutePath> = {};
  private parentPaths: Record<string, RoutePath> = {};
  private routes: (ApiGatewayV1LambdaRoute | ApiGatewayV1IntegrationRoute)[] =
    [];
  private stage?: apigateway.Stage;
  private logGroup?: cloudwatch.LogGroup;
  private endpointType: Output<"EDGE" | "REGIONAL" | "PRIVATE">;
  private deployed: boolean = false;

  constructor(
    name: string,
    args: ApiGatewayV1Args = {},
    opts: ComponentResourceOptions = {},
  ) {
    super(__pulumiType, name, args, opts);

    const parent = this;

    const region = normalizeRegion();
    const endpoint = normalizeEndpoint();
    const apigAccount = setupApiGatewayAccount(name, opts);
    const api = createApi();

    this.resources["/"] = api.rootResourceId;
    this.constructorName = name;
    this.constructorArgs = args;
    this.constructorOpts = opts;
    this.api = api;
    this.region = region;
    this.endpointType = endpoint.types;

    function normalizeRegion() {
      return getRegionOutput(undefined, { parent }).region;
    }

    function normalizeEndpoint() {
      return output(args.endpoint).apply((endpoint) => {
        if (!endpoint) return { types: "EDGE" as const };

        if (endpoint.type === "private" && !endpoint.vpcEndpointIds)
          throw new VisibleError(
            "Please provide the VPC endpoint IDs for the private endpoint.",
          );

        return endpoint.type === "regional"
          ? { types: "REGIONAL" as const }
          : endpoint.type === "private"
            ? {
              types: "PRIVATE" as const,
              vpcEndpointIds: endpoint.vpcEndpointIds,
            }
            : { types: "EDGE" as const };
      });
    }

    function createApi() {
      return new apigateway.RestApi(
        ...transform(
          args.transform?.api,
          `${name}Api`,
          {
            endpointConfiguration: endpoint,
          },
          { parent, dependsOn: apigAccount },
        ),
      );
    }
  }

  /**
   * The URL of the API.
   */
  public get url() {
    return this.apigDomain && this.apiMapping
      ? all([this.apigDomain.domainName, this.apiMapping.basePath]).apply(
        ([domain, key]) =>
          key ? `https://${domain}/${key}/` : `https://${domain}`,
      )
      : interpolate`https://${this.api.id}.execute-api.${this.region}.amazonaws.com/${this.stage?.stageName ?? $app.stage}/`;
  }

  /**
   * The underlying [resources](/docs/components/#nodes) this component creates.
   */
  public get nodes() {
    const self = this;
    return {
      /**
       * The Amazon API Gateway REST API
       */
      api: this.api,
      /**
       * The Amazon API Gateway REST API stage
       */
      stage: this.stage,
      /**
       * The CloudWatch LogGroup for the access logs.
       */
      logGroup: this.logGroup,
      /**
       * The API Gateway REST API domain name.
       */
      get domainName() {
        if (!self.deployed)
          throw new VisibleError(
            `"nodes.domainName" is not available before the "${self.constructorName}" API is deployed.`,
          );
        if (!self.apigDomain)
          throw new VisibleError(
            `"nodes.domainName" is not available when domain is not configured for the "${self.constructorName}" API.`,
          );
        return self.apigDomain;
      },
    };
  }

   /**
   * Add a shared handler for a Lambda function. Routes that use it share one invoke
   * permission, instead of each adding a statement to the function's resource policy,
   * which is limited to 20 KB.
   *
   * Pass a `Function` to invoke it as `route(..., fn)` does, at its version when it's
   * published or durable. Or pass the ARN of a function, alias or version.
   *
   * To switch routes over, pass them the handler and deploy. To switch back, pass them
   * the function again, remove the `addHandler` call and deploy.
   *
   * @param name A stable name, unique in this API, that starts with a letter and contains only letters and numbers.
   * @param handler The `Function`, or the Lambda ARN, to invoke.
   * @example
   * ```js
   * const backend = api.addHandler("Backend", fn);
   * api.route("GET /items", backend);
   * api.route("POST /items", backend);
   * ```
   */
  public addHandler(name: string, handler: Function | Input<string>) {
    return new ApiGatewayLambdaHandler(
      this,
      this.constructorName,
      this.api.executionArn,
      name,
      handler,
    );
  }

  /**
    * Add a route to the API Gateway REST API. The route is a combination of an HTTP method and a path, `{METHOD} /{path}`.
    *
    * :::caution
    * [API Gateway has strict rate limits](https://docs.aws.amazon.com/apigateway/latest/developerguide/limits.html) for creating and updating resources. Creating one Lambda function for every endpoint can significantly slow down your deployments.
    *
    * Use a single Lambda and handle routing in code if you don't need specific API Gateway features.
    * :::
    *
    * A method could be one of `GET`, `POST`, `PUT`, `DELETE`, `PATCH`, `HEAD`, `OPTIONS`, or `ANY`. Here `ANY` matches any HTTP method.
   *
   * The path can be a combination of
   * - Literal segments, `/notes`, `/notes/new`, etc.
   * - Parameter segments, `/notes/{noteId}`, `/notes/{noteId}/attachments/{attachmentId}`, etc.
   * - Greedy segments, `/{proxy+}`, `/notes/{proxy+}`,  etc. The `{proxy+}` segment is a greedy segment that matches all child paths. It needs to be at the end of the path.
   *
   * :::tip
   * The `{proxy+}` is a greedy segment, it matches all its child paths.
   * :::
   *
   * When a request comes in, the API Gateway will look for the most specific match.
   *
   * :::note
   * You cannot have duplicate routes.
   * :::
   *
   * @param route The path for the route.
   * @param handler The function, Lambda ARN, or shared handler returned by `addHandler()` that'll be invoked.
   * @param args Configure the route.
   *
   * @example
   * Add a simple route.
   *
   * ```js title="sst.config.ts"
   * api.route("GET /", "src/get.handler");
   * ```
   *
   * Match any HTTP method.
   *
   * ```js title="sst.config.ts"
   * api.route("ANY /", "src/route.handler");
   * ```
   *
   * Add a default or fallback route. Here for every request other than `GET /hi`,
   * the `default.handler` function will be invoked.
   *
   * ```js title="sst.config.ts"
   * api.route("GET /hi", "src/get.handler");
   *
   * api.route("ANY /", "src/default.handler");
   * api.route("ANY /{proxy+}", "src/default.handler");
   * ```
   *
   * The `/{proxy+}` matches any path that starts with `/`, so if you want a
   * fallback route for the root `/` path, you need to add a `ANY /` route as well.
   *
   * Add a parameterized route.
   *
   * ```js title="sst.config.ts"
   * api.route("GET /notes/{id}", "src/get.handler");
   * ```
   *
   * Add a greedy route.
   *
   * ```js title="sst.config.ts"
   * api.route("GET /notes/{proxy+}", "src/greedy.handler");
   * ```
   *
   * Enable auth for a route.
   *
   * ```js title="sst.config.ts"
   * api.route("GET /", "src/get.handler")
   * api.route("POST /", "src/post.handler", {
   *   auth: {
   *     iam: true
   *   }
   * });
   * ```
   *
   * Customize the route handler.
   *
   * ```js title="sst.config.ts"
   * api.route("GET /", {
   *   handler: "src/get.handler",
   *   memory: "2048 MB"
   * });
   * ```
   *
   * Or pass in the ARN of an existing Lambda function.
   *
   * ```js title="sst.config.ts"
   * api.route("GET /", "arn:aws:lambda:us-east-1:123456789012:function:my-function");
   * ```
   */
  public route(
    route: string,
    handler:
      | Input<string | FunctionArgs | FunctionArn>
      | ApiGatewayLambdaHandler,
    args: ApiGatewayV1RouteArgs = {},
  ) {
    const { method, path, pathWithParent } = this.parseRoute(route, args);
    this.createResource(route, path, args);

    const transformed = transform(
      this.constructorArgs.transform?.route?.args,
      this.buildRouteId(method, pathWithParent, args.name),
      args,
      { provider: this.constructorOpts.provider },
    );

    const apigRoute = new ApiGatewayV1LambdaRoute(
      transformed[0],
      {
        api: {
          name: this.constructorName,
          id: this.api.id,
          executionArn: this.api.executionArn,
        },
        method,
        path: pathWithParent,
        resourceId: this.resources[pathWithParent],
        handler:
          handler instanceof ApiGatewayLambdaHandler
            ? handler.forApi(this)
            : handler,
        sharedPermission:
          handler instanceof ApiGatewayLambdaHandler
            ? handler.permission
            : undefined,
        handlerTransform: this.constructorArgs.transform?.route?.handler,
        ...transformed[1],
      },
      transformed[2],
    );

    this.routes.push(apigRoute);

    return apigRoute;
  }

  /**
   * Add a custom integration to the API Gateway REST API. [Learn more about
   * integrations](https://docs.aws.amazon.com/apigateway/latest/developerguide/how-to-integration-settings.html).
   *
   * @param route The path for the route.
   * @param integration The integration configuration.
   * @param args Configure the route.
   *
   * @example
   * Add a route to trigger a Step Function state machine execution.
   *
   * ```js title="sst.config.ts"
   * api.routeIntegration("POST /run-my-state-machine", {
   *   type: "aws",
   *   uri: "arn:aws:apigateway:us-east-1:states:startExecution",
   *   credentials: "arn:aws:iam::123456789012:role/apigateway-execution-role",
   *   integrationHttpMethod: "POST",
   *   requestTemplates: {
   *     "application/json": JSON.stringify({
   *       input: "$input.json('$')",
   *       stateMachineArn: "arn:aws:states:us-east-1:123456789012:stateMachine:MyStateMachine"
   *     })
   *   },
   *   passthroughBehavior: "when-no-match"
   * });
   * ```
   */
  public routeIntegration(
    route: string,
    integration: ApiGatewayV1IntegrationArgs,
    args: ApiGatewayV1RouteArgs = {},
  ) {
    const { method, path, pathWithParent } = this.parseRoute(route, args);
    this.createResource(route, path, args);

    const transformed = transform(
      this.constructorArgs.transform?.route?.args,
      this.buildRouteId(method, pathWithParent, args.name),
      args,
      { provider: this.constructorOpts.provider },
    );

    const apigRoute = new ApiGatewayV1IntegrationRoute(
      transformed[0],
      {
        api: {
          name: this.constructorName,
          id: this.api.id,
          executionArn: this.api.executionArn,
        },
        method,
        path: pathWithParent,
        resourceId: this.resources[pathWithParent],
        integration,
        ...transformed[1],
      },
      transformed[2],
    );

    this.routes.push(apigRoute);

    return apigRoute;
  }

  private parseRoute(route: string, args: ApiGatewayV1RouteArgs) {
    const parts = route.split(" ");
    if (parts.length !== 2) {
      throw new VisibleError(
        `Invalid route ${route}. A route must be in the format "METHOD /path".`,
      );
    }
    const [methodRaw, path] = route.split(" ");
    const method = methodRaw.toUpperCase();
    if (
      ![
        "ANY",
        "DELETE",
        "GET",
        "HEAD",
        "OPTIONS",
        "PATCH",
        "POST",
        "PUT",
      ].includes(method)
    )
      throw new VisibleError(`Invalid method ${methodRaw} in route ${route}`);

    if (!path.startsWith("/"))
      throw new VisibleError(
        `Invalid path ${path} in route ${route}. Path must start with "/".`,
      );

    // The full path of the route in the API. With a `parent`, the route's path is
    // relative to it: `GET /b` under `/svc` is `GET /svc/b`, and `GET /` is `GET /svc`.
    const prefix = this.parentPrefix(args);
    const pathWithParent = prefix && path === "/" ? prefix : prefix + path;
    return { method, path, pathWithParent };
  }

  private parentPrefix(args: ApiGatewayV1RouteArgs) {
    if (!args.parent) return "";
    if (!args.parent.path.startsWith("/"))
      throw new VisibleError(
        `Invalid parent path ${args.parent.path} in the "${this.constructorName}" API. The parent's path must start with "/".`,
      );
    // The root resource's path is `/`, which adds nothing to the route's path.
    return args.parent.path.replace(/\/+$/, "");
  }

  private claimPaths(route: string, path: string, args: ApiGatewayV1RouteArgs) {
    // A path is either an existing resource that routes use as their `parent`, or a
    // resource that this component creates. If both, the first route declared would
    // decide which: the component would either never create its own resource there, and
    // delete it from an app that had deployed it, or ignore the parent's id. So the mix
    // is refused, the same way in either order.
    const prefix = this.parentPrefix(args);
    const method = route.split(" ")[0].toUpperCase();
    const full = prefix && path === "/" ? prefix : prefix + path;
    const self: RoutePath = {
      route,
      method,
      full,
      parent: prefix || undefined,
    };
    const parts = path === "/" ? [] : path.replace(/^\//, "").split("/");
    const created = parts.map(
      (_, i) => prefix + "/" + parts.slice(0, i + 1).join("/"),
    );

    if (prefix && this.ownPaths[prefix])
      throw this.mixedPathError(prefix, this.ownPaths[prefix], self);
    for (const subPath of created)
      if (this.parentPaths[subPath])
        throw this.mixedPathError(subPath, self, this.parentPaths[subPath]);

    if (prefix) this.parentPaths[prefix] ??= self;
    for (const subPath of created) this.ownPaths[subPath] ??= self;
  }

  private mixedPathError(path: string, own: RoutePath, parented: RoutePath) {
    const name = (r: RoutePath) =>
      r.parent ? `"${r.route}" with \`parent\` "${r.parent}"` : `"${r.route}"`;
    const a = name(own);
    const b = name(parented);
    const withoutParent = `"${parented.method} ${parented.full}"`;
    const underParent = `"${own.method} ${own.full.slice(path.length) || "/"}"`;
    return new VisibleError(
      [
        `Routes ${a} and ${b} in the "${this.constructorName}" API both use the path "${path}".`,
        `${a} makes this component create a resource at "${path}", and ${b} uses an existing resource there as its \`parent\`. A path can be one or the other, not both.`,
        `- If this component creates "${path}", declare "${parented.route}" as ${withoutParent}, without \`parent\`.`,
        `- If "${path}" is an existing resource, for example from another app, declare "${own.route}" as ${underParent}, with \`parent\` "${path}".`,
      ].join("\n"),
    );
  }

  private buildRouteId(method: string, path: string, name?: string) {
    const suffix = name
      ? logicalName(name)
      : logicalName(
          hashStringToPrettyString([outputId, method, path].join(""), 6),
        );
    return `${this.constructorName}Route${suffix}`;
  }

  private createResource(
    route: string,
    path: string,
    args: ApiGatewayV1RouteArgs = {},
  ) {
    this.claimPaths(route, path, args);

    // A `parent` is an existing resource that this component doesn't create. The
    // route's resources are created under it, keyed by their full path.
    const prefix = this.parentPrefix(args);
    if (args.parent && !this.resources[prefix || "/"])
      this.resources[prefix || "/"] = output(args.parent.id);
    if (path === "/") return;

    const pathParts = path.replace(/^\//, "").split("/");
    for (let i = 0, l = pathParts.length; i < l; i++) {
      const parentPath = prefix + "/" + pathParts.slice(0, i).join("/");
      const subPath = prefix + "/" + pathParts.slice(0, i + 1).join("/");
      if (!this.resources[subPath]) {
        const suffix = logicalName(
          hashStringToPrettyString([this.api.id, subPath].join(""), 6),
        );
        const resource = new apigateway.Resource(
          `${this.constructorName}Resource${suffix}`,
          {
            restApi: this.api.id,
            parentId:
              i === 0
                ? this.resources[prefix || "/"]
                : this.resources[parentPath],
            pathPart: pathParts[i],
          },
          { parent: this },
        );

        this.resources[subPath] = resource.id;
      }
    }
  }

  /**
   * Add an authorizer to the API Gateway REST API.
   *
   * @param args Configure the authorizer.
   * @example
   * For example, add a Lambda token authorizer.
   *
   * ```js title="sst.config.ts"
   * api.addAuthorizer({
   *   name: "myAuthorizer",
   *   tokenFunction: "src/authorizer.index"
   * });
   * ```
   *
   * Add a Lambda REQUEST authorizer.
   *
   * ```js title="sst.config.ts"
   * api.addAuthorizer({
   *   name: "myAuthorizer",
   *   requestFunction: "src/authorizer.index"
   * });
   * ```
   *
   * Add a Cognito User Pool authorizer.
   *
   * ```js title="sst.config.ts"
   * const userPool = new aws.cognito.UserPool();
   *
   * api.addAuthorizer({
   *   name: "myAuthorizer",
   *   userPools: [userPool.arn]
   * });
   * ```
   *
   * You can also customize the authorizer.
   *
   * ```js title="sst.config.ts"
   * api.addAuthorizer({
   *   name: "myAuthorizer",
   *   tokenFunction: "src/authorizer.index",
   *   ttl: 30
   * });
   * ```
   */
  public addAuthorizer(args: ApiGatewayV1AuthorizerArgs) {
    const self = this;
    const selfName = this.constructorName;
    const nameSuffix = logicalName(args.name);

    return new ApiGatewayV1Authorizer(
      `${selfName}Authorizer${nameSuffix}`,
      {
        api: {
          id: self.api.id,
          name: selfName,
          executionArn: self.api.executionArn,
        },
        ...args,
      },
      { provider: this.constructorOpts.provider },
    );
  }

  /**
   * Add a usage plan to the API Gateway REST API.
   *
   * @param name The name of the usage plan.
   * @param args Configure the usage plan.
   * @example
   *
   * To add a usage plan to an API, you need to enable the API key for a route, and
   * then deploy the API.
   *
   * ```ts title="sst.config.ts" {4}
   * const api = new sst.aws.ApiGatewayV1("MyApi");
   *
   * api.route("GET /", "src/get.handler", {
   *   apiKey: true
   * });
   *
   * api.deploy();
   * ```
   *
   * Then define your usage plan.
   *
   * ```js title="sst.config.ts"
   * const plan = api.addUsagePlan("MyPlan", {
   *   throttle: {
   *     rate: 100,
   *     burst: 200
   *   },
   *   quota: {
   *     limit: 1000,
   *     period: "month",
   *     offset: 0
   *   }
   * });
   * ```
   *
   * And create the API key for the plan.
   *
   * ```js title="sst.config.ts"
   * const key = plan.addApiKey("MyKey");
   * ```
   *
   * You can now link the API and API key to other resources, like a function.
   *
   * ```ts title="sst.config.ts"
   * new sst.aws.Function("MyFunction", {
   *   handler: "src/lambda.handler",
   *   link: [api, key]
   * });
   * ```
   *
   * Once linked, include the key in the `x-api-key` header with your requests.
   *
   * ```ts title="src/lambda.ts"
   * import { Resource } from "sst";
   *
   * await fetch(Resource.MyApi.url, {
   *   headers: {
   *     "x-api-key": Resource.MyKey.value
   *   }
   * });
   * ```
   */
  public addUsagePlan(name: string, args: ApiGatewayV1UsagePlanArgs) {
    if (!this.stage)
      throw new VisibleError(
        `Cannot add a usage plan to the "${this.constructorName}" API before it's deployed. Make sure to call deploy() to deploy the API first.`,
      );

    return new ApiGatewayV1UsagePlan(
      name,
      {
        apiId: this.api.id,
        apiStage: this.stage.stageName,
        ...args,
      },
      { provider: this.constructorOpts.provider },
    );
  }

  /**
   * Creates a deployment for the API Gateway REST API.
   *
   * :::caution
   * Your routes won't be added if `deploy` isn't called.
   * :::
   *
   * Your routes won't be added if this isn't called after you've added them. This
   * is due to a quirk in the way API Gateway V1 is created internally.
   *
   * :::note
   * After you remove a route, its path answers `500` until the next deploy.
   * :::
   *
   * API Gateway takes the new deployment before the removed route is deleted, so
   * the stage keeps the route without its function. The next `sst deploy` finds
   * that the route is gone from the API and makes a fresh deployment. Run
   * `sst deploy` again and wait about a minute for the stage to settle, then the
   * path answers `403` like any path the API doesn't have.
   *
   * A stage left this way by an earlier version of SST keeps answering `500`,
   * since the route's methods are already gone from the API and the next deploy
   * can't see them. Run `sst refresh` and then `sst deploy`. The refresh
   * rewrites the stored state of the API's methods and integrations, which the
   * deployment's triggers are made from, so the deploy makes a fresh deployment.
   * This works once: a stage that was refreshed before has nothing new to write.
   * If `sst diff` after the refresh doesn't show `ApiDeployment`, run
   * `aws apigateway create-deployment --rest-api-id <id> --stage-name <stage>`.
   *
   * To find removed routes, each deploy reads the methods the API has on AWS.
   * Methods this component doesn't make, like ones made by hand or by another app
   * on an imported API, make one fresh deployment when they appear, change, or go
   * away. The deploy after that has no changes. If the methods can't be read, for
   * example without the `apigateway:GET` permission, the deploy goes on and SST
   * shows a warning.
   */
  public deploy() {
    const name = this.constructorName;
    const args = this.constructorArgs;
    const parent = this;
    const api = this.api;
    const routes = this.routes;
    const region = this.region;
    const endpointType = this.endpointType;
    const accessLog = normalizeAccessLog();
    const domain = normalizeDomain();
    const corsRoutes = createCorsRoutes();
    const corsResponses = createCorsResponses();
    const deployment = createDeployment();
    const logGroup = createLogGroup();
    const stage = createStage();

    const certificateArn = createSsl();
    const apigDomain = createDomainName();
    createDnsRecords();
    const apiMapping = createDomainMapping();

    this.deployed = true;
    this.logGroup = logGroup;
    this.stage = stage;
    this.apigDomain = apigDomain;
    this.apiMapping = apiMapping;

    this.registerOutputs({
      _hint: this.url,
    });

    function normalizeAccessLog() {
      return output(args.accessLog).apply((accessLog) => ({
        ...accessLog,
        retention: accessLog?.retention ?? "1 month",
      }));
    }

    function normalizeDomain() {
      if (!args.domain) return;

      return output(args.domain).apply((domain) => {
        // validate
        if (typeof domain !== "string") {
          if (domain.name && domain.nameId)
            throw new VisibleError(
              `Cannot configure both domain "name" and "nameId" for the "${name}" API.`,
            );
          if (!domain.name && !domain.nameId)
            throw new VisibleError(
              `Either domain "name" or "nameId" is required for the "${name}" API.`,
            );
          if (domain.dns === false && !domain.cert)
            throw new VisibleError(
              `Domain "cert" is required when "dns" is disabled for the "${name}" API.`,
            );
        }

        // normalize
        const norm = typeof domain === "string" ? { name: domain } : domain;
        return {
          name: norm.name,
          nameId: norm.nameId,
          path: norm.path,
          dns: norm.dns === false ? undefined : norm.dns ?? awsDns(),
          cert: norm.cert,
        };
      });
    }

    function createCorsRoutes() {
      const resourceIds = routes.map(
        (route) => route.nodes.integration.resourceId,
      );

      return all([args.cors, resourceIds]).apply(([cors, resourceIds]) => {
        if (cors === false) return [];

        // filter unique resource ids
        const uniqueResourceIds = [...new Set(resourceIds)];

        // create cors integrations for the paths
        return uniqueResourceIds.map((resourceId) => {
          const method = new apigateway.Method(
            `${name}CorsMethod${resourceId}`,
            {
              restApi: api.id,
              resourceId,
              httpMethod: "OPTIONS",
              authorization: "NONE",
            },
            { parent },
          );

          const methodResponse = new apigateway.MethodResponse(
            `${name}CorsMethodResponse${resourceId}`,
            {
              restApi: api.id,
              resourceId,
              httpMethod: method.httpMethod,
              statusCode: "204",
              responseParameters: {
                "method.response.header.Access-Control-Allow-Headers": true,
                "method.response.header.Access-Control-Allow-Methods": true,
                "method.response.header.Access-Control-Allow-Origin": true,
              },
            },
            { parent },
          );

          const integration = new apigateway.Integration(
            `${name}CorsIntegration${resourceId}`,
            {
              restApi: api.id,
              resourceId,
              httpMethod: method.httpMethod,
              type: "MOCK",
              requestTemplates: {
                "application/json": "{ statusCode: 200 }",
              },
            },
            { parent },
          );

          const integrationResponse = new apigateway.IntegrationResponse(
            `${name}CorsIntegrationResponse${resourceId}`,
            {
              restApi: api.id,
              resourceId,
              httpMethod: method.httpMethod,
              statusCode: methodResponse.statusCode,
              responseParameters: {
                "method.response.header.Access-Control-Allow-Headers": "'*'",
                "method.response.header.Access-Control-Allow-Methods":
                  "'OPTIONS,GET,PUT,POST,DELETE,PATCH,HEAD'",
                "method.response.header.Access-Control-Allow-Origin": "'*'",
              },
            },
            { parent, dependsOn: [integration] },
          );

          return { method, methodResponse, integration, integrationResponse };
        });
      });
    }

    function createCorsResponses() {
      return output(args.cors).apply((cors) => {
        if (cors === false) return [];

        return ["4XX", "5XX"].map(
          (type) =>
            new apigateway.Response(
              `${name}Cors${type}Response`,
              {
                restApiId: api.id,
                responseType: `DEFAULT_${type}`,
                responseParameters: {
                  "gatewayresponse.header.Access-Control-Allow-Origin": "'*'",
                  "gatewayresponse.header.Access-Control-Allow-Headers": "'*'",
                },
                responseTemplates: {
                  "application/json":
                    '{"message":$context.error.messageString}',
                },
              },
              { parent },
            ),
        );
      });
    }

    function createDeployment() {
      const resources = all([corsRoutes, corsResponses]).apply(
        ([corsRoutes, corsResponses]) =>
          [
            api,
            corsRoutes.map((v) => Object.values(v)),
            corsResponses,
            routes.map((route) => [
              route.nodes.integration,
              route.nodes.method,
            ]),
          ].flat(3),
      );

      // filter serializable output values
      const resourcesSanitized = all([resources]).apply(([resources]) =>
        resources.map((resource) =>
          Object.fromEntries(
            Object.entries(resource).filter(
              ([k, v]) => !k.startsWith("_") && typeof v !== "function",
            ),
          ),
        ),
      );

      const extraMethods = lookUpExtraMethods();

      return new apigateway.Deployment(
        ...transform(
          args.transform?.deployment,
          `${name}Deployment`,
          {
            restApi: api.id,
            triggers: all([resourcesSanitized, extraMethods]).apply(
              ([resources, extraMethods]) => ({
                ...Object.fromEntries(
                  resources.map((resource) => [
                    resource.urn,
                    JSON.stringify(resource),
                  ]),
                ),
                // only there when the API has methods the program doesn't
                // make, so an API that matches the program has no diff
                ...(extraMethods
                  ? { [EXTRA_METHODS_TRIGGER]: extraMethods }
                  : {}),
              }),
            ),
          },
          { parent },
        ),
      );
    }

    // A removed route's method is deleted at the end of the deploy, after the
    // new deployment was taken with the method still in it, so the stage
    // keeps answering for it. This reads the methods the REST API has on AWS
    // now and hashes the ones the program doesn't make: during the deploy
    // that removes a route, its method is still there and the hash is added;
    // on the next deploy it's gone, the hash changes, and a new deployment is
    // taken without it. Methods made elsewhere, by hand or by another app,
    // keep the same hash, so they make one new deployment when they appear,
    // change or go away. When the methods can't be listed, nothing is added
    // and the user is told.
    function lookUpExtraMethods() {
      const declared = all([
        corsRoutes.apply((corsRoutes) =>
          all(
            corsRoutes.map(({ method }) =>
              all([method.resourceId, method.httpMethod]),
            ),
          ),
        ),
        all(
          routes.map((route) =>
            route.nodes.method.apply((method) =>
              all([method.resourceId, method.httpMethod]),
            ),
          ),
        ),
      ]).apply(([corsMethods, routeMethods]) =>
        [...corsMethods, ...routeMethods].map(
          ([resourceId, httpMethod]) => `${resourceId} ${httpMethod}`,
        ),
      );

      return all([api.id, region, declared]).apply(
        async ([restApiId, region, declared]) => {
          // only SST's CLI serves the call; without it there's nothing to ask
          if (!process.env.SST_SERVER) return undefined;
          let result: {
            methods?: {
              resourceId: string;
              path: string;
              httpMethod: string;
            }[];
            warning?: string;
          };
          try {
            result = await rpc.call("Aws.ApiGatewayMethods.List", {
              restApiId,
              region,
            });
          } catch (error: any) {
            result = {
              warning: `Couldn't list the methods of REST API ${restApiId}: ${error?.message ?? error}`,
            };
          }
          if (result?.warning) {
            console.warn(
              `${name}: ${result.warning}. A route removed from this API can keep answering 500 until a deploy that changes the API.`,
            );
            return undefined;
          }

          const made = new Set(declared);
          const extra = (result?.methods ?? [])
            .filter((m) => !made.has(`${m.resourceId} ${m.httpMethod}`))
            .map((m) => `${m.httpMethod} ${m.path} ${m.resourceId}`)
            .sort();
          if (extra.length === 0) return undefined;
          return crypto
            .createHash("sha256")
            .update(extra.join("\n"))
            .digest("hex");
        },
      );
    }

    function createLogGroup() {
      return new cloudwatch.LogGroup(
        ...transform(
          args.transform?.accessLog,
          `${name}AccessLog`,
          {
            name: `/aws/vendedlogs/apis/${physicalName(64, name)}`,
            retentionInDays: accessLog.apply(
              (accessLog) => RETENTION[accessLog.retention],
            ),
          },
          { parent, ignoreChanges: ["name"] },
        ),
      );
    }

    function createStage() {
      return new apigateway.Stage(
        ...transform(
          args.transform?.stage,
          `${name}Stage`,
          {
            restApi: api.id,
            stageName: $app.stage,
            deployment: deployment.id,
            accessLogSettings: {
              destinationArn: logGroup.arn,
              format: JSON.stringify({
                // request info
                requestTime: `"$context.requestTime"`,
                requestId: `"$context.requestId"`,
                httpMethod: `"$context.httpMethod"`,
                path: `"$context.path"`,
                resourcePath: `"$context.resourcePath"`,
                status: `$context.status`, // integer value, do not wrap in quotes
                responseLatency: `$context.responseLatency`, // integer value, do not wrap in quotes
                xrayTraceId: `"$context.xrayTraceId"`,
                // integration info
                functionResponseStatus: `"$context.integration.status"`,
                integrationRequestId: `"$context.integration.requestId"`,
                integrationLatency: `"$context.integration.latency"`,
                integrationServiceStatus: `"$context.integration.integrationStatus"`,
                // caller info
                ip: `"$context.identity.sourceIp"`,
                userAgent: `"$context.identity.userAgent"`,
                principalId: `"$context.authorizer.principalId"`,
              }),
            },
          },
          { parent },
        ),
      );
    }

    function createSsl() {
      if (!domain) return;

      return all([domain, endpointType, region]).apply(
        ([domain, endpointType, region]) => {
          if (domain.cert) return output(domain.cert);
          if (domain.nameId) return output(undefined);

          return new DnsValidatedCertificate(
            `${name}Ssl`,
            {
              domainName: domain.name,
              dns: domain.dns!,
            },
            {
              parent,
              provider:
                endpointType === "EDGE" && region !== "us-east-1"
                  ? useProvider("us-east-1")
                  : undefined,
            },
          ).arn;
        },
      );
    }

    function createDomainName() {
      if (!domain || !certificateArn) return;

      return all([domain, endpointType]).apply(([domain, endpointType]) =>
        domain.nameId
          ? apigateway.DomainName.get(
            `${name}DomainName`,
            domain.nameId,
            {},
            { parent },
          )
          : new apigateway.DomainName(
            ...transform(
              args.transform?.domainName,
              `${name}DomainName`,
              {
                domainName: domain?.name,
                endpointConfiguration: { types: endpointType },
                ...(endpointType === "REGIONAL"
                  ? {
                    regionalCertificateArn:
                      certificateArn as Output<string>,
                  }
                  : { certificateArn: certificateArn as Output<string> }),
              },
              { parent },
            ),
          ),
      );
    }

    function createDnsRecords(): void {
      if (!domain || !apigDomain) return;

      domain.apply((domain) => {
        if (!domain.dns) return;
        if (domain.nameId) return;

        domain.dns.createAlias(
          name,
          {
            name: domain.name,
            aliasName: endpointType.apply((v) =>
              v === "EDGE"
                ? apigDomain.cloudfrontDomainName
                : apigDomain.regionalDomainName,
            ),
            aliasZone: endpointType.apply((v) =>
              v === "EDGE"
                ? apigDomain.cloudfrontZoneId
                : apigDomain.regionalZoneId,
            ),
          },
          { parent },
        );
      });
    }

    function createDomainMapping() {
      if (!domain || !apigDomain) return;

      return domain.path?.apply(
        (path) =>
          new apigateway.BasePathMapping(
            `${name}DomainMapping`,
            {
              restApi: api.id,
              domainName: apigDomain.id,
              stageName: stage.stageName,
              basePath: path,
            },
            { parent },
          ),
      );
    }
  }

  /** @internal */
  public getSSTLink() {
    return {
      properties: {
        url: this.url,
      },
    };
  }
}

// The deployment trigger that holds the hash of the methods the REST API has
// that the program doesn't make
const EXTRA_METHODS_TRIGGER = "sst:extraMethods";

const __pulumiType = "sst:aws:ApiGatewayV1";

// @ts-expect-error
ApiGatewayV1.__pulumiType = __pulumiType;

// A route as `claimPaths` records it: its method, its full path in the API, and the
// path of its `parent`, if it has one.
interface RoutePath {
  route: string;
  method: string;
  full: string;
  parent?: string;
}
