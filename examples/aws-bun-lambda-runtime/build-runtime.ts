import { chmodSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";

const output = ".build";
const bootstrap = `${output}/bootstrap`;
const deploy = process.env.SST_BUILD === "deploy";
const architecture =
  process.env.SST_ARCHITECTURE ??
  (process.arch === "arm64" ? "arm64" : "x86_64");
const target = deploy
  ? architecture === "arm64"
    ? "bun-linux-arm64"
    : "bun-linux-x64"
  : undefined;

mkdirSync(output, { recursive: true });
execFileSync(
  "bun",
  [
    "build",
    "--compile",
    ...(target ? [`--target=${target}`] : []),
    "runtime.ts",
    "--outfile",
    bootstrap,
  ],
  { stdio: "inherit" },
);
chmodSync(bootstrap, 0o755);
