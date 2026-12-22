/// <reference path="./.sst/platform/config.d.ts" />

/**
 * ## LLRT on AWS Lambda
 *
 * Run a function on [LLRT](https://github.com/awslabs/llrt), AWS's experimental
 * JavaScript runtime, with a [custom runtime](/docs/custom-runtimes/) on
 * Lambda's `provided.al2023`.
 *
 * ```ts
 * const llrt = sst.runtime({
 *   lambda: "provided.al2023",
 *   build: { command: "sh build.sh", output: "dist" },
 *   dev: { command: "./bootstrap" },
 * });
 * ```
 *
 * `build.sh` downloads a pinned LLRT release, checks its SHA-256 and copies its
 * executable into `dist/bootstrap`, next to `handler.mjs`. On a deploy it takes
 * LLRT's Lambda build for the function's `architecture`, `x86_64` or `arm64`.
 * In `sst dev` it takes LLRT's build for your machine, Linux or macOS, which
 * takes the function's invocations from `sst dev`.
 *
 * LLRT supports only part of the Node.js APIs. See its
 * [compatibility notes](https://github.com/awslabs/llrt#compatibility-matrix)
 * before you move a function to it.
 */
export default $config({
  app(input) {
    return {
      name: "aws-llrt-lambda",
      removal: input?.stage === "production" ? "retain" : "remove",
      home: "aws",
    };
  },
  async run() {
    const llrt = sst.runtime({
      lambda: "provided.al2023",
      build: { command: "sh build.sh", output: "dist" },
      dev: { command: "./bootstrap" },
      watch: ["build.sh", "handler.mjs"],
    });
    const fn = new sst.aws.Function("Hello", {
      runtime: llrt,
      handler: "handler.handler",
      url: true,
    });

    return { url: fn.url };
  },
});
