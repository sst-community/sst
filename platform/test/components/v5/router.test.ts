import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Output, output } from "@pulumi/pulumi";
import { mockPulumi } from "../../helpers/graph";
import { applyErrors } from "../../helpers/apply-errors";

const DISTRIBUTION = "aws:cloudfront/distribution:Distribution";
const DYNAMIC = "pulumi-nodejs:dynamic:Resource";
const EDGE_ARN = "arn:aws:lambda:us-east-1:123456789012:function:signer:3";
const STORE_ARN =
  "arn:aws:cloudfront::123456789012:key-value-store/their-store";
const FUNCTION_URL =
  "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.us-east-1.on.aws/";

const pulumi = mockPulumi({
  state: (args) => {
    // A distribution that's looked up: a router deployed in another stage
    if (args.type === DISTRIBUTION && args.id)
      return {
        arn: `arn:aws:cloudfront::123456789012:distribution/${args.id}`,
        domainName: "d111111abcdef8.cloudfront.net",
        aliases: [],
        tagsAll: {
          "sst:ref:kv": "arn:aws:cloudfront::123456789012:key-value-store/a",
          "sst:ref:kv-namespace": "abcd",
          "sst:ref:version": "2",
          "sst:ref:protection": "oac",
        },
      };
    if (args.type === DISTRIBUTION)
      return {
        domainName: `${args.name.toLowerCase()}.cloudfront.net`,
        hostedZoneId: "Z2FDTNDATAQYW2",
        etag: "E1",
      };
    if (args.type === DYNAMIC && "etag" in args.inputs) return { isDone: true };
    if (args.type === "aws:lambda/function:Function")
      return { qualifiedArn: `${args.name}:1` };
    if (args.type === "aws:lambda/functionUrl:FunctionUrl")
      return { functionUrl: FUNCTION_URL };
    return {};
  },
});

