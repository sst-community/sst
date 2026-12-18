/// <reference path="./.sst/platform/config.d.ts" />

/**
 * ## Bun on AWS Lambda
 *
 * This example compiles a Bun custom runtime and handler into the executable
 * `bootstrap`, then deploys it to Lambda's `provided.al2023` runtime.
 *
 * ```ts
 * const bun = sst.runtime({
 *   lambda: "provided.al2023",
 *   build: { command: "bun build-runtime.ts", output: ".build" },
 *   dev: { command: "./bootstrap" },
 * });
 *
 * new sst.aws.Function("Api", {
 *   runtime: bun,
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
    const bun = sst.runtime({
      lambda: "provided.al2023",
      build: { command: "bun build-runtime.ts", output: ".build" },
      dev: { command: "./bootstrap" },
      watch: [
        "runtime.ts",
        "handler.ts",
        "context.ts",
        "build-runtime.ts",
      ],
    });

    const api = new sst.aws.Function("Api", {
      runtime: bun,
      handler: "bootstrap",
      url: true,
    });

    return { url: api.url };
  },
});
