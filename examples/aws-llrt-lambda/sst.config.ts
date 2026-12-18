/// <reference path="./.sst/platform/config.d.ts" />

const llrtVersion = "v0.10.0-beta";

export default $config({
  app(input) {
    return {
      name: "llrt-lambda-example",
      removal: input?.stage === "production" ? "retain" : "remove",
      home: "aws",
    };
  },
  async run() {
    const fn = new sst.aws.Function("Hello", {
      runtime: "provided.al2023",
      architecture: "x86_64",
      handler: "handler.handler",
      bundle: build(),
      url: true,
    });

    return { url: fn.url };
  },
});

function build() {
  const { execFileSync } = require("node:child_process");
  const { copyFileSync, existsSync, mkdirSync, rmSync } = require("node:fs");
  const directory = `.sst/llrt-${llrtVersion}-x64`;
  const bootstrap = `${directory}/bootstrap`;
  mkdirSync(directory, { recursive: true });

  if (!existsSync(bootstrap)) {
    const archive = `${directory}/llrt-lambda-x64.zip`;
    execFileSync(
      "curl",
      [
        "-fsSL",
        `https://github.com/awslabs/llrt/releases/download/${llrtVersion}/llrt-lambda-x64.zip`,
        "-o",
        archive,
      ],
      { stdio: "inherit" },
    );
    execFileSync("unzip", ["-oq", archive, "-d", directory]);
    rmSync(archive);
  }

  copyFileSync("handler.mjs", `${directory}/handler.mjs`);
  return directory;
}
