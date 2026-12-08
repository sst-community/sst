import { beforeAll, beforeEach, describe, expect, it } from "vitest";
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
// @ts-ignore Cluster reads $cli.state.version
global.$cli = { state: { version: {} } };

let createdResources: pulumi.runtime.MockResourceArgs[] = [];

pulumi.runtime.setMocks(
  {
    newResource(args: pulumi.runtime.MockResourceArgs) {
      createdResources.push(args);
      return {
        id: `${args.name}_id`,
        state: {
          ...args.inputs,
          arn: `arn:mock:${args.name}`,
        },
      };
    },
    call(args: pulumi.runtime.MockCallArgs) {
      return args.inputs;
    },
  },
  "project",
  "stack",
  false,
);

async function settle() {
  for (let i = 0; i < 50; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function tagsOf(type: string, name: string) {
  const resource = createdResources.find(
    (r) => r.type === type && r.name === name,
  );
  expect(resource, `${type} ${name}`).toBeDefined();
  return resource!.inputs.tags as Record<string, string>;
}

const DISTRIBUTION = "aws:cloudfront/distribution:Distribution";
const ECS_CLUSTER = "aws:ecs/cluster:Cluster";

describe("tags that .get() reads survive user tags", () => {
  let Router: typeof import("../../src/components/aws/router").Router;
  let Cluster: typeof import("../../src/components/aws/cluster").Cluster;

  beforeAll(async () => {
    Router = (await import("../../src/components/aws/router")).Router;
    Cluster = (await import("../../src/components/aws/cluster")).Cluster;
  });

  beforeEach(() => {
    createdResources = [];
  });

  it("Router without a cdn transform keeps its own tags", async () => {
    new Router("Plain");
    await settle();
    expect(tagsOf(DISTRIBUTION, "PlainCdnDistribution")).toEqual({
      "sst:ref:kv": "arn:mock:PlainKvStore",
      "sst:ref:kv-namespace": expect.any(String),
      "sst:ref:version": "2",
      "sst:ref:protection": "none",
      "sst:ref:forwards-authorization": "true",
    });
  });

  it("Router's server cache policy has authorization in the cache key", async () => {
    new Router("Keyed");
    await settle();
    const policy = createdResources.find(
      (r) =>
        r.type === "aws:cloudfront/cachePolicy:CachePolicy" &&
        r.name === "KeyedServerCachePolicy",
    );
    expect(policy).toBeDefined();
    expect(
      policy!.inputs.parametersInCacheKeyAndForwardedToOrigin.headersConfig
        .headers.items,
    ).toEqual(["authorization", "x-open-next-cache-key", "x-forwarded-host"]);
  });

  it("Router with transform.cdn tags as an object keeps sst:ref tags", async () => {
    new Router("Tagged", {
      transform: { cdn: { tags: { team: "x" } } },
    });
    await settle();
    const tags = tagsOf(DISTRIBUTION, "TaggedCdnDistribution");
    expect(tags.team).toBe("x");
    expect(tags["sst:ref:version"]).toBe("2");
    expect(tags["sst:ref:kv"]).toBe("arn:mock:TaggedKvStore");
    expect(tags["sst:ref:protection"]).toBe("none");
    expect(tags["sst:ref:forwards-authorization"]).toBe("true");
  });

  it("Router with a transform.cdn function that replaces tags keeps sst:ref tags", async () => {
    new Router("TaggedFn", {
      transform: {
        cdn: (args) => {
          args.tags = { team: "y" };
        },
      },
    });
    await settle();
    const tags = tagsOf(DISTRIBUTION, "TaggedFnCdnDistribution");
    expect(tags.team).toBe("y");
    expect(tags["sst:ref:version"]).toBe("2");
  });

  it("Cluster with transform.cluster tags keeps sst:ref:version", async () => {
    new Cluster("TaggedCluster", {
      vpc: {
        id: "vpc-123",
        securityGroups: ["sg-123"],
        containerSubnets: ["subnet-a"],
        loadBalancerSubnets: ["subnet-a"],
      },
      transform: { cluster: { tags: { team: "x" } } },
    });
    await settle();
    const tags = tagsOf(ECS_CLUSTER, "TaggedClusterCluster");
    expect(tags.team).toBe("x");
    expect(tags["sst:ref:version"]).toMatch(/^\d+\.\d+$/);
  });

  it("Cluster without a transform keeps only its own tag", async () => {
    new Cluster("PlainCluster", {
      vpc: {
        id: "vpc-123",
        securityGroups: ["sg-123"],
        containerSubnets: ["subnet-a"],
        loadBalancerSubnets: ["subnet-a"],
      },
    });
    await settle();
    expect(Object.keys(tagsOf(ECS_CLUSTER, "PlainClusterCluster"))).toEqual([
      "sst:ref:version",
    ]);
  });
});
