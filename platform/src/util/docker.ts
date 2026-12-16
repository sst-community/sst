import { execFileSync } from "child_process";
import { Output } from "@pulumi/pulumi";
import { context } from "../components/context.js";
import { perRun } from "./lazy.js";

// Whether Docker was checked in this run of the program. A run Pulumi starts
// again in the same process, as the Automation API runs an inline program,
// checks again.
const checks = perRun(() => ({ done: false }));

/**
 * Warns, once in a run of the program, if a deploy has to build a container
 * image and Docker can't be reached. The build happens late in a deploy, after
 * the VPC and the cluster it needs are created, so this lets the warning show
 * at the start.
 *
 * It is a warning and not an error because the image may not need a build: an
 * unchanged image isn't built again, and `BUILDX_BUILDER` can point at a
 * builder that isn't a local Docker daemon. `sst diff`, `sst refresh` and
 * `sst remove` don't build, so they're left alone, and so is a program under
 * SST's mock, which builds no image.
 */
export function warnIfDockerIsDown() {
  const check = checks();
  if (check.done) return;
  // From the core, or from Pulumi when the program runs without SST's CLI
  const { command, mock } = context();
  if (mock || command !== "deploy") return;
  check.done = true;
  if (process.env.BUILDX_BUILDER) return;
  try {
    execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], {
      stdio: "ignore",
      timeout: 10_000,
    });
  } catch {
    console.warn(
      `\nWarning: This app builds a container image, and Docker isn't running or can't be reached. If the image has changed, the build will fail part way through the deploy. Start Docker and deploy again.\n`,
    );
  }
}

/** @internal For tests: forget that Docker was checked in this run. */
export function resetDockerCheck() {
  checks().done = false;
}

function buildsImage(image: unknown) {
  // A string is an image that already exists. An output isn't known yet.
  if (typeof image === "string" || Output.isInstance(image)) return false;
  // No image, or its build settings, is a build of the Dockerfile in the
  // context, which is "." when it isn't set.
  return true;
}

/**
 * Whether a `Service` or `Task` builds an image with Docker, as far as its
 * arguments show before anything is resolved.
 */
export function buildsImageWithDocker(args: {
  image?: unknown;
  containers?: unknown;
}) {
  if (args.containers !== undefined) {
    return (
      Array.isArray(args.containers) &&
      args.containers.some((c) => buildsImage(c && (c as any).image))
    );
  }
  return buildsImage(args.image);
}
