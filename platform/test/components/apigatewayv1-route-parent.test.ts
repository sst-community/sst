import { beforeAll, describe, expect, it } from "vitest";
import * as pulumi from "@pulumi/pulumi";
import type { apigateway } from "@pulumi/aws";
import type { ApiGatewayV1RouteArgs } from "../../src/components/aws/apigatewayv1";

// @ts-ignore
global.$app = { name: "app", stage: "test" };
global.$util = pulumi;
const resources: pulumi.runtime.MockResourceArgs[] = [];
pulumi.runtime.setMocks(
  {
    newResource(args) {
      resources.push(args);
      return {
        id: `${args.name}_id`,
        state: {
          ...args.inputs,
          executionArn: `arn:aws:execute-api:us-east-1:123456789012:${args.name}`,
          rootResourceId: "root",
        },
      };
    },
    call: (args) => args.inputs,
  },
  "project",
  "stack",
  true,
);
const arn = "arn:aws:lambda:us-east-1:123456789012:function:handler";
const value = <T>(out: pulumi.Output<T>) =>
  new Promise<T>((resolve) => out.apply(resolve));
const of = (prefix: string, type: string) =>
  resources.filter((r) => r.name.startsWith(prefix) && r.type === type);
const apiResources = (prefix: string) =>
  of(prefix, "aws:apigateway/resource:Resource");
const byPart = (prefix: string, part: string) =>
  apiResources(prefix).find((r) => r.inputs.pathPart === part)!;
// The existing `/svc` resource, as `aws.apigateway.getResource` returns it.
const svc = {
  id: "svc-id",
  path: "/svc",
  parentId: "root",
  pathPart: "svc",
  restApiId: "api",
  region: "us-east-1",
};

let ApiGatewayV1: any;
let VisibleError: any;
beforeAll(async () => {
  VisibleError = (await import("../../src/components/error")).VisibleError;
  ApiGatewayV1 = (await import("../../src/components/aws/apigatewayv1"))
    .ApiGatewayV1;
});

async function settle(routes: any[]) {
  await Promise.all(routes.map((r) => value(r.nodes.method.resourceId)));
}

