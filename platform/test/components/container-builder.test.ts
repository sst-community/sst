import * as pulumi from "@pulumi/pulumi";
import { describe, expect, it, vi } from "vitest";

process.on("unhandledRejection", (err: any) => {
  if (err?.code === "ERR_TRACE_EVENTS_UNAVAILABLE") return;
  throw err;
});

const warnIfDockerIsDown = vi.fn();
vi.mock("../../src/util/docker", () => ({ warnIfDockerIsDown }));

// @ts-ignore
global.$app = { name: "app", stage: "test" };
global.$util = pulumi;
// @ts-ignore
global.$dev = false;
// @ts-ignore
global.$cli = { command: "deploy", paths: { root: "/", work: "/.sst" } };

pulumi.runtime.setMocks(
  {
    newResource: (args) => ({ id: `${args.name}_id`, state: args.inputs }),
    call: (args) => args.inputs,
  },
  "project",
  "stack",
  false,
);

describe("imageBuilder", () => {
  it("checks that Docker is up as soon as an image is to be built", async () => {
    const { imageBuilder } = await import(
      "../../src/components/aws/helpers/container-builder"
    );
    imageBuilder("Web", { context: { location: "." }, push: false });
    // before the arguments have resolved, so it shows at the start of the deploy
    expect(warnIfDockerIsDown).toHaveBeenCalledTimes(1);
  });
});
