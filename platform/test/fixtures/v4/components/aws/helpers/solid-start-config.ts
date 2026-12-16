import fs from "fs";
import path from "path";
import type * as TS from "typescript";
import { VisibleError } from "../../../../../../src/components/error.js";
import type { Plan } from "../ssr-site.js";

// The config files Vite reads, in the order it looks for them
const VITE_CONFIGS = [
  "vite.config.js",
  "vite.config.mjs",
  "vite.config.ts",
  "vite.config.cjs",
  "vite.config.mts",
  "vite.config.cts",
];

/**
 * The plan for a SolidStart app whose build is in `outputPath`.
 * @internal
 */
export async function solidStartPlan(outputPath: string): Promise<Plan> {
  // Make sure aws-lambda preset is used in nitro.json
  const nitro = JSON.parse(
    fs.readFileSync(path.join(outputPath, ".output", "nitro.json"), "utf-8"),
  );

  if (!["aws-lambda"].includes(nitro.preset)) {
    throw new VisibleError(
      `SolidStart must build with Nitro's "aws-lambda" preset. It is currently set to "${nitro.preset}". With SolidStart 2, set it in vite.config.ts with nitro({ preset: "aws-lambda" }). With SolidStart 1, set server.preset in app.config.ts.`,
    );
  }

  const basepath = await readBasePath(outputPath, nitroMajorOf(nitro));

  // Remove the .output/public/_server directory from the assets
  // b/c all `_server` requests should go to the server function. If this folder is
  // not removed, it will create an s3 route that conflicts with the `_server` route.
  fs.rmSync(path.join(outputPath, ".output", "public", "_server"), {
    recursive: true,
    force: true,
  });

  return {
    base: basepath,
    server: {
      description: "Server handler for Solid",
      handler: "index.handler",
      bundle: path.join(outputPath, ".output", "server"),
      streaming: nitro?.config?.awsLambda?.streaming === true,
    },
    assets: [
      {
        from: path.join(".output", "public"),
        to: "",
        cached: true,
      },
    ],
    hasStaticRoutes: true,
  };
}

/**
 * The base path of a SolidStart app.
 *
 * SolidStart 2 builds with Nitro 3 and sets it as Vite's `base` in
 * vite.config. SolidStart 1 builds with Nitro 2 and sets it as `baseURL` in
 * app.config.ts. `nitroMajor` is the Nitro major in the build's
 * .output/nitro.json, which says which of the two the app is, also when it has
 * both files, as one does while it's being migrated. Without it, a vite.config
 * that uses `@solidjs/start` counts as SolidStart 2. A SolidStart 2 app with no
 * vite.config falls back to app.config.ts.
 * @internal
 */
