import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as pulumi from "@pulumi/pulumi";

// Suppress Pulumi "Trace events are unavailable" errors in test environment
process.on("unhandledRejection", (err: any) => {
  if (err?.code === "ERR_TRACE_EVENTS_UNAVAILABLE") return;
  throw err;
});

// What the hooks ask the CLI for, and what it answers
const calls: { method: string; args: any }[] = [];
let answer: any = {};
vi.mock("../../src/components/rpc/rpc", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    rpc: {
      ...actual.rpc,
      call: async (method: string, args: any) => {
        calls.push({ method, args });
        return answer;
      },
    },
  };
});

// The hooks are there under SST's CLI, which serves the release. Pulumi's
// mock monitor can't register a hook, so here it takes them as registered.
process.env.SST_SERVER = "http://localhost:13557";
function acceptHooks() {
  const monitor: any = (pulumi.runtime as any).getMonitor();
  monitor.registerResourceHook = (_req: any, callback: any) =>
    callback(null, {});
}

// @ts-ignore
global.$app = { name: "app", stage: "test" };
global.$util = pulumi;
// @ts-ignore
global.$cli = { state: { version: {} } };

// The resource options and the resources, by name
const options = new Map<string, pulumi.CustomResourceOptions>();
const resources = new Map<string, pulumi.runtime.MockResourceArgs>();

function resolveOutput<T>(value: pulumi.Output<T>) {
  return new Promise<T>((resolve) => {
    value.apply((resolved) => {
      resolve(resolved);
      return resolved;
    });
  });
}

function namesOf(resources: pulumi.Input<pulumi.Resource>[] | undefined) {
  return (resources ?? []).map((r) => (r as any).__name as string);
}

function ofType(type: string, prefix: string) {
  return [...resources.values()]
    .filter((r) => r.type === type && r.name.startsWith(prefix))
    .map((r) => r.name)
    .sort();
}

// Runs a resource's beforeCreate hooks as Pulumi would, right before it's
// created, with the inputs it's created with
async function beforeCreate(name: string) {
  const hooks = options.get(name)?.hooks?.beforeCreate ?? [];
  const resource = resources.get(name)!;
  for (const hook of hooks) {
    const fn = typeof hook === "function" ? hook : hook.callback;
    await fn({
      urn: `urn:${name}`,
      id: "",
      name,
      type: resource.type,
      newInputs: resource.inputs,
    });
  }
  return hooks.length;
}

