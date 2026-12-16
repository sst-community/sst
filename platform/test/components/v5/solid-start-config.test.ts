import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, describe, expect, it } from "vitest";
import { mockPulumi } from "../../helpers/graph";
import {
  nitroMajorOf,
  readBasePath,
  solidStartBase,
  viteBase,
} from "../../../src/components/aws/helpers/solid-start-config";

// How a SolidStart site reads its base path: from Vite's config with
// SolidStart 2, and from app.config with SolidStart 1. The sites themselves
// are tested in nitro-site.suite.ts.

const root = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "sst-solid-start-config-")),
);
mockPulumi({ root });
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function app(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(root, "app-"));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

const VITE_CONFIG = (
  options = "",
) => `import { solidStart } from "@solidjs/start/config";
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

describe("solidStartBase", () => {
  it("reads a SolidStart 2 app's, which has no app.config.ts", async () => {
    // SST 4's read app.config.ts unconditionally, and a SolidStart 2 app
    // failed with ENOENT
    const dir = app({
      ".output/nitro.json": NITRO_3,
      "vite.config.ts": VITE_CONFIG(`\n  base: "/docs",`),
    });
    expect(await solidStartBase(dir)).toBe("/docs");
  });

  it("is undefined for a SolidStart 2 app with no base path", async () => {
    const dir = app({
      ".output/nitro.json": NITRO_3,
      "vite.config.ts": VITE_CONFIG(),
    });
    expect(await solidStartBase(dir)).toBeUndefined();
  });

  it("reads a SolidStart 1 app's from app.config.ts", async () => {
    const dir = app({
      ".output/nitro.json": NITRO_2,
      "app.config.ts": `export default defineConfig({\n  server: { preset: "aws-lambda" },\n  baseURL: "/docs"\n});\n`,
    });
    expect(await solidStartBase(dir)).toBe("/docs");
  });

  it("goes by the Nitro major for an app with both files", async () => {
    const files = {
      "app.config.ts": `export default defineConfig({ baseURL: "/old" });\n`,
      "vite.config.ts": VITE_CONFIG(`\n  base: "/new",`),
    };
    expect(
      await solidStartBase(app({ ...files, ".output/nitro.json": NITRO_3 })),
    ).toBe("/new");
    expect(
      await solidStartBase(app({ ...files, ".output/nitro.json": NITRO_2 })),
    ).toBe("/old");
  });
});

describe("readBasePath with a Nitro 3 build and no vite.config", () => {
  it("falls back to app.config.ts", async () => {
    const dir = app({
      "app.config.ts": `export default defineConfig({ baseURL: "/docs" });\n`,
    });
    expect(await readBasePath(dir, 3)).toBe("/docs");
  });
});

describe("nitroMajorOf", () => {
  it("reads the major of Nitro 3 and nitropack 2", async () => {
    expect(nitroMajorOf(JSON.parse(NITRO_3))).toBe(3);
    expect(nitroMajorOf(JSON.parse(NITRO_2))).toBe(2);
    expect(nitroMajorOf({ versions: { nitropack: "2.11.0" } })).toBe(2);
    expect(nitroMajorOf({})).toBeUndefined();
  });
});

describe("readBasePath without the Nitro major", () => {
  it("reads baseURL from a SolidStart 1 app.config.ts", async () => {
    const dir = app({
      "app.config.ts": `export default defineConfig({ baseURL: "/docs" });\n`,
    });
    expect(await readBasePath(dir)).toBe("/docs");
  });

  it("reads baseURL from an app.config in another extension", async () => {
    // SST 4's reads only app.config.ts
    for (const file of ["app.config.js", "app.config.mjs", "app.config.mts"]) {
      const dir = app({ [file]: `export default { baseURL: "/docs" };\n` });
      expect(await readBasePath(dir)).toBe("/docs");
    }
  });

  it("takes a vite.config that uses SolidStart over app.config.ts", async () => {
    const dir = app({
      "app.config.ts": `export default defineConfig({ baseURL: "/old" });\n`,
      "vite.config.ts": VITE_CONFIG(`\n  base: "/docs",`),
    });
    expect(await readBasePath(dir)).toBe("/docs");
  });

  it("uses app.config.ts when the vite.config doesn't use SolidStart", async () => {
    const dir = app({
      "app.config.ts": `export default defineConfig({ baseURL: "/docs" });\n`,
      "vite.config.ts": `export default { base: "/other" };\n`,
    });
    expect(await readBasePath(dir)).toBe("/docs");
  });

  it("reads every file name Vite reads", async () => {
    for (const file of [
      "vite.config.js",
      "vite.config.mjs",
      "vite.config.cjs",
      "vite.config.mts",
      "vite.config.cts",
    ])
      expect(
        await readBasePath(
          app({ [file]: VITE_CONFIG(`\n  base: "/docs",`) }),
          3,
        ),
      ).toBe("/docs");
  });

  it("is undefined with neither file", async () => {
    expect(await readBasePath(app({}))).toBeUndefined();
  });
});

describe("viteBase", () => {
  const base = (options: string) =>
    viteBase("vite.config.ts", VITE_CONFIG(options));

  it("reads a plain string, with either quote, a plain template, a quoted key or as const", async () => {
    expect(await base(`\n  base: "/docs",`)).toBe("/docs");
    expect(await base(`\n  base: '/docs/',`)).toBe("/docs/");
    expect(await base("\n  base: `/docs`,")).toBe("/docs");
    expect(await base(`\n  "base": "/docs/",`)).toBe("/docs/");
    expect(await base(`\n  base: "/docs/" as const,`)).toBe("/docs/");
  });

  it("is undefined with no base", async () => {
    expect(await base("")).toBeUndefined();
    expect(await base(`\n  define: { database: "x" },`)).toBeUndefined();
  });

  it("skips a commented-out base", async () => {
    expect(await base(`\n  // base: "/docs-v1/",\n  base: "/docs",`)).toBe(
      "/docs",
    );
    expect(await base(`\n  /* base: "/docs-v1/", */\n  base: "/docs",`)).toBe(
      "/docs",
    );
    expect(await base(`\n  // base: "/docs-v1/",`)).toBeUndefined();
  });

  it("isn't thrown off by regular expression literals", async () => {
    // A // or a quote in a regular expression read as a comment or a string
    // would miss the base without an error
    expect(
      await base(
        `\n  resolve: { alias: [{ find: /^~\\//, replacement: "/src/" }] },\n  base: "/docs/",`,
      ),
    ).toBe("/docs/");
    expect(
      await viteBase(
        "vite.config.ts",
        `export default defineConfig({ plugins: [mdx({ include: /\\.mdx?\\/\\// })], base: "/docs/" });`,
      ),
    ).toBe("/docs/");
    expect(
      await viteBase(
        "vite.config.ts",
        `const x = "a".replace(/["']/g, "");\nexport default defineConfig({ base: "/docs/", plugins: [] });`,
      ),
    ).toBe("/docs/");
  });

  it("takes only the config's own base, not a plugin's or a nested one", async () => {
    expect(
      await viteBase(
        "vite.config.ts",
        `export default defineConfig({ plugins: [VitePWA({ base: "/" })] });`,
      ),
    ).toBeUndefined();
    expect(
      await viteBase(
        "vite.config.ts",
        `export default defineConfig({ plugins: [VitePWA({ base: "/" }), solidStart()], base: "/docs" });`,
      ),
    ).toBe("/docs");
    expect(
      await viteBase(
        "vite.config.ts",
        `const pwa = { base: "/" };\nconst plugins = [VitePWA({ base: "/" })];\nexport default defineConfig({ plugins, base: "/docs" });`,
      ),
    ).toBe("/docs");
    expect(
      await base(`\n  resolve: { alias: { base: "/src/base" } },`),
    ).toBeUndefined();
  });

  it("finds the config however it's exported", async () => {
    for (const config of [
      `export default defineConfig(({ mode }) => ({ base: "/docs", plugins: [] }));`,
      `export default defineConfig(() => {\n  const x = () => { return { base: "/no" }; };\n  return { base: "/docs", plugins: [] };\n});`,
      `export default { base: "/docs" };`,
      `const config = defineConfig({ base: "/docs" });\nexport default config;`,
      `export default defineConfig({ base: "/docs" } satisfies UserConfig);`,
      `module.exports = { base: "/docs" };`,
    ])
      expect(await viteBase("vite.config.ts", config)).toBe("/docs");
  });

  it("throws, naming the file, for a base that isn't a plain string", async () => {
    for (const options of [
      `\n  base: process.env.BASE,`,
      "\n  base: `/${process.env.BASE}`,",
      `\n  base: "/docs" + suffix,`,
      `\n  base: process.env.BASE ?? "/docs/",`,
      `\n  base: mode === "prod" ? "/docs" : "/",`,
      `\n  base,`,
    ])
      await expect(base(options)).rejects.toThrow(
        /vite\.config\.ts.*plain string/,
      );
  });

  it("throws for configs that set different bases", async () => {
    await expect(
      viteBase(
        "vite.config.ts",
        `export default defineConfig(({ mode }) => {\n  if (mode === "x") return { base: "/a" };\n  return { base: "/b" };\n});`,
      ),
    ).rejects.toThrow(/different values/);
  });

  it("throws when it can't find the config but the file mentions base", async () => {
    await expect(
      viteBase(
        "vite.config.ts",
        `import config from "./shared";\nexport default config({ base: process.env.BASE });`,
      ),
    ).rejects.toThrow(/plain string/);
    await expect(
      viteBase(
        "vite.config.ts",
        `import { make } from "./shared";\nexport default make(base);`,
      ),
    ).rejects.toThrow(/couldn't find the config/);
    expect(
      await viteBase(
        "vite.config.ts",
        `import { make } from "./shared";\nexport default make();`,
      ),
    ).toBeUndefined();
  });
});
