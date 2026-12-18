/// <reference path="./.sst/platform/config.d.ts" />

const architecture = process.arch === "arm64" ? "arm64" : "x86_64";
const bunTarget = architecture === "arm64" ? "bun-linux-arm64" : "bun-linux-x64";

/**
 * ## Bun on AWS Lambda
 *
 * This example compiles a Bun custom runtime and handler into the executable
 * `bootstrap`, then deploys it to Lambda's `provided.al2023` runtime.
 *
 * ```ts
 * new sst.aws.Function("Api", {
 *   runtime: "provided.al2023",
 *   architecture,
 *   bundle: build(),
 *   handler: "bootstrap",
 *   url: true,
 * });
 * ```
 */
export default $config({
  app(input) {
    return {
      name: "aws-bun-lambda-runtime",
      removal: input?.stage === "production" ? "retain" : "remove",
      home: "aws",
    };
  },
  async run() {
    const bundle = await build();
    const api = new sst.aws.Function("Api", {
      runtime: "provided.al2023",
      architecture,
      bundle,
      handler: "bootstrap",
      url: true,
    });

    return { url: api.url };
  },
});

async function build() {
  const { chmodSync, mkdirSync } = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  const { join } = await import("node:path");
  const bundle = join(import.meta.dirname, ".build");
  const bootstrap = join(bundle, "bootstrap");
  mkdirSync(bundle, { recursive: true });
  execFileSync(
    "bun",
    [
      "build",
      "--compile",
      `--target=${bunTarget}`,
      "runtime.ts",
      "--outfile",
      bootstrap,
    ],
    { stdio: "inherit" },
  );
  chmodSync(bootstrap, 0o755);
  return bundle;
}
