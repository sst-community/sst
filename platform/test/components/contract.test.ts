import { readFileSync } from "fs";
import path from "path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as aws from "@pulumi/aws";
import { RunError, getRootDirectory, output } from "@pulumi/pulumi";
import { mockPulumi } from "../helpers/graph";

const pulumi = mockPulumi({ app: "shop", stage: "dev" });

type Module = typeof import("../../src/components/parts-component");
type Contract = typeof import("../../src/components/contract");

// The program contract, as a component in a package uses it: what it reports
// is in the record the core reads, and it never names an output.
describe("The program contract", () => {
  let component: Module["component"];
  let context: Contract["context"];

  beforeAll(async () => {
    ({ component } = await import("../../src/components/parts-component"));
    ({ context } = await import("../../src/components/contract"));
  });

  beforeEach(() => pulumi.reset());

  // Something to link to
  function defineStore() {
    const parts = { bucket: aws.s3.Bucket };
    return class Store extends component("acme:index:Store", parts) {
      constructor(name: string) {
        super(name);
        this.part("bucket", {});
      }
      link() {
        return { properties: { name: this.nodes.bucket.bucket } };
      }
    };
  }

  it("gives the program the context", () => {
    expect(context()).toMatchObject({
      contract: 1,
      app: { name: "shop", stage: "dev" },
      dev: false,
      command: "deploy",
    });
    expect(context().paths.root).toBe("/");
    expect(context().target).toBeUndefined();
  });

  // A program Pulumi runs on its own has no $app, $cli or $dev
  function withoutCore<T>(callback: () => T): T {
    const globals = globalThis as any;
    const saved = {
      $app: globals.$app,
      $cli: globals.$cli,
      $dev: globals.$dev,
    };
    for (const key of Object.keys(saved)) delete globals[key];
    try {
      return callback();
    } finally {
      Object.assign(globals, saved);
    }
  }

  it("reads the context from Pulumi when SST's CLI doesn't run the program", async () => {
    const { prefixName } = await import("../../src/components/naming");
    // The mock's project and stack
    const read = withoutCore(() => ({
      context: context(),
      name: prefixName(64, "Api"),
    }));
    expect(read.context).toEqual({
      contract: 0,
      app: {
        name: "project",
        stage: "stack",
        removal: "remove",
        protect: false,
        home: "pulumi",
        providers: {},
      },
      dev: false,
      command: "deploy",
      move: false,
      // Where Pulumi.yaml is, which Pulumi's mocks call "rootDirectory"
      paths: {
        root: getRootDirectory(),
        work: path.join(getRootDirectory(), ".sst"),
        platform: path.join(getRootDirectory(), ".sst", "platform"),
        home: expect.stringMatching(/sst$/),
      },
      // As this test runs it
      mock: true,
    });
    // Named as SST's CLI names it, from the app and the stage
    expect(read.name).toBe("project-stack-Api");
    expect(prefixName(64, "Api")).toBe("shop-dev-Api");
  });

  it("reads `sst dev` from the environment it gives `pulumi up`", () => {
    const saved = {
      SST_DEV: process.env.SST_DEV,
      SST_SERVER: process.env.SST_SERVER,
    };
    const read = (env: Partial<typeof saved>) => {
      Object.assign(process.env, { SST_DEV: "", SST_SERVER: "", ...env });
      try {
        return withoutCore(() => context());
      } finally {
        for (const [key, value] of Object.entries(saved))
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
      }
    };
    const dev = read({ SST_DEV: "true", SST_SERVER: "http://127.0.0.1:13557" });
    expect(dev.dev).toBe(true);
    expect(dev.command).toBe("deploy");
    // The stubs are in the copy of the platform `sst dev` makes
    expect(dev.paths.platform).toBe(
      path.join(getRootDirectory(), ".sst", "platform"),
    );
    // Both are set by `sst dev`, and a shell's SST_DEV alone isn't it
    expect(read({ SST_DEV: "true" }).dev).toBe(false);
    expect(read({ SST_SERVER: "http://127.0.0.1:13557" }).dev).toBe(false);
  });

  it("shows a VisibleError without its stack trace under Pulumi", async () => {
    const { VisibleError } = await import("../../src/components/error");
    // Pulumi prints the message alone for its own RunError, as SST's CLI
    // prints a VisibleError
    const plain = withoutCore(() => new VisibleError("Give it a handler."));
    expect(RunError.isInstance(plain)).toBe(true);
    expect(plain.message).toBe("Give it a handler.");
    expect(plain).toBeInstanceOf(Error);
    // SST's CLI parses its own, so it's left as it was
    expect(RunError.isInstance(new VisibleError("Give it a handler."))).toBe(
      false,
    );
  });

  it("gives the program its stage's target", () => {
    const app = (globalThis as any).$app;
    const emulator = { name: "emulator", endpoint: "http://127.0.0.1:4566" };
    app.targets = { dev: emulator, other: { name: "other" } };
    try {
      expect(context().target).toEqual(emulator);
    } finally {
      delete app.targets;
    }
  });

  // The record the core's test reads (pkg/project/report_test.go), so the two
  // sides agree on it
  const record = JSON.parse(
    readFileSync(
      path.join(__dirname, "../../../testdata/contract/report-v1.json"),
      "utf8",
    ),
  );

  it("reports what the core reads, with the contract's version", async () => {
    const Store = defineStore();
    const store = new Store("Docs");
    const parts = { bucket: aws.s3.Bucket };
    class Site extends component("acme:index:Site", parts) {
      constructor(name: string) {
        super(name);
        const bucket = this.part("bucket", {});
        this.report({
          function: { handler: "src/server.handler", dev: true },
          dev: {
            command: "npm run dev",
            directory: "web",
            link: [store],
            environment: { MODE: "local" },
          },
          task: { command: "node seed.js", directory: "scripts" },
          tunnel: {
            ip: "10.0.0.1",
            username: "ec2-user",
            privateKey: "key",
            subnets: ["10.0.0.0/16"],
          },
          hint: bucket.bucket.apply((b) => `https://${b}.example.com`),
        });
      }
    }
    new Site("Web");
    await pulumi.settle();

    expect(pulumi.outputsOf("Web")).toEqual({ _sst: record });
  });

  it("adds the record to the outputs the component registers", async () => {
    const parts = { bucket: aws.s3.Bucket };
    class Site extends component("acme:index:Site", parts) {
      constructor(name: string) {
        super(name);
        this.part("bucket", {});
        this.report({ hint: "https://old.example.com" });
        this.report({ dev: { command: "npm run dev", autostart: false } });
        // given again, it replaces the first
        this.report({ hint: "https://example.com" });
        this.registerOutputs({ url: "https://example.com" });
      }
    }
    new Site("Web");
    await pulumi.settle();

    expect(pulumi.outputsOf("Web")).toEqual({
      url: "https://example.com",
      _sst: {
        contract: 1,
        hint: "https://example.com",
        dev: { command: "npm run dev", autostart: false, links: [] },
      },
    });
  });

  it("writes no record when nothing is reported", async () => {
    const parts = { bucket: aws.s3.Bucket };
    class Site extends component("acme:index:Site", parts) {
      constructor(name: string) {
        super(name);
        this.part("bucket", {});
        this.report({ hint: undefined });
      }
    }
    new Site("Web");
    await pulumi.settle();

    expect(pulumi.outputsOf("Web")).toEqual({});
  });

  it("says when it's told something SST doesn't read", () => {
    const parts = { bucket: aws.s3.Bucket };
    class Site extends component("acme:index:Site", parts) {
      constructor(name: string) {
        super(name);
        this.report({ functions: { handler: "index.handler" } } as any);
      }
    }
    expect(() => new Site("Web")).toThrow(
      'The "Web" component (acme.index.Site) reported "functions", which SST doesn\'t read. It reads "function", "dev", "task", "tunnel", "hint", "webFunction".',
    );
  });

  // As one Output, a secret anywhere in the outputs would hide the report
  it("says when the outputs it registers are one Output", () => {
    const parts = { bucket: aws.s3.Bucket };
    class Site extends component("acme:index:Site", parts) {
      constructor(name: string) {
        super(name);
        this.report({ hint: "https://example.com" });
        this.registerOutputs(output({ url: "https://example.com" }));
      }
    }
    expect(() => new Site("Web")).toThrow(
      'The "Web" component (acme.index.Site) reported to SST, and registers its outputs as one Output. Pass registerOutputs() an object, with an Output for each value that needs one.',
    );
  });

  it("says when a report comes after the outputs are registered", () => {
    const parts = { bucket: aws.s3.Bucket };
    class Site extends component("acme:index:Site", parts) {
      constructor(name: string) {
        super(name);
        this.registerOutputs({});
        this.report({ hint: "https://example.com" });
      }
    }
    expect(() => new Site("Web")).toThrow(
      'The "Web" component (acme.index.Site) reported to SST after it registered its outputs. Call report() before registerOutputs(), in its constructor.',
    );
  });

  // The CLI speaks to the components in the version their package.json
  // declares. A merge of main into v5 that took main's, 0, would have the CLI
  // run them as SST 4's, and nothing else would fail.
  it("is the version the platform's package.json declares", async () => {
    const { contractVersion } = await import("../../src/components/contract");
    const manifest = JSON.parse(
      readFileSync(path.join(__dirname, "../../package.json"), "utf8"),
    );
    expect(manifest.sst.contract).toBe(contractVersion);
  });
});
