import os from "os";
import path from "path";
import * as pulumi from "@pulumi/pulumi";
import type { Target } from "./target";
import { sstPackage } from "./sst-package";

// The context, in a module of its own that imports none of the components,
// so the base classes and helpers that read it can import it without a cycle.
// `contract.ts` exports it with the rest of the contract.

/**
 * What the core gives the program: the app, the command, and where things are.
 */
export interface Context {
  /** The version of the program contract the core speaks. */
  contract: number;
  /** The app, as `app()` in `sst.config.ts` returned it, with its stage. */
  app: {
    name: string;
    stage: string;
    removal: "remove" | "retain" | "retain-all";
    protect: boolean;
    /**
     * Where the stage's state is kept. `pulumi` is a program Pulumi runs on
     * its own, outside SST's CLI: its state is in the stack's own backend.
     */
    home: "aws" | "cloudflare" | "local" | "pulumi";
    providers: Record<string, any>;
  };
  /**
   * Whether the program runs for `sst dev` or `sst pulumi dev`, or a command
   * run with `--dev`.
   */
  dev: boolean;
  /** The command the program runs for, like `deploy`, `diff` or `remove`. */
  command: string;
  /**
   * Whether the stage is moving to new components, in `sst migrate`. Each
   * component reports what its state map says about its parts then.
   */
  move: boolean;
  paths: {
    /** The app's folder, where `sst.config.ts` is. */
    root: string;
    /** The app's `.sst` folder. */
    work: string;
    /** The platform's folder, in `.sst`. */
    platform: string;
    /** SST's folder in the user's home. */
    home: string;
  };
  /**
   * Where the stage's cloud calls go, when it isn't the real cloud: its target
   * in `app()`. A package's check can turn itself on for its own target's
   * stages only.
   */
  target?: Target;
  /**
   * Whether the program runs under SST's mock, `mock()` from `sst/testing`, in a
   * test. The mock stands in for the engine and the core, and nothing is
   * deployed, so what only a real deploy needs, like checking that Docker can be
   * reached, is left out.
   */
  mock: boolean;
}

// Whether SST's mock runs the program, as it says once it's set up, under
// the core or as Pulumi runs a program on its own
let mocked = false;

/**
 * For SST's mock (`sst/testing`): the program runs under it from now on.
 * @internal
 */
export function runUnderMock() {
  mocked = true;
}

/**
 * What the core gives the program. It's a copy, so changing it changes nothing.
 *
 * A program Pulumi runs on its own, outside SST's CLI, has no core, and reads
 * the same from Pulumi: the app is the Pulumi project and the stage is the
 * stack, as they are under SST's CLI, so a component names what it creates
 * the same either way.
 */
export function context(): Context {
  return structuredClone(underCore() ? fromCore() : fromPulumi());
}

/** Whether SST's CLI runs the program, which gives it `$app` and `$cli`. */
export function underCore() {
  return typeof $cli !== "undefined";
}

function fromCore(): Context {
  return {
    contract: $cli.contract ?? 0,
    app: $app as Context["app"],
    dev: $dev,
    command: $cli.command,
    move: $cli.move === true,
    paths: $cli.paths,
    target: ($app as { targets?: Record<string, Target> }).targets?.[
      $app.stage
    ],
    mock: mocked,
  };
}

// No core speaks a version of the contract to a program Pulumi runs, and
// nothing moves it. Pulumi runs the program for a preview and a deploy;
// `pulumi refresh` and `pulumi destroy` don't run it. `sst pulumi dev` runs it with
// `pulumi up` (pkg/pulumidev), and says so in the environment it gives it, as
// `sst/pulumi` reads it: then it's a deploy in dev, as `sst dev` is for an SST
// app. The work folder is the one SST's CLI uses for a Pulumi project: `.sst`
// next to Pulumi.yaml. The platform's files a deploy reads are in the `sst`
// package (sdk/js/scripts/platform.ts), and `sst pulumi dev`'s stubs aren't:
// in `sst pulumi dev` they're in the copy of the platform the CLI puts in `.sst`.
function fromPulumi(): Context {
  const root = pulumi.getRootDirectory?.() || process.cwd();
  const work = path.join(root, ".sst");
  const pkg = sstPackage();
  const dev = process.env.SST_DEV === "true" && !!process.env.SST_SERVER;
  return {
    contract: 0,
    app: {
      name: pulumi.getProject(),
      stage: pulumi.getStack(),
      removal: "remove",
      protect: false,
      home: "pulumi",
      providers: {},
    },
    dev,
    // `sst pulumi dev` runs `pulumi up --skip-preview`, so a dev run is a deploy
    command: pulumi.runtime.isDryRun() ? "diff" : "deploy",
    move: false,
    paths: {
      root,
      work,
      platform:
        pkg && !dev
          ? path.join(pkg.dir, "platform")
          : path.join(work, "platform"),
      home: path.join(configDir(), "sst"),
    },
    mock: mocked,
  };
}

// Where SST's CLI keeps its own files (pkg/global), as Go's
// os.UserConfigDir finds the user's config folder
function configDir() {
  if (process.platform === "win32")
    return process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
  if (process.platform === "darwin")
    return path.join(os.homedir(), "Library", "Application Support");
  return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
}