describe("Vpc nat switch", () => {
  let Vpc: typeof import("../../src/components/aws/vpc").Vpc;

  beforeAll(async () => {
    await pulumi.runtime.setMocks(
      {
        newResource(args) {
          resources.set(args.name, args);
          return { id: args.id || `${args.name}_id`, state: args.inputs };
        },
        call(args) {
          if (args.token === "aws:index/getAvailabilityZones:getAvailabilityZones")
            return { names: ["us-east-2a", "us-east-2b"] };
          if (args.token === "aws:index/getPartition:getPartition")
            return { partition: "aws" };
          if (args.token === "aws:index/getRegion:getRegion")
            return { region: "us-east-2", name: "us-east-2" };
          if (args.token === "aws:ec2/getAmi:getAmi") return { id: "ami-123" };
          if (args.token === "aws:iam/getPolicyDocument:getPolicyDocument")
            return { json: JSON.stringify(args.inputs) };
          return args.inputs;
        },
      },
      "project",
      "stack",
      false,
    );
    acceptHooks();
    await pulumi.runtime.runInPulumiStack(async () => {
      pulumi.runtime.registerStackTransformation((args) => {
        options.set(args.name, args.opts as pulumi.CustomResourceOptions);
        return undefined;
      });
      Vpc = (await import("../../src/components/aws/vpc")).Vpc;
      return {};
    });
  });

  beforeEach(() => {
    calls.length = 0;
    answer = {};
  });

  // Each NAT gateway takes its address only after it's freed from the NAT
  // instance a VPC switching from "ec2" had
  it("frees each NAT gateway's address right before the gateway is created", async () => {
    const vpc = new Vpc("Managed", { nat: "managed" });
    await resolveOutput(vpc.nodes.natGateways);
    await vi.waitFor(() =>
      expect(resources.has("ManagedNatGateway2")).toBe(true),
    );

    for (const [i, gateway] of ["ManagedNatGateway1", "ManagedNatGateway2"].entries()) {
      calls.length = 0;
      expect(await beforeCreate(gateway)).toBe(1);
      expect(calls).toEqual([
        {
          method: "Aws.NatAddressRelease.Release",
          args: {
            vpcId: "ManagedVpc_id",
            allocationIds: [`ManagedElasticIp${i + 1}_id`],
            natType: "managed",
            region: "us-east-2",
          },
        },
      ]);
    }
  });

  // Each NAT instance takes its address after the private subnet in its AZ
  // routes to it, and after the NAT gateway a VPC switching from "managed"
  // had is deleted, which the hook does
  it("associates each NAT instance's address after its AZ routes to it, and frees the address first", async () => {
    const vpc = new Vpc("Ec2", { nat: "ec2" });
    await resolveOutput(vpc.nodes.natInstances);
    await vi.waitFor(() =>
      expect(resources.has("Ec2NatInstanceEipAssociation2")).toBe(true),
    );

    for (const i of [1, 2]) {
      const association = `Ec2NatInstanceEipAssociation${i}`;
      expect(namesOf(options.get(association)?.dependsOn as any)).toEqual([
        `Ec2PrivateRouteTable${i}`,
      ]);
      expect(resources.get(association)?.inputs).toMatchObject({
        instanceId: `Ec2NatInstance${i}_id`,
        allocationId: `Ec2ElasticIp${i}_id`,
      });

      calls.length = 0;
      expect(await beforeCreate(association)).toBe(1);
      expect(calls).toEqual([
        {
          method: "Aws.NatAddressRelease.Release",
          args: {
            vpcId: "Ec2Vpc_id",
            allocationIds: [`Ec2ElasticIp${i}_id`],
            natType: "ec2",
            region: "us-east-2",
          },
        },
      ]);
    }
  });

  // A hook adds nothing to the state but its name: an existing VPC that
  // isn't switching has nothing to change on upgrade
  it("adds no resource for the release", async () => {
    const vpc = new Vpc("Nothing", { nat: "ec2" });
    await resolveOutput(vpc.nodes.natInstances);
    await vi.waitFor(() =>
      expect(resources.has("NothingNatInstanceEipAssociation2")).toBe(true),
    );

    expect(
      [...resources.values()].filter(
        (r) =>
          r.name.startsWith("Nothing") &&
          (r.name.includes("Release") || r.type.startsWith("pulumi-nodejs:")),
      ),
    ).toEqual([]);
  });

  // When the release can't look the addresses up, the user is told why
  it("shows the release's warning", async () => {
    const vpc = new Vpc("Warns", { nat: "managed" });
    await resolveOutput(vpc.nodes.natGateways);
    await vi.waitFor(() =>
      expect(resources.has("WarnsNatGateway1")).toBe(true),
    );

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    answer = { warning: "Couldn't look up the NAT Elastic IPs" };
    await beforeCreate("WarnsNatGateway1");
    expect(warn).toHaveBeenCalledWith(
      "Warns: Couldn't look up the NAT Elastic IPs",
    );
    warn.mockRestore();
  });

  // Both kinds use the same Elastic IPs, under the names they always had, so
  // a VPC keeps its public addresses on upgrade and across a switch
  it("keeps the Elastic IPs' names", async () => {
    const vpc = new Vpc("Names", { nat: "managed" });
    await resolveOutput(vpc.nodes.elasticIps);

    await vi.waitFor(() =>
      expect(ofType("aws:ec2/eip:Eip", "Names")).toEqual([
        "NamesElasticIp1",
        "NamesElasticIp2",
      ]),
    );
  });

  // With Elastic IPs of your own, it releases those
  it("releases the Elastic IPs given in nat.ip", async () => {
    const vpc = new Vpc("OwnIps", {
      nat: { type: "managed", ip: ["eipalloc-own1", "eipalloc-own2"] },
    });
    await resolveOutput(vpc.nodes.natGateways);
    await vi.waitFor(() =>
      expect(resources.has("OwnIpsNatGateway2")).toBe(true),
    );

    await beforeCreate("OwnIpsNatGateway1");
    await beforeCreate("OwnIpsNatGateway2");
    expect(calls.map((c) => c.args.allocationIds)).toEqual([
      ["eipalloc-own1"],
      ["eipalloc-own2"],
    ]);
    // Read by their IDs, not created
    expect(resources.get("OwnIpsElasticIp1")?.id).toBe("eipalloc-own1");
    expect(resources.get("OwnIpsElasticIp2")?.id).toBe("eipalloc-own2");
  });

  it("has no hooks without a NAT", async () => {
    const vpc = new Vpc("NoNat");
    await resolveOutput(vpc.nodes.privateSubnets);

    expect(
      [...options.entries()].filter(
        ([name, opts]) => name.startsWith("NoNat") && opts.hooks,
      ),
    ).toEqual([]);
  });
});
