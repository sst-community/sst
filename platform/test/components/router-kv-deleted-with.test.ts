import { describe, beforeAll, beforeEach, it, expect, vi } from "vitest";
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

const writers = vi.hoisted(
  () => [] as { name: string; deletedWith?: pulumi.Resource }[],
);

// KvKeys / KvRoutesUpdate use rpc.Provider dynamic resources; stand in as
// ordinary CustomResources that record the options they were given.
vi.mock("../../src/components/aws/providers/kv-keys", async () => {
  const { CustomResource } = await import("@pulumi/pulumi");
  return {
    KvKeys: class extends CustomResource {
      constructor(name: string, args: object, opts?: any) {
        super("sst:aws:KvKeys", name, { ...args }, opts);
        writers.push({ name, deletedWith: opts?.deletedWith });
      }
    },
  };
});
vi.mock("../../src/components/aws/providers/kv-routes-update", async () => {
  const { CustomResource } = await import("@pulumi/pulumi");
  return {
    KvRoutesUpdate: class extends CustomResource {
      constructor(name: string, args: object, opts?: any) {
        super("sst:aws:KvRoutesUpdate", name, { ...args }, opts);
        writers.push({ name, deletedWith: opts?.deletedWith });
      }
    },
  };
});

pulumi.runtime.setMocks(
  {
    newResource: function (args: pulumi.runtime.MockResourceArgs) {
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

// Flush event loop to let Pulumi .apply() chains settle without wall-clock delays
async function settle() {
  for (let i = 0; i < 50; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("Router KV writers' deletedWith", function () {
  let routerModule: typeof import("./../../src/components/aws/router");

  beforeAll(async function () {
    routerModule = await import("./../../src/components/aws/router");
  });

  beforeEach(function () {
    writers.length = 0;
  });

  it("deletes a route's KV writers with a Router that created its store", async () => {
    const router = new routerModule.Router("Owned");
    router.route("/api", "https://api.example.com");
    await settle();

    expect(writers.map((w) => w.name).sort()).toEqual([
      "OwnedRoute/apiRouteKey",
      "OwnedRoute/apiRoutesUpdate",
    ]);
    for (const w of writers) expect(w.deletedWith).toBe(router);
  });

  it("keeps deleting a route's KV writers when the store is the user's", async () => {
    const router = new routerModule.Router("UserStore", {
      edge: {
        viewerRequest: {
          injection: "",
          kvStore: "arn:aws:cloudfront::123456789012:key-value-store/mine",
        },
      },
    });
    router.route("/api", "https://api.example.com");
    await settle();

    expect(writers).toHaveLength(2);
    for (const w of writers) expect(w.deletedWith).toBeUndefined();
  });

  it("keeps deleting when the store isn't known up front", async () => {
    const router = new routerModule.Router("UnknownStore", {
      edge: { viewerRequest: pulumi.output({ injection: "" }) },
    });
    router.route("/api", "https://api.example.com");
    await settle();

    expect(writers).toHaveLength(2);
    for (const w of writers) expect(w.deletedWith).toBeUndefined();
  });

  it("keeps deleting when the edge config isn't known up front", async () => {
    const router = new routerModule.Router("UnknownEdge", {
      // A JS caller can pass `edge` itself as an output.
      edge: pulumi.output({ viewerRequest: { injection: "" } }) as any,
    });
    router.route("/api", "https://api.example.com");
    await settle();

    expect(writers).toHaveLength(2);
    for (const w of writers) expect(w.deletedWith).toBeUndefined();
  });

  it("finds the Router of a site or function route", async () => {
    const { Router, routerKvDeletedWith } = routerModule;
    const owned = new Router("Owner");
    const user = new Router("NotOwner", {
      edge: {
        viewerRequest: {
          injection: "",
          kvStore: "arn:aws:cloudfront::123456789012:key-value-store/mine",
        },
      },
    });

    expect(routerKvDeletedWith({ instance: owned })).toBe(owned);
    expect(routerKvDeletedWith(undefined, { router: owned })).toBe(owned);
    expect(routerKvDeletedWith({ instance: user })).toBeUndefined();
    expect(
      routerKvDeletedWith(pulumi.output({ instance: owned })),
    ).toBeUndefined();
    expect(routerKvDeletedWith()).toBeUndefined();
  });

  it("finds the Router in route args resolved from an output", async () => {
    const { Router, routerKvDeletedWith } = routerModule;
    const owned = new Router("Resolved");

    // A Function's `url` arg is resolved like this before its route is written.
    const found = await new Promise((resolve) =>
      pulumi
        .output({ router: { instance: owned } })
        .apply((url) => resolve(routerKvDeletedWith(url.router))),
    );
    expect(found).toBe(owned);
  });
});
