/// <reference path="../../src/global.d.ts" />
import { describe, beforeAll, it, expect, vi } from "vitest";
import * as pulumi from "@pulumi/pulumi";
import fs from "fs";
import path from "path";

// ECS refuses to create a service whose target group is not attached to a load
// balancer yet ("The target group ... does not have an associated load
// balancer"). The target group is attached by a listener or a listener rule,
// so the service has to be created after them.

// A service's image goes to the asset registry, which comes from the CLI
vi.mock("../../src/components/aws/helpers/bootstrap", () => ({
  bootstrap: {
    forRegion: async () => ({
      asset: "sst-asset-test",
      assetEcrRegistryId: "123456789012",
      assetEcrUrl: "123456789012.dkr.ecr.us-east-1.amazonaws.com/sst-asset",
    }),
  },
}));

// Docker context for fargate.ts
const testRoot = path.join("/tmp", "sst-test-order-" + process.pid);
fs.mkdirSync(testRoot, { recursive: true });

// @ts-ignore
global.$app = {
  name: "app",
  stage: "test",
};
global.$util = pulumi;
// @ts-ignore — Service checks $dev to decide dev mode
global.$dev = false;
// @ts-ignore — Cluster reads $cli.state.version, fargate reads $cli.paths.root
global.$cli = {
  state: { version: {} },
  paths: { root: testRoot },
};
// @ts-ignore — fargate.ts uses $jsonStringify for container definitions
global.$jsonStringify = JSON.stringify;
// Suppress SST_SERVER RPC calls during tests
process.env.SST_SERVER = "http://localhost:13557";

pulumi.runtime.setMocks(
  {
    newResource: function (args: pulumi.runtime.MockResourceArgs) {
      const name = args.inputs.name || args.name;
      return {
        id: name + "_id",
        state: {
          ...args.inputs,
          arn: `arn:aws:mock:us-east-1:123456789:${args.type}/${name}`,
          dnsName: `${name}.us-east-1.elb.amazonaws.com`,
          zoneId: "Z1234567890",
          name,
          tags: {
            "sst:ref:version": "1",
            "sst:ref:sg": "sg-mock-id",
            "sst:ref:vpc-id": "vpc-123",
          },
        },
      };
    },
    call: function (args: pulumi.runtime.MockCallArgs) {
      if (args.token === "aws:index/getRegion:getRegion") {
        return { name: "us-east-1", description: "US East (N. Virginia)" };
      }
      return args.inputs;
    },
  },
  "project",
  "stack",
  false,
);

// The URNs each resource depends on, as the engine gets them and saves them in
// the state. The mocks don't pass them to `newResource`, so read them off the
// requests the monitor gets.
const dependencies = new Map<string, string[]>();
const monitor = pulumi.runtime.getMonitor() as any;
const registerResource = monitor.registerResource.bind(monitor);
monitor.registerResource = (req: any, callback: any) => {
  dependencies.set(req.getName(), req.getDependenciesList());
  return registerResource(req, callback);
};

// The names of the resources the service `name` depends on
async function serviceDependencies(name: string) {
  await vi.waitFor(() => {
    expect(dependencies.has(`${name}Service`)).toBe(true);
  });
  return dependencies
    .get(`${name}Service`)!
    .map((urn) => urn.split("::").pop());
}

describe("Service waits for its listeners", function () {
  let Service: typeof import("../../src/components/aws/service").Service;
  let Alb: typeof import("../../src/components/aws/alb").Alb;
  let Cluster: typeof import("../../src/components/aws/cluster").Cluster;
  let cluster: InstanceType<typeof Cluster>;

  beforeAll(async function () {
    Alb = (await import("../../src/components/aws/alb")).Alb;
    Cluster = (await import("../../src/components/aws/cluster")).Cluster;
    Service = (await import("../../src/components/aws/service")).Service;

    cluster = new Cluster("OrderCluster", {
      vpc: {
        id: "vpc-123",
        securityGroups: ["sg-123"],
        containerSubnets: ["subnet-a", "subnet-b"],
        loadBalancerSubnets: ["subnet-a", "subnet-b"],
      },
    });
  });

  it("depends on the listener of its load balancer", async () => {
    new Service("Plain", {
      cluster,
      image: { context: "." },
      loadBalancer: {
        rules: [{ listen: "80/http", forward: "3000/http" }],
      },
    });

    expect(await serviceDependencies("Plain")).toContain("PlainListenerHTTP80");
  });

  it("depends on the listener rules of path rules", async () => {
    new Service("Paths", {
      cluster,
      image: { context: "." },
      loadBalancer: {
        rules: [
          { listen: "80/http", forward: "3000/http", conditions: { path: "/api/*" } },
          { listen: "80/http", forward: "4000/http", conditions: { path: "/admin/*" } },
        ],
      },
    });

    const deps = await serviceDependencies("Paths");
    expect(deps).toContain("PathsListenerHTTP80");
    const rules = deps.filter((d) => d!.startsWith("PathsListenerHTTP80Rule"));
    expect(rules).toHaveLength(2);
  });

  it("depends on the listener rules on a shared Alb", async () => {
    const alb = new Alb("OrderAlb", {
      vpc: {
        id: "vpc-123",
        publicSubnets: ["subnet-a", "subnet-b"],
        privateSubnets: ["subnet-c", "subnet-d"],
      },
      listeners: [{ port: 80, protocol: "http" }],
    });
    new Service("Shared", {
      cluster,
      image: { context: "." },
      loadBalancer: {
        instance: alb,
        rules: [
          {
            listen: "80/http",
            forward: "3000/http",
            conditions: { path: "/api/*" },
            priority: 100,
          },
        ],
      },
    });

    expect(await serviceDependencies("Shared")).toContain(
      "SharedAlbRuleHTTP80P100",
    );
  });
});
