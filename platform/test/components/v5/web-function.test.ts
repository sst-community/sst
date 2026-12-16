import fs from "fs";
import os from "os";
import path from "path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { output } from "@pulumi/pulumi";
import { mockPulumi, redirectChanged, sidedClass } from "../../helpers/graph";
import { rejectionsOf } from "../../helpers/rejections";
import { applyErrors } from "../../helpers/apply-errors";

// The app's folder, with a server's source and a prebuilt bundle
const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-function-v5-"));
const write = (file: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
};
write("src/server.ts", "// server\n");
write("src/twice.ts", "// one\n");
write("src/twice.js", "// two\n");
write("dist/server.mjs", "// built\n");
write("dist/server.ts", "// source\n");
write("public/index.html", "<p>hi</p>\n");
write("src/caller.ts", "export const handler = () => {};\n");

const ROLE = "aws:iam/role:Role";
const CONNECTOR = "aws:lambda/coreNetworkConnector:CoreNetworkConnector";
const ENDPOINT = "aws:lambdaweb/functionEndpoint:FunctionEndpoint";
const DISTRIBUTION = "aws:cloudfront/distribution:Distribution";
const CERT =
  "arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000";

// As the CLI builds a web function: the server, and its links encrypted into
// `resource.enc`, in the bundle when it's given one. What's in the file
// follows the links, so a link given wrong changes the code's zip.
const builds = path.join(root, ".builds");
// What the stub's settings are when a test sets them, as a stage on an
// emulator has, and the web functions the CLI was asked to build
let stub: object | undefined;
const built: string[] = [];
const pulumi = mockPulumi({
  root,
  // The key the links are encrypted with, a role's creation time, which the
  // network connector waits on, the connector's version, the endpoint's
  // domain, and a distribution's, which a domain's records point at
  state: (args) =>
    args.type === "random:index/randomBytes:RandomBytes"
      ? { base64: Buffer.alloc(32, 1).toString("base64") }
      : args.type === ROLE
        ? { createDate: new Date(0).toISOString() }
        : args.type === CONNECTOR
          ? {
              latestVersionArn: `arn:aws:lambda:us-east-1:123456789012:network-connector:${args.name}:1`,
            }
          : args.type === DISTRIBUTION && args.id
            ? // A router another stage deployed, before its cache policy keyed
              // on `Authorization`
              {
                arn: `arn:aws:cloudfront::123456789012:distribution/${args.id}`,
                domainName: "shared.cloudfront.net",
                aliases: [],
                tagsAll: {
                  "sst:ref:kv":
                    "arn:aws:cloudfront::123456789012:key-value-store/a",
                  "sst:ref:kv-namespace": "abcd",
                  "sst:ref:version": "2",
                  "sst:ref:protection": "none",
                },
              }
          : args.type === ENDPOINT
            ? {
                domainName: `${args.name.toLowerCase()}.lambda-web.example.com`,
              }
            : args.type === DISTRIBUTION
              ? {
                  domainName: `${args.name.toLowerCase()}.cloudfront.net`,
                  hostedZoneId: "Z2FDTNDATAQYW2",
                }
              : {},
  call: (args) =>
    args.token === "aws:index/getAvailabilityZones:getAvailabilityZones"
      ? { names: ["us-east-1a", "us-east-1b"] }
      : undefined,
  cli: (method, args) => {
    if (method === "Dev.Stub") return stub;
    if (method !== "Runtime.Build" || args.runtime !== "nodejs24.x")
      return undefined;
    built.push(args.functionID);
    if (args.bundle) {
      const file = path.join(args.bundle, ".sst", args.functionID);
      fs.mkdirSync(file, { recursive: true });
      fs.writeFileSync(
        path.join(file, "resource.enc"),
        JSON.stringify(args.links),
      );
      return {
        handler: args.handler,
        out: args.bundle,
        errors: [],
        sourcemaps: [],
      };
    }
    const out = path.join(builds, args.functionID);
    fs.mkdirSync(out, { recursive: true });
    const file =
      args.properties?.format === "cjs" ? "server.cjs" : "server.mjs";
    fs.writeFileSync(path.join(out, file), "// bundled\n");
    fs.writeFileSync(
      path.join(out, "resource.enc"),
      JSON.stringify(args.links),
    );
    return { handler: "server.main", out, errors: [], sourcemaps: [] };
  },
});

type WebFunctionClass =
  | typeof import("../../fixtures/v4/components/aws/web-function").WebFunction
  | typeof import("../../../src/components/aws/web-function").WebFunction;

