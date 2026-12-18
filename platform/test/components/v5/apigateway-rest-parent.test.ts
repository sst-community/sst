import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { output } from "@pulumi/pulumi";
import type { apigateway } from "@pulumi/aws";
import { mockPulumi } from "../../helpers/graph";
import {
  hashStringToPrettyString,
  logicalName,
} from "../../../src/components/naming";
import type { ApiGatewayRestRouteArgs } from "../../../src/components/aws/apigateway-rest";

// A route's `parent`, as #442 added it to SST 4's ApiGatewayV1: an existing
// resource of the REST API that the route's path is relative to

const API = "aws:apigateway/restApi:RestApi";
const RESOURCE = "aws:apigateway/resource:Resource";
const FUNCTION_ARN =
  "arn:aws:lambda:us-east-1:123456789012:function:my-function";
const MOCK = {
  type: "mock" as const,
  requestTemplates: { "application/json": "{}" },
};

const pulumi = mockPulumi({
  state: (args) => {
    if (args.type === "aws:apigateway/account:Account")
      return { cloudwatchRoleArn: "arn:aws:iam::123456789012:role/apigw-logs" };
    if (args.type === API)
      return {
        rootResourceId: "root123",
        executionArn: "arn:aws:execute-api:us-east-1:123456789012:abc123",
      };
    return {};
  },
});

// The existing `/svc` resource, as `aws.apigateway.getResource` returns it
const svc = {
  id: "svc-id",
  path: "/svc",
  parentId: "root123",
  pathPart: "svc",
  restApiId: "abc123",
  region: "us-east-1",
};

