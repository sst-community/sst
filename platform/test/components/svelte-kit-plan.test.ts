import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as pulumi from "@pulumi/pulumi";

// @ts-ignore
global.$app = { name: "app", stage: "test", providers: {} };
// @ts-ignore
global.$dev = false;
// @ts-ignore
global.$cli = { command: "deploy", paths: { root: process.cwd() } };

pulumi.runtime.setMocks(
  {
    newResource: (args) => ({ id: args.name + "_id", state: {} }),
    call: () => ({}),
  },
  "app",
  "test",
  false,
);

const settled = <T>(value: pulumi.Output<T>) =>
  new Promise<T>((resolve) => value.apply(resolve));

let tmp: string;
let buildPlan: (outputPath: pulumi.Output<string>) => pulumi.Output<any>;

// Writes what the adapter leaves in `.svelte-kit/svelte-kit-sst`.
function app(name: string, { serverAssets }: { serverAssets: boolean }) {
  const dir = path.join(tmp, name);
  const out = path.join(dir, ".svelte-kit", "svelte-kit-sst");
  fs.mkdirSync(path.join(out, "server"), { recursive: true });
  fs.mkdirSync(path.join(out, "prerendered"), { recursive: true });
  fs.writeFileSync(
    path.join(out, "server", "manifest.js"),
    'app_dir: "_app",\napp_path: "_app",\n',
  );
  if (serverAssets) {
    const assets = path.join(out, "server-assets", "_app", "immutable", "assets");
    fs.mkdirSync(assets, { recursive: true });
    fs.writeFileSync(path.join(assets, "data.abc.txt"), "hello");
  }
  return dir;
}

describe("SvelteKit plan", () => {
  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "svelte-kit-plan-"));
    const { SvelteKit } = await import("../../src/components/aws/svelte-kit");
    buildPlan = (SvelteKit.prototype as any).buildPlan;
  });

  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it("copies only the prerendered folder when the adapter wrote no server assets", async () => {
    const dir = app("plain", { serverAssets: false });
    const plan = await settled(buildPlan(pulumi.output(dir)));
    expect(plan.server.copyFiles).toEqual([
      {
        from: path.join(dir, ".svelte-kit", "svelte-kit-sst", "prerendered"),
        to: "prerendered",
      },
    ]);
  });

  it("copies the server assets into the function when the adapter wrote them", async () => {
    const dir = app("reads", { serverAssets: true });
    const plan = await settled(buildPlan(pulumi.output(dir)));
    expect(plan.server.copyFiles).toEqual([
      {
        from: path.join(dir, ".svelte-kit", "svelte-kit-sst", "prerendered"),
        to: "prerendered",
      },
      {
        from: path.join(dir, ".svelte-kit", "svelte-kit-sst", "server-assets"),
        to: "server-assets",
      },
    ]);
  });
});
