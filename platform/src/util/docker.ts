import { execFileSync } from "child_process";
import { Output } from "@pulumi/pulumi";
import { warnOnce } from "./warn.js";
import { context } from "../components/context.js";

let checked = false;

/**
 * Warns, once, if a deploy has to build a container image and Docker can't be
 * reached. The build happens late in a deploy, after the VPC and the cluster
 * it needs are created, so this lets the warning show at the start.
 *
 * It is a warning and not an error because the image may not need a build: an
 * unchanged image isn't built again, and `BUILDX_BUILDER` can point at a
 * builder that isn't a local Docker daemon. `sst diff`, `sst refresh` and
 * `sst remove` don't build, so they're left alone.
 */
export function warnIfDockerIsDown() {
  if (checked) return;
  // From the core, or from Pulumi when the program runs without SST's CLI
  if (context().command !== "deploy") return;
  checked = true;
  if (process.env.BUILDX_BUILDER) return;
  try {
    execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], {
      stdio: "ignore",
      timeout: 10_000,
    });
  } catch {
    warnOnce(
      `\nWarning: This app builds a container image, and Docker isn't running or can't be reached. If the image has changed, the build will fail part way through the deploy. Start Docker and deploy again.\n`,
    );
  }
}

/** @internal For tests: forget that Docker was checked. */
export function resetDockerCheck() {
  checked = false;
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
