import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Adapter, Builder } from "@sveltejs/kit";
const __dirname = fileURLToPath(new URL(".", import.meta.url));

export interface AdapterOptions {
  /**
   * Stream responses from the Lambda function, so the page's HTML and any
   * promises a `load` function returns without awaiting reach the browser
   * as they're ready. `sst.aws.SvelteKit` reads this and sets up the function
   * URL for streaming.
   * @default false
   */
  streaming?: boolean;
}

export default function (options: AdapterOptions = {}): Adapter {
  return {
    name: "svelte-kit-sst",
    async adapt(builder: Builder) {
      const out = path.join(".svelte-kit", "svelte-kit-sst");
      const clientDir = path.join(out, "client");
      const serverDir = path.join(out, "server");
      const prerenderedDir = path.join(out, "prerendered");

      // Cleanup output folder
      fs.rmSync(out, { force: true, recursive: true });
      fs.mkdirSync(clientDir, { recursive: true });
      fs.mkdirSync(prerenderedDir, { recursive: true });

      // Create static output
      builder.log.minor("Copying assets...");
      builder.writeClient(clientDir);
      const prerenderedFiles = builder.writePrerendered(prerenderedDir);

      // Create Lambda function. Both branches leave a `server.js` in the server
      // folder that exports `server`, which is all the Lambda handler imports.
      builder.log.minor("Generating server function...");
      if (typeof builder.generateServerInstance === "function") {
        // SvelteKit 3 writes the server instance next to its own server output.
        // Generate it there, then copy everything over.
        const kitServerDir = builder.getServerDirectory();
        builder.generateServerInstance(path.join(kitServerDir, "server.js"));
        builder.copy(kitServerDir, serverDir);
      } else {
        // SvelteKit 2 has no `generateServerInstance`. Copy the server output
        // and build the instance from the `Server` class and manifest it wrote.
        // Install Kit 2's polyfills first, as the handler did before Kit 3:
        // they set `crypto` and `File` on Node versions that lack them.
        builder.writeServer(serverDir);
        fs.writeFileSync(
          path.join(serverDir, "server.js"),
          [
            `import { installPolyfills } from "@sveltejs/kit/node/polyfills";`,
            `import { Server } from "./index.js";`,
            `import { manifest } from "./manifest.js";`,
            ``,
            `installPolyfills();`,
            ``,
            `export const server = new Server(manifest);`,
            ``,
          ].join("\n")
        );
      }
      // copy over handler files in server handler folder
      builder.copy(
        path.join(__dirname, "handler"),
        path.join(serverDir, "lambda-handler")
      );
      // save a list of files in server handler folder
      fs.writeFileSync(
        path.join(serverDir, "lambda-handler", "prerendered-file-list.js"),
        `export default ${JSON.stringify(prerenderedFiles)}`
      );
      if (builder.hasServerInstrumentationFile?.()) {
        instrument(builder, serverDir);
      }
      // sst.aws.SvelteKit reads this to pick the handler
      fs.writeFileSync(
        path.join(out, "adapter.json"),
        JSON.stringify({ streaming: options.streaming === true })
      );
    },

    supports: {
      // The function only contains the server code and prerendered pages. The
      // client assets are served from S3, so `read` can't open them.
      read: ({ route }) => {
        throw new Error(
          `svelte-kit-sst doesn't support \`read\` from '$app/server' (used by ${route.id}). ` +
            "Client assets are served from S3 and aren't included in the Lambda function."
        );
      },
      // Both handlers are wrapped so `instrumentation.server.js` runs first.
      instrumentation: () => true,
    },
  };
}

// Makes each handler import `instrumentation.server.js` before the app. Kit
// moves the handler to `<name>-start.js` and writes a module in its place
// that imports the instrumentation, then imports the handler with `await
// import()`. SST bundles that module into one file; esbuild keeps the order.
function instrument(builder: Builder, serverDir: string) {
  const handlerDir = path.join(serverDir, "lambda-handler");
  // SvelteKit 3 sets the app's env (`$app/env/private`) from this module
  // before the instrumentation runs. SvelteKit 2 has no such step.
  const initializer =
    typeof builder.createInstrumentationInitializer === "function"
      ? builder.createInstrumentationInitializer({
          outputDirectory: handlerDir,
          serverDirectory: serverDir,
        })
      : undefined;
  for (const name of ["index", "stream"]) {
    builder.instrument({
      entrypoint: path.join(handlerDir, `${name}.js`),
      instrumentation: path.join(serverDir, "instrumentation.server.js"),
      start: path.join(handlerDir, `${name}-start.js`),
      // SvelteKit 2 has no initializer argument and ignores it.
      initializer: initializer!,
      module: { exports: ["handler"] },
    });
  }
}
