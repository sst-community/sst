import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as pulumi from "@pulumi/pulumi";
import type { Output } from "@pulumi/pulumi";
import { mockPulumi } from "../../helpers/graph";

// The `Vpc` frees its NAT's Elastic IPs from the other kind of NAT, when `nat`
// switches between "managed" and "ec2", in a hook on each NAT Gateway and on
// each NAT instance's Elastic IP association (#422 for SST 4's). The hooks are
// set only under SST's CLI, which serves the release, and not under
// `sst/testing`'s mock: the program here runs as it does under the CLI, with
// the mock's engine standing in for Pulumi's, unless a test says it's the
// mock. Pulumi's mock engine can't register a hook, so here it takes them as
// registered, and a test runs each hook as Pulumi would, right before its
// resource is created, with the inputs it's created with.
let underMock = false;
vi.mock("../../../src/components/context", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    context: () => ({ ...actual.context(), mock: underMock }),
  };
});

const RELEASE = "Aws.NatAddressRelease.Release";

// What the hooks ask the CLI for, and what it answers
const calls: { method: string; args: any }[] = [];
let answer: any = {};

const pulumiMock = mockPulumi({
  cli: (method, args) => {
    if (method !== RELEASE) return undefined;
    calls.push({ method, args });
    return answer;
  },
  call: (args) => {
    if (args.token === "aws:index/getAvailabilityZones:getAvailabilityZones")
      return { names: ["us-east-2a", "us-east-2b"] };
    if (args.token === "aws:index/getRegion:getRegion")
      return { name: "us-east-2", region: "us-east-2" };
    if (args.token === "aws:ec2/getAmi:getAmi") return { id: "ami-123" };
    return undefined;
  },
});

// The hooks Pulumi registered, by name
const registeredHooks: string[] = [];
function acceptHooks() {
  const monitor: any = (pulumi.runtime as any).getMonitor();
  monitor.registerResourceHook = (req: any, callback: any) => {
    registeredHooks.push(req.getName());
    callback(null, {});
  };
}

const read = <T>(value: Output<T>) =>
  new Promise<T>((resolve) => value.apply(resolve));
const resource = (name: string) =>
  pulumiMock.resources.find((r) => r.name === name)!;

// The options each NAT Gateway and association is created with, as the
// function form of a part's transform is given them
const options = new Map<string, pulumi.CustomResourceOptions>();
const keep = (_: unknown, opts: pulumi.CustomResourceOptions, name: string) => {
  options.set(name, opts);
  return undefined;
};
const transform = { natGateway: keep, natInstanceEipAssociation: keep };

// Runs a resource's beforeCreate hooks as Pulumi would, right before it's
// created, with the inputs it's created with
async function beforeCreate(name: string, inputs = resource(name).inputs) {
  const hooks = options.get(name)?.hooks?.beforeCreate ?? [];
  for (const hook of hooks) {
    const fn = typeof hook === "function" ? hook : hook.callback;
    await fn({
      urn: `urn:${name}`,
      id: "",
      name,
      type: resource(name).type,
      newInputs: inputs,
    });
  }
  return hooks.length;
}

