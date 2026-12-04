import { describe, beforeAll, beforeEach, it, expect } from "vitest";
import * as pulumi from "@pulumi/pulumi";

// Suppress Pulumi "Trace events are unavailable" errors in test environment
process.on("unhandledRejection", (err: any) => {
  if (err?.code === "ERR_TRACE_EVENTS_UNAVAILABLE") return;
  throw err;
});

// @ts-ignore
global.$app = {
  name: "app",
  stage: "test",
};
global.$util = pulumi;

interface CreatedResource {
  type: string;
  name: string;
  inputs: any;
}

let createdResources: CreatedResource[] = [];

pulumi.runtime.setMocks(
  {
    newResource: function (args: pulumi.runtime.MockResourceArgs): {
      id: string;
      state: any;
    } {
      createdResources.push({
        type: args.type,
        name: args.name,
        inputs: args.inputs,
      });
      return {
        id: args.name + "_id",
        state: {
          ...args.inputs,
          arn: `arn:aws:mock:us-east-1:123456789012:${args.name}`,
        },
      };
    },
    call: function (args: pulumi.runtime.MockCallArgs) {
      return args.inputs;
    },
  },
  "project",
  "stack",
  false,
);

function invalidations() {
  return createdResources.filter((r) =>
    r.name.endsWith(".sst.aws.DistributionInvalidation"),
  );
}

function distributionName(router: string) {
  return createdResources.find(
    (r) =>
      r.type === "aws:cloudfront/distribution:Distribution" &&
      r.name.startsWith(router),
  )!.name;
}

// Flush event loop to let Pulumi .apply() chains settle without wall-clock delays
async function settle() {
  for (let i = 0; i < 50; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("Router invalidation", function () {
  let Router: typeof import("./../../src/components/aws/router").Router;

  beforeAll(async function () {
    Router = (await import("./../../src/components/aws/router")).Router;
  });

  beforeEach(function () {
    createdResources = [];
  });

  it("creates no invalidation when not set", async () => {
    new Router("NoInv");
    await settle();
    expect(invalidations()).toHaveLength(0);
  });

  it("creates no invalidation when set to false", async () => {
    new Router("FalseInv", { invalidation: false });
    await settle();
    expect(invalidations()).toHaveLength(0);
  });

  it("creates no invalidation when paths is empty", async () => {
    new Router("EmptyInv", { invalidation: { paths: [] } });
    await settle();
    expect(invalidations()).toHaveLength(0);
  });

  it("invalidates /* without waiting when set to true", async () => {
    new Router("TrueInv", { invalidation: true });
    await settle();
    const inv = invalidations();
    expect(inv).toHaveLength(1);
    expect(inv[0].name).toBe(
      "TrueInvInvalidation.sst.aws.DistributionInvalidation",
    );
    expect(inv[0].inputs.paths).toEqual(["/*"]);
    expect(inv[0].inputs.wait).toBe(false);
    expect(inv[0].inputs.version).toMatch(/^[0-9a-f-]{36}$/);
    expect(inv[0].inputs.distributionId).toBe(
      distributionName("TrueInv") + "_id",
    );
  });

  it("uses the given paths, wait and token", async () => {
    new Router("CustomInv", {
      invalidation: {
        paths: ["/index.html", "/products/*"],
        wait: true,
        token: "foo123",
      },
    });
    await settle();
    const inv = invalidations();
    expect(inv).toHaveLength(1);
    expect(inv[0].inputs.paths).toEqual(["/index.html", "/products/*"]);
    expect(inv[0].inputs.wait).toBe(true);
    expect(inv[0].inputs.version).toBe("foo123");
  });

  it("works with inline routes", async () => {
    new Router("InlineInv", {
      routes: { "/*": "https://example.com" },
      invalidation: { paths: ["/a"] },
    });
    await settle();
    const inv = invalidations();
    expect(inv).toHaveLength(1);
    expect(inv[0].inputs.paths).toEqual(["/a"]);
    expect(inv[0].inputs.distributionId).toBe(
      distributionName("InlineInv") + "_id",
    );
  });
});
