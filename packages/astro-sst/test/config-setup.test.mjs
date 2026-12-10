// Calls the adapter's `astro:config:setup` hook with the `image` settings an
// app can have, as Astro would. Needs no build of an Astro app.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import createIntegration from "../dist/adapter.js";

const SHARP = "astro/assets/services/sharp";
const NOOP = "astro/assets/services/noop";

/**
 * Runs the hook for a config with these overrides and returns the changes the
 * adapter asked Astro to make to its `image` settings, if any.
 */
function setup({
  image = {},
  output = "server",
  site = "https://example.test",
} = {}) {
  const config = {
    output,
    site,
    build: { assets: "_astro" },
    vite: { build: {} },
    image: {
      service: { entrypoint: SHARP, config: {} },
      remotePatterns: [],
      domains: [],
      ...image,
    },
  };
  const updates = [];
  createIntegration().hooks["astro:config:setup"]({
    config,
    updateConfig: (update) => updates.push(update),
  });
  return updates.map((u) => u.image).filter(Boolean);
}

const ownAssets = [
  {
    protocol: "https:",
    hostname: "example.test",
    port: "",
    pathname: "_astro/**",
  },
];

describe("image service and the site's own assets", () => {
  it("allows the site's own assets when sharp is the service", () => {
    assert.deepEqual(setup(), [{ remotePatterns: ownAssets }]);
  });

  it("changes nothing for another service", () => {
    const image = { service: { entrypoint: "./my-service.ts" } };
    assert.deepEqual(setup({ image }), []);
  });

  it("changes nothing when the app lists its own remote patterns or domains", () => {
    const patterns = { remotePatterns: [{ hostname: "cdn.example.test" }] };
    assert.deepEqual(setup({ image: patterns }), []);
    assert.deepEqual(setup({ image: { domains: ["cdn.example.test"] } }), []);
  });

  it("changes nothing for a static site, or without a site", () => {
    assert.deepEqual(setup({ output: "static" }), []);
    // `null`, not `undefined`, which would use the helper's default site
    assert.deepEqual(setup({ site: null }), []);
  });

  // Astro 7.4 lets `image.service` have a service for prerendered pages and
  // another for on-demand pages. Only the second one runs in the function.
  describe("with separate build and runtime services (Astro 7.4 and later)", () => {
    const split = (build, runtime) => ({
      service: {
        build: { entrypoint: build },
        runtime: { entrypoint: runtime },
      },
    });

    it("does not fail", () => {
      assert.doesNotThrow(() => setup({ image: split(SHARP, NOOP) }));
    });

    it("allows the site's own assets when the runtime service is sharp", () => {
      assert.deepEqual(setup({ image: split(NOOP, SHARP) }), [
        { remotePatterns: ownAssets },
      ]);
    });

    it("changes nothing when only the build service is sharp", () => {
      assert.deepEqual(setup({ image: split(SHARP, NOOP) }), []);
    });

    it("does not fail, and changes nothing, without a runtime service", () => {
      const service = { build: { entrypoint: SHARP } };
      assert.deepEqual(setup({ image: { service } }), []);
    });

    it("does not fail, and changes nothing, when the runtime service isn't an object", () => {
      for (const runtime of [null, "sharp", {}]) {
        const service = { build: { entrypoint: SHARP }, runtime };
        assert.deepEqual(setup({ image: { service } }), [], JSON.stringify(runtime));
      }
    });
  });

  it("does not fail when the service has no entrypoint", () => {
    assert.doesNotThrow(() => setup({ image: { service: {} } }));
    assert.deepEqual(setup({ image: { service: {} } }), []);
  });
});