describe("Vpc nat switch", () => {
  let Vpc: typeof import("../../../src/components/aws/vpc").Vpc;

  beforeAll(async () => {
    Vpc = (await import("../../../src/components/aws/vpc")).Vpc;
  });

  beforeEach(() => {
    pulumiMock.reset();
    acceptHooks();
    // @ts-ignore
    global.$dev = false;
    underMock = false;
    calls.length = 0;
    registeredHooks.length = 0;
    options.clear();
    answer = {};
  });

  // A program Pulumi runs on its own (SST_TEST_PLAIN=1) has no CLI to call
  describe.skipIf(process.env.SST_TEST_PLAIN === "1")("under SST's CLI", () => {
    // Each NAT Gateway takes its address only after it's freed from the NAT
    // instance a VPC switching from "ec2" had
    it("frees each NAT Gateway's address right before the gateway is created", async () => {
      const vpc = new Vpc("Managed", { nat: "managed", transform });
      await pulumiMock.settle();
      const vpcId = await read(vpc.nodes.vpc.id);

      for (const id of ["1", "2"]) {
        calls.length = 0;
        expect(await beforeCreate(`ManagedNatGateway${id}`)).toBe(1);
        expect(calls).toEqual([
          {
            method: RELEASE,
            args: {
              vpcId,
              allocationIds: [await read(vpc.nodes.elasticIp[id].id)],
              natType: "managed",
              region: "us-east-2",
            },
          },
        ]);
      }
      // Under the names SST 4's hooks had, as Pulumi names a hook after its
      // resource
      expect(registeredHooks.sort()).toEqual([
        "aws:ec2/natGateway:NatGateway_ManagedNatGateway1_beforeCreate_0",
        "aws:ec2/natGateway:NatGateway_ManagedNatGateway2_beforeCreate_0",
      ]);
    });

    // Each NAT instance takes its address after the private subnet in its AZ
    // routes to it, and after the NAT Gateway a VPC switching from "managed"
    // had is deleted, which the hook does
    it("associates each NAT instance's address after its AZ routes to it, and frees the address first", async () => {
      const vpc = new Vpc("Ec2", { nat: "ec2", transform });
      await pulumiMock.settle();
      const vpcId = await read(vpc.nodes.vpc.id);

      for (const [id, other] of [
        ["1", "2"],
        ["2", "1"],
      ]) {
        const association = `Ec2NatInstanceEipAssociation${id}`;
        const dependencies: string[] =
          resource(association).options.dependencies ?? [];
        expect(dependencies).toContainEqual(
          expect.stringMatching(new RegExp(`::Ec2PrivateRouteTable${id}$`)),
        );
        expect(dependencies).not.toContainEqual(
          expect.stringMatching(new RegExp(`::Ec2PrivateRouteTable${other}$`)),
        );
        expect(resource(association).inputs).toMatchObject({
          instanceId: await read(vpc.nodes.natInstance[id].id),
          allocationId: await read(vpc.nodes.elasticIp[id].id),
        });

        calls.length = 0;
        expect(await beforeCreate(association)).toBe(1);
        expect(calls).toEqual([
          {
            method: RELEASE,
            args: {
              vpcId,
              allocationIds: [await read(vpc.nodes.elasticIp[id].id)],
              natType: "ec2",
              region: "us-east-2",
            },
          },
        ]);
      }
    });

    // A hook adds nothing to the state but its name: an existing VPC that
    // isn't switching has nothing to change
    it("adds no resource for the release", async () => {
      new Vpc("Nothing", { nat: "ec2" });
      await pulumiMock.settle();
      expect(
        pulumiMock.resources.filter(
          (r) =>
            r.name.includes("Release") ||
            r.type.startsWith("pulumi-nodejs:") ||
            r.type.includes("NatAddress"),
        ),
      ).toEqual([]);
    });

    // When the release can't look the addresses up, the user is told why
    it("shows the release's warning", async () => {
      new Vpc("Warns", { nat: "managed", transform });
      await pulumiMock.settle();

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      answer = { warning: "Couldn't look up the NAT Elastic IPs" };
      await beforeCreate("WarnsNatGateway1");
      expect(warn).toHaveBeenCalledWith(
        "Warns: Couldn't look up the NAT Elastic IPs",
      );
      warn.mockRestore();
    });

    // With Elastic IPs of your own, it releases those, a secret one too,
    // which Pulumi gives a hook as an output
    it("releases the Elastic IPs given in nat.ip", async () => {
      new Vpc("OwnIps", {
        nat: { type: "managed", ip: ["eipalloc-own1", "eipalloc-own2"] },
        transform,
      });
      await pulumiMock.settle();
      // Looked up by their IDs, not created
      expect(resource("OwnIpsElasticIp1")).toMatchObject({
        kind: "read",
        options: expect.objectContaining({ id: "eipalloc-own1" }),
      });

      await beforeCreate("OwnIpsNatGateway1");
      await beforeCreate("OwnIpsNatGateway2", {
        ...resource("OwnIpsNatGateway2").inputs,
        allocationId: pulumi.secret("eipalloc-own2"),
      });
      expect(calls.map((c) => c.args.allocationIds)).toEqual([
        ["eipalloc-own1"],
        ["eipalloc-own2"],
      ]);
    });

    // A switch keeps the addresses: both kinds use the same Elastic IPs
    it("keeps the Elastic IPs across a switch", async () => {
      const managed = new Vpc("Names", { nat: "managed" });
      await pulumiMock.settle();
      const before = pulumiMock.resources
        .filter((r) => r.type === "aws:ec2/eip:Eip")
        .map((r) => [r.name, r.inputs]);

      pulumiMock.reset();
      acceptHooks();
      const ec2 = new Vpc("Names", { nat: "ec2" });
      await pulumiMock.settle();
      expect(
        pulumiMock.resources
          .filter((r) => r.type === "aws:ec2/eip:Eip")
          .map((r) => [r.name, r.inputs]),
      ).toEqual(before);
      expect(Object.keys(managed.nodes.elasticIp)).toEqual(["1", "2"]);
      expect(Object.keys(ec2.nodes.elasticIp)).toEqual(["1", "2"]);
    });
  });

  describe("sets no hooks", () => {
    it("without a NAT", async () => {
      new Vpc("NoNat");
      await pulumiMock.settle();
      expect(registeredHooks).toEqual([]);
    });

    // Its engine can't register a hook, and there's no CLI to call
    it("under sst/testing's mock", async () => {
      underMock = true;
      new Vpc("Mocked", { nat: "managed", transform });
      new Vpc("MockedEc2", { nat: "ec2", transform });
      await pulumiMock.settle();
      expect(registeredHooks).toEqual([]);
      expect(options.get("MockedNatGateway1")?.hooks).toBeUndefined();
      expect(
        options.get("MockedEc2NatInstanceEipAssociation1")?.hooks,
      ).toBeUndefined();
      // The association still waits for its AZ's route table
      expect(
        resource("MockedEc2NatInstanceEipAssociation1").options.dependencies,
      ).toContainEqual(expect.stringMatching(/::MockedEc2PrivateRouteTable1$/));
    });

    // There's no CLI to call, and `sst eject` writes such a program as it
    // is, which it can't with hooks
    it("in a program Pulumi runs on its own", async () => {
      const cli = (globalThis as any).$cli;
      // @ts-ignore
      delete globalThis.$cli;
      try {
        new Vpc("Plain", { nat: "ec2", transform });
        await pulumiMock.settle();
      } finally {
        (globalThis as any).$cli = cli;
      }
      expect(registeredHooks).toEqual([]);
      expect(options.get("PlainNatInstanceEipAssociation1")?.hooks).toBe(
        undefined,
      );
      // The association still waits for its AZ's route table
      expect(
        resource("PlainNatInstanceEipAssociation1").options.dependencies,
      ).toContainEqual(expect.stringMatching(/::PlainPrivateRouteTable1$/));
    });
  });
});
