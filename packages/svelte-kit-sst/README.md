# svelte-kit-sst

This adapter allows SvelteKit to deploy your SSR site to [AWS](https://aws.amazon.com/). It's the sst-community build of SST's `svelte-kit-sst`, published as `@sst-community/svelte-kit-sst`.

## Installation

Install it under the name `svelte-kit-sst`, so `import adapter from "svelte-kit-sst"` keeps working.

```bash
npm install svelte-kit-sst@npm:@sst-community/svelte-kit-sst
# pnpm add svelte-kit-sst@npm:@sst-community/svelte-kit-sst
# bun add svelte-kit-sst@npm:@sst-community/svelte-kit-sst
# yarn add svelte-kit-sst@npm:@sst-community/svelte-kit-sst
```

To switch an existing project, change its dependency to `"svelte-kit-sst": "npm:@sst-community/svelte-kit-sst@<version>"` and reinstall.

One package works with SvelteKit 2 and 3. It's tested with 2.70.4 and 3.5.0.

### SvelteKit 3

SvelteKit 3 keeps its configuration in `vite.config.ts`. Add the adapter to the `sveltekit()` plugin.

```diff
+ import adapter from "svelte-kit-sst";
  import { sveltekit } from "@sveltejs/kit/vite";
  import { defineConfig } from "vite";

  export default defineConfig({
    plugins: [
      sveltekit({
+       adapter: adapter(),
      }),
    ],
  });
```

SvelteKit 3 itself requires Node 22.17 or newer.

### SvelteKit 2

SvelteKit 2 reads the adapter from `svelte.config.js`. The install and the import are the same.

```diff
+ import adapter from "svelte-kit-sst";
  import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";

  const config = {
    preprocess: vitePreprocess(),
    kit: {
+     adapter: adapter(),
    },
  };

  export default config;
```

## Streaming

Set `streaming` to stream responses from the Lambda function. The page's HTML is sent right away, and the promises a `load` function returns without awaiting are sent as they resolve.

SvelteKit 3 takes it in the `sveltekit()` plugin in `vite.config.ts`:

```js
sveltekit({
  adapter: adapter({ streaming: true }),
});
```

SvelteKit 2 takes it in `kit.adapter` in `svelte.config.js`:

```js
export default {
  kit: {
    adapter: adapter({ streaming: true }),
  },
};
```

`sst.aws.SvelteKit` reads the option and sets up the function URL for [response streaming](https://docs.aws.amazon.com/lambda/latest/dg/configuration-response-streaming.html). It's off by default.

The option needs a version of the `sst` CLI that reads it. With an older CLI the function URL isn't set up for streaming, and the option is ignored without a message. An older adapter (3.0.1 and earlier) ignores the option too.

Turning streaming on or off changes the function URL's invoke mode. In testing, Lambda kept using the old mode for about 20 seconds after the deploy finished, and requests in that window came back empty or as the handler's raw result. A deploy that keeps the mode the same isn't affected.

## Client address

In a route, `getClientAddress()` returns the visitor's IP address when requests come through CloudFront. It's read from the `CloudFront-Viewer-Address` header, which CloudFront sets and replaces when a client sends its own. `X-Forwarded-For` isn't used, because CloudFront passes on whatever the client sent in it. Without that header, it's the source IP of the request.

Only trust it when requests reach the function through CloudFront. The server function's URL is public unless the site's `protection` is `"oac"` or `"oac-with-edge-signing"`, and anyone who has the URL can send their own `CloudFront-Viewer-Address`. If you use the address for rate limiting or to allow or block clients, set `protection` on the `sst.aws.SvelteKit` component, or on the `sst.aws.Router` if the site is served through one (the component refuses its own `protection` then).

If another CDN sits in front of CloudFront, such as Cloudflare or Fastly, the address is that CDN's, as it was CloudFront's before. Read the header that CDN sets instead, such as `CF-Connecting-IP`, from `event.request.headers` in your route.

## Reading files with `read`

`read` from `$app/server` opens a file that server code imports, such as a text file or an image.

```ts
// src/routes/data/+server.ts
import { read } from "$app/server";
import data from "./data.txt?url";

export const GET = () => read(data);
```

The adapter asks SvelteKit which files `read` can open (`builder.findServerAssets`), copies them into `.svelte-kit/svelte-kit-sst/server-assets`, and `sst.aws.SvelteKit` puts that folder in the server function. These are the files imported by `+server`, `+page.server`, `+page`, `+layout.server`, `+layout` and hooks files, and they add to the function's size. Files under Vite's inline limit (4 KB by default) become `data:` URLs and aren't copied. SvelteKit 3.2.0 and later also count files imported through dynamic imports, remote functions and param matchers; SvelteKit 2 and earlier 3.x versions don't, and `read` reports "Asset does not exist" for those.

This works with SvelteKit 2 and 3. It needs the `sst` CLI 4.28.0 or later, which copies the folder. With an older CLI the build passes, but the files aren't in the function: a route that calls `read` fails with an `ENOENT` error for the file, and CloudFront returns a 502.

## Instrumentation

`src/instrumentation.server.ts` runs before any of the app's code, so it can set up [OpenTelemetry](https://opentelemetry.io/) before SvelteKit and your routes load. SvelteKit 3 builds the file whenever it exists. SvelteKit 2 (2.31 or later) builds it behind `kit.experimental.instrumentation.server`.

To get SvelteKit's own spans (`sveltekit.handle.root`, `sveltekit.load`, form actions and remote functions), turn on tracing and install `@opentelemetry/api`. In SvelteKit 3 that's `tracing: { server: true }` in the `sveltekit()` plugin; in SvelteKit 2 it's `kit.experimental.tracing.server`.

```js
sveltekit({
  adapter: adapter(),
  tracing: { server: true },
});
```

```ts title="src/instrumentation.server.ts"
import { startNodeSdk } from "@opentelemetry/sdk-node";
import { ConsoleSpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { UndiciInstrumentation } from "@opentelemetry/instrumentation-undici";

startNodeSdk({
  resourceAttributes: { "service.name": "my-app" },
  spanProcessors: [new SimpleSpanProcessor({ exporter: new ConsoleSpanExporter() })],
  instrumentations: [new UndiciInstrumentation()],
});
```

The adapter makes both handlers (`index.js` and `stream.js`) import the instrumentation first and the app after it, with SvelteKit's `builder.instrument`. The handler names stay the same, so `sst.aws.SvelteKit` needs no change. In SvelteKit 3, `$app/env/private` is already set when the instrumentation runs. In SvelteKit 2, `$env/dynamic/private` is not set yet at that point; read `process.env` instead.

`sst` bundles the function into one file, and that sets some limits:

- Spans you create with `@opentelemetry/api`, and SvelteKit's spans, work. The bundle has one copy of `@opentelemetry/api`, shared by the instrumentation and the app.
- `fetch` is traced with `@opentelemetry/instrumentation-undici`, because undici reports requests through `diagnostics_channel` instead of being patched.
- Instrumentations that patch a module when it's loaded, such as `@opentelemetry/instrumentation-pg`, can't patch npm packages, because the packages are inside the bundle. Keeping a package out of the bundle with `nodejs.install` doesn't help: esbuild moves its `import` to the top of the bundle, so it loads before the instrumentation runs.
- The same goes for built-in modules the app loads with `import`, such as `node:http`, even with `import-in-the-middle`. In testing, `@opentelemetry/instrumentation-http` recorded a span for a request made through `require("node:http")`, and none for one made through `import http from "node:http"`.
- Exporting spans over the network (OTLP) hasn't been tested. Lambda freezes the function after it responds, so spans an exporter sends in the background can be delayed until the next request, or lost.
