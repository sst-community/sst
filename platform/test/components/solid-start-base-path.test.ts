import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect } from "vitest";

// @ts-ignore
global.$app = { name: "app", stage: "test", providers: {} };
// @ts-ignore
global.$dev = false;

const { solidStartPlan } = await import(
  "../../src/components/aws/solid-start.js"
);
const { readBasePath, viteBase, nitroMajorOf } = await import(
  "../../src/components/aws/helpers/solid-start-config.js"
);

function app(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sst-solid-start-"));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

const VITE_CONFIG = (options = "") => `import { solidStart } from "@solidjs/start/config";
import { nitro } from "nitro/vite";
import { defineConfig } from "vite";

export default defineConfig({${options}
  plugins: [solidStart(), nitro({ preset: "aws-lambda" })],
});
`;

const NITRO_3 = JSON.stringify({
  preset: "aws-lambda",
  versions: { nitro: "3.0.261211-rc" },
  config: { awsLambda: { streaming: true } },
});
const NITRO_2 = JSON.stringify({
  preset: "aws-lambda",
  versions: { nitro: "2.14.0" },
  config: { awsLambda: { streaming: true } },
});

describe("solidStartPlan", () => {
  it("plans a SolidStart 2 app, which has no app.config.ts", () => {
    // the regression: the plan read app.config.ts unconditionally, and a
    // SolidStart 2 app failed with ENOENT
    const dir = app({
      ".output/nitro.json": NITRO_3,
      "vite.config.ts": VITE_CONFIG(`\n  base: "/docs",`),
    });
    const plan = solidStartPlan(dir);
    expect(plan.base).toBe("/docs");
    expect(plan.server?.streaming).toBe(true);
    expect(plan.server?.bundle).toBe(path.join(dir, ".output", "server"));
  });

  it("plans a SolidStart 2 app with no base path", () => {
    const dir = app({ ".output/nitro.json": NITRO_3, "vite.config.ts": VITE_CONFIG() });
    expect(solidStartPlan(dir).base).toBeUndefined();
  });

  it("plans a SolidStart 1 app from app.config.ts", () => {
    const dir = app({
      ".output/nitro.json": NITRO_2,
      "app.config.ts": `export default defineConfig({\n  server: { preset: "aws-lambda" },\n  baseURL: "/docs"\n});\n`,
    });
    expect(solidStartPlan(dir).base).toBe("/docs");
  });

  it("goes by the Nitro major for an app with both files", () => {
    const files = {
      "app.config.ts": `export default defineConfig({ baseURL: "/old" });\n`,
      "vite.config.ts": VITE_CONFIG(`\n  base: "/new",`),
    };
    expect(solidStartPlan(app({ ...files, ".output/nitro.json": NITRO_3 })).base).toBe("/new");
    expect(solidStartPlan(app({ ...files, ".output/nitro.json": NITRO_2 })).base).toBe("/old");
  });

  it("rejects another preset", () => {
    const dir = app({
      ".output/nitro.json": JSON.stringify({ preset: "node-server", versions: { nitro: "3.0.0" } }),
    });
    expect(() => solidStartPlan(dir)).toThrow(/aws-lambda/);
  });
});

describe("nitroMajorOf", () => {
  it("reads the major of Nitro 3 and nitropack 2", () => {
    expect(nitroMajorOf(JSON.parse(NITRO_3))).toBe(3);
    expect(nitroMajorOf(JSON.parse(NITRO_2))).toBe(2);
    expect(nitroMajorOf({ versions: { nitropack: "2.11.0" } })).toBe(2);
    expect(nitroMajorOf({})).toBeUndefined();
  });
});

describe("readBasePath without the Nitro major", () => {
  it("reads baseURL from a SolidStart 1 app.config.ts", () => {
    const dir = app({ "app.config.ts": `export default defineConfig({ baseURL: "/docs" });\n` });
    expect(readBasePath(dir)).toBe("/docs");
  });

  it("takes a vite.config that uses SolidStart over app.config.ts", () => {
    const dir = app({
      "app.config.ts": `export default defineConfig({ baseURL: "/old" });\n`,
      "vite.config.ts": VITE_CONFIG(`\n  base: "/docs",`),
    });
    expect(readBasePath(dir)).toBe("/docs");
  });

  it("uses app.config.ts when the vite.config doesn't use SolidStart", () => {
    const dir = app({
      "app.config.ts": `export default defineConfig({ baseURL: "/docs" });\n`,
      "vite.config.ts": `export default { base: "/other" };\n`,
    });
    expect(readBasePath(dir)).toBe("/docs");
  });

  it("reads every file name Vite reads", () => {
    for (const file of ["vite.config.js", "vite.config.mjs", "vite.config.cjs", "vite.config.mts", "vite.config.cts"])
      expect(readBasePath(app({ [file]: VITE_CONFIG(`\n  base: "/docs",`) }), 3)).toBe("/docs");
  });

  it("is undefined with neither file", () => {
    expect(readBasePath(app({}))).toBeUndefined();
  });
});

describe("viteBase", () => {
  const base = (options: string) => viteBase("vite.config.ts", VITE_CONFIG(options));

  it("reads a plain string, with either quote or a template with no placeholders", () => {
    expect(base(`\n  base: "/docs",`)).toBe("/docs");
    expect(base(`\n  base: '/docs/',`)).toBe("/docs/");
    expect(base("\n  base: `/docs`,")).toBe("/docs");
  });

  it("doesn't take a key that only ends in base", () => {
    expect(base(`\n  define: { database: "x" },`)).toBeUndefined();
  });

  it("skips a commented-out base", () => {
    expect(base(`\n  // base: "/docs-v1/",\n  base: "/docs",`)).toBe("/docs");
    expect(base(`\n  /* base: "/docs-v1/", */\n  base: "/docs",`)).toBe("/docs");
    expect(base(`\n  // base: "/docs-v1/",`)).toBeUndefined();
  });

  it("skips a plugin's own base option", () => {
    const config = `import { VitePWA } from "vite-plugin-pwa";
export default defineConfig({
  plugins: [VitePWA({ base: "/" }), solidStart()],
  base: "/docs",
});`;
    expect(viteBase("vite.config.ts", config)).toBe("/docs");
  });

  it("takes the config's base over one nested in another option", () => {
    expect(base(`\n  resolve: { alias: { base: "./src/base" } },\n  base: "/docs",`)).toBe("/docs");
  });

  it("reads a config returned from a function", () => {
    expect(
      viteBase("vite.config.ts", `export default defineConfig(({ mode }) => ({ base: "/docs", plugins: [] }));`),
    ).toBe("/docs");
    expect(
      viteBase("vite.config.ts", `export default defineConfig(() => {\n  return { base: "/docs", plugins: [] };\n});`),
    ).toBe("/docs");
  });

  it("throws, naming the file, for a base that isn't a plain string", () => {
    for (const options of [
      `\n  base: process.env.BASE,`,
      "\n  base: `/${process.env.BASE}`,",
      `\n  base: "/docs" + suffix,`,
      `\n  base: mode === "prod" ? "/docs" : "/",`,
      `\n  base,`,
    ])
      expect(() => base(options)).toThrow(/vite\.config\.ts.*plain string/);
  });

  it("throws for a base set twice", () => {
    expect(() => base(`\n  base: "/a",\n  base: "/b",`)).toThrow(/more than once/);
  });
});
