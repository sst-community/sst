package eject

// buildModule is sst-ejected-build.ts, which builds a Node.js function in
// the program, for a function to be switched to from the last build SST
// made. It's a file of its own so that the module needs esbuild only once a
// function is switched.
const buildModule = `// Written by sst eject: a build of a Node.js function with esbuild, to
// switch a function to from the last build SST made. It needs esbuild:
//
//   npm install --save-dev esbuild
//
// It's yours to change from here.
import * as fs from "fs";
import * as path from "path";
import * as pulumi from "@pulumi/pulumi";
import { buildSync } from "esbuild";

/** The project's folder, where Pulumi.yaml is. */
const root: string = (pulumi as any).getRootDirectory?.() || process.cwd();

/**
 * Bundles a handler, like "functions/api.handler", from the project's
 * folder, into one ES module, for a function's code and handler:
 *
 *   new aws.lambda.Function("ApiFunction", {
 *     ...nodeBuild("functions/api.handler"),
 *     runtime: "nodejs24.x",
 *     role: role.arn,
 *   });
 *
 * Each run of the program builds it again, in .sst-ejected/, and a function
 * is updated when what's built changes.
 *
 * links is the file of what the function links to, from SST's last build,
 * encrypted with the SST_KEY in its environment, which goes in the build
 * where SST_KEY_FILE says, so Resource reads it as it did.
 */
export function nodeBuild(
  handler: string,
  options: {
    external?: string[];
    target?: string;
    links?: string;
    linksAt?: string;
  } = {},
) {
  const dot = handler.lastIndexOf(".");
  if (dot < 1) throw new Error(` + "`" + `The handler ${handler} names no function, like "functions/api.handler".` + "`" + `);
  const file = path.resolve(root, handler.slice(0, dot));
  const entry = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]
    .map((extension) => file + extension)
    .find((candidate) => fs.existsSync(candidate));
  if (!entry) throw new Error(` + "`" + `There's no file for the handler ${handler}.` + "`" + `);
  // A build of its own for each function's links, as two functions with
  // one handler can link to different things
  const name = [path.relative(root, file), options.links && path.basename(options.links, ".enc")]
    .filter(Boolean)
    .join("-")
    .replace(/[^A-Za-z0-9_-]+/g, "-");
  const out = path.join(root, ".sst-ejected", name);
  fs.rmSync(out, { recursive: true, force: true });
  buildSync({
    entryPoints: [entry],
    outfile: path.join(out, "index.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: options.target ?? "node22",
    external: options.external,
    // What CommonJS packages in the bundle need of Node.js
    banner: {
      js: [
        ` + "`" + `import { createRequire as topLevelCreateRequire } from "module";` + "`" + `,
        ` + "`" + `const require = topLevelCreateRequire(import.meta.url);` + "`" + `,
      ].join("\n"),
    },
    logLevel: "warning",
  });
  if (options.links) {
    const at = path.join(out, options.linksAt ?? "resource.enc");
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.copyFileSync(options.links, at);
  }
  return {
    code: new pulumi.asset.FileArchive(out),
    handler: ` + "`" + `index.${handler.slice(dot + 1)}` + "`" + `,
  };
}
`