describe("ApiGatewayV1 route parent", () => {
  it("creates the route's resources under the parent resource", async () => {
    const api = new ApiGatewayV1("ParentNested");
    const route = api.route("GET /a/b", arn, { parent: svc });
    await settle([route]);
    expect(apiResources("ParentNested")).toHaveLength(2);
    expect(byPart("ParentNested", "svc")).toBeUndefined();
    expect(byPart("ParentNested", "a").inputs.parentId).toBe("svc-id");
    expect(byPart("ParentNested", "b").inputs.parentId).toBe(
      `${byPart("ParentNested", "a").name}_id`,
    );
    expect(await value(route.nodes.method.resourceId)).toBe(
      `${byPart("ParentNested", "b").name}_id`,
    );
  });

  it("puts `GET /` on the parent resource itself", async () => {
    const api = new ApiGatewayV1("ParentRoot");
    const route = api.route("GET /", arn, { parent: svc });
    await settle([route]);
    expect(apiResources("ParentRoot")).toHaveLength(0);
    expect(await value(route.nodes.method.resourceId)).toBe("svc-id");
  });

  it("names a route under a parent like the same route without one", async () => {
    // The route's name comes from its full path, so declaring an existing route
    // under a parent with the same full path keeps its name and its URN.
    const name = async (route: any, prefix: string) =>
      (await value<string>(route.urn)).split("::").pop()!.replace(prefix, "");
    const a = new ApiGatewayV1("SameA");
    const b = new ApiGatewayV1("SameB");
    const plain = a.route("GET /svc/hello", arn);
    const nested = b.route("GET /hello", arn, { parent: svc });
    const plainRoot = a.route("POST /svc", arn);
    const nestedRoot = b.route("POST /", arn, { parent: svc });
    await settle([plain, nested, plainRoot, nestedRoot]);
    expect(await name(nested, "SameB")).toBe(await name(plain, "SameA"));
    expect(await name(nestedRoot, "SameB")).toBe(
      await name(plainRoot, "SameA"),
    );
    // and the resource it creates has the same name too
    expect(byPart("SameB", "hello").name.replace("SameB", "")).toBe(
      byPart("SameA", "hello").name.replace("SameA", ""),
    );
  });

  it("treats the root resource `/` as no prefix", async () => {
    const api = new ApiGatewayV1("ParentSlash");
    const route = api.route("GET /x", arn, {
      parent: { ...svc, id: "root", path: "/", pathPart: "" },
    });
    await settle([route]);
    expect(apiResources("ParentSlash")).toHaveLength(1);
    expect(byPart("ParentSlash", "x").inputs.parentId).toBe("root");
    expect(route.nodes.method).toBeDefined();
    // the route is `GET /x`, not `GET //x`
    const plain = new ApiGatewayV1("PlainSlash").route("GET /x", arn);
    await settle([plain]);
    expect((await value<string>(route.urn)).split("ParentSlash").pop()).toBe(
      (await value<string>(plain.urn)).split("PlainSlash").pop(),
    );
    expect(await value(route.nodes.method.resourceId)).toBe(
      `${byPart("ParentSlash", "x").name}_id`,
    );
  });

  it("shares resources between routes under the same parent", async () => {
    const api = new ApiGatewayV1("ParentShare");
    const routes = [
      api.route("GET /a", arn, { parent: svc }),
      api.route("POST /a", arn, { parent: svc }),
      api.route("GET /a/{id}", arn, { parent: svc }),
    ];
    await settle(routes);
    expect(
      apiResources("ParentShare")
        .map((r) => r.inputs.pathPart)
        .sort(),
    ).toEqual(["a", "{id}"]);
  });

  it("adds an integration route under the parent", async () => {
    const api = new ApiGatewayV1("ParentIntegration");
    const route = api.routeIntegration(
      "POST /run",
      { type: "mock", requestTemplates: { "application/json": "{}" } },
      { parent: svc },
    );
    await value(route.nodes.integration.resourceId);
    expect(byPart("ParentIntegration", "run").inputs.parentId).toBe("svc-id");
    expect(await value(route.nodes.integration.resourceId)).toBe(
      `${byPart("ParentIntegration", "run").name}_id`,
    );
  });

  it("keeps routes without a parent under the API's root", async () => {
    const api = new ApiGatewayV1("NoParent");
    const routes = [
      api.route("GET /", arn),
      api.route("GET /svc/hello", arn),
      api.route("GET /items/{id}", arn),
    ];
    await settle(routes);
    expect(
      apiResources("NoParent")
        .map((r) => [r.inputs.pathPart, r.inputs.parentId])
        .sort(),
    ).toEqual(
      [
        ["svc", "root"],
        ["hello", `${byPart("NoParent", "svc").name}_id`],
        ["items", "root"],
        ["{id}", `${byPart("NoParent", "items").name}_id`],
      ].sort(),
    );
    expect(await value(routes[0].nodes.method.resourceId)).toBe("root");
  });

  it("accepts a plain `{ id, path }` and a `getResource` result", async () => {
    // Type checks: `bun run typecheck` compiles this file.
    const result: apigateway.GetResourceResult = svc;
    const fromLookup: ApiGatewayV1RouteArgs["parent"] = result;
    const byHand: ApiGatewayV1RouteArgs["parent"] = {
      id: pulumi.output("svc-id"),
      path: "/svc",
    };
    const outputPath: ApiGatewayV1RouteArgs["parent"] = {
      id: "svc-id",
      // @ts-expect-error The path names the resources, so it can't be an output.
      path: pulumi.output("/svc"),
    };
    void outputPath;

    const api = new ApiGatewayV1("ParentPlain");
    const routes = [
      api.route("GET /a", arn, { parent: fromLookup }),
      api.route("GET /b", arn, { parent: byHand }),
    ];
    await settle(routes);
    expect(byPart("ParentPlain", "a").inputs.parentId).toBe("svc-id");
    expect(byPart("ParentPlain", "b").inputs.parentId).toBe("svc-id");
  });
});

