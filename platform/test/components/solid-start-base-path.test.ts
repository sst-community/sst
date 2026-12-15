import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect } from "vitest";

// @ts-ignore
global.$app = { name: "app", stage: "test", providers: {} };
// @ts-ignore
global.$dev = false;

const { readBasePath } = await import(
  "../../src/components/aws/solid-start.js"
);

function app(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sst-solid-start-"));
  for (const [name, content] of Object.entries(files))
    fs.writeFileSync(path.join(dir, name), content);
  return dir;
}

const VITE_CONFIG = (base?: string) => `import { solidStart } from "@solidjs/start/config";
import { nitro } from "nitro/vite";
import { defineConfig } from "vite";

export default defineConfig({${base === undefined ? "" : `\n  base: "${base}",`}
  plugins: [solidStart(), nitro({ preset: "aws-lambda" })],
});
`;

describe("readBasePath", () => {
  it("reads baseURL from a SolidStart 1 app.config.ts", () => {
    const dir = app({
      "app.config.ts": `export default defineConfig({\n  server: { preset: "aws-lambda" },\n  baseURL: "/docs"\n});\n`,
    });
    expect(readBasePath(dir)).toBe("/docs");
  });

  it("is undefined for a SolidStart 1 app with no baseURL", () => {
    const dir = app({
      "app.config.ts": `export default defineConfig({ server: { preset: "aws-lambda" } });\n`,
    });
    expect(readBasePath(dir)).toBeUndefined();
  });

  it("takes the vite.config.ts of a SolidStart 2 app over an app.config.ts left behind", () => {
    const dir = app({
      "app.config.ts": `export default defineConfig({ baseURL: "/old" });\n`,
      "vite.config.ts": VITE_CONFIG("/docs"),
    });
    expect(readBasePath(dir)).toBe("/docs");
    const noBase = app({
      "app.config.ts": `export default defineConfig({ baseURL: "/old" });\n`,
      "vite.config.ts": VITE_CONFIG(),
    });
    expect(readBasePath(noBase)).toBeUndefined();
  });

  it("uses app.config.ts when the vite.config doesn't use SolidStart", () => {
    const dir = app({
      "app.config.ts": `export default defineConfig({ baseURL: "/docs" });\n`,
      "vite.config.ts": `export default { base: "/other" };\n`,
    });
    expect(readBasePath(dir)).toBe("/docs");
  });

  it("reads Vite's base from a SolidStart 2 vite.config.ts", () => {
    // the regression: a SolidStart 2 app has no app.config.ts, and reading it
    // failed the deploy with ENOENT
    expect(readBasePath(app({ "vite.config.ts": VITE_CONFIG("/docs") }))).toBe(
      "/docs",
    );
    expect(readBasePath(app({ "vite.config.mjs": VITE_CONFIG("/docs/") }))).toBe(
      "/docs/",
    );
  });

  it("is undefined for a SolidStart 2 app with no base", () => {
    expect(readBasePath(app({ "vite.config.ts": VITE_CONFIG() }))).toBeUndefined();
  });

  it("doesn't take another key that ends in base", () => {
    const dir = app({
      "vite.config.ts": `export default defineConfig({ define: { database: "x" }, plugins: [] });\n`,
    });
    expect(readBasePath(dir)).toBeUndefined();
  });

  it("is undefined with neither file", () => {
    expect(readBasePath(app({}))).toBeUndefined();
  });
});
