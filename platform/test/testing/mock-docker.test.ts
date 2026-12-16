import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, describe, expect, it, vi } from "vitest";

// Whether Docker is asked, without asking it
const execFileSync = vi.hoisted(() => vi.fn());
vi.mock("child_process", async (original) => ({
  ...(await original<typeof import("child_process")>()),
  execFileSync,
}));

const { mock } = await import("../../src/testing");
const { context } = await import("../../src/components/context");

// A mock of its own, as an app's test makes it: it runs as a deploy does
const app = await mock();

describe("a program under mock()", () => {
  const image = fs.mkdtempSync(path.join(os.tmpdir(), "sst-mock-docker-"));
  fs.writeFileSync(path.join(image, "Dockerfile"), "FROM scratch\n");
  afterAll(() => fs.rmSync(image, { recursive: true, force: true }));

  it("says so in its context", () => {
    expect(context()).toMatchObject({ command: "deploy", mock: true });
  });

  // The mock builds no image, so a deploy's check that Docker can be reached
  // is left out, and nothing is warned
  it("doesn't check Docker for an image it builds", async () => {
    const warn = vi.spyOn(console, "warn");
    const cluster = new sst.aws.Cluster("MyCluster", {
      vpc: {
        id: "vpc-1",
        securityGroups: ["sg-1"],
        containerSubnets: ["subnet-1"],
        loadBalancerSubnets: ["subnet-2"],
      },
    });
    new sst.aws.Task("MyTask", { cluster, image: { context: image } });
    await app.settle();

    expect(app.resources.map((r) => r.type)).toContain(
      "docker-build:index:Image",
    );
    expect(execFileSync).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining("Docker isn't running"),
    );
  });
});
