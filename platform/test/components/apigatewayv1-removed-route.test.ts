import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as pulumi from "@pulumi/pulumi";
import crypto from "crypto";

// Suppress Pulumi "Trace events are unavailable" errors in test environment
process.on("unhandledRejection", (err: any) => {
  if (err?.code === "ERR_TRACE_EVENTS_UNAVAILABLE") return;
  throw err;
});

type LiveMethod = { resourceId: string; path: string; httpMethod: string };

// What the component asks the CLI for, and what it answers: by default the
// methods the program made, as the REST API has them after a deploy, plus
// `extra`
const calls: { method: string; args: any }[] = [];
let extra: LiveMethod[] = [];
let answer: ((made: LiveMethod[]) => any) | undefined;
vi.mock("../../src/components/rpc/rpc", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    rpc: {
      ...actual.rpc,
      call: async (method: string, args: any) => {
        calls.push({ method, args });
        const made = madeMethods(args.restApiId);
        if (answer) return answer(made);
        return { methods: [...made, ...extra] };
      },
    },
  };
});

// The call is made only under SST's CLI, which serves it
process.env.SST_SERVER = "http://localhost:13557";

// @ts-ignore
global.$app = { name: "app", stage: "test" };
global.$util = pulumi;

const resources = new Map<string, pulumi.runtime.MockResourceArgs>();
const ARN = "arn:aws:lambda:us-east-1:123456789012:function:handler";

// The methods registered on a REST API, routes and CORS
function madeMethods(restApiId: string): LiveMethod[] {
  return [...resources.values()]
    .filter(
      (r) =>
        r.type === "aws:apigateway/method:Method" &&
        r.inputs.restApi === restApiId,
    )
    .map((r) => ({
      resourceId: r.inputs.resourceId,
      path: `/${r.inputs.resourceId}`,
      httpMethod: r.inputs.httpMethod,
    }));
}

async function triggers(prefix: string) {
  const name = `${prefix}Deployment`;
  await vi.waitFor(() => expect(resources.has(name)).toBe(true));
  return resources.get(name)!.inputs.triggers as Record<string, string>;
}

function hashOf(methods: string[]) {
  return crypto.createHash("sha256").update(methods.join("\n")).digest("hex");
}

describe("ApiGatewayV1 methods the program doesn't make", () => {
  let ApiGatewayV1: typeof import("../../src/components/aws/apigatewayv1").ApiGatewayV1;

  beforeAll(async () => {
    await pulumi.runtime.setMocks(
      {
        newResource(args) {
          resources.set(args.name, args);
          return {
            id: `${args.name}_id`,
            state: {
              ...args.inputs,
              executionArn: `arn:aws:execute-api:us-east-1:123456789012:${args.name}`,
              rootResourceId: `${args.name}_root`,
            },
          };
        },
        call(args) {
          if (args.token === "aws:index/getRegion:getRegion")
            return { region: "us-east-2", name: "us-east-2" };
          return args.inputs;
        },
      },
      "project",
      "stack",
      false,
    );
    ApiGatewayV1 = (await import("../../src/components/aws/apigatewayv1"))
      .ApiGatewayV1;
  });

  beforeEach(() => {
    calls.length = 0;
    extra = [];
    answer = undefined;
  });

  function deploy(prefix: string) {
    const api = new ApiGatewayV1(prefix);
    api.route("GET /a", ARN);
    api.route("POST /items/{id}", ARN);
    api.deploy();
    return api;
  }

  // A stage whose API matches the program gets the triggers it had before
  it("adds nothing to the triggers when the API has only the program's methods", async () => {
    deploy("Same");
    const t = await triggers("Same");
    expect(Object.keys(t)).not.toContain("sst:extraMethods");
    expect(Object.keys(t).every((key) => key.startsWith("urn:"))).toBe(true);
    expect(calls).toEqual([
      {
        method: "Aws.ApiGatewayMethods.List",
        args: { restApiId: "SameApi_id", region: "us-east-2" },
      },
    ]);
    // the routes and their CORS methods were the ones compared
    expect(madeMethods("SameApi_id").map((m) => m.httpMethod).sort()).toEqual([
      "GET",
      "OPTIONS",
      "OPTIONS",
      "POST",
    ]);
  });

  // The deploy that removes a route still sees its methods: the hash is
  // added, and the next deploy, without them, takes it off
  it("adds the hash of the methods a removed route left on the API", async () => {
    extra = [
      { resourceId: "rb", path: "/b", httpMethod: "OPTIONS" },
      { resourceId: "rb", path: "/b", httpMethod: "GET" },
    ];
    deploy("Removed");
    const t = await triggers("Removed");
    expect(t["sst:extraMethods"]).toBe(
      hashOf(["GET /b rb", "OPTIONS /b rb"]),
    );
  });

  // Methods made elsewhere keep the same hash from deploy to deploy, and a
  // change in them changes it
  it("keeps the hash while the extra methods stay the same", async () => {
    extra = [
      { resourceId: "rm", path: "/manual", httpMethod: "GET" },
      { resourceId: "ro", path: "/other", httpMethod: "PUT" },
    ];
    deploy("Kept1");
    const first = (await triggers("Kept1"))["sst:extraMethods"];

    extra = [...extra].reverse();
    deploy("Kept2");
    expect((await triggers("Kept2"))["sst:extraMethods"]).toBe(first);

    extra = [{ resourceId: "rm", path: "/manual", httpMethod: "GET" }];
    deploy("Kept3");
    const third = (await triggers("Kept3"))["sst:extraMethods"];
    expect(third).toBeDefined();
    expect(third).not.toBe(first);
  });

  // The routes' triggers are the same with or without the extra entry
  it("leaves the routes' triggers as they are", async () => {
    deploy("Plain");
    const plain = await triggers("Plain");
    expect(Object.keys(plain)).not.toContain("sst:extraMethods");
    extra = [{ resourceId: "rb", path: "/b", httpMethod: "GET" }];
    deploy("Extra");
    const { ["sst:extraMethods"]: added, ...rest } = await triggers("Extra");
    expect(added).toBeDefined();
    expect(Object.keys(rest).length).toBe(Object.keys(plain).length);
  });

  it("adds nothing and warns when the methods can't be listed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    answer = () => ({
      methods: [],
      warning:
        "Couldn't list the methods of REST API DeniedApi_id with the stage's AWS credentials in us-east-2: AccessDenied",
    });
    deploy("Denied");
    const t = await triggers("Denied");
    expect(Object.keys(t)).not.toContain("sst:extraMethods");
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "Denied: Couldn't list the methods of REST API DeniedApi_id",
      ),
    );
    warn.mockRestore();
  });

  it("doesn't call or warn without SST's CLI", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    delete process.env.SST_SERVER;
    try {
      deploy("Outside");
      const t = await triggers("Outside");
      expect(Object.keys(t)).not.toContain("sst:extraMethods");
      expect(calls).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      process.env.SST_SERVER = "http://localhost:13557";
      warn.mockRestore();
    }
  });

  it("adds nothing and warns when the CLI can't be called", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    answer = () => {
      throw new Error("connect ECONNREFUSED");
    };
    deploy("NoCli");
    const t = await triggers("NoCli");
    expect(Object.keys(t)).not.toContain("sst:extraMethods");
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "NoCli: Couldn't list the methods of REST API NoCliApi_id: connect ECONNREFUSED",
      ),
    );
    warn.mockRestore();
  });
});
