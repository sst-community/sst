import { describe, beforeAll, beforeEach, it, expect, vi } from "vitest";
import * as pulumi from "@pulumi/pulumi";
import fs from "fs";
import os from "os";
import path from "path";

process.on("unhandledRejection", (err: any) => {
  if (err?.code === "ERR_TRACE_EVENTS_UNAVAILABLE") return;
  throw err;
});

const root = fs.mkdtempSync(path.join(os.tmpdir(), "function-preview-"));
const out = path.join(root, "out");
fs.mkdirSync(out);
fs.writeFileSync(
  path.join(out, "index.mjs"),
  "export const handler = async () => 1;\n",
);

vi.mock("../../src/components/aws/helpers/bootstrap", () => ({
  bootstrap: {
    forRegion: async () => ({ asset: "sst-asset-test" }),
  },
}));

vi.mock("../../src/components/rpc/rpc", () => ({
  rpc: {
    call: async (method: string) => {
      if (method === "Runtime.Build")
        return { handler: "index.handler", out, errors: [], sourcemaps: [] };
      return {};
    },
  },
}));

// @ts-ignore
global.$app = { name: "app", stage: "test" };
global.$util = pulumi;
// @ts-ignore
global.$dev = false;
// @ts-ignore
global.$cli = {
  paths: { root, work: path.join(root, ".sst"), platform: root },
  state: { version: {} },
};

interface Registered {
  type: string;
  name: string;
  inputs: any;
}

let registered: Registered[] = [];

// Preview mode: a value that's only known on deploy stays unknown, as it does
// in `sst diff`.
pulumi.runtime.setMocks(
  {
    newResource: function (args: pulumi.runtime.MockResourceArgs) {
      registered.push({
        type: args.type,
        name: args.name,
        inputs: args.inputs,
      });
      return {
        id: `${args.name}_id`,
        state: {
          ...args.inputs,
          arn: `arn:aws:test:::${args.name}`,
          ...(args.type === "random:index/randomBytes:RandomBytes"
            ? { base64: "a2V5", hex: "6b6579" }
            : {}),
        },
      };
    },
    call: function (args: pulumi.runtime.MockCallArgs) {
      if (args.token === "aws:index/getCallerIdentity:getCallerIdentity")
        return { accountId: "test-account" };
      if (args.token === "aws:index/getPartition:getPartition")
        return { partition: "aws" };
      if (args.token === "aws:index/getRegion:getRegion")
        return { name: "us-east-1", region: "us-east-1" };
      if (args.token === "aws:iam/getPolicyDocument:getPolicyDocument")
        return { ...args.inputs, json: "{}" };
      return args.inputs;
    },
  },
  "project",
  "stack",
  true,
);

// Waits until no resource has been registered for 250 ms.
async function settle() {
  let count = -1;
  let quiet = 0;
  for (let i = 0; i < 400 && quiet < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    quiet = registered.length === count ? quiet + 1 : 0;
    count = registered.length;
  }
}

function named(type: string, name: string) {
  return registered.filter((r) => r.type === type && r.name === name);
}

describe("functionBuilder in a preview", () => {
  let ApiGatewayV2: typeof import("../../src/components/aws/apigatewayv2").ApiGatewayV2;
  let Queue: typeof import("../../src/components/aws/queue").Queue;
  let component: typeof import("../../src/components/component");
  let Function: typeof import("../../src/components/aws/function").Function;

  beforeAll(async () => {
    ApiGatewayV2 = (await import("../../src/components/aws/apigatewayv2"))
      .ApiGatewayV2;
    Queue = (await import("../../src/components/aws/queue")).Queue;
    component = await import("../../src/components/component");
    Function = (await import("../../src/components/aws/function")).Function;
  });

  beforeEach(() => {
    registered = [];
  });

  // The ARN of a layer that's being replaced is only known on deploy. The
  // preview still has to register the route's function, or `sst diff` shows
  // it as deleted.
  it("registers a route's function whose layer ARN isn't known yet", async () => {
    const unknown = pulumi.output(pulumi.unknown as any) as pulumi.Output<string>;
    const api = new ApiGatewayV2("LayerApi");
    api.route("GET /", { handler: "src/api.handler", layers: [unknown] });
    await settle();

    expect(
      registered
        .filter((r) => r.type === "sst:aws:Function")
        .map((r) => r.name),
    ).toEqual(["LayerApiRouteDnvusbHandler"]);
    expect(
      named(
        "aws:lambda/function:Function",
        "LayerApiRouteDnvusbHandlerFunction",
      ),
    ).toHaveLength(1);
    expect(
      named(
        "aws:lambda/permission:Permission",
        "LayerApiRouteDnvusbPermissions",
      ),
    ).toHaveLength(1);
  });

  it("registers a queue subscriber whose layer ARN isn't known yet", async () => {
    const unknown = pulumi.output(pulumi.unknown as any) as pulumi.Output<string>;
    const q = new Queue("LayerQueue");
    q.subscribe({
      handler: "src/subscriber.handler",
      layers: [unknown],
    });
    await settle();

    expect(
      registered.filter((r) => r.type === "sst:aws:Function"),
    ).toHaveLength(1);
    expect(
      registered.filter((r) => r.type === "aws:lambda/function:Function"),
    ).toHaveLength(1);
    expect(
      registered.filter(
        (r) => r.type === "aws:lambda/eventSourceMapping:EventSourceMapping",
      ),
    ).toHaveLength(1);
  });

  // A definition that is itself an output still waits for it, as before.
  it("waits for a definition that is itself an output", async () => {
    const api = new ApiGatewayV2("OutputApi");
    api.route("GET /", pulumi.output("src/api.handler"));
    await settle();

    expect(
      registered.filter((r) => r.type === "sst:aws:Function"),
    ).toHaveLength(1);
  });

  // The function gets the same args as before: a handler with the component's
  // defaults, or the given args with link, environment and permissions merged.
  it("passes the same args to the function", async () => {
    const seen: Record<string, any> = {};
    component.$transform(
      Function,
      (args, _opts, name) => {
        if (name.startsWith("ArgsApi")) seen[name] = args;
      },
    );
    const api = new ApiGatewayV2("ArgsApi");
    api.route("GET /a", "src/a.handler");
    api.route("GET /b", {
      handler: "src/b.handler",
      memory: "256 MB",
      link: [],
      environment: { B: "b" },
      permissions: [{ actions: ["s3:GetObject"], resources: ["*"] }],
    });
    await settle();

    const resolve = (v: any) =>
      new Promise((r) => pulumi.output(v).apply(r));
    const names = Object.keys(seen).sort();
    expect(names).toHaveLength(2);
    const [a, b] = await Promise.all(names.map((n) => resolve(seen[n])));
    expect(a).toEqual({
      handler: "src/a.handler",
      description: "ArgsApi route GET /a",
      link: undefined,
    });
    expect(b).toEqual({
      handler: "src/b.handler",
      description: "ArgsApi route GET /b",
      memory: "256 MB",
      link: [],
      environment: { B: "b" },
      permissions: [{ actions: ["s3:GetObject"], resources: ["*"] }],
    });
  });

  // A global $transform that comes after the route still applies to the
  // route's function, as it did when the function was created later.
  it("applies a $transform that comes after the route", async () => {
    const api = new ApiGatewayV2("LateApi");
    api.route("GET /", "src/api.handler");
    let applied = 0;
    component.$transform(
      Function,
      (_args, _opts, name) => {
        if (name.startsWith("LateApi")) applied++;
      },
    );
    await settle();

    expect(applied).toBe(1);
  });
});
