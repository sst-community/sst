import { beforeAll, describe, expect, it } from "vitest";
import * as pulumi from "@pulumi/pulumi";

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
};

let ApiGatewayV1: any;
beforeAll(async () => {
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
});
