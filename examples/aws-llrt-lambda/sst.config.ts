/// <reference path="./.sst/platform/config.d.ts" />

/**
 * ## LLRT on AWS Lambda
 *
 * Deploy LLRT with SST's custom runtime support on Lambda's `provided.al2023`.
 *
 * ```ts
 * const llrt = sst.runtime({
 *   lambda: "provided.al2023",
 *   build: { command: "sh build.sh", output: "dist" },
 *   dev: { command: "./bootstrap" },
 * });
 * ```
 */
export default $config({
  app(input) {
    return {
      name: "llrt-lambda-example",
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
      architecture: "x86_64",
      handler: "handler.handler",
      url: true,
    });

    return { url: fn.url };
  },
});