describe("Router", () => {
  let OriginalRouter: typeof import("../../fixtures/v4/components/aws/router").Router;
  let Router: typeof import("../../../src/components/aws/router").Router;
  let OriginalBucket: typeof import("../../fixtures/v4/components/aws/bucket").Bucket;
  let Bucket: typeof import("../../../src/components/aws/bucket").Bucket;
  let OriginalFunction: typeof import("../../fixtures/v4/components/aws/function").Function;
  let Function: typeof import("../../../src/components/aws/function").Function;

  beforeAll(async () => {
    OriginalRouter = (await import("../../fixtures/v4/components/aws/router"))
      .Router;
    Router = (await import("../../../src/components/aws/router")).Router;
    OriginalBucket = (await import("../../fixtures/v4/components/aws/bucket"))
      .Bucket;
    Bucket = (await import("../../../src/components/aws/bucket")).Bucket;
    OriginalFunction = (
      await import("../../fixtures/v4/components/aws/function")
    ).Function;
    Function = (await import("../../../src/components/aws/function")).Function;
    await import("../../../src/components/aws/takeover/router");
    await import("../../../src/components/aws/takeover/cdn");
    await import("../../../src/components/aws/takeover/function");
    await import("../../../src/components/aws/takeover/bucket");
    await import(
      "../../../src/components/aws/takeover/dns-validated-certificate"
    );
    await import("../../../src/components/aws/takeover/https-redirect");
  });

  beforeEach(() => {
    pulumi.reset();
  });

  const resource = (name: string) =>
    pulumi.resources.find((r) => r.name === name)!;
  const names = () => pulumi.resources.map((r) => r.name);
  const valueOf = <T>(value: Output<T>) =>
    new Promise<T>((resolve) => value.apply(resolve));

  // Each case deploys the 4.x Router, then the same thing as the V5 one, which
  // has to keep everything with the same inputs. The 4.x one kept each route
  // in a component of its own; those go.
  describe("takes over a deployed Router", () => {
    pulumi.takeoverCases({
      original: () => OriginalRouter as any,
      v5: () => Router as any,
      check: () => {
        expect(names()).toContain("MyRouterCdnDistribution");
        expect(pulumi.reportOf("MyRouter")).toHaveProperty("hint");
      },
      cases: {
        "no domain": {
          create: (Router, opts) => {
            new Router("MyRouter", {}, opts);
          },
          check: () => {
            expect(names()).toContain("MyRouterKvStore");
            expect(names()).toContain("MyRouterCloudfrontFunctionRequest");
            expect(names()).toContain("MyRouterServerCachePolicy");
          },
        },
        // 4.x's invalidation, from 4.28.0 (#354), was one of SST's own
        // dynamic resources, which the map releases
        "an invalidation": {
          create: (Router, opts) => {
            new Router(
              "MyRouter",
              { invalidation: { paths: ["/index.html"], token: "t1" } },
              opts,
            );
          },
          check: () =>
            expect(resource("MyRouterInvalidation").inputs).toMatchObject({
              paths: ["/index.html"],
              wait: false,
              version: "t1",
            }),
        },
        "a domain with aliases": (Router, opts) => {
          new Router(
            "MyRouter",
            {
              domain: { name: "example.com", aliases: ["*.example.com"] },
            },
            opts,
          );
        },
        "code at the edge, with a store of the user's": {
          create: (Router, opts) => {
            new Router(
              "MyRouter",
              {
                edge: {
                  viewerRequest: {
                    injection: `event.request.headers["x-foo"] = { value: "bar" };`,
                    kvStore: STORE_ARN,
                  },
                  viewerResponse: {
                    injection: `event.response.headers["x-bar"] = { value: "foo" };`,
                  },
                },
              },
              opts,
            );
          },
          check: () => {
            expect(names()).not.toContain("MyRouterKvStore");
            expect(names()).toContain("MyRouterCloudfrontFunctionResponse");
          },
        },
        "protection with OAC": (Router, opts) => {
          new Router("MyRouter", { protection: "oac" }, opts);
        },
        "protection with edge signing": {
          create: (Router, opts) => {
            new Router(
              "MyRouter",
              {
                protection: {
                  mode: "oac-with-edge-signing",
                  edgeFunction: { memory: "256 MB", timeout: "10 seconds" },
                },
              },
              opts,
            );
          },
          check: () => {
            expect(names()).toContain("MyRouterEdgeFunctionRole");
            expect(resource("MyRouterEdgeFunction").inputs.memorySize).toBe(
              256,
            );
          },
        },
        "protection with an edge function of the user's": {
          create: (Router, opts) => {
            new Router(
              "MyRouter",
              {
                protection: {
                  mode: "oac-with-edge-signing",
                  edgeFunction: { arn: EDGE_ARN },
                },
              },
              opts,
            );
          },
          check: () => expect(names()).not.toContain("MyRouterEdgeFunction"),
        },
        "a WAF": (Router, opts) => {
          new Router(
            "MyRouter",
            {
              waf: {
                rateLimitPerIp: 1000,
                managedRules: { sqlInjection: false },
              },
            },
            opts,
          );
        },
        "a WAF that logs what it blocks": {
          create: (Router, opts) => {
            new Router(
              "MyRouter",
              {
                waf: {
                  logging: {
                    include: "blocked",
                    retention: "1 week",
                    redact: { method: true, headers: ["X-Api-Key"] },
                  },
                },
              },
              opts,
            );
          },
          check: () => {
            expect(names()).toContain("MyRouterWafLogGroup");
            expect(names()).toContain("MyRouterWafLogging");
          },
        },
        "a WAF that logs everything": (Router, opts) => {
          new Router("MyRouter", { waf: { logging: true } }, opts);
        },
        "routes to URLs": {
          create: (Router, opts) => {
            // The 4.x `route()` returns nothing, so the calls aren't chained
            const router = new Router("MyRouter", { protection: "oac" }, opts);
            router.route("/", "https://example.com");
            router.route("api.example.com/v1", FUNCTION_URL, {
              protection: true,
              rewrite: { regex: "^/v1/(.*)$", to: "/$1" },
              readTimeout: "30 seconds",
              connectionAttempts: 1,
            });
            router.route("/plain", "http://example.com:8080");
          },
          unclaimed: [
            "sst:aws:RouterUrlRoute::MyRouterRoute/",
            "sst:aws:RouterUrlRoute::MyRouterRouteapi.example.com/v1",
            "sst:aws:RouterUrlRoute::MyRouterRoute/plain",
          ],
        },
        "routes with every arg, and patterns of each kind": {
          create: (Router, opts) => {
            // Signing asked for on a router that doesn't sign
            const router = new Router("MyRouter", {}, opts);
            router.route("api.example.com", FUNCTION_URL, {
              protection: true,
              connectionAttempts: 0,
              connectionTimeout: "3 seconds",
              readTimeout: "45 seconds",
              keepAliveTimeout: "10 seconds",
            });
            router.route("dev.example.com/api/v2", "https://example.com/v2");
          },
          unclaimed: [
            "sst:aws:RouterUrlRoute::MyRouterRouteapi.example.com",
            "sst:aws:RouterUrlRoute::MyRouterRoutedev.example.com/api/v2",
          ],
        },
        "routes given as outputs, on a router with an edge signer": {
          create: (Router, opts) => {
            const router = new Router(
              "MyRouter",
              {
                protection: {
                  mode: "oac-with-edge-signing",
                  edgeFunction: { arn: EDGE_ARN },
                },
              },
              opts,
            );
            router.route(
              "/api",
              output(FUNCTION_URL),
              output({
                protection: output(true),
                rewrite: { regex: output("^/api/(.*)$"), to: "/$1" },
              }),
            );
          },
          unclaimed: ["sst:aws:RouterUrlRoute::MyRouterRoute/api"],
        },
        // A move switches all of a component at once, so a stage doesn't
        // have both kinds of bucket; "a route to a bucket" has 4.x's
        "routes to V5 buckets, with and without args": {
          create: (Router, opts) => {
            const router = new Router("MyRouter", {}, opts);
            router.routeBucket(
              "/old",
              new Bucket("OldFiles", { access: "cloudfront" }),
            );
            router.routeBucket(
              "/new",
              new Bucket("NewFiles", { access: "cloudfront" }),
              { connectionAttempts: 2 },
            );
          },
          unclaimed: [
            "sst:aws:RouterBucketRoute::MyRouterRoute/old",
            "sst:aws:RouterBucketRoute::MyRouterRoute/new",
          ],
        },
        "an object transform that sets the distribution's tags": {
          create: (Router, opts) => {
            new Router(
              "MyRouter",
              { transform: { cdn: { tags: { team: "web" } } } as any },
              opts,
            );
          },
          // From 4.28.0, 4.x adds back the tags `get` reads (#362), as the
          // V5 one does, so nothing changes
          check: () =>
            expect(resource("MyRouterCdnDistribution").inputs.tags).toEqual(
              expect.objectContaining({
                team: "web",
                "sst:ref:version": "2",
              }),
            ),
        },
        "a route to a bucket": {
          create: (Router, opts) => {
            const bucket = new OriginalBucket("MyBucket", {
              access: "cloudfront",
            });
            new Router("MyRouter", {}, opts).routeBucket("/files", bucket, {
              rewrite: { regex: "^/files/(.*)$", to: "/$1" },
              connectionTimeout: "3 seconds",
            });
          },
          unclaimed: ["sst:aws:RouterBucketRoute::MyRouterRoute/files"],
        },
        "transform functions": (Router, opts) => {
          new Router(
            "MyRouter",
            {
              transform: {
                cachePolicy: (args: any) => {
                  args.comment = "Mine";
                },
                cdn: (args: any) => {
                  args.wait = false;
                },
              },
            },
            opts,
          );
        },
        get: {
          create: (Router, opts) => {
            Router.get("MyRouter", "E2IDLMESRN6V62", opts).route(
              "/api",
              FUNCTION_URL,
            );
          },
          unclaimed: ["sst:aws:RouterUrlRoute::MyRouterRoute/api"],
          check: () => expect(names()).not.toContain("MyRouterKvStore"),
        },
      },
    });
  });

  it("keeps a route where the 4.x one had it, in the same place in the store", async () => {
    new Router("MyRouter", { protection: "oac" })
      .route("api.example.com/v1", FUNCTION_URL, {
        protection: true,
        readTimeout: "30 seconds",
      })
      .route("/plain", "http://example.com:8080");
    await pulumi.settle();

    const key = pulumi.resources.find(
      (r) =>
        r.type === "sst:aws:KvKeys" &&
        r.name.startsWith("MyRouterRouteKey") &&
        r.inputs.entries.metadata.includes("lambda-url"),
    )!;
    expect(JSON.parse(key.inputs.entries.metadata)).toEqual({
      host: "abcdefghijklmnopqrstuvwxyz012345.lambda-url.us-east-1.on.aws",
      origin: {
        originAccessControlConfig: {
          enabled: true,
          signingBehavior: "always",
          signingProtocol: "sigv4",
          originType: "lambda",
        },
        timeouts: { readTimeout: 30 },
      },
    });
    const plain = pulumi.resources.find(
      (r) =>
        r.type === "sst:aws:KvKeys" &&
        r.name.startsWith("MyRouterRouteKey") &&
        r.inputs.entries.metadata.includes("8080"),
    )!;
    expect(JSON.parse(plain.inputs.entries.metadata)).toEqual({
      host: "example.com:8080",
      origin: { protocol: "http" },
    });
  });

  // A function served through the router by its own `url.router`
  const routed = (
    WithRouter: typeof OriginalRouter | typeof Router,
    WithFunction: typeof OriginalFunction | typeof Function,
  ) => {
    const router = new WithRouter("MyRouter", { protection: "oac" });
    new WithFunction("Api", {
      handler: "src/api.handler",
      url: { router: { instance: router as any, path: "/api" } },
    });
  };

  it("serves a 4.x Function as the 4.x Router did", async () => {
    const result = await pulumi.takesOver(
      () => routed(OriginalRouter, OriginalFunction),
      () => routed(Router, OriginalFunction),
    );
    expect(names()).toContain("ApiUrl");
    expect(result).toEqual({
      unclaimed: [],
      changed: [],
      unordered: [],
      revealed: [],
    });
  });

  it("serves a V5 Function as the 4.x Router served a 4.x one", async () => {
    const result = await pulumi.takesOver(
      () => routed(OriginalRouter, OriginalFunction),
      () => routed(Router, Function),
    );
    expect(names()).toContain("ApiUrl");
    expect(result).toEqual({
      unclaimed: [],
      changed: [],
      unordered: [],
      revealed: [],
    });
  });

  it("routes a V5 Function that links it with route()", async () => {
    const router = new Router("MyRouter", { protection: "oac" });
    const api = new Function("Api", {
      handler: "src/api.handler",
      url: true,
      link: [router],
    });
    router.route("/api", api.url, { protection: true });
    await pulumi.settle();

    expect(names()).toContain("ApiUrl");
    expect(
      pulumi.resources.filter((r) => r.name.startsWith("MyRouterRouteKey")),
    ).toHaveLength(1);
  });

  it("says what to write in place of inline routes", () => {
    expect(
      () =>
        new Router("MyRouter", {
          routes: { "/*": "https://example.com" },
        } as any),
    ).toThrow(/"routes" isn't an option for the "MyRouter" router\. Add each/);
  });

  // As #354 does for SST 4's
  describe("invalidation", () => {
    it("invalidates every path on each deploy with true", async () => {
      new Router("MyRouter", { invalidation: true });
      await pulumi.settle();
      const inputs = resource("MyRouterInvalidation").inputs;
      expect(inputs).toMatchObject({ paths: ["/*"], wait: false });
      expect(inputs.version).toMatch(/^[0-9a-f-]{36}$/);
      expect(inputs.distributionId).toBe(
        resource("MyRouterCdnDistribution").id,
      );
    });

    it("invalidates the paths it's given when the token changes, and waits", async () => {
      new Router("MyRouter", {
        invalidation: {
          paths: ["/index.html", "/products/*"],
          token: output("abc"),
          wait: output(true),
        },
      });
      await pulumi.settle();
      expect(resource("MyRouterInvalidation").inputs).toMatchObject({
        paths: ["/index.html", "/products/*"],
        wait: true,
        version: "abc",
      });
    });

    // As SST 4's from `get` doesn't, and a `$transform` for every router
    // isn't meant for one another stage deployed
    it("makes none for a router from get, even if a $transform sets it", async () => {
      const { $transform } = await import("../../../src/components/component");
      $transform(Router, (args, _opts, name) => {
        if (name === "Elsewhere") args!.invalidation = true;
      });
      Router.get("Elsewhere", "E2IDLMESRN6V62");
      await pulumi.settle();
      expect(names().filter((n) => n.endsWith("Invalidation"))).toEqual([]);
    });

    it("is refused next to a distribution in existing", async () => {
      expect(
        () =>
          new Router("MyRouter", {
            existing: { cdn: "E2IDLMESRN6V62" },
            invalidation: true,
          } as any),
      ).toThrow(/"invalidation"/);
      await pulumi.settle();
    });

    it("makes none without it, with false, or with no paths", async () => {
      new Router("MyRouter");
      new Router("False", { invalidation: false });
      new Router("NoPaths", { invalidation: { paths: [] } });
      await pulumi.settle();
      expect(names().filter((n) => n.endsWith("Invalidation"))).toEqual([]);
    });

    it("has to be a plain value, with its paths", () => {
      expect(
        () => new Router("MyRouter", { invalidation: output(true) } as any),
      ).toThrow(
        /The "invalidation" of the "MyRouter" router has to be a plain value/,
      );
      expect(
        () =>
          new Router("MyRouter", {
            invalidation: { paths: output(["/*"]) },
          } as any),
      ).toThrow(
        /The "invalidation.paths" of the "MyRouter" router has to be a plain value/,
      );
    });
  });

  it("refuses kvStores, which a CloudFront function takes one of", () => {
    for (const viewer of ["viewerRequest", "viewerResponse"])
      expect(
        () =>
          new Router("MyRouter", {
            edge: {
              [viewer]: { injection: "", kvStores: [STORE_ARN] },
            } as any,
          }),
      ).toThrow(
        new RegExp(
          `"edge\\.${viewer}\\.kvStores" isn't an option for the "MyRouter" router\\. Use "kvStore"`,
        ),
      );
  });

  it("refuses an existing part next to the arg that gives it", () => {
    expect(
      () =>
        new Router("MyRouter", {
          edge: { viewerRequest: { injection: "", kvStore: STORE_ARN } },
          existing: { kvStore: STORE_ARN },
        }),
    ).toThrow(
      /"existing\.kvStore" isn't an option for the "MyRouter" router\. It routes with the store "edge\.viewerRequest\.kvStore" names/,
    );
    expect(
      () =>
        new Router("MyRouter", {
          protection: {
            mode: "oac-with-edge-signing",
            edgeFunction: { arn: EDGE_ARN },
          },
          existing: { edgeFunction: "signer" },
        }),
    ).toThrow(
      /"existing\.edgeFunction" isn't an option for the "MyRouter" router\. It signs with the function/,
    );
  });

  it("signs with an existing edge function, without a role for it", async () => {
    new Router("MyRouter", {
      protection: "oac-with-edge-signing",
      existing: { edgeFunction: "signer" },
    });
    await pulumi.settle();
    expect(names()).not.toContain("MyRouterEdgeFunctionRole");
    expect(
      resource("MyRouterCdnDistribution").inputs.defaultCacheBehavior
        .lambdaFunctionAssociations,
    ).toHaveLength(1);
  });

  it("uses a router that's deployed the way it is", async () => {
    expect(
      () =>
        new Router("MyRouter", {
          existing: { cdn: "E2IDLMESRN6V62" },
          domain: "example.com",
          protection: "oac",
        }),
    ).toThrow(
      /The "MyRouter" router is given an existing "cdn", which it uses the way it is\. Remove "domain", "protection" from its args\./,
    );
    await pulumi.settle();
  });

  // As #306 does for SST 4's
  describe("in front of a web function", () => {
    const WEB_ENDPOINT = "https://abc123.xyz.lambda-web.us-east-1.on.aws";
    const GLOBAL_ENDPOINT = "https://abc123.lambda-web.global.on.aws";
    const originAccess = (host: string) =>
      JSON.parse(
        pulumi.resources.find(
          (r) =>
            r.type === "sst:aws:KvKeys" &&
            r.name.startsWith("MyRouterRouteKey") &&
            r.inputs.entries.metadata.includes(host),
        )!.inputs.entries.metadata,
      ).origin.originAccessControlConfig;

    it("keys its cache on Authorization, and says so in a tag", async () => {
      new Router("MyRouter");
      await pulumi.settle();
      expect(
        resource("MyRouterServerCachePolicy").inputs
          .parametersInCacheKeyAndForwardedToOrigin.headersConfig.headers.items,
      ).toEqual(["authorization", "x-open-next-cache-key", "x-forwarded-host"]);
      expect(resource("MyRouterCdnDistribution").inputs.tags).toMatchObject({
        "sst:ref:forwards-authorization": "true",
      });
    });

    it("reads from a referenced router's tags whether it does", async () => {
      const made = new Router("MyRouter");
      // The router the mock looks up was deployed before the tag
      const shared = Router.get("Shared", "E2IDLMESRN6V62");
      await pulumi.settle();
      expect(await valueOf(made._forwardsAuthorization)).toBe(true);
      expect(await valueOf(shared._forwardsAuthorization)).toBe(false);
    });

    it("signs a route to a web function endpoint, keeping the viewer's Authorization", async () => {
      new Router("MyRouter", { protection: "oac" })
        .route("/api", WEB_ENDPOINT, { protection: true })
        .route("/global", GLOBAL_ENDPOINT, { protection: true });
      await pulumi.settle();
      expect(originAccess("lambda-web.us-east-1")).toEqual({
        enabled: true,
        signingBehavior: "always-amz-auth",
        signingProtocol: "sigv4",
        originType: "lambda",
      });
      expect(originAccess("lambda-web.global")).toMatchObject({
        signingBehavior: "always-amz-auth",
        signingProtocol: "sigv4a",
      });
    });

    it("refuses to sign a route to a web function endpoint at the edge", async () => {
      const errors = await applyErrors(
        () =>
          new Router("MyRouter", {
            protection: "oac-with-edge-signing",
            existing: { edgeFunction: "signer" },
          }).route("/api", WEB_ENDPOINT, { protection: true }),
        pulumi.settle,
      );
      expect(errors).toContainEqual(
        expect.stringMatching(
          /The "\/api" route of the "MyRouter" router goes to a web function endpoint, which it can't sign for with "oac-with-edge-signing"/,
        ),
      );
    });
  });

  // A function that sets the distribution's tags replaces them, but the ones
  // `get` reads are put back, as #362 does for SST 4's
  it("keeps the tags get reads when a transform function replaces the tags", async () => {
    new Router("MyRouter", {
      transform: {
        cdn: (args: any) => {
          args.tags = { team: "web" };
        },
      },
    } as any);
    await pulumi.settle();
    expect(resource("MyRouterCdnDistribution").inputs.tags).toEqual(
      expect.objectContaining({
        team: "web",
        "sst:ref:version": "2",
        "sst:ref:protection": "none",
        "sst:ref:kv-namespace": expect.any(String),
        "sst:ref:kv": expect.any(String),
      }),
    );
  });

  // The CDN's transform makes its tags an output, which the CDN gives its
  // distribution, and the distribution's own transform still keeps them
  it("keeps them when the CDN's transform and the distribution's both set the tags", async () => {
    new Router("MyRouter", {
      transform: {
        cdn: {
          tags: { team: "web" },
          transform: {
            distribution: (args: any) => {
              args.tags = { owner: "me" };
            },
          },
        },
      },
    } as any);
    await pulumi.settle();
    expect(
      Object.keys(resource("MyRouterCdnDistribution").inputs.tags).sort(),
    ).toEqual([
      "owner",
      "sst:ref:forwards-authorization",
      "sst:ref:kv",
      "sst:ref:kv-namespace",
      "sst:ref:protection",
      "sst:ref:version",
    ]);
  });

  // A `$transform` for every router runs on one from `get` too, and isn't
  // meant for it
  it("leaves what a $transform sets on one from get", async () => {
    const { $transform } = await import("../../../src/components/component");
    $transform(Router, (args, _opts, name) => {
      if (name === "Shared") args!.protection = "oac";
    });
    const router = Router.get("Shared", "E2IDLMESRN6V62");
    await pulumi.settle();
    expect(await valueOf(router._kvNamespace)).toBe("abcd");
  });

  it("says a site is served with its own router arg", () => {
    expect(() => new Router("MyRouter").routeSite("/", {})).toThrow(
      /"routeSite" isn't a method of the "MyRouter" router\. Serve the site through the router with the site's "router"/,
    );
  });

  it("says what has to be a plain value", () => {
    expect(
      () => new Router("MyRouter", { protection: output("oac") as any }),
    ).toThrow(/"protection" of the "MyRouter" router has to be a plain value/);
    expect(() => new Router("MyRouter", { waf: output(true) as any })).toThrow(
      /"waf" of the "MyRouter" router has to be a plain value/,
    );
    expect(() =>
      new Router("MyRouter").route(output("/api") as any, "https://a.b"),
    ).toThrow(/pattern of a route of the "MyRouter" router .* named after it/);
  });

  it("refuses a second route with the same pattern", async () => {
    const router = new Router("MyRouter").route("/api", "https://a.example");
    expect(() => router.route("/api", "https://b.example")).toThrow(
      /"MyRouter" already has a route named "\/api"/,
    );
    await pulumi.settle();
  });

  // As #433 does for SST 4's: what's read from the router's distribution waits
  // for it to deploy
  it("gives its distribution once it's deployed, to itself and what it serves", async () => {
    const { ssm } = await import("@pulumi/aws");
    const router = new Router("MyRouter", {
      protection: "oac",
      invalidation: true,
    });
    new Function("Api", {
      handler: "src/api.handler",
      url: { router: { instance: router, path: "/api" } },
    });
    new ssm.Parameter("Id", { type: "String", value: router.distributionID });
    new ssm.Parameter("Url", { type: "String", value: router.url });
    await pulumi.settle();

    for (const name of [
      "Id",
      "Url",
      "MyRouterInvalidation",
      // The function's permissions for the distribution, and its route
      "ApiUrlAccess",
      "ApiUrlInvoke",
      "ApiRouteKey",
    ])
      expect([name, pulumi.dependsOn(name, "MyRouterCdnWaiter")]).toEqual([
        name,
        true,
      ]);
  });

  // As #384 does for SST 4's: removing a router that created its store deletes
  // the store, so what its routes wrote into it isn't deleted entry by entry
  // first. A route taken off a router that stays is still deleted.
  describe("deletes what its routes write with the store it created", () => {
    // What each route wrote into the store, with what it's deleted with
    const writers = () =>
      pulumi.resources
        .filter(
          (r) =>
            r.type === "sst:aws:KvKeys" || r.type === "sst:aws:KvRoutesUpdate",
        )
        .map((r) => [r.name, r.options.deletedWith] as const);
    const withStore = (router: string) =>
      expect.stringMatching(
        new RegExp(
          `aws:cloudfront/keyValueStore:KeyValueStore::${router}KvStore$`,
        ),
      );

    it("for route() and routeBucket()", async () => {
      new Router("MyRouter")
        .route("/api", "https://api.example.com")
        .routeBucket("/files", new Bucket("Files", { access: "cloudfront" }));
      await pulumi.settle();

      expect(writers()).toHaveLength(4);
      for (const [, deletedWith] of writers())
        expect(deletedWith).toEqual(withStore("MyRouter"));
    });

    it("for a function served through it", async () => {
      const router = new Router("MyRouter");
      new Function("Api", {
        handler: "src/api.handler",
        url: { router: { instance: router, path: "/api" } },
      });
      await pulumi.settle();

      expect(writers().map(([name]) => name)).toEqual(
        expect.arrayContaining(["ApiRouteKey", "ApiRoutesUpdate"]),
      );
      expect(writers()).toHaveLength(2);
      for (const [, deletedWith] of writers())
        expect(deletedWith).toEqual(withStore("MyRouter"));
    });

    it("but not with a store it's given, which outlives it", async () => {
      new Router("Given", {
        edge: { viewerRequest: { injection: "", kvStore: STORE_ARN } },
      }).route("/api", "https://api.example.com");
      new Router("Existing", { existing: { kvStore: "their-store" } }).route(
        "/api",
        "https://api.example.com",
      );
      const shared = Router.get("Shared", "E2IDLMESRN6V62").route(
        "/api",
        "https://api.example.com",
      );
      new Function("Api", {
        handler: "src/api.handler",
        url: { router: { instance: shared } },
      });
      await pulumi.settle();

      expect(writers()).toHaveLength(8);
      for (const [, deletedWith] of writers())
        expect(deletedWith).toBeUndefined();
    });

    it("unless a transform takes it off", async () => {
      new Router("MyRouter", {
        transform: {
          routeKey: (_args, opts) => {
            opts.deletedWith = undefined;
          },
        },
      }).route("/api", "https://api.example.com");
      await pulumi.settle();

      const [key, update] = writers().sort(([a], [b]) => a.localeCompare(b));
      expect(key[1]).toBeUndefined();
      expect(update[1]).toEqual(withStore("MyRouter"));
    });
  });

  it("says plainly whether it signs, and reads it from a referenced router's tags", async () => {
    const none = new Router("Plain");
    const oac = new Router("Signing", { protection: "oac" });
    const referenced = Router.get("Shared", "E2IDLMESRN6V62");
    await pulumi.settle();

    expect(none._signs).toBe(false);
    expect(oac._signs).toBe(true);
    expect(await valueOf(referenced._signs as Output<boolean>)).toBe(true);
    expect(await valueOf(referenced._kvNamespace)).toBe("abcd");
    expect(await valueOf(oac.url)).toBe(
      "https://signingcdndistribution.cloudfront.net",
    );
  });
});