describe("ApiGatewayV1 route parent mixed with the component's own paths", () => {
  // Returns the error that declaring the routes in this order gives, or undefined.
  function declare(prefix: string, routes: [string, any?][]) {
    const api = new ApiGatewayV1(prefix);
    try {
      for (const [route, args] of routes) api.route(route, arn, args);
    } catch (e: any) {
      return e;
    }
  }
  const both = (routes: [string, any?][]) => {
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
    const message = both([["GET /hello", { parent: svc }], ["GET /svc"]]);
    expect(message).toBe(
      [
        `Routes "GET /svc" and "GET /hello" with \`parent\` "/svc" in the "Api" API both use the path "/svc".`,
        `"GET /svc" makes this component create a resource at "/svc", and "GET /hello" with \`parent\` "/svc" uses an existing resource there as its \`parent\`. A path can be one or the other, not both.`,
        `- If this component creates "/svc", declare "GET /hello" as "GET /svc/hello", without \`parent\`.`,
        `- If "/svc" is an existing resource, for example from another app, declare "GET /svc" as "GET /", with \`parent\` "/svc".`,
      ].join("\n"),
    );
  });

  it("refuses a route without `parent` whose path goes through the parent", () => {
    const message = both([["GET /svc/x/y"], ["GET /", { parent: svc }]]);
    expect(message).toContain(
      `Routes "GET /svc/x/y" and "GET /" with \`parent\` "/svc" in the "Api" API both use the path "/svc".`,
    );
    expect(message).toContain(`declare "GET /svc/x/y" as "GET /x/y", with`);
  });

  it("refuses a parent at a path that the component creates", () => {
    const parent = { id: "inner-id", path: "/svc/inner" };
    const message = both([["GET /svc/inner/x"], ["POST /", { parent }]]);
    expect(message).toContain(`both use the path "/svc/inner"`);
    // also when the path is created under another parent
    const nested = both([
      ["GET /inner/x", { parent: svc }],
      ["POST /", { parent }],
    ]);
    expect(nested).toContain(
      `"GET /inner/x" with \`parent\` "/svc" makes this component create a resource at "/svc/inner"`,
    );
  });

  it("refuses the mix for `routeIntegration` too", () => {
    const api = new ApiGatewayV1("MixIntegration");
    api.route("GET /svc", arn);
    expect(() =>
      api.routeIntegration(
        "POST /run",
        { type: "mock", requestTemplates: { "application/json": "{}" } },
        { parent: svc },
      ),
    ).toThrow(/both use the path "\/svc"/);
  });

  it("allows parents and the component's own paths that don't overlap", async () => {
    const api = new ApiGatewayV1("MixApart");
    const routes = [
      api.route("GET /hello", arn, { parent: svc }),
      api.route("GET /", arn, { parent: svc }),
      api.route("GET /svcx", arn),
      api.route("GET /items/{id}", arn),
      api.route("GET /", arn),
      api.route("GET /root-child", arn, {
        parent: { id: "root", path: "/" },
      }),
    ];
    await settle(routes);
    expect(
      apiResources("MixApart")
        .map((r) => r.inputs.pathPart)
        .sort(),
    ).toEqual(["hello", "items", "root-child", "svcx", "{id}"]);
    expect(byPart("MixApart", "hello").inputs.parentId).toBe("svc-id");
  });

  it("refuses a parent path that doesn't start with a slash", () => {
    const api = new ApiGatewayV1("ParentNoSlash");
    expect(() =>
      api.route("GET /a", arn, { parent: { id: "svc-id", path: "svc" } }),
    ).toThrow(/The parent's path must start with "\/"/);
  });
});