describe("WebFunction", () => {
  let OriginalWebFunction: typeof import("../../fixtures/v4/components/aws/web-function").WebFunction;
  let WebFunction: typeof import("../../../src/components/aws/web-function").WebFunction;
  let SidedFunction: any;
  let SidedVpc: any;
  let SidedRouter: any;

  beforeAll(async () => {
    OriginalWebFunction = (
      await import("../../fixtures/v4/components/aws/web-function")
    ).WebFunction;
    WebFunction = (await import("../../../src/components/aws/web-function"))
      .WebFunction;
    await import("../../../src/components/aws/takeover/index");
    // SST 4's for SST 4's side, SST 5's for SST 5's
    SidedFunction = await sidedClass(
      "Function",
      import("../../fixtures/v4/components/aws/function"),
      import("../../../src/components/aws/function"),
    );
    SidedVpc = await sidedClass(
      "Vpc",
      import("../../fixtures/v4/components/aws/vpc"),
      import("../../../src/components/aws/vpc"),
      import("../../../src/components/aws/takeover/vpc"),
    );
    SidedRouter = await sidedClass(
      "Router",
      import("../../fixtures/v4/components/aws/router"),
      import("../../../src/components/aws/router"),
      import("../../../src/components/aws/takeover/router"),
    );
  });

  beforeEach(() => {
    pulumi.reset();
    // @ts-ignore
    global.$dev = false;
    stub = undefined;
    built.length = 0;
  });

  const resource = (name: string) =>
    pulumi.resources.find((r) => r.name === name)!;
  const ofType = (type: string) =>
    pulumi.resources.filter((r) => r.type === type);
  const policyOf = (role: string) =>
    JSON.parse(resource(role).inputs.inlinePolicies[0].policy);
  const trustOf = (role: string) =>
    JSON.parse(resource(role).inputs.assumeRolePolicy);
  // Linked resources with grants, and one without, for `linkPermissions`
  const linkables = async () => {
    const { Linkable } = await import("../../../src/components/linkable");
    const { permission } = await import(
      "../../../src/components/aws/permission"
    );
    return {
      jobs: new Linkable("Jobs", {
        properties: { url: "https://sqs/jobs" },
        include: [
          permission({
            actions: ["sqs:SendMessage"],
            resources: ["arn:aws:sqs:us-east-1:123456789012:jobs"],
          }),
        ],
      }),
      uploads: new Linkable("Uploads", {
        properties: { name: "uploads" },
        include: [
          permission({
            actions: ["s3:GetObject"],
            resources: ["arn:aws:s3:::uploads/*"],
          }),
        ],
      }),
      settings: new Linkable("Settings", { properties: { size: 10 } }),
    };
  };

  // Each case deploys SST 4's WebFunction, then the same thing as SST 5's.
  // Everything SST 4's created has to be kept by SST 5's, with the same
  // inputs: the code's zip is the same, so no new revision is made.
  describe("takes over a deployed WebFunction", () => {
    pulumi.takeoverCases<WebFunctionClass, WebFunctionClass>({
      original: () => OriginalWebFunction,
      v5: () => WebFunction,
      // SST 4's code waited for every resource of what it's linked to, as
      // a link's name is read from the linked component. SST 5's is built
      // from the links without depending on them, so a part of a linked
      // component can link the web function back. Nothing in AWS needs the
      // order: the code is a file in the web function's own bucket.
      needlessOrder: /^Web(Code|Revision) before MyBucket\w*$/,
      // What's deployed is there: a case where both sides failed to build
      // would compare nothing
      check: () => {
        expect(resource("WebLogGroup").type).toBe(
          "aws:cloudwatch/logGroup:LogGroup",
        );
        // @ts-ignore
        if (!global.$dev) expect(resource("WebEndpoint")).toBeDefined();
      },
      cases: {
        "a server from its entrypoint": (WebFunction, opts) => {
          new WebFunction("Web", { entrypoint: "src/server.ts" }, opts);
        },
        "a server with everything it's run with": (WebFunction, opts) => {
          new WebFunction(
            "Web",
            {
              entrypoint: "src/server.ts",
              environment: { GREETING: "hi" },
              permissions: [
                { actions: ["ses:SendEmail"], resources: ["*"] },
                {
                  effect: "deny",
                  actions: ["s3:DeleteObject"],
                  resources: ["*"],
                },
              ],
              nodejs: { install: ["pg"], format: "cjs", minify: false },
              copyFiles: [{ from: "public", to: "static" }],
              timeout: "2 minutes",
              maxConcurrencyPerEnvironment: 32,
              scaling: { maxEnvironments: 20, rateLimit: 1000 },
              url: { authorization: "iam" },
              logging: {
                retention: "1 week",
                applicationLogLevel: "WARN",
                systemLogLevel: "DEBUG",
              },
            },
            opts,
          );
        },
        "a prebuilt bundle": (WebFunction, opts) => {
          new WebFunction(
            "Web",
            { bundle: "dist", entrypoint: "server.mjs" },
            opts,
          );
        },
        "a server linked to a bucket": async (WebFunction, opts) => {
          const { Bucket } = await import("../../../src/components/aws/bucket");
          new WebFunction(
            "Web",
            { entrypoint: "src/server.ts", link: [new Bucket("MyBucket")] },
            opts,
          );
        },
        // SST 4's managed link policies and their attachments (#312), kept
        // by their names
        "linked resources in managed policies": async (WebFunction, opts) => {
          const { jobs, uploads, settings } = await linkables();
          new WebFunction(
            "Web",
            {
              entrypoint: "src/server.ts",
              link: [jobs, uploads, settings],
              linkPermissions: { managed: { Jobs: [jobs], Storage: [uploads] } },
            },
            opts,
          );
        },
        // SST 4's route entries through a shared router (#306) are released,
        // and its resource policy kept
        "through a shared router": (WebFunction, opts) => {
          const instance = new SidedRouter("MyRouter", {});
          new WebFunction(
            "Web",
            {
              entrypoint: "src/server.ts",
              router: { instance, path: "/api" },
            },
            opts,
          );
        },
        "resources transformed": (WebFunction, opts) => {
          new WebFunction(
            "Web",
            {
              entrypoint: "src/server.ts",
              transform: {
                role: { description: "runs the server" },
                logGroup: { tags: { team: "web" } },
                function: { tags: { team: "web" } },
                revision: (args) => {
                  args.description = "the server";
                },
                endpoint: { description: "the server's endpoint" },
              },
            },
            opts,
          );
        },
        // In `sst dev`, only the log group and the role are deployed. SST 4's
        // created a component for the pane `sst dev` shows; SST 5's reports
        // it in its outputs.
        "in a VPC, by its ids": (WebFunction, opts) => {
          new WebFunction(
            "Web",
            {
              entrypoint: "src/server.ts",
              vpc: {
                privateSubnets: ["subnet-1", "subnet-2"],
                securityGroups: ["sg-1"],
              },
            },
            opts,
          );
        },
        "in a Vpc": (WebFunction, opts) => {
          new WebFunction(
            "Web",
            {
              entrypoint: "src/server.ts",
              vpc: new SidedVpc("MyVpc", { nat: "managed" }),
              transform: {
                networkConnector: { timeouts: { create: "20m" } },
                operatorRole: { description: "connects the server" },
              },
            },
            opts,
          );
        },
        "in sst dev, in a VPC": {
          create: (WebFunction, opts) => {
            // @ts-ignore
            global.$dev = true;
            new WebFunction(
              "Web",
              {
                entrypoint: "src/server.ts",
                vpc: { privateSubnets: ["subnet-1"], securityGroups: ["sg-1"] },
              },
              opts,
            );
          },
          unclaimed: ["sst:sst:DevCommand::WebDev"],
          changed: [["Web", ["outputs"]]],
          check: () => expect(ofType(CONNECTOR)).toEqual([]),
        },
        "linked from a function": (WebFunction, opts) => {
          const web = new WebFunction(
            "Web",
            { entrypoint: "src/server.ts", url: { authorization: "iam" } },
            opts,
          );
          new SidedFunction(
            "Caller",
            { handler: "src/caller.handler", link: [web] },
            opts,
          );
        },
        "in sst dev": {
          create: (WebFunction, opts) => {
            // @ts-ignore
            global.$dev = true;
            new WebFunction(
              "Web",
              {
                entrypoint: "src/server.ts",
                dev: {
                  command: "tsx watch src/server.ts",
                  url: "http://localhost:3000",
                },
              },
              opts,
            );
          },
          unclaimed: ["sst:sst:DevCommand::WebDev"],
          changed: [["Web", ["outputs"]]],
          check: () => {
            expect(ofType("aws:lambdaweb/function:Function")).toEqual([]);
            expect(pulumi.reportOf("Web")).toHaveProperty("dev");
          },
        },
        "in sst dev, linked, with a bundle": {
          create: async (WebFunction, opts) => {
            const { Bucket } = await import(
              "../../../src/components/aws/bucket"
            );
            // @ts-ignore
            global.$dev = true;
            new WebFunction(
              "Web",
              {
                bundle: "dist",
                entrypoint: "server.mjs",
                link: [new Bucket("MyBucket")],
              },
              opts,
            );
          },
          unclaimed: ["sst:sst:DevCommand::WebDev"],
          changed: [["Web", ["outputs"]]],
          check: () =>
            expect(pulumi.reportOf("Web")?.dev.links).toEqual(["MyBucket"]),
        },
        // #276: a distribution in front of the endpoint, with what it needs,
        // under the names SST 4's gave them
        "a server on a domain on Route 53": {
          create: (WebFunction, opts) => {
            new WebFunction(
              "Web",
              { entrypoint: "src/server.ts", domain: "api.example.com" },
              opts,
            );
          },
          check: () => {
            for (const part of [
              "WebOriginAccessControl",
              "WebCachePolicy",
              "WebRequestFunction",
              "WebCdnDistribution",
              "WebCdnSslCertificate",
              "WebResourcePolicy",
            ])
              expect(resource(part)).toBeDefined();
            expect(resource("WebEndpoint").inputs.authType).toBe("IamAuth");
          },
        },
        "a server on a domain with an alias and a certificate it's given": (
          WebFunction,
          opts,
        ) => {
          new WebFunction(
            "Web",
            {
              entrypoint: "src/server.ts",
              timeout: "2 minutes",
              url: { authorization: "iam" },
              domain: {
                name: "api.example.com",
                aliases: ["www.api.example.com"],
                dns: false,
                cert: CERT,
              },
            },
            opts,
          );
        },
        // SST 4's fixture has its HttpsRedirect from before #265
        "a server on a domain with a redirect": {
          create: (WebFunction, opts) => {
            new WebFunction(
              "Web",
              {
                entrypoint: "src/server.ts",
                domain: { name: "api.example.com", redirects: ["old.example.com"] },
              },
              opts,
            );
          },
          changed: (way) => redirectChanged("WebCdnRedirect", way),
        },
        "a server on a domain, its distribution and policy transformed": (
          WebFunction,
          opts,
        ) => {
          new WebFunction(
            "Web",
            {
              entrypoint: "src/server.ts",
              domain: { name: "api.example.com", dns: false, cert: CERT },
              transform: {
                cdn: (args: any) => {
                  args.comment = "custom";
                },
                resourcePolicy: (args: any) => {
                  args.policy = output(args.policy).apply((policy: string) => {
                    const document = JSON.parse(policy);
                    document.Statement.push({
                      Effect: "Allow",
                      Principal: { AWS: "arn:aws:iam::123456789012:root" },
                      Action: "lambda:InvokeWebFunctionEndpoint",
                      Resource: "*",
                    });
                    return JSON.stringify(document);
                  });
                },
              } as any,
            },
            opts,
          );
        },
        "in sst dev, deployed": {
          create: (WebFunction, opts) => {
            // @ts-ignore
            global.$dev = true;
            new WebFunction(
              "Web",
              { entrypoint: "src/server.ts", dev: false },
              opts,
            );
          },
          check: () => {
            expect(resource("WebEndpoint")).toBeDefined();
            expect(pulumi.reportOf("Web")).not.toHaveProperty("dev");
          },
        },
        // #275: with `dev.live`, deployed in `sst dev` with the bridge in
        // place of the code, and no network connector
        "in sst dev, live, in a VPC": {
          create: (WebFunction, opts) => {
            // @ts-ignore
            global.$dev = true;
            new WebFunction(
              "Web",
              {
                entrypoint: "src/server.ts",
                vpc: {
                  privateSubnets: ["subnet-1"],
                  securityGroups: ["sg-1"],
                },
                dev: {
                  command: "tsx watch src/server.ts",
                  url: "http://localhost:3000",
                  live: true,
                },
              },
              opts,
            );
          },
          unclaimed: ["sst:sst:DevCommand::WebDev"],
          changed: [["Web", ["outputs"]]],
          check: () => {
            expect(resource("WebEndpoint")).toBeDefined();
            expect(ofType(CONNECTOR)).toEqual([]);
            expect(pulumi.reportOf("Web")).toMatchObject({
              dev: { title: "Web" },
              webFunction: { url: "http://localhost:3000" },
            });
          },
        },
        "in sst dev, live, on a domain": {
          create: (WebFunction, opts) => {
            // @ts-ignore
            global.$dev = true;
            new WebFunction(
              "Web",
              {
                entrypoint: "src/server.ts",
                domain: { name: "api.example.com", dns: false, cert: CERT },
                dev: { live: true },
              },
              opts,
            );
          },
          unclaimed: ["sst:sst:DevCommand::WebDev"],
          changed: [["Web", ["outputs"]]],
          check: () => {
            expect(resource("WebCdnDistribution")).toBeDefined();
            expect(resource("WebResourcePolicy")).toBeDefined();
          },
        },
      },
    });
  });

  it("creates the code bucket, the web function, its revision and its endpoint", async () => {
    const web = new WebFunction("Web", { entrypoint: "src/server.ts" });
    await pulumi.settle();

    expect(Object.keys(web.nodes).sort()).toEqual([
      "cachePolicy",
      "cdn",
      "codeBucket",
      "codeBucketPolicy",
      "codeObject",
      "codePublicAccessBlock",
      "endpoint",
      "function",
      "linkPolicy",
      "linkPolicyAttachment",
      "localLogGroup",
      "logGroup",
      "networkConnector",
      "operatorRole",
      "originAccessControl",
      "requestFunction",
      "resourcePolicy",
      "revision",
      "role",
      "routeKey",
      "routesUpdate",
      "versioning",
    ]);
    expect(web.nodes.cdn).toBeUndefined();
    expect(ofType(DISTRIBUTION)).toEqual([]);
    expect(web.nodes.networkConnector).toBeUndefined();
    expect(ofType(CONNECTOR)).toEqual([]);
    expect(
      resource("WebRevision").inputs.serviceConfig.environmentVariables,
    ).toBeDefined();
    expect(
      resource("WebRevision").inputs.serviceConfig.egressNetworkConnectorArn,
    ).toBeUndefined();
    // Named as SST 4 named them
    expect(
      pulumi.resources
        .filter((r) => !r.custom || r.name.startsWith("Web"))
        .map((r) => r.name)
        .filter((n) => n.startsWith("Web"))
        .sort(),
    ).toEqual([
      "Web",
      "WebCode",
      "WebCodeBucket",
      "WebCodeBucketPolicy",
      "WebCodePublicAccessBlock",
      "WebCodeVersioning",
      "WebEndpoint",
      "WebFunction",
      "WebLocalLogGroup",
      "WebLogGroup",
      "WebRevision",
      "WebRole",
    ]);
    const endpoint = resource("WebEndpoint").inputs;
    expect(endpoint).toMatchObject({
      endpointName: "default",
      endpointType: "HomeRegion",
      authType: "ApplicationManaged",
      autoDeploymentMode: "Disabled",
    });
    expect(resource("WebFunction").inputs.functionName).toMatch(/Web/);
    expect(resource("WebCode").inputs.key).toMatch(/^code\/[0-9a-f]{64}\.zip$/);
    expect(pulumi.reportOf("Web")).toHaveProperty("hint");
    // The revision's variables say where the server and the links are
    const variables =
      resource("WebRevision").inputs.serviceConfig.environmentVariables.value;
    expect(variables).toMatchObject({
      SST_KEY_FILE: "resource.enc",
      AWS_LAMBDA_NODEJS_ENTRYPOINT: "server.mjs",
    });
    expect(variables).toHaveProperty("SST_KEY");
    expect(variables).toHaveProperty("SST_RESOURCE_App");
  });

  it("puts the links and the copied files in the code, with the resource file of a bundle", async () => {
    const { Bucket } = await import("../../../src/components/aws/bucket");
    new WebFunction("Web", {
      bundle: "dist",
      entrypoint: "server.mjs",
      link: [new Bucket("MyBucket")],
      copyFiles: [{ from: "public", to: "static" }],
    });
    await pulumi.settle();

    const zip = resource("WebCode").inputs.source;
    // File names are stored uncompressed in a zip's headers
    const names = fs.readFileSync(zip.path).toString("latin1");
    expect(names).toContain("server.mjs");
    expect(names).toContain(".sst/Web/resource.enc");
    expect(names).toContain("static/index.html");
    expect(
      resource("WebRevision").inputs.serviceConfig.environmentVariables.value
        .SST_KEY_FILE,
    ).toBe(".sst/Web/resource.enc");
    const actions = policyOf("WebRole").statements.flatMap(
      (s: any) => s.actions,
    );
    expect(actions).toContain("logs:PutLogEvents");
    expect(actions.some((a: string) => a.startsWith("s3:"))).toBe(true);
  });

  it("lets only Lambda assume the role outside sst dev", async () => {
    new WebFunction("Web", { entrypoint: "src/server.ts" });
    await pulumi.settle();
    expect(trustOf("WebRole").statements).toHaveLength(1);
  });

  it("can be linked to what links it back: a queue's subscriber, a router's route", async () => {
    const { Queue } = await import("../../../src/components/aws/queue");
    const queue = new Queue("Jobs");
    const web = new WebFunction("Web", {
      entrypoint: "src/server.ts",
      link: [queue],
    });
    queue.subscribe({ handler: "src/caller.handler", link: [web] });
    await pulumi.settle();
    const names = () => pulumi.resources.map((r) => r.name);
    expect(names()).toContain("WebEndpoint");
    expect(ofType("aws:lambda/function:Function")).toHaveLength(1);

    pulumi.reset();
    const { Router } = await import("../../../src/components/aws/router");
    const router = new Router("Router");
    const routed = new WebFunction("Web", {
      entrypoint: "src/server.ts",
      link: [router],
    });
    router.route("/", routed.url);
    await pulumi.settle();
    expect(names()).toContain("WebEndpoint");
    expect(names().filter((n) => /^Router.*Route/.test(n))).not.toEqual([]);
  });

  it("is linked as its URL and ARNs, with the permission to call an IAM endpoint", async () => {
    const { Function } = await import("../../../src/components/aws/function");
    const web = new WebFunction("Web", {
      entrypoint: "src/server.ts",
      url: { authorization: "iam" },
    });
    new Function("Caller", { handler: "src/caller.handler", link: [web] });
    await pulumi.settle();

    expect(resource("WebEndpoint").inputs.authType).toBe("IamAuth");
    const statement = policyOf("CallerRole").statements.find((s: any) =>
      s.actions.includes("lambda:InvokeWebFunctionEndpoint"),
    );
    expect(statement).toBeDefined();
    const properties = web.link().properties as Record<string, unknown>;
    expect(Object.keys(properties).sort()).toEqual([
      "arn",
      "endpointArn",
      "url",
    ]);
  });

  it("uses a role given in existing, and refuses permissions next to it", async () => {
    new WebFunction("Web", {
      entrypoint: "src/server.ts",
      existing: { role: "my-role" },
    });
    await pulumi.settle();
    expect(ofType(ROLE).filter((r) => !r.custom)).toEqual([]);

    pulumi.reset();
    expect(
      () =>
        new WebFunction("Web", {
          entrypoint: "src/server.ts",
          existing: { role: "my-role" },
          permissions: [{ actions: ["s3:*"], resources: ["*"] }],
        }),
    ).toThrow(/permissions/);
  });

  it("sends its outbound traffic through a VPC with a network connector", async () => {
    const web = new WebFunction("Web", {
      entrypoint: "src/server.ts",
      vpc: {
        privateSubnets: ["subnet-1", "subnet-2"],
        securityGroups: ["sg-1"],
      },
    });
    await pulumi.settle();

    expect(resource("WebNetworkConnector").inputs.configuration).toEqual({
      vpcEgressConfiguration: {
        associatedComputeResourceTypes: ["WebFunction"],
        networkProtocol: "IPv4",
        subnetIds: ["subnet-1", "subnet-2"],
        securityGroupIds: ["sg-1"],
      },
    });
    expect(resource("WebOperatorRole").inputs.assumeRolePolicy).toMatchObject({
      Statement: [
        { Principal: { Service: "network-connectors.lambda.amazonaws.com" } },
      ],
    });
    // The revision takes the connector's version
    expect(
      resource("WebRevision").inputs.serviceConfig.egressNetworkConnectorArn,
    ).toBe(
      "arn:aws:lambda:us-east-1:123456789012:network-connector:WebNetworkConnector:1",
    );
    expect(web.nodes.networkConnector).toBeDefined();
  });

  it("refuses the parts it creates from its code in existing", () => {
    for (const key of [
      "logGroup",
      "codeBucket",
      "codeObject",
      "function",
      "endpoint",
      "networkConnector",
      "cdn",
      "resourcePolicy",
    ]) {
      pulumi.reset();
      expect(
        () =>
          new WebFunction("Web", {
            entrypoint: "src/server.ts",
            existing: { [key]: "x" } as any,
          }),
      ).toThrow(
        new RegExp(
          `"existing.${key}" isn't an option for the "Web" web function`,
        ),
      );
    }
  });

  it("refuses what it's built from as an output", () => {
    expect(
      () =>
        new WebFunction("Web", { entrypoint: output("src/server.ts") as any }),
    ).toThrow(/"entrypoint" of the "Web" web function has to be a plain value/);
    expect(
      () =>
        new WebFunction("Web", {
          entrypoint: "src/server.ts",
          dev: output(false) as any,
        }),
    ).toThrow(/"dev" of the "Web" web function has to be a plain value/);
  });

  it("refuses an entrypoint it can't build, and settings Lambda doesn't take", () => {
    for (const [args, message] of [
      [{}, /needs an entrypoint/],
      [{ entrypoint: " " }, /can't be empty/],
      [{ entrypoint: "src/missing.ts" }, /can't find its entrypoint/],
      [{ entrypoint: "src/twice.ts" }, /ambiguous/],
      [
        { bundle: "dist", entrypoint: "missing.mjs" },
        /must be a file inside its bundle, "dist"/,
      ],
      [
        { bundle: "dist", entrypoint: "../src/server.ts" },
        /must be a file inside its bundle/,
      ],
      [
        { bundle: "dist", entrypoint: "server.ts" },
        /must be a JavaScript file, as it has a "bundle"/,
      ],
      [
        { entrypoint: "src/server.ts", timeout: "1 second" },
        /"timeout".*from 3 seconds to 15 minutes/,
      ],
      [
        { entrypoint: "src/server.ts", timeout: "1 hour" },
        /whole number of seconds or minutes/,
      ],
      [
        { entrypoint: "src/server.ts", maxConcurrencyPerEnvironment: 0 },
        /from 1 to 128/,
      ],
      [
        { entrypoint: "src/server.ts", scaling: { rateLimit: 150 } },
        /isn't a rate Lambda takes/,
      ],
      [
        { entrypoint: "src/server.ts", environment: { AWS_REGION: "x" } },
        /one Lambda or SST sets/,
      ],
      [
        { entrypoint: "src/server.ts", environment: { "1X": "x" } },
        /isn't a valid name/,
      ],
      [
        {
          entrypoint: "src/server.ts",
          copyFiles: [{ from: "public", to: "../out" }],
        },
        /must be inside its code/,
      ],
    ] as const) {
      pulumi.reset();
      expect(() => new WebFunction("Web", args as any)).toThrow(message);
    }
  });

  it("refuses an endpoint authorization it doesn't know", async () => {
    let error: Error | undefined;
    await rejectionsOf(async () => {
      const web = new WebFunction("Web", {
        entrypoint: "src/server.ts",
        url: { authorization: output("public" as any) },
      });
      error = await (web.nodes.endpoint.authType as any)
        .promise()
        .catch((e: Error) => e);
      await pulumi.settle();
    });
    expect(error?.message).toMatch(/"url.authorization".*"none" or "iam"/);
  });

  describe("on a domain", () => {
    const onDomain = (name: string, args: Record<string, unknown> = {}) =>
      new WebFunction(name, {
        entrypoint: "src/server.ts",
        domain: { name: "api.example.com", dns: false, cert: CERT },
        ...args,
      });

    it("serves the domain through CloudFront, which signs its requests to the endpoint", async () => {
      const web = onDomain("Web", { timeout: "2 minutes" });
      await pulumi.settle();

      expect(await pulumi.resolve(web.url)).toBe("https://api.example.com");
      expect(await pulumi.resolve(web.endpointUrl!)).toBe(
        "https://webendpoint.lambda-web.example.com",
      );
      expect(pulumi.reportOf("Web")?.hint).toBe("https://api.example.com");
      // Only what's signed reaches the endpoint
      expect(resource("WebEndpoint").inputs.authType).toBe("IamAuth");
      expect(resource("WebOriginAccessControl").inputs).toMatchObject({
        originAccessControlOriginType: "lambda",
        signingBehavior: "always-amz-auth",
        signingProtocol: "sigv4",
      });
      expect(resource("WebOriginAccessControl").inputs.name).toMatch(/\S/);

      const distribution = resource("WebCdnDistribution").inputs;
      expect(distribution.aliases).toEqual(["api.example.com"]);
      expect(distribution.viewerCertificate).toMatchObject({
        acmCertificateArn: CERT,
        sslSupportMethod: "sni-only",
      });
      expect(distribution.origins).toEqual([
        expect.objectContaining({
          originId: "default",
          domainName: "webendpoint.lambda-web.example.com",
          originAccessControlId: "WebOriginAccessControl_id",
          customOriginConfig: expect.objectContaining({
            originProtocolPolicy: "https-only",
            originSslProtocols: ["TLSv1.2"],
            // CloudFront's default limit, below the two-minute timeout
            originReadTimeout: 60,
          }),
        }),
      ]);
      const behavior = distribution.defaultCacheBehavior;
      expect(behavior).toMatchObject({
        targetOriginId: "default",
        viewerProtocolPolicy: "redirect-to-https",
        cachePolicyId: "WebCachePolicy_id",
        originRequestPolicyId: "b689b0a8-53d0-40ab-baf2-68738e2966ac",
      });
      expect([...behavior.allowedMethods].sort()).toEqual([
        "DELETE",
        "GET",
        "HEAD",
        "OPTIONS",
        "PATCH",
        "POST",
        "PUT",
      ]);
      // A web function origin takes no Lambda@Edge origin trigger
      expect(behavior.lambdaFunctionAssociations ?? []).toEqual([]);
      expect(behavior.functionAssociations).toEqual([
        {
          eventType: "viewer-request",
          functionArn: expect.stringContaining("WebRequestFunction"),
        },
      ]);
      expect(resource("WebRequestFunction").inputs.code).toContain(
        "x-forwarded-host",
      );
      const policy = resource("WebCachePolicy").inputs;
      expect(policy).toMatchObject({ defaultTtl: 0, minTtl: 0 });
      expect(policy.parametersInCacheKeyAndForwardedToOrigin).toMatchObject({
        headersConfig: {
          headerBehavior: "whitelist",
          headers: { items: ["authorization", "x-forwarded-host"] },
        },
        cookiesConfig: { cookieBehavior: "all" },
        queryStringsConfig: { queryStringBehavior: "all" },
      });
      // What links it is given the domain
      expect(await pulumi.resolve(web.link().properties.url)).toBe(
        "https://api.example.com",
      );
    });

    it("grants its distribution permission to invoke the endpoint", async () => {
      const web = onDomain("Web");
      await pulumi.settle();

      const policy = resource("WebResourcePolicy").inputs;
      expect(policy.resourceArn).toBe(await pulumi.resolve(web.arn!));
      expect(JSON.parse(policy.policy).Statement).toEqual([
        {
          Sid: "AllowCloudFrontInvoke",
          Effect: "Allow",
          Principal: { Service: "cloudfront.amazonaws.com" },
          Action: "lambda:InvokeWebFunctionEndpoint",
          Resource: await pulumi.resolve(web.endpointArn!),
          Condition: {
            StringEquals: {
              "aws:SourceArn": await pulumi.resolve(
                web.nodes.cdn!.nodes.distribution.arn,
              ),
            },
          },
        },
      ]);
    });

    it("takes iam authorization, and refuses none", async () => {
      onDomain("Web", { url: { authorization: "iam" } });
      await pulumi.settle();
      expect(resource("WebEndpoint").inputs.authType).toBe("IamAuth");
      expect(() =>
        onDomain("Open", { url: { authorization: "none" } }),
      ).toThrow(
        'The "url.authorization" of the "Open" web function can\'t be "none" with "domain" or "router". Its endpoint takes IAM authorization, so CloudFront signs its requests with origin access control.',
      );
      await pulumi.settle();
    });

    it("refuses a domain in an output", () => {
      expect(() =>
        onDomain("Web", { domain: output("api.example.com") }),
      ).toThrow(/"domain" of the "Web" web function has to be a plain value/);
    });

    it("transforms the distribution and the resource policy", async () => {
      onDomain("Web", {
        transform: {
          cdn: { comment: "custom" },
          resourcePolicy: (args: any) => {
            args.policy = output(args.policy).apply((policy: string) => {
              const document = JSON.parse(policy);
              document.Statement.push({
                Effect: "Allow",
                Principal: { AWS: "arn:aws:iam::123456789012:root" },
                Action: "lambda:InvokeWebFunctionEndpoint",
                Resource: "*",
              });
              return JSON.stringify(document);
            });
          },
        },
      });
      await pulumi.settle();
      expect(resource("WebCdnDistribution").inputs.comment).toBe("custom");
      expect(
        JSON.parse(resource("WebResourcePolicy").inputs.policy).Statement.map(
          (statement: any) => statement.Principal,
        ),
      ).toEqual([
        { Service: "cloudfront.amazonaws.com" },
        { AWS: "arn:aws:iam::123456789012:root" },
      ]);
    });

    it("creates no distribution in sst dev while the server runs locally", async () => {
      // @ts-ignore
      global.$dev = true;
      const web = onDomain("Web", { dev: { url: "http://localhost:3000" } });
      await pulumi.settle();
      expect(await pulumi.resolve(web.url)).toBe("http://localhost:3000");
      expect(web.endpointUrl).toBeUndefined();
      expect(ofType(DISTRIBUTION)).toHaveLength(0);
      expect(
        ofType("aws:lambdaweb/resourcePolicy:ResourcePolicy"),
      ).toHaveLength(0);
    });
  });

  describe("in sst dev", () => {
    beforeEach(() => {
      // @ts-ignore
      global.$dev = true;
    });

    it("runs the server locally as the role, with its pane named after it", async () => {
      const { Bucket } = await import("../../../src/components/aws/bucket");
      const web = new WebFunction("Web", {
        entrypoint: "src/server.ts",
        link: [new Bucket("MyBucket")],
        environment: { GREETING: "hi" },
        dev: { url: "http://127.0.0.1:3000/app" },
      });
      await pulumi.settle();

      expect(ofType("aws:s3/bucketObjectv2:BucketObjectv2")).toEqual([]);
      expect(
        ofType("aws:cloudwatch/logGroup:LogGroup").map((r) => r.name),
      ).toEqual(["WebLogGroup"]);
      const report = pulumi.reportOf("Web")!;
      expect(report.hint).toBe("http://127.0.0.1:3000/app");
      expect(report.dev).toMatchObject({
        title: "Web",
        autostart: true,
        command: "node --watch 'src/server.ts'",
        links: ["MyBucket"],
        aws: { role: expect.stringContaining("WebRole") },
      });
      expect(report.dev.environment).toMatchObject({
        GREETING: "hi",
        AWS_LAMBDA_HTTP_ENDPOINT: "127.0.0.1:3000",
      });
      expect(report.dev.environment).toHaveProperty("SST_RESOURCE_App");
      expect(report.dev.environment).toHaveProperty("AWS_REGION");
      // The links' properties are given to the command by `sst dev`
      expect(report.dev.environment).not.toHaveProperty(
        "SST_RESOURCE_MyBucket",
      );
      // The CLI assumes the role to run the command
      expect(trustOf("WebRole").statements).toHaveLength(2);

      expect(await (web.url as any).promise()).toBe(
        "http://127.0.0.1:3000/app",
      );
      expect(web.arn).toBeUndefined();
      expect(web.endpointArn).toBeUndefined();
      expect(web.revisionArn).toBeUndefined();
      for (const part of [
        "function",
        "revision",
        "endpoint",
        "codeBucket",
      ] as const)
        expect(() => web.nodes[part]).toThrow(
          new RegExp(`\`nodes.${part}\` of "Web"`),
        );
      expect(Object.keys(web.link().properties)).toEqual(["url"]);
    });

    it("reports the pane SST 4's created, less the links' properties sst dev gives it", async () => {
      const { Bucket } = await import("../../../src/components/aws/bucket");
      const args = {
        entrypoint: "src/server.ts",
        environment: { GREETING: "hi" },
        dev: { url: "http://127.0.0.1:3000", directory: "src" },
      };
      new OriginalWebFunction("Web", {
        ...args,
        link: [new Bucket("MyBucket")],
      });
      await pulumi.settle();
      const {
        links: _links,
        environment: before,
        ...old
      } = pulumi.outputsOf("WebDev")!._dev;

      pulumi.reset();
      // @ts-ignore
      global.$dev = true;
      new WebFunction("Web", { ...args, link: [new Bucket("MyBucket")] });
      await pulumi.settle();
      const { links, environment, ...now } = pulumi.reportOf("Web")!.dev;
      expect(now).toEqual(old);
      expect(links).toEqual(["MyBucket"]);
      const { SST_RESOURCE_MyBucket, ...rest } = before;
      expect(SST_RESOURCE_MyBucket).toBeDefined();
      expect(environment).toEqual(rest);
    });

    it("runs with a role given in existing, as it is", async () => {
      new WebFunction("Web", {
        entrypoint: "src/server.ts",
        existing: { role: "my-role" },
      });
      await pulumi.settle();
      expect(ofType(ROLE).filter((r) => !r.custom)).toEqual([]);
      // The one looked up, which the CLI assumes as it is
      expect(pulumi.reportOf("Web")!.dev.aws.role).toBeDefined();
    });

    it("runs the command from the bundle, or the directory given", async () => {
      new WebFunction("Web", { bundle: "dist", entrypoint: "server.mjs" });
      await pulumi.settle();
      expect(pulumi.reportOf("Web")!.dev).toMatchObject({
        directory: "dist",
        command: "node --watch 'server.mjs'",
      });

      pulumi.reset();
      new WebFunction("Web", {
        bundle: "dist",
        entrypoint: "server.mjs",
        dev: { directory: ".", autostart: false },
      });
      await pulumi.settle();
      expect(pulumi.reportOf("Web")!.dev).toMatchObject({
        directory: ".",
        autostart: false,
        command: "node --watch 'dist/server.mjs'",
      });
    });

    describe("with dev.live", () => {
      const ENDPOINT_URL = "https://webendpoint.lambda-web.example.com";
      const zipOf = (code: string) =>
        // File names are stored uncompressed in a zip's headers
        fs.readFileSync(resource(code).inputs.source.path).toString("latin1");
      const variablesOf = (revision: string) =>
        resource(revision).inputs.serviceConfig.environmentVariables.value;

      it("deploys the web function with a bridge to the server, which runs locally", async () => {
        const { Bucket } = await import("../../../src/components/aws/bucket");
        const web = new WebFunction("Web", {
          entrypoint: "src/server.ts",
          link: [new Bucket("MyBucket")],
          environment: { GREETING: "hi" },
          url: { authorization: "iam" },
          vpc: { privateSubnets: ["subnet-1"], securityGroups: ["sg-1"] },
          dev: { live: true, url: "http://127.0.0.1:3000/app" },
        });
        await pulumi.settle();

        // Deployed as in a deploy, with the endpoint's URL
        expect(await pulumi.resolve(web.url)).toBe(ENDPOINT_URL);
        expect(await pulumi.resolve(web.endpointUrl!)).toBe(ENDPOINT_URL);
        for (const arn of [web.arn, web.endpointArn, web.revisionArn])
          expect(arn).toBeDefined();
        expect(resource("WebEndpoint").inputs.authType).toBe("IamAuth");
        expect(resource("WebLocalLogGroup")).toBeDefined();
        expect(Object.keys(web.link().properties).sort()).toEqual([
          "arn",
          "endpointArn",
          "url",
        ]);
        // The bridge in place of the server, which isn't built
        expect(built).toEqual([]);
        const zip = zipOf("WebCode");
        expect(zip).toContain("bootstrap");
        expect(zip).toContain("index.mjs");
        expect(zip).not.toContain("server.mjs");
        expect(variablesOf("WebRevision")).toEqual({
          SST_APP: "app",
          SST_STAGE: "test",
          SST_FUNCTION_ID: "Web",
          SST_REGION: process.env.SST_AWS_REGION || "us-east-1",
          SST_APPSYNC_HTTP: "appsync.example.com",
          SST_APPSYNC_REALTIME: "appsync-realtime.example.com",
          AWS_LAMBDA_NODEJS_ENTRYPOINT: "index.mjs",
        });
        // The bridge doesn't need the VPC
        expect(ofType(CONNECTOR)).toEqual([]);
        expect(
          resource("WebRevision").inputs.serviceConfig
            .egressNetworkConnectorArn,
        ).toBeUndefined();
        // It reaches `sst dev` over AppSync, and the CLI still assumes the
        // role to run the server
        expect(policyOf("WebRole").statements).toContainEqual(
          expect.objectContaining({
            actions: ["appsync:*"],
            resources: ["*"],
          }),
        );
        expect(trustOf("WebRole").statements).toHaveLength(2);

        // The server's pane, as without `live`, and where `sst dev` sends
        // the bridge's requests
        const report = pulumi.reportOf("Web")!;
        expect(report.hint).toBe(ENDPOINT_URL);
        expect(report.webFunction).toEqual({
          url: "http://127.0.0.1:3000/app",
        });
        expect(report.dev).toMatchObject({
          title: "Web",
          command: "node --watch 'src/server.ts'",
          links: ["MyBucket"],
          aws: { role: expect.stringContaining("WebRole") },
        });
        expect(report.dev.environment).toMatchObject({
          GREETING: "hi",
          AWS_LAMBDA_HTTP_ENDPOINT: "127.0.0.1:3000",
        });
      });

      it("keeps the bridge's code, and so its revision, as the server changes", async () => {
        for (const [name, greeting] of [
          ["One", "one"],
          ["Two", "two"],
        ])
          new WebFunction(name, {
            entrypoint: "src/server.ts",
            environment: { GREETING: greeting },
            dev: { live: true },
          });
        await pulumi.settle();
        expect(resource("OneCode").inputs.key).toBe(
          resource("TwoCode").inputs.key,
        );
        // The server's environment is the local server's, not the bridge's
        const { SST_FUNCTION_ID: one, ...rest } = variablesOf("OneRevision");
        const { SST_FUNCTION_ID: two, ...other } = variablesOf("TwoRevision");
        expect([one, two]).toEqual(["One", "Two"]);
        expect(rest).toEqual(other);
        expect(rest).not.toHaveProperty("GREETING");
      });

      it("serves the domain through CloudFront, to the bridge", async () => {
        const web = new WebFunction("Web", {
          entrypoint: "src/server.ts",
          domain: { name: "api.example.com", dns: false, cert: CERT },
          dev: { live: true, url: "http://localhost:3000" },
        });
        await pulumi.settle();
        expect(await pulumi.resolve(web.url)).toBe("https://api.example.com");
        expect(await pulumi.resolve(web.link().properties.url)).toBe(
          "https://api.example.com",
        );
        expect(resource("WebEndpoint").inputs.authType).toBe("IamAuth");
        expect(ofType(DISTRIBUTION)).toHaveLength(1);
        expect(resource("WebResourcePolicy")).toBeDefined();
        // CloudFront sets `X-Forwarded-Host`, so the bridge keeps it
        expect(variablesOf("WebRevision").SST_WEB_FUNCTION_DOMAIN).toBe("true");
        expect(pulumi.reportOf("Web")!.webFunction).toEqual({
          url: "http://localhost:3000",
        });
      });

      it("serves its route through a router, to the bridge", async () => {
        const { Router } = await import("../../../src/components/aws/router");
        const web = new WebFunction("Web", {
          entrypoint: "src/server.ts",
          router: { instance: new Router("MyRouter"), path: "/api" },
          dev: { live: true, url: "http://localhost:3000" },
        });
        await pulumi.settle();
        expect(await pulumi.resolve(web.url)).toBe(
          "https://myroutercdndistribution.cloudfront.net/api",
        );
        expect(resource("WebEndpoint").inputs.authType).toBe("IamAuth");
        expect(resource("WebRouteKey")).toBeDefined();
        // CloudFront sets `X-Forwarded-Host`, so the bridge keeps it
        expect(variablesOf("WebRevision").SST_WEB_FUNCTION_DOMAIN).toBe("true");
      });

      it("refuses a stage whose functions reach sst dev over HTTP", async () => {
        stub = {
          environment: {
            SST_HTTP_TRANSPORT: "http://host.docker.internal:4000",
            SST_HTTP_TRANSPORT_TOKEN: "token",
          },
          permissions: [],
        };
        const errors = await applyErrors(
          () =>
            new WebFunction("Web", {
              entrypoint: "src/server.ts",
              dev: { live: true },
            }),
          pulumi.settle,
        );
        expect(errors).toContainEqual(
          expect.stringMatching(
            /"dev.live" of the "Web" web function only works on a stage in AWS/,
          ),
        );
      });

      it("is only for sst dev: a deploy runs the server", async () => {
        // @ts-ignore
        global.$dev = false;
        new WebFunction("Web", {
          entrypoint: "src/server.ts",
          dev: { live: true },
        });
        await pulumi.settle();
        expect(built).toEqual(["Web"]);
        expect(zipOf("WebCode")).toContain("server.mjs");
        expect(pulumi.reportOf("Web")).not.toHaveProperty("webFunction");
        expect(JSON.stringify(policyOf("WebRole"))).not.toContain("appsync");
      });
    });
  });

  // As #312 does for SST 4's
  describe("linkPermissions", () => {
    it("attaches each group's policy with an attachment of its own, which the revision waits for", async () => {
      const { jobs, uploads, settings } = await linkables();
      const web = new WebFunction("Web", {
        entrypoint: "src/server.ts",
        link: [jobs, uploads, settings],
        permissions: [{ actions: ["ses:SendEmail"], resources: ["*"] }],
        linkPermissions: { managed: { Storage: [uploads], Jobs: [jobs] } },
      });
      await pulumi.settle();

      expect(Object.keys(web.nodes.linkPolicy)).toEqual(["Jobs", "Storage"]);
      const policies = ofType("aws:iam/policy:Policy");
      expect(policies.map((r) => r.name)).toEqual([
        "WebLinkPolicyJobs",
        "WebLinkPolicyStorage",
      ]);
      expect(policies[0].inputs.name).toMatch(/WebLinkJobsPolicy/);
      expect(policies[0].inputs.policy).toContain("sqs:SendMessage");
      expect(policies[1].inputs.policy).toContain("s3:GetObject");

      const attachments = ofType(
        "aws:iam/rolePolicyAttachment:RolePolicyAttachment",
      );
      expect(attachments.map((r) => r.name)).toEqual([
        "WebLinkPolicyAttachmentJobs",
        "WebLinkPolicyAttachmentStorage",
      ]);
      // The role's list of managed policies is left alone
      expect(resource("WebRole").inputs.managedPolicyArns).toBeUndefined();
      for (const [i, attachment] of attachments.entries()) {
        expect(pulumi.dependsOn(attachment.name, "WebRole")).toBe(true);
        expect(pulumi.dependsOn(attachment.name, policies[i].name)).toBe(true);
        expect(pulumi.dependsOn("WebRevision", attachment.name)).toBe(true);
      }

      const inline = JSON.stringify(policyOf("WebRole"));
      expect(inline).toContain("ses:SendEmail");
      expect(inline).toContain("logs:PutLogEvents");
      expect(inline).not.toContain("sqs:SendMessage");
      expect(inline).not.toContain("s3:GetObject");
    });

    it("keeps what's in no group inline, and every grant with retainInline", async () => {
      const { jobs, uploads } = await linkables();
      new WebFunction("Web", {
        entrypoint: "src/server.ts",
        link: [jobs, uploads],
        linkPermissions: { managed: { Storage: [uploads] } },
      });
      new WebFunction("Kept", {
        entrypoint: "src/server.ts",
        link: [jobs, uploads],
        linkPermissions: { managed: { Storage: [uploads] }, retainInline: true },
      });
      await pulumi.settle();

      const inline = JSON.stringify(policyOf("WebRole"));
      expect(inline).toContain("sqs:SendMessage");
      expect(inline).not.toContain("s3:GetObject");
      const kept = JSON.stringify(policyOf("KeptRole"));
      expect(kept).toContain("sqs:SendMessage");
      expect(kept).toContain("s3:GetObject");
    });

    it("refuses a role in existing, and a role transform that sets managedPolicyArns", async () => {
      const { uploads } = await linkables();
      const linkPermissions = { managed: { Storage: [uploads] } };
      expect(
        () =>
          new WebFunction("Web", {
            entrypoint: "src/server.ts",
            link: [uploads],
            linkPermissions,
            existing: { role: "my-role" },
          }),
      ).toThrow(
        /The "Web" web function is given a role, which it uses as it is, and "linkPermissions"/,
      );
      expect(
        () =>
          new WebFunction("Web", {
            entrypoint: "src/server.ts",
            link: [uploads],
            linkPermissions,
            transform: { role: { managedPolicyArns: [] } },
          }),
      ).toThrow(
        /The "Web" web function can't set "managedPolicyArns" in "transform.role" with "linkPermissions"/,
      );
      // A transform function sets it on the args it's given
      expect(
        () =>
          new WebFunction("Fn", {
            entrypoint: "src/server.ts",
            link: [uploads],
            linkPermissions,
            transform: {
              role: (args) => {
                args.managedPolicyArns = ["arn:aws:iam::aws:policy/AWSXRayDaemonWriteAccess"];
              },
            },
          }),
      ).toThrow(
        /The "Fn" web function can't set "managedPolicyArns" in "transform.role" with "linkPermissions"/,
      );
      await pulumi.settle();
    });
  });

  // As #306 does for SST 4's
  describe("through a router", () => {
    const newRouter = async (args: object = {}) => {
      const { Router } = await import("../../../src/components/aws/router");
      return new Router("MyRouter", args);
    };

    it("is served at the router's URL, signed, with a resource policy for the router's distribution", async () => {
      const instance = await newRouter();
      const web = new WebFunction("Web", {
        entrypoint: "src/server.ts",
        timeout: "2 minutes",
        router: { instance, path: "/api" },
      });
      await pulumi.settle();

      const [url, distributionArn] = await pulumi.resolve([
        web.url,
        instance.nodes.cdn.nodes.distribution.arn,
      ]);
      expect(url).toBe("https://myroutercdndistribution.cloudfront.net/api");
      // It makes no distribution of its own
      expect(ofType(DISTRIBUTION).map((r) => r.name)).toEqual([
        "MyRouterCdnDistribution",
      ]);
      expect(resource("WebEndpoint").inputs.authType).toBe("IamAuth");
      expect(JSON.parse(resource("WebRouteKey").inputs.entries.metadata)).toEqual(
        {
          host: "webendpoint.lambda-web.example.com",
          origin: {
            originAccessControlConfig: {
              enabled: true,
              signingBehavior: "always-amz-auth",
              signingProtocol: "sigv4",
              originType: "lambda",
            },
            // The function's timeout, up to 60 seconds
            timeouts: { readTimeout: 60 },
          },
        },
      );
      expect(resource("WebRoutesUpdate").inputs.entry).toMatch(
        /^url,[0-9a-f]{4},,\/api$/,
      );
      const policy = JSON.parse(resource("WebResourcePolicy").inputs.policy);
      expect(policy.Statement[0]).toMatchObject({
        Action: "lambda:InvokeWebFunctionEndpoint",
        Condition: { StringEquals: { "aws:SourceArn": distributionArn } },
      });
    });

    // As #384 does for SST 4's: removing the router deletes the store
    it("deletes what it writes into the router's store with the store the router created", async () => {
      const { Router } = await import("../../../src/components/aws/router");
      new WebFunction("Web", {
        entrypoint: "src/server.ts",
        router: { instance: new Router("MyRouter") },
      });
      const given = new Router("Given", {
        edge: {
          viewerRequest: {
            injection: "",
            kvStore: "arn:aws:cloudfront::123456789012:key-value-store/mine",
          },
        },
      });
      new WebFunction("Mine", {
        entrypoint: "src/server.ts",
        router: { instance: given },
      });
      await pulumi.settle();

      const store = expect.stringMatching(/KeyValueStore::MyRouterKvStore$/);
      expect(resource("WebRouteKey").options.deletedWith).toEqual(store);
      expect(resource("WebRoutesUpdate").options.deletedWith).toEqual(store);
      // A store the router is given outlives it
      expect(resource("MineRouteKey").options.deletedWith).toBeUndefined();
      expect(resource("MineRoutesUpdate").options.deletedWith).toBeUndefined();
    });

    it("refuses domain next to it, and authorization none", async () => {
      const instance = await newRouter();
      expect(
        () =>
          new WebFunction("Web", {
            entrypoint: "src/server.ts",
            router: { instance },
            domain: "api.example.com",
          }),
      ).toThrow(/The "Web" web function can't set both "domain" and "router"/);
      expect(
        () =>
          new WebFunction("Open", {
            entrypoint: "src/server.ts",
            router: { instance },
            url: { authorization: "none" },
          }),
      ).toThrow(/can't be "none" with "domain" or "router"/);
      await pulumi.settle();
    });

    it("refuses a router whose cache doesn't key on Authorization, or that signs at the edge", async () => {
      const { Router } = await import("../../../src/components/aws/router");
      const old = await applyErrors(
        () =>
          new WebFunction("Web", {
            entrypoint: "src/server.ts",
            router: { instance: Router.get("Shared", "E2IDLMESRN6V62") },
          }),
        pulumi.settle,
      );
      expect(old).toContainEqual(
        expect.stringMatching(
          /The "Web" web function can't be served through its router yet: the router's cache policy doesn't key on the "Authorization" header/,
        ),
      );
      const edge = await applyErrors(
        () =>
          new WebFunction("Edge", {
            entrypoint: "src/server.ts",
            router: {
              instance: new Router("EdgeRouter", {
                protection: "oac-with-edge-signing",
                existing: { edgeFunction: "signer" },
              }),
            },
          }),
        pulumi.settle,
      );
      expect(edge).toContainEqual(
        expect.stringMatching(
          /The "Edge" web function can't be served through a router with the protection "oac-with-edge-signing"/,
        ),
      );
    });

    it("writes no route in sst dev while the server runs locally", async () => {
      // @ts-ignore
      global.$dev = true;
      const web = new WebFunction("Web", {
        entrypoint: "src/server.ts",
        router: { instance: await newRouter(), path: "/api" },
        dev: { url: "http://localhost:3000" },
      });
      await pulumi.settle();
      expect(await pulumi.resolve(web.url)).toBe("http://localhost:3000");
      expect(ofType("sst:aws:KvKeys")).toHaveLength(0);
      expect(ofType("sst:aws:KvRoutesUpdate")).toHaveLength(0);
      expect(
        ofType("aws:lambdaweb/resourcePolicy:ResourcePolicy"),
      ).toHaveLength(0);
    });
  });
});
