import fs from "fs";
import path from "path";
import type * as TS from "typescript";
import { VisibleError } from "../../error";
import { configValue } from "./site-build";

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
 * The base path of a SolidStart app, from its folder on this machine, once
 * Nitro has built it into `.output`.
 *
 * The Nitro major in the build's `.output/nitro.json` says whether it's
 * SolidStart 2 or 1, as `readBasePath()` reads it.
 */
export async function solidStartBase(outputPath: string) {
  const nitro = JSON.parse(
    fs.readFileSync(path.join(outputPath, ".output", "nitro.json"), "utf-8"),
  );
  return readBasePath(outputPath, nitroMajorOf(nitro));
}

/**
 * Whether a SolidStart app is SolidStart 2, which builds with Nitro 3 and has
 * its base path in `vite.config`, and not SolidStart 1, which builds with
 * Nitro 2 and has it in `app.config`.
 *
 * @param dir The app's folder on this machine.
 * @param nitroMajor The Nitro major of its build, which says which it is,
 * also for an app with both files, as one has while it's being migrated.
 * Without it, a `vite.config` that uses `@solidjs/start` means SolidStart 2.
 */
export function isSolidStart2(dir: string, nitroMajor?: number) {
  if (nitroMajor !== undefined) return nitroMajor >= 3;
  const viteConfig = viteConfigOf(dir);
  return (
    viteConfig !== undefined &&
    fs.readFileSync(viteConfig, "utf-8").includes("@solidjs/start")
  );
}

/**
 * The base path of a SolidStart app in `dir`: Vite's `base` in the
 * `vite.config` of SolidStart 2, or `baseURL` in the `app.config` of
 * SolidStart 1, in any of its extensions. A SolidStart 2 app with no
 * `vite.config` falls back to its `app.config`.
 *
 * @param nitroMajor The Nitro major of its build, as `isSolidStart2()` takes it.
 */
export async function readBasePath(dir: string, nitroMajor?: number) {
  const viteConfig = viteConfigOf(dir);
  if (viteConfig && isSolidStart2(dir, nitroMajor))
    return viteBase(
      path.basename(viteConfig),
      fs.readFileSync(viteConfig, "utf-8"),
    );
  return configValue(dir, "app.config", "baseURL");
}

// The first of the config files Vite reads that the app has
function viteConfigOf(dir: string) {
  return VITE_CONFIGS.map((file) => path.join(dir, file)).find((file) =>
    fs.existsSync(file),
  );
}

/**
 * The Nitro major in a build's `.output/nitro.json`: its `versions.nitro` is
 * `"3.0.261211-rc"` for Nitro 3, and `"2.14.0"` for nitropack 2.
 */
export function nitroMajorOf(nitro: any): number | undefined {
  const version = nitro?.versions?.nitro ?? nitro?.versions?.nitropack;
  const major = parseInt(String(version ?? ""), 10);
  return Number.isNaN(major) ? undefined : major;
}

/**
 * Vite's `base` in a `vite.config`, read with TypeScript's parser, without
 * running the file. It's the `base` of the config the file exports:
 * `export default defineConfig({...})`, a function that returns one, a plain
 * object, or a variable that holds one. Anything nested, like a plugin's own
 * `base` option, doesn't count.
 *
 * A `base` that isn't a plain string, like `process.env.BASE`, is refused,
 * naming the file, and so is a config that can't be found while the file
 * mentions `base`: a base path read wrong fails quietly, with every asset a
 * 404.
 *
 * @param file The file's name, for messages and to tell TypeScript from
 * JavaScript.
 * @param source What's in it.
 */
export async function viteBase(file: string, source: string) {
  // The platform's own TypeScript, loaded only for an app with a vite.config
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
  function objects(
    node: TS.Expression | undefined,
  ): TS.ObjectLiteralExpression[] {
    if (!node || seen.has(node)) return [];
    seen.add(node);
    if (ts.isParenthesizedExpression(node)) return objects(node.expression);
    if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node))
      return objects(node.expression);
    if (ts.isObjectLiteralExpression(node)) return [node];
    // `defineConfig(...)`, and any wrapper that takes the config first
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

  // The initializer of a top-level `const name = ...`, or what a function of
  // that name returns, when it returns one thing
  function declared(name: string): TS.Expression | undefined {
    for (const statement of sourceFile.statements) {
      if (ts.isVariableStatement(statement)) {
        for (const d of statement.declarationList.declarations)
          if (ts.isIdentifier(d.name) && d.name.text === name)
            return d.initializer;
      }
      if (
        ts.isFunctionDeclaration(statement) &&
        statement.name?.text === name &&
        statement.body
      ) {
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
    if (
      !ts.isStringLiteral(value) &&
      !ts.isNoSubstitutionTemplateLiteral(value)
    )
      throw notPlain();
    values.add(value.text);
  }
  if (values.size > 1)
    throw new VisibleError(
      `${file} returns configs with different values of Vite's "base", so SST can't tell which is the base path of your SolidStart app. Set it once, as a plain string, as base: "/docs".`,
    );
  return [...values][0];
}
