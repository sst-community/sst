import fs from "fs";
import path from "path";
import { VisibleError } from "../../error.js";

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
 * The base path of a SolidStart app.
 *
 * SolidStart 2 builds with Nitro 3 and sets it as Vite's `base` in
 * vite.config. SolidStart 1 builds with Nitro 2 and sets it as `baseURL` in
 * app.config.ts. `nitroMajor` is the Nitro major in the build's
 * .output/nitro.json, which says which of the two the app is, also when it has
 * both files, as one does while it's being migrated. Without it, a vite.config
 * that uses `@solidjs/start` counts as SolidStart 2.
 * @internal
 */
export function readBasePath(dir: string, nitroMajor?: number) {
  const viteConfig = VITE_CONFIGS.map((file) => path.join(dir, file)).find(
    (file) => fs.existsSync(file),
  );
  const content = viteConfig ? fs.readFileSync(viteConfig, "utf-8") : "";
  const solidStart2 =
    nitroMajor !== undefined
      ? nitroMajor >= 3
      : viteConfig !== undefined && content.includes("@solidjs/start");
  if (solidStart2) {
    if (!viteConfig) return undefined;
    return viteBase(path.basename(viteConfig), content);
  }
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
 * Vite's `base` in a vite.config, read without running it. Comments, strings
 * and the `plugins` list are skipped, so neither a commented-out `base` nor a
 * plugin's own `base` option counts. Of the `base` keys left, the one nested
 * least is the config's. A `base` that isn't a plain string, as a variable or
 * `process.env.BASE`, is an error that names the file, since a wrong base path
 * fails quietly: the router doesn't take it off, and every asset is a 404.
 * @internal
 */
export function viteBase(file: string, source: string) {
  const code = stripComments(source);
  type Found = { depth: number; value: string | undefined; at: number };
  const found: Found[] = [];
  // the brackets that are open: "{", "[", "(", and "plugins" for the plugins list
  const stack: string[] = [];
  let pendingPlugins = false;
  const braces = () => stack.filter((b) => b === "{").length;
  const inPlugins = () => stack.includes("plugins");

  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === '"' || c === "'" || c === "`") {
      i = skipString(code, i);
      continue;
    }
    if (c === "{" || c === "(") {
      stack.push(c);
      continue;
    }
    if (c === "[") {
      stack.push(pendingPlugins ? "plugins" : "[");
      pendingPlugins = false;
      continue;
    }
    if (c === "}" || c === ")" || c === "]") {
      stack.pop();
      continue;
    }
    if (!/[A-Za-z_$]/.test(c)) continue;
    // an identifier
    let end = i;
    while (end < code.length && /[\w$]/.test(code[end])) end++;
    const word = code.slice(i, end);
    const before = previousChar(code, i);
    const after = nextChar(code, end);
    const isKey =
      stack[stack.length - 1] === "{" &&
      (before === "{" || before === ",") &&
      (after.char === ":" || after.char === "," || after.char === "}");
    if (isKey && word === "plugins" && after.char === ":") {
      if (nextChar(code, after.index + 1).char === "[") pendingPlugins = true;
    }
    if (isKey && word === "base" && !inPlugins()) {
      found.push({
        depth: braces(),
        value:
          after.char === ":"
            ? plainString(code, nextChar(code, after.index + 1).index)
            : undefined,
        at: i,
      });
    }
    i = end - 1;
  }

  if (found.length === 0) return undefined;
  const depth = Math.min(...found.map((f) => f.depth));
  const top = found.filter((f) => f.depth === depth);
  if (top.length > 1)
    throw new VisibleError(
      `${file} sets Vite's "base" more than once, so SST can't tell which is the base path of your SolidStart app. Set it once, as a plain string, as base: "/docs".`,
    );
  if (top[0].value === undefined)
    throw new VisibleError(
      `SST reads the base path of your SolidStart app from Vite's "base" in ${file}, and it has to be a plain string there, as base: "/docs". It can't be a variable, an expression or a template with placeholders, since SST reads the file without running it.`,
    );
  return top[0].value;
}

// The source with its comments blanked out, strings kept
function stripComments(source: string) {
  let out = "";
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '"' || c === "'" || c === "`") {
      const end = skipString(source, i);
      out += source.slice(i, end + 1);
      i = end;
      continue;
    }
    if (c === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (c === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 1;
      out += " ";
      continue;
    }
    out += c;
  }
  return out;
}

// The index of the quote that ends the string that starts at i
function skipString(code: string, i: number) {
  const quote = code[i];
  for (let j = i + 1; j < code.length; j++) {
    if (code[j] === "\\") {
      j++;
      continue;
    }
    if (code[j] === quote) return j;
  }
  return code.length;
}

function previousChar(code: string, i: number) {
  for (let j = i - 1; j >= 0; j--) if (!/\s/.test(code[j])) return code[j];
  return "";
}

function nextChar(code: string, i: number) {
  for (let j = i; j < code.length; j++)
    if (!/\s/.test(code[j])) return { char: code[j], index: j };
  return { char: "", index: code.length };
}

// The value of a string literal at i that's the whole value, up to the next
// "," or "}", or undefined if it's anything else
function plainString(code: string, i: number) {
  const quote = code[i];
  if (quote !== '"' && quote !== "'" && quote !== "`") return undefined;
  const end = skipString(code, i);
  const value = code.slice(i + 1, end);
  if (quote === "`" && value.includes("${")) return undefined;
  const after = nextChar(code, end + 1).char;
  if (after !== "," && after !== "}") return undefined;
  return value;
}