describe("ApiGatewayRest route parent", () => {
  let ApiGatewayRest: typeof import("../../../src/components/aws/apigateway-rest").ApiGatewayRest;
  let VisibleError: typeof import("../../../src/components/error").VisibleError;

  beforeAll(async () => {
    ApiGatewayRest = (
      await import("../../../src/components/aws/apigateway-rest")
    ).ApiGatewayRest;
    VisibleError = (await import("../../../src/components/error")).VisibleError;
  });

  beforeEach(() => {
    pulumi.reset();
    // @ts-ignore
    global.$dev = false;
  });

  // An API's resources, not what a refused config left registering
  const resources = () =>
    pulumi.resources.filter(
      (r) => r.type === RESOURCE && r.name.startsWith("MyApi"),
    );
  const byPart = (part: string) =>
    resources().find((r) => r.inputs.pathPart === part)!;
  const idOf = (part: string) => `${byPart(part).name}_id`;

  it("creates the route's resources under the parent resource", async () => {
    const api = new ApiGatewayRest("MyApi");
    api.route("GET /a/b", FUNCTION_ARN, { parent: svc }).deploy();
    await pulumi.settle();
    expect(resources().map((r) => r.inputs.pathPart)).toEqual(["a", "b"]);
    expect(byPart("a").inputs.parentId).toBe("svc-id");
    expect(byPart("b").inputs.parentId).toBe(idOf("a"));
    // The route is known by its full path
    expect(Object.keys(api.nodes.method)).toEqual(["GET /svc/a/b"]);
    expect(api.nodes.method["GET /svc/a/b"]).toBeDefined();
    expect(
      await pulumi.resolve(api.nodes.method["GET /svc/a/b"].resourceId),
    ).toBe(idOf("b"));
  });

  it("puts `GET /` on the parent resource itself, with its CORS", async () => {
    const api = new ApiGatewayRest("MyApi");
    api.route("GET /", FUNCTION_ARN, { parent: svc }).deploy();
    await pulumi.settle();
    expect(resources()).toHaveLength(0);
    expect(Object.keys(api.nodes.method)).toEqual(["GET /svc"]);
    expect(await pulumi.resolve(api.nodes.method["GET /svc"].resourceId)).toBe(
      "svc-id",
    );
    expect(Object.keys(api.nodes.corsMethod)).toEqual(["/svc"]);
    expect(await pulumi.resolve(api.nodes.corsMethod["/svc"].resourceId)).toBe(
      "svc-id",
    );
  });

  it("names a route under a parent like the same route without one", async () => {
    const plain = new ApiGatewayRest("MyApi");
    plain.route("GET /svc/hello", "src/hello.handler");
    plain.route("POST /svc", "src/svc.handler").deploy();
    await pulumi.settle();
    const before = pulumi.resources
      .filter((r) => r.type !== RESOURCE || r.inputs.pathPart !== "svc")
      .map((r) => [r.type, r.name, r.inputs.description])
      .sort();

    pulumi.reset();
    const nested = new ApiGatewayRest("MyApi");
    nested.route("GET /hello", "src/hello.handler", { parent: svc });
    nested.route("POST /", "src/svc.handler", { parent: svc }).deploy();
    await pulumi.settle();
    const after = pulumi.resources
      .map((r) => [r.type, r.name, r.inputs.description])
      .sort();
    // The same resources, the routes' functions and their descriptions
    // included, but for `/svc`, which the parent has
    expect(after).toEqual(before);
    expect(Object.keys(nested.nodes.handler).sort()).toEqual([
      "GET /svc/hello",
      "POST /svc",
    ]);
    // and the path's resource has SST 4's hash of the full path
    const hash = (path: string) =>
      logicalName(hashStringToPrettyString([output("")].join("") + path, 6));
    expect(Object.keys(nested.nodes.resource)).toEqual([hash("/svc/hello")]);
  });

  it("treats the root resource `/` as no prefix", async () => {
    const api = new ApiGatewayRest("MyApi");
    api
      .route("GET /x", FUNCTION_ARN, {
        parent: { ...svc, id: "root123", path: "/" },
      })
      .route("GET /y", FUNCTION_ARN)
      .deploy();
    await pulumi.settle();
    expect(
      resources().map((r) => [r.inputs.pathPart, r.inputs.parentId]),
    ).toEqual([
      ["x", "root123"],
      ["y", "root123"],
    ]);
    // the route is `GET /x`, not `GET //x`
    expect(Object.keys(api.nodes.method).sort()).toEqual(["GET /x", "GET /y"]);
  });

  it("strips a trailing slash from the parent's path", async () => {
    const api = new ApiGatewayRest("MyApi");
    api
      .route("GET /x", FUNCTION_ARN, {
        parent: { id: "svc-id", path: "/svc/" },
      })
      .route("GET /", FUNCTION_ARN, { parent: svc })
      .deploy();
    await pulumi.settle();
    expect(Object.keys(api.nodes.method).sort()).toEqual([
      "GET /svc",
      "GET /svc/x",
    ]);
    expect(byPart("x").inputs.parentId).toBe("svc-id");
  });

  it("shares resources between routes under the same parent", async () => {
    const api = new ApiGatewayRest("MyApi");
    api
      .route("GET /a", FUNCTION_ARN, { parent: svc })
      .route("POST /a", FUNCTION_ARN, { parent: svc })
      .route("GET /a/{id}", FUNCTION_ARN, { parent: svc })
      .deploy();
    await pulumi.settle();
    expect(resources().map((r) => r.inputs.pathPart)).toEqual(["a", "{id}"]);
  });

  it("adds an integration route under the parent", async () => {
    const api = new ApiGatewayRest("MyApi");
    api.routeIntegration("POST /run", MOCK, { parent: svc }).deploy();
    await pulumi.settle();
    expect(byPart("run").inputs.parentId).toBe("svc-id");
    expect(
      await pulumi.resolve(api.nodes.integration["POST /svc/run"].resourceId),
    ).toBe(idOf("run"));
  });

  it("adds routes to an existing API under its resource, as the docs show", async () => {
    const api = new ApiGatewayRest("MyApi", { existing: { api: "abc123" } });
    api.route("GET /items", FUNCTION_ARN, { parent: svc }).deploy();
    await pulumi.settle();
    // The API is looked up, not created
    expect(
      pulumi.resources.filter((r) => r.type === API).map((r) => r.kind),
    ).toEqual(["read"]);
    expect(byPart("items").inputs).toMatchObject({
      parentId: "svc-id",
      pathPart: "items",
    });
    expect(Object.keys(api.nodes.method)).toEqual(["GET /svc/items"]);
    // and deployed to a stage of its own on it
    expect(await pulumi.resolve(api.nodes.stage!.restApi)).toBe("abc123");
  });

  it("keeps routes without a parent under the API's root", async () => {
    const api = new ApiGatewayRest("MyApi");
    api
      .route("GET /", FUNCTION_ARN)
      .route("GET /svc/hello", FUNCTION_ARN)
      .route("GET /items/{id}", FUNCTION_ARN)
      .deploy();
    await pulumi.settle();
    expect(
      resources()
        .map((r) => [r.inputs.pathPart, r.inputs.parentId])
        .sort(),
    ).toEqual(
      [
        ["svc", "root123"],
        ["hello", idOf("svc")],
        ["items", "root123"],
        ["{id}", idOf("items")],
      ].sort(),
    );
    expect(await pulumi.resolve(api.nodes.method["GET /"].resourceId)).toBe(
      "root123",
    );
  });

  it("takes a plain `{ id, path }` and a `getResource` result, and refuses an output path", async () => {
    // Type checks: tsc compiles this file
    const result: apigateway.GetResourceResult = svc;
    const fromLookup: ApiGatewayRestRouteArgs["parent"] = result;
    const byHand: ApiGatewayRestRouteArgs["parent"] = {
      id: output("svc-id"),
      path: "/svc",
    };
    const outputPath: ApiGatewayRestRouteArgs["parent"] = {
      id: "svc-id",
      // @ts-expect-error The path decides what's created, so it can't be an output
      path: output("/svc"),
    };

    const api = new ApiGatewayRest("MyApi");
    api
      .route("GET /a", FUNCTION_ARN, { parent: fromLookup })
      .route("GET /b", FUNCTION_ARN, { parent: byHand })
      .deploy();
    await pulumi.settle();
    expect(byPart("a").inputs.parentId).toBe("svc-id");
    expect(byPart("b").inputs.parentId).toBe("svc-id");

    pulumi.reset();
    const other = new ApiGatewayRest("Other");
    expect(() =>
      other.route("GET /c", FUNCTION_ARN, { parent: outputPath }),
    ).toThrow(
      /The "parent.path" of the "GET \/c" route of the "Other" API has to be a plain value, not an output/,
    );
    expect(() =>
      other.route("GET /c", FUNCTION_ARN, { parent: output(svc) as any }),
    ).toThrow(
      /The "parent" of the "GET \/c" route of the "Other" API has to be a plain value/,
    );
  });

  it("refuses a parent path that doesn't start with a slash", () => {
    const api = new ApiGatewayRest("MyApi");
    expect(() =>
      api.route("GET /a", FUNCTION_ARN, {
        parent: { id: "svc-id", path: "svc" },
      }),
    ).toThrow(
      `The "parent.path" of the "GET /a" route of the "MyApi" API is "svc". Give the resource's full path in the REST API, which starts with "/", like "/svc".`,
    );
  });

  it("refuses two parents at one path with different ids, unless one is an output", async () => {
    const api = new ApiGatewayRest("MyApi");
    api.route("GET /a", FUNCTION_ARN, { parent: svc });
    expect(() =>
      api.route("GET /b", FUNCTION_ARN, {
        parent: { id: "other-id", path: "/svc/" },
      }),
    ).toThrow(
      `Routes "GET /a" and "GET /b" of the "MyApi" API both have a \`parent\` at "/svc", with different ids: "svc-id" and "other-id". A path in a REST API is one resource, so give both routes the same \`parent\`.`,
    );
    // The same id is fine, and an output can't be compared: the first is used
    api.route("GET /c", FUNCTION_ARN, {
      parent: { id: "svc-id", path: "/svc" },
    });
    api.route("GET /d", FUNCTION_ARN, {
      parent: { id: output("other-id"), path: "/svc" },
    });
    api.deploy();
    await pulumi.settle();
    expect(byPart("d").inputs.parentId).toBe("svc-id");
  });

  it("refuses a route twice, by its full path", async () => {
    const api = new ApiGatewayRest("MyApi");
    api.route("GET /x", FUNCTION_ARN, { parent: svc });
    expect(() =>
      api.route("GET /x", FUNCTION_ARN, {
        parent: { id: "svc-id", path: "/svc/" },
      }),
    ).toThrow(`"MyApi" already has a route named "GET /svc/x"`);
    // and the same full path through the root is the mix, refused as such
    expect(() =>
      api.route("GET /svc/x", FUNCTION_ARN, {
        parent: { id: "root123", path: "/" },
      }),
    ).toThrow(/both use the path "\/svc"/);
    await pulumi.settle();
  });

  describe("mixed with the API's own paths", () => {
    // The error that declaring the routes in this order gives, or undefined
    function declare(
      name: string,
      routes: [string, ApiGatewayRestRouteArgs?, boolean?][],
    ) {
      pulumi.reset();
      const api = new ApiGatewayRest(name);
      try {
        for (const [route, args, integration] of routes)
          if (integration) api.routeIntegration(route, MOCK, args);
          else api.route(route, FUNCTION_ARN, args);
      } catch (e: any) {
        return e;
      }
    }
    // Both orders give the same error
    const both = (routes: [string, ApiGatewayRestRouteArgs?, boolean?][]) => {
      const first = declare("MixA", routes);
      const second = declare("MixB", [...routes].reverse());
      expect(first).toBeInstanceOf(VisibleError);
      expect(second).toBeInstanceOf(VisibleError);
      expect(first.message.replace("MixA", "")).toBe(
        second.message.replace("MixB", ""),
      );
      return first.message.replace("MixA", "Api") as string;
    };

    it("refuses a route on the parent's path without `parent`, in either order", () => {
      expect(both([["GET /hello", { parent: svc }], ["GET /svc"]])).toBe(
        [
          `Routes "GET /svc" and "GET /hello" with \`parent\` "/svc" of the "Api" API both use the path "/svc".`,
          `"GET /svc" makes the API create a resource at "/svc", and "GET /hello" with \`parent\` "/svc" takes an existing resource there as its \`parent\`. A path can be one or the other, not both.`,
          `- If the API creates "/svc", declare "GET /hello" as "GET /svc/hello", without \`parent\`.`,
          `- If "/svc" is an existing resource, for example from another app, declare "GET /svc" as "GET /", with \`parent\` "/svc".`,
        ].join("\n"),
      );
    });

    it("refuses a route without `parent` whose path goes through the parent", () => {
      const message = both([["GET /svc/x/y"], ["GET /", { parent: svc }]]);
      expect(message).toContain(
        `Routes "GET /svc/x/y" and "GET /" with \`parent\` "/svc" of the "Api" API both use the path "/svc".`,
      );
      expect(message).toContain(`declare "GET /svc/x/y" as "GET /x/y", with`);
    });

    it("refuses a parent at a path the API creates, deeper or under another parent", () => {
      const inner = { id: "inner-id", path: "/svc/inner" };
      expect(
        both([["GET /svc/inner/x"], ["POST /", { parent: inner }]]),
      ).toContain(`both use the path "/svc/inner"`);
      expect(
        both([
          ["GET /svc/a/b"],
          ["GET /x", { parent: { id: "a", path: "/svc/a" } }],
        ]),
      ).toContain(`both use the path "/svc/a"`);
      expect(
        both([
          ["GET /inner/x", { parent: svc }],
          ["POST /", { parent: inner }],
        ]),
      ).toContain(
        `"GET /inner/x" with \`parent\` "/svc" makes the API create a resource at "/svc/inner"`,
      );
    });

    it("refuses the mix for a parent with a path parameter", () => {
      const item = { id: "item-id", path: "/items/{id}" };
      expect(
        both([["GET /items/{id}/y"], ["GET /x", { parent: item }]]),
      ).toContain(`both use the path "/items/{id}"`);
    });

    it("refuses the mix for `routeIntegration` too", () => {
      expect(
        both([
          ["POST /svc", undefined, true],
          ["POST /run", { parent: svc }, true],
        ]),
      ).toContain(`both use the path "/svc"`);
    });

    it("allows parents and the API's own paths that don't overlap", async () => {
      const api = new ApiGatewayRest("MyApi");
      api
        .route("GET /hello", FUNCTION_ARN, { parent: svc })
        .route("GET /", FUNCTION_ARN, { parent: svc })
        .route("GET /svcx", FUNCTION_ARN)
        .route("GET /items/{id}", FUNCTION_ARN)
        .route("GET /", FUNCTION_ARN)
        .route("GET /root-child", FUNCTION_ARN, {
          parent: { id: "root123", path: "/" },
        })
        // A parent below a path the API creates: another app's resource
        // under this one's
        .route("GET /own", FUNCTION_ARN)
        .route("GET /x", FUNCTION_ARN, {
          parent: { id: "inner-id", path: "/own/inner" },
        })
        .deploy();
      await pulumi.settle();
      expect(
        resources()
          .map((r) => r.inputs.pathPart)
          .sort(),
      ).toEqual(["hello", "items", "own", "root-child", "svcx", "x", "{id}"]);
      expect(byPart("hello").inputs.parentId).toBe("svc-id");
      expect(byPart("x").inputs.parentId).toBe("inner-id");
    });
  });
});
