import { beforeAll, describe, expect, it } from "vitest";
import * as pulumi from "@pulumi/pulumi";

// Suppress Pulumi "Trace events are unavailable" errors in test environment
process.on("unhandledRejection", (err: any) => {
  if (err?.code === "ERR_TRACE_EVENTS_UNAVAILABLE") return;
  throw err;
});

// @ts-ignore
global.$app = { name: "app", stage: "test" };
global.$util = pulumi;

// The tags of the distributions that `Router.get` reads.
const kv = "arn:aws:cloudfront::ACCOUNT:key-value-store/kv";
const distributions: Record<string, Record<string, string>> = {
  // what the Router writes today
  Current: {
    "sst:ref:kv": kv,
    "sst:ref:kv-namespace": "ns",
    "sst:ref:version": "2",
    "sst:ref:protection": "oac",
    "sst:ref:forwards-authorization": "true",
  },
  // a Router deployed before the tag existed
  Older: {
    "sst:ref:kv": kv,
    "sst:ref:kv-namespace": "ns",
    "sst:ref:version": "2",
    "sst:ref:protection": "oac",
  },
  // a Router with inline routes
  Inline: { "sst:ref:version": "2" },
};

pulumi.runtime.setMocks(
  {
    newResource(args: pulumi.runtime.MockResourceArgs) {
      return {
        id: args.id ?? `${args.name}_id`,
        state: {
          ...args.inputs,
          arn: `arn:mock:${args.name}`,
          ...(args.id ? { tagsAll: distributions[args.id] } : {}),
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

function resolved<T>(input: pulumi.Input<T>): Promise<T> {
  return (
    pulumi.output(input) as unknown as { promise(): Promise<T> }
  ).promise();
}

describe("Router.get", () => {
  let Router: typeof import("../../src/components/aws/router").Router;

  beforeAll(async () => {
    Router = (await import("../../src/components/aws/router")).Router;
  });

  it("reads that the cache policy forwards authorization", async () => {
    const router = Router.get("Current", "Current");
    expect(await resolved(router._forwardsAuthorization)).toBe(true);
    expect(await resolved(router._protection)).toEqual({ mode: "oac" });
    expect(await resolved(router._kvNamespace!)).toBe("ns");
  });

  it("reads a Router without the tag, and does not fail", async () => {
    const router = Router.get("Older", "Older");
    expect(await resolved(router._forwardsAuthorization)).toBe(false);
    // everything else about it still works
    expect(await resolved(router._protection)).toEqual({ mode: "oac" });
    expect(await resolved(router._kvStoreArn!)).toBe(kv);
    expect(await resolved(router._hasInlineRoutes)).toBe(false);
  });

  it("reads a Router with inline routes as not forwarding it", async () => {
    const router = Router.get("Inline", "Inline");
    expect(await resolved(router._hasInlineRoutes)).toBe(true);
    expect(await resolved(router._forwardsAuthorization)).toBe(false);
  });

  it("says a Router it creates forwards authorization", async () => {
    const router = new Router("Created");
    expect(await resolved(router._forwardsAuthorization)).toBe(true);
  });
});