export async function readBasePath(dir: string, nitroMajor?: number) {
  const viteConfig = VITE_CONFIGS.map((file) => path.join(dir, file)).find(
    (file) => fs.existsSync(file),
  );
  const content = viteConfig ? fs.readFileSync(viteConfig, "utf-8") : "";
  const solidStart2 =
    nitroMajor !== undefined
      ? nitroMajor >= 3
      : viteConfig !== undefined && content.includes("@solidjs/start");
  if (solidStart2 && viteConfig)
    return viteBase(path.basename(viteConfig), content);
  const appConfig = path.join(dir, "app.config.ts");
  if (fs.existsSync(appConfig)) {
    return fs
      .readFileSync(appConfig, "utf-8")
      .match(/baseURL: ['"](.*)['"]/)?.[1];
  }
}

/**
 * The Nitro major in a .output/nitro.json, as `versions.nitro` is "3.0.261211-rc"
 * for Nitro 3 and "2.14.0" for nitropack 2.
 * @internal
 */
export function nitroMajorOf(nitro: any): number | undefined {
  const version = nitro?.versions?.nitro ?? nitro?.versions?.nitropack;
  const major = parseInt(String(version ?? ""), 10);
  return Number.isNaN(major) ? undefined : major;
}

/**
 * Vite's `base` in a vite.config, read with TypeScript's parser and without
 * running the file. It's the `base` property of the config the file exports:
 * `export default defineConfig({...})`, a function that returns one, a plain
 * object, or a variable that holds one. Anything nested, as a plugin's own
 * `base` option, doesn't count. A `base` that isn't a plain string, as
 * `process.env.BASE` or a variable, is an error that names the file, and so is
 * a config SST can't find while the file mentions `base`: a wrong base path
 * fails quietly, with the router not taking it off and every asset a 404.
 * @internal
 */
export async function viteBase(file: string, source: string) {
  // the platform's own TypeScript, only when an app has a vite.config
  const ts: typeof TS = (await import("typescript")).default;
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    /\.[cm]?ts$/.test(file) ? ts.ScriptKind.TS : ts.ScriptKind.JS,
  );

  const notPlain = () =>
    new VisibleError(
      `SST reads the base path of your SolidStart app from Vite's "base" in ${file}, and it has to be a plain string there, as base: "/docs". It can't be a variable, an expression or a template with placeholders, since SST reads the file without running it.`,
    );

  // The object literals an expression evaluates to, as far as the file shows
  const seen = new Set<TS.Node>();
  function objects(node: TS.Expression | undefined): TS.ObjectLiteralExpression[] {
    if (!node || seen.has(node)) return [];
    seen.add(node);
    if (ts.isParenthesizedExpression(node)) return objects(node.expression);
    if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node))
      return objects(node.expression);
    if (ts.isObjectLiteralExpression(node)) return [node];
    // defineConfig(...), and any wrapper that takes the config first
    if (ts.isCallExpression(node)) return objects(node.arguments[0]);
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      if (!ts.isBlock(node.body)) return objects(node.body);
      return returns(node.body).flatMap((r) => objects(r));
    }
    if (ts.isIdentifier(node)) return objects(declared(node.text));
    return [];
  }

  // The expressions a function body returns, not those of functions in it
  function returns(body: TS.Node): TS.Expression[] {
    const found: TS.Expression[] = [];
    const visit = (n: TS.Node) => {
      if (ts.isReturnStatement(n) && n.expression) found.push(n.expression);
      if (ts.isFunctionLike(n)) return;
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(body, visit);
    return found;
  }

  // The initializer of a top-level `const name = ...`, or a function of that name
  function declared(name: string): TS.Expression | undefined {
    for (const statement of sourceFile.statements) {
      if (ts.isVariableStatement(statement)) {
        for (const d of statement.declarationList.declarations)
          if (ts.isIdentifier(d.name) && d.name.text === name) return d.initializer;
      }
      if (ts.isFunctionDeclaration(statement) && statement.name?.text === name && statement.body) {
        const r = returns(statement.body);
        return r.length === 1 ? r[0] : undefined;
      }
    }
  }

  // What the file exports: `export default ...` or `module.exports = ...`
  let exported: TS.Expression | undefined;
  for (const statement of sourceFile.statements) {
    if (ts.isExportAssignment(statement)) exported = statement.expression;
    if (
      ts.isExpressionStatement(statement) &&
      ts.isBinaryExpression(statement.expression) &&
      statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      statement.expression.left.getText(sourceFile) === "module.exports"
    )
      exported = statement.expression.right;
  }

  const configs = objects(exported);
  if (configs.length === 0) {
    if (/\bbase\b/.test(source))
      throw new VisibleError(
        `SST couldn't find the config that ${file} exports, to read Vite's "base" from it. Export it as export default defineConfig({ base: "/docs", ... }), a function that returns one, or a plain object.`,
      );
    return undefined;
  }

  const values = new Set<string | undefined>();
  for (const config of configs) {
    const property = config.properties.find((p) => {
      const name = p.name;
      return (
        name !== undefined &&
        (ts.isIdentifier(name) || ts.isStringLiteral(name)) &&
        name.text === "base"
      );
    });
    if (!property) {
      values.add(undefined);
      continue;
    }
    if (!ts.isPropertyAssignment(property)) throw notPlain();
    let value: TS.Expression = property.initializer;
    while (
      ts.isParenthesizedExpression(value) ||
      ts.isAsExpression(value) ||
      ts.isSatisfiesExpression(value)
    )
      value = value.expression;
    if (!ts.isStringLiteral(value) && !ts.isNoSubstitutionTemplateLiteral(value))
      throw notPlain();
    values.add(value.text);
  }
  if (values.size > 1)
    throw new VisibleError(
      `${file} returns configs with different values of Vite's "base", so SST can't tell which is the base path of your SolidStart app. Set it once, as a plain string, as base: "/docs".`,
    );
  return [...values][0];
}
