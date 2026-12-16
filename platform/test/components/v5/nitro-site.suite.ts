import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { rejectionsOf } from "../../helpers/rejections";
import { ssrSiteSuite } from "./ssr-site.suite";

// The tests of a Nuxt, SolidStart or Analog site, run by each one's test
// file: an app as Nitro's "aws-lambda" preset builds it, with
// `buildCommand: "true"` standing in for the build, so what it would have made
// is made here. TanStack Start, also built by Nitro, has its own tests.

/** A framework whose apps Nitro builds. */
export interface NitroFramework {
  /** The component: `Nuxt`. */
  name: string;
  /** The component's file, in `aws/` and SST 4's fixtures: `nuxt`. */
  file: string;
  /** Where Nitro builds to, in the site's folder: `.output`. */
  output: string;
  /** The config file the base path is read from. */
  config: string;
  /** That config file, setting the base path. */
  base: (base: string) => string;
}

// What 4.x kept in the state and the V5 site doesn't: the command that built
// it
const BUILDER = "command:local:Command::WebBuilder";

// The base path a site routes its requests with, in its key-value store
const baseOf = (resource: (name: string) => any, site: string) =>
  JSON.parse(resource(`${site}KvKeys`).inputs.entries.metadata).base;

export function nitroSiteTests(f: NitroFramework) {
  const app = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), `sst-${f.file}-`)),
  );
  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(app, file)), { recursive: true });
    fs.writeFileSync(path.join(app, file), content);
  };
  const writeSite = (
    dir: string,
    options: {
      base?: string;
      streaming?: boolean;
      preset?: string;
      /** The config file the base path is in, or `false` for none. */
      config?: string | false;
      /** The Nitro version the build says it was made with. */
      nitro?: string;
      /** Other files in the site's folder. */
      files?: Record<string, string>;
    } = {},
  ) => {
    write(`${dir}/package.json`, JSON.stringify({ name: "web" }));
    if (options.config !== false)
      write(
        `${dir}/${options.config ?? f.config}`,
        options.base ? f.base(options.base) : "export default {};",
      );
    for (const [file, content] of Object.entries(options.files ?? {}))
      write(`${dir}/${file}`, content);
    write(
      `${dir}/${f.output}/nitro.json`,
      JSON.stringify({
        preset: options.preset ?? "aws-lambda",
        config: options.streaming ? { awsLambda: { streaming: true } } : {},
        ...(options.nitro && { versions: { nitro: options.nitro } }),
      }),
    );
    write(
      `${dir}/${f.output}/server/index.mjs`,
      "export const handler = async () => ({});",
    );
    write(`${dir}/${f.output}/public/favicon.ico`, "ico");
    write(`${dir}/${f.output}/public/_build/main-abc123.js`, "js");
    write(`${dir}/${f.output}/public/about/index.html`, "<html>About</html>");
    write(
      `${dir}/${f.output}/public/_server/index.html`,
      "<html>Server</html>",
    );
  };
  // The sites are given from the app's folder, which the tests run in
  writeSite("web");
  writeSite("docs", { base: "/docs" });
  writeSite("streaming", { streaming: true });
  // A SolidStart 2 app, which Nitro 3 builds, has its base path in Vite's
  // config and no app.config.ts
  const solidStart2 = (
    options = "",
  ) => `import { solidStart } from "@solidjs/start/config";
import { nitro } from "nitro/vite";
import { defineConfig } from "vite";

export default defineConfig({${options}
  plugins: [solidStart(), nitro({ preset: "aws-lambda" })],
});
`;
  if (f.name === "SolidStart")
    writeSite("v2", {
      config: false,
      nitro: "3.0.261211-rc",
      files: { "vite.config.ts": solidStart2(`\n  base: "/docs",`) },
    });
  const cwd = process.cwd();
  process.chdir(app);

  // SolidStart reads a SolidStart 2 app's Vite config with TypeScript, whose
  // first load holds up everything for longer than the mock waits for a
  // component's outputs
  if (f.name === "SolidStart")
    beforeAll(async () => {
      await import("typescript");
    });

  afterAll(() => {
    process.chdir(cwd);
    fs.rmSync(app, { recursive: true, force: true });
  });

  const streamingCase = (Site: any, opts: any) =>
    new Site("Web", { path: "streaming", buildCommand: "true" }, opts);

  // What every site with a server passes, with the framework's build
  ssrSiteSuite(
    {
      name: f.name,
      site: "Web",
      load: async () => ({
        original: (
          await import(`../../fixtures/v4/components/aws/${f.file}.ts`)
        )[f.name],
        v5: (await import(`../../../src/components/aws/${f.file}.ts`))[f.name],
      }),
      paths: { site: "web", based: "docs", app },
      alwaysServes: true,
      each: { unclaimed: [BUILDER], changed: [] },
      created: [],
    },
    {
      cases: ({ expected, resource }) => ({
        "with a streaming server": {
          create: streamingCase,
          // SST 4 didn't read Nitro's streaming for Analog
          ...(f.name === "Analog"
            ? expected({ changed: [["WebServerUseast1Url", ["invokeMode"]]] })
            : expected()),
        },
        ...(f.name === "SolidStart" && {
          "a SolidStart 2 app, with its base path in Vite's config": {
            create: (Site: any, opts: any) =>
              new Site("Web", { path: "v2", buildCommand: "true" }, opts),
            ...expected(),
            check: () => expect(baseOf(resource, "Web")).toBe("/docs"),
          },
        }),
      }),
      tests: ({ pulumi, Site, resource, names }) => {
        const server = () =>
          pulumi.graph().find((r) => r.name === "WebServerUseast1")!;

        it("builds its server from Nitro's output, streaming when Nitro says so", async () => {
          new (Site())("Web", { path: "streaming", buildCommand: "true" });
          await pulumi.settle();
          expect(server().build).toMatchObject({
            handler: "index.handler",
            bundle: path.join("streaming", f.output, "server"),
          });
          expect(resource("WebServerUseast1Url").inputs.invokeMode).toBe(
            "RESPONSE_STREAM",
          );
        });

        it("has no invalidation of versioned files, which Nitro's build doesn't have", async () => {
          new (Site())("Web", {
            path: "web",
            buildCommand: "true",
            invalidation: { paths: "versioned" },
          });
          await pulumi.settle();
          expect(
            names().filter((n) => n.startsWith("WebInvalidation")),
          ).toEqual([]);
        });

        it("refuses a build without Nitro's aws-lambda preset, saying where to set it", async () => {
          writeSite("node", { preset: "node-server" });
          const failures = await rejectionsOf(async () => {
            new (Site())("Web", { path: "node", buildCommand: "true" });
            await pulumi.settle();
          });
          expect(new Set(failures).size).toBe(1);
          const message = (failures[0] as Error).message;
          expect(message).toMatch(
            new RegExp(`No AWS-Lambda preset detected for ${f.name}`),
          );
          expect(message).toMatch(/preset: "aws-lambda"/);
          expect(message).toMatch(/Detected preset: "node-server"/);
          expect(names()).not.toContain("WebServerUseast1");
        });

        it("takes the preset's name in Nitro's other spelling", async () => {
          writeSite("snake", { preset: "aws_lambda" });
          new (Site())("Web", { path: "snake", buildCommand: "true" });
          await pulumi.settle();
          expect(names()).toContain("WebServerUseast1");
        });

        it("reads the base path from a config in another extension", async () => {
          writeSite("mjs", {
            base: "/docs",
            config: f.config.replace(/\.ts$/, ".mjs"),
          });
          const { Router } = await import("../../../src/components/aws/router");
          const failures = await rejectionsOf(async () => {
            new (Site())("Web", {
              path: "mjs",
              buildCommand: "true",
              router: { instance: new Router("Router"), path: "/docs" },
            });
            await pulumi.settle();
          });
          expect(failures).toEqual([]);
          expect(names()).toContain("WebServerUseast1");
        });

        if (f.name === "SolidStart") {
          it("reads the base path of a SolidStart 2 or 1 app as its Nitro build says", async () => {
            const files = {
              "app.config.ts": `export default defineConfig({ baseURL: "/old" });\n`,
              "vite.config.ts": solidStart2(`\n  base: "/new",`),
            };
            writeSite("both3", { config: false, nitro: "3.0.0", files });
            writeSite("both2", { config: false, nitro: "2.14.0", files });
            // Without the Nitro version, a vite.config that uses SolidStart
            writeSite("both", { config: false, files });
            for (const name of ["both3", "both2", "both"])
              new (Site())(name, { path: name, buildCommand: "true" });
            await pulumi.settle();
            expect(baseOf(resource, "both3")).toBe("/new");
            expect(baseOf(resource, "both2")).toBe("/old");
            expect(baseOf(resource, "both")).toBe("/new");
          });

          it("refuses a base in Vite's config that isn't a plain string, naming the file", async () => {
            writeSite("v2env", {
              config: false,
              nitro: "3.0.0",
              files: {
                "vite.config.mts": solidStart2(`\n  base: process.env.BASE,`),
              },
            });
            const failures = await rejectionsOf(async () => {
              new (Site())("Web", { path: "v2env", buildCommand: "true" });
              await pulumi.settle();
            });
            expect(new Set(failures).size).toBe(1);
            expect((failures[0] as Error).message).toMatch(
              /Vite's "base" in vite\.config\.mts, and it has to be a plain string/,
            );
            expect(names()).not.toContain("WebServerUseast1");
          });

          it("says where a SolidStart 2 app sets the preset", async () => {
            writeSite("v2node", {
              config: false,
              preset: "node-server",
              files: { "vite.config.ts": solidStart2() },
            });
            const failures = await rejectionsOf(async () => {
              new (Site())("Web", { path: "v2node", buildCommand: "true" });
              await pulumi.settle();
            });
            const message = (failures[0] as Error).message;
            expect(message).toMatch(/Add Nitro to your `vite\.config\.ts`/);
            expect(message).toMatch(/nitro\(\{ preset: "aws-lambda"/);
          });

          it("sends what's under _server to the server", async () => {
            // A site no other test has built, so its folder is still there
            writeSite("fresh");
            new (Site())("Web", { path: "fresh", buildCommand: "true" });
            await pulumi.settle();
            expect(
              fs.existsSync(
                path.join(app, "fresh", f.output, "public/_server"),
              ),
            ).toBe(false);
          });
        }
      },
    },
  );
}
