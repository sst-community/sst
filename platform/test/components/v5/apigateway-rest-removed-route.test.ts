import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "crypto";
import { mockPulumi } from "../../helpers/graph";

// A route removed from an `ApiGatewayRest` keeps answering 500 until a new
// deployment is taken without it, which #445 makes on the deploy after the one
// that removes it, for SST 4's ApiGatewayV1: the component reads the methods
// the REST API has on AWS, over the CLI, and adds a trigger with the hash of
// the ones it doesn't make. The call is made only under SST's CLI: here the
// program runs as it does under the CLI, with the mock's engine standing in
// for Pulumi's, unless a test says it's the mock.
let underMock = false;
vi.mock("../../../src/components/context", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    context: () => ({ ...actual.context(), mock: underMock }),
  };
});

const LIST = "Aws.ApiGatewayMethods.List";
const METHOD = "aws:apigateway/method:Method";
const DEPLOYMENT = "aws:apigateway/deployment:Deployment";
const TRIGGER = "sst:extraMethods";
const FUNCTION_ARN =
  "arn:aws:lambda:us-east-1:123456789012:function:my-function";

type LiveMethod = { resourceId: string; path: string; httpMethod: string };

// What the component asks the CLI for, and what it answers: by default the
// methods the component made, as the REST API has them after a deploy, plus
// `extra`
const calls: { method: string; args: any }[] = [];
let extra: LiveMethod[] = [];
let answer: ((made: LiveMethod[]) => any) | undefined;

const pulumi = mockPulumi({
  state: (args) => {
    if (args.type === "aws:apigateway/account:Account")
      return { cloudwatchRoleArn: "arn:aws:iam::123456789012:role/apigw-logs" };
    if (args.type === "aws:apigateway/restApi:RestApi")
      return {
        rootResourceId: "root123",
        executionArn: "arn:aws:execute-api:us-east-2:123456789012:abc123",
      };
    return {};
  },
  call: (args) =>
    args.token === "aws:index/getRegion:getRegion"
      ? { name: "us-east-2", region: "us-east-2" }
      : undefined,
  cli: (method, args) => {
    if (method !== LIST) return undefined;
    calls.push({ method, args });
    const made = madeMethods(args.restApiId);
    if (answer) return answer(made);
    return { methods: [...made, ...extra] };
  },
});

// The methods registered on a REST API, routes and CORS
function madeMethods(restApiId: string): LiveMethod[] {
  return pulumi.resources
    .filter((r) => r.type === METHOD && r.inputs.restApi === restApiId)
    .map((r) => ({
      resourceId: r.inputs.resourceId,
      path: `/${r.inputs.resourceId}`,
      httpMethod: r.inputs.httpMethod,
    }));
}

function triggersOf(name: string): Record<string, string> {
  const deployment = pulumi.resources.find(
    (r) => r.type === DEPLOYMENT && r.name === `${name}Deployment`,
  );
  if (!deployment) throw new Error(`${name} has no deployment`);
  return deployment.inputs.triggers;
}

const hashOf = (methods: string[]) =>
  createHash("sha256").update(methods.join("\n")).digest("hex");

