import * as pulumi from "@pulumi/pulumi";
import { beforeEach, describe, expect, it, vi } from "vitest";

const execFileSync = vi.fn();
vi.mock("child_process", () => ({ execFileSync }));

const { warnIfDockerIsDown, resetDockerCheck, buildsImageWithDocker } =
  await import("../../src/util/docker");

describe("warnIfDockerIsDown", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

  beforeEach(() => {
    // The command comes from the program's context, which SST's CLI gives
    // with these
    // @ts-ignore
    global.$app = { name: "app", stage: "test" };
    // @ts-ignore
    global.$dev = false;
    // @ts-ignore
    global.$cli = { command: "deploy" };
    delete process.env.BUILDX_BUILDER;
    execFileSync.mockReset();
    warn.mockClear();
    resetDockerCheck();
  });

  it("warns when Docker can't be reached", () => {
    execFileSync.mockImplementation(() => {
      throw new Error("Cannot connect to the Docker daemon");
    });
    warnIfDockerIsDown();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("Docker isn't running");
  });

  it("asks the Docker daemon, not only the client", () => {
    warnIfDockerIsDown();
    expect(execFileSync).toHaveBeenCalledWith(
      "docker",
      ["version", "--format", "{{.Server.Version}}"],
      expect.objectContaining({ timeout: expect.any(Number) }),
    );
  });

  it("says nothing when Docker answers", () => {
    warnIfDockerIsDown();
    expect(warn).not.toHaveBeenCalled();
  });

  it("checks once, however many images there are", () => {
    execFileSync.mockImplementation(() => {
      throw new Error("down");
    });
    warnIfDockerIsDown();
    warnIfDockerIsDown();
    warnIfDockerIsDown();
    expect(execFileSync).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  // As the Automation API runs an inline program: each run is in a stack of
  // its own, in the same process
  it("checks again, and warns again, in the next run of the program", () => {
    execFileSync.mockImplementation(() => {
      throw new Error("down");
    });
    const stack = vi.spyOn(pulumi.runtime, "getStackResource");
    try {
      for (const run of ["first", "second"]) {
        stack.mockReturnValue({ run } as any);
        warnIfDockerIsDown();
        warnIfDockerIsDown();
      }
    } finally {
      stack.mockRestore();
    }
    expect(execFileSync).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it.each(["diff", "refresh", "remove"])(
    "does not check on sst %s, which builds nothing",
    (command) => {
      // @ts-ignore
      global.$cli = { command };
      execFileSync.mockImplementation(() => {
        throw new Error("down");
      });
      warnIfDockerIsDown();
      expect(execFileSync).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it("does not check when BUILDX_BUILDER names a builder", () => {
    process.env.BUILDX_BUILDER = "remote";
    execFileSync.mockImplementation(() => {
      throw new Error("down");
    });
    warnIfDockerIsDown();
    expect(execFileSync).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("buildsImageWithDocker", () => {
  it("is true when the image is built from a context", () => {
    expect(buildsImageWithDocker({ image: { context: "./app" } })).toBe(true);
  });

  it("is true with build settings and no context, which is built from '.'", () => {
    expect(
      buildsImageWithDocker({ image: { dockerfile: "Dockerfile.dev" } }),
    ).toBe(true);
  });

  it("is true with no image at all, which is built from '.'", () => {
    expect(buildsImageWithDocker({})).toBe(true);
  });

  it("is false for an image that already exists", () => {
    expect(buildsImageWithDocker({ image: "nginx:latest" })).toBe(false);
  });

  it("is false for an image that is an output, which isn't known yet", () => {
    expect(
      buildsImageWithDocker({ image: pulumi.output("nginx:latest") }),
    ).toBe(false);
  });

  it("looks at each of the containers", () => {
    expect(
      buildsImageWithDocker({
        containers: [{ image: "nginx" }, { image: { context: "./admin" } }],
      }),
    ).toBe(true);
    expect(
      buildsImageWithDocker({
        containers: [{ image: "nginx" }, { image: "redis" }],
      }),
    ).toBe(false);
  });
});
