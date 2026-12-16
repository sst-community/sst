import { describe, expect, it } from "vitest";
import { mockPulumi } from "../../helpers/graph";

// What isn't known until a resource is created, as Pulumi marks it on the wire
const UNKNOWN = "04da6b54-80e4-46f7-96ec-b56ff0331ba9";
const FUNCTION_URL =
  "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.us-east-1.on.aws/";

// A move's preview: SST 4's waiter is released and SST 5's is created, so its
// `isDone` isn't known yet, while the distribution, and what's given its ARN,
// are kept as they were deployed
const pulumi = mockPulumi({
  preview: true,
  state: (args) =>
    args.type === "sst:aws:DistributionDeploymentWaiter"
      ? { isDone: UNKNOWN }
      : args.type === "aws:cloudfront/distribution:Distribution"
        ? {
            domainName: `${args.name.toLowerCase()}.cloudfront.net`,
            etag: "E1",
          }
        : args.type === "aws:lambda/functionUrl:FunctionUrl"
          ? { functionUrl: FUNCTION_URL }
          : {},
});

describe("a distribution whose waiter is created again, as on a move", () => {
  // What's read from the distribution waits for the waiter, as #433 has it
  // for SST 4's. Unknown, a permission given its ARN would show as replaced in
  // the preview, which `sst migrate --check` refuses.
  it("gives what's read from it in the preview", async () => {
    await import("../../../src/components/aws/takeover/index");
    const { Router, Function } = await import(
      "../../../src/components/aws/index"
    );
    const router = new Router("MyRouter", { protection: "oac" });
    new Function("Api", {
      handler: "src/api.handler",
      url: { router: { instance: router, path: "/api" } },
    });
    await pulumi.settle();

    const distributionArn =
      "arn:aws:mock:us-east-1:123456789012:MyRouterCdnDistribution";
    for (const name of ["ApiUrlAccess", "ApiUrlInvoke"])
      expect(
        pulumi.resources.find((r) => r.name === name)?.inputs.sourceArn,
      ).toBe(distributionArn);
    expect(await pulumi.resolve(router.url)).toBe(
      "https://myroutercdndistribution.cloudfront.net",
    );
    // And it still waits for the waiter
    expect(pulumi.dependsOn("ApiUrlAccess", "MyRouterCdnWaiter")).toBe(true);
  });
});