describe("ApiGatewayRest methods the component doesn't make", () => {
  let ApiGatewayRest: typeof import("../../../src/components/aws/apigateway-rest").ApiGatewayRest;

  beforeAll(async () => {
    ApiGatewayRest = (
      await import("../../../src/components/aws/apigateway-rest")
    ).ApiGatewayRest;
  });

  beforeEach(() => {
    pulumi.reset();
    // @ts-ignore
    global.$dev = false;
    underMock = false;
    calls.length = 0;
    extra = [];
    answer = undefined;
  });

  async function deploy(name: string) {
    const api = new ApiGatewayRest(name);
    api.route("GET /a", FUNCTION_ARN);
    api.route("POST /items/{id}", FUNCTION_ARN);
    api.deploy();
    await pulumi.settle();
    return triggersOf(name);
  }

  // A program Pulumi runs on its own (SST_TEST_PLAIN=1) has no CLI to call
  describe.skipIf(process.env.SST_TEST_PLAIN === "1")("under SST's CLI", () => {
    // A stage whose API matches the component gets the triggers it had
    it("adds nothing when the API has only the component's methods", async () => {
      const triggers = await deploy("Same");
      expect(Object.keys(triggers)).not.toContain(TRIGGER);
      expect(Object.keys(triggers).every((key) => key.startsWith("urn:"))).toBe(
        true,
      );
      expect(calls).toHaveLength(1);
      expect(calls[0].args).toEqual({
        restApiId: expect.any(String),
        region: "us-east-2",
      });
      // the routes and their CORS methods were the ones compared
      expect(
        madeMethods(calls[0].args.restApiId)
          .map((m) => m.httpMethod)
          .sort(),
      ).toEqual(["GET", "OPTIONS", "OPTIONS", "POST"]);
    });

    // The deploy that removes a route still sees its methods: the hash is
    // added, as SST 4's ApiGatewayV1 makes it, and the next deploy, without
    // them, takes it off
    it("adds the hash of the methods a removed route left on the API", async () => {
      extra = [
        { resourceId: "rb", path: "/b", httpMethod: "OPTIONS" },
        { resourceId: "rb", path: "/b", httpMethod: "GET" },
      ];
      const triggers = await deploy("Removed");
      expect(triggers[TRIGGER]).toBe(hashOf(["GET /b rb", "OPTIONS /b rb"]));
    });

    // Methods made elsewhere keep the same hash from deploy to deploy, and a
    // change in them changes it
    it("keeps the hash while the extra methods stay the same", async () => {
      extra = [
        { resourceId: "rm", path: "/manual", httpMethod: "GET" },
        { resourceId: "ro", path: "/other", httpMethod: "PUT" },
      ];
      const first = (await deploy("Kept1"))[TRIGGER];
      extra = [...extra].reverse();
      expect((await deploy("Kept2"))[TRIGGER]).toBe(first);
      extra = [{ resourceId: "rm", path: "/manual", httpMethod: "GET" }];
      const third = (await deploy("Kept3"))[TRIGGER];
      expect(third).toBeDefined();
      expect(third).not.toBe(first);
    });

    // The routes' triggers are the same with or without the extra entry
    it("leaves the routes' triggers as they are", async () => {
      const plain = await deploy("Plain");
      extra = [{ resourceId: "rb", path: "/b", httpMethod: "GET" }];
      const { [TRIGGER]: added, ...rest } = await deploy("Extra");
      expect(added).toBeDefined();
      expect(Object.keys(rest).length).toBe(Object.keys(plain).length);
    });

    it("adds nothing and warns when the methods can't be listed", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      answer = () => ({
        methods: [],
        warning:
          "Couldn't list the methods of REST API x with the stage's AWS credentials in us-east-2: AccessDenied",
      });
      try {
        const triggers = await deploy("Denied");
        expect(Object.keys(triggers)).not.toContain(TRIGGER);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining("Denied: Couldn't list the methods"),
        );
      } finally {
        warn.mockRestore();
      }
    });

    it("adds nothing and warns when the CLI can't be called", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      answer = () => {
        throw new Error("connect ECONNREFUSED");
      };
      try {
        const triggers = await deploy("NoCli");
        expect(Object.keys(triggers)).not.toContain(TRIGGER);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining("connect ECONNREFUSED"),
        );
      } finally {
        warn.mockRestore();
      }
    });
  });

  // `sst/testing`'s mock has no CLI to ask
  it("doesn't call or warn under the mock", async () => {
    underMock = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      extra = [{ resourceId: "rb", path: "/b", httpMethod: "GET" }];
      const triggers = await deploy("Mocked");
      expect(Object.keys(triggers)).not.toContain(TRIGGER);
      expect(calls).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
