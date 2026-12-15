import { beforeAll, describe, expect, it, vi } from "vitest";
import * as pulumi from "@pulumi/pulumi";

// Suppress Pulumi "Trace events are unavailable" errors in test environment
process.on("unhandledRejection", (err: any) => {
  if (err?.code === "ERR_TRACE_EVENTS_UNAVAILABLE") return;
  throw err;
});

// Pulumi serializes a dynamic resource's provider, which needs `node:trace_events`, and
// vitest's worker threads don't have it. So the release is a plain resource here.
vi.mock("../../src/components/aws/providers/nat-address-release", async () => {
  const pulumi = await import("@pulumi/pulumi");
  class NatAddressRelease extends pulumi.CustomResource {
    constructor(name: string, args: any, opts?: pulumi.CustomResourceOptions) {
      super("sst:aws:NatAddressRelease", name, args, opts);
    }
  }
  return { NatAddressRelease };
});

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
    await pulumi.runtime.runInPulumiStack(async () => {
      pulumi.runtime.registerStackTransformation((args) => {
        options.set(args.name, args.opts as pulumi.CustomResourceOptions);
        return undefined;
      });
      Vpc = (await import("../../src/components/aws/vpc")).Vpc;
      return {};
    });
  });

  // The NAT gateways take the addresses only after they're freed from the
  // NAT instances a VPC switching from "ec2" had
  it("creates the NAT gateways after the addresses are released", async () => {
    const vpc = new Vpc("Managed", { nat: "managed" });
    await resolveOutput(vpc.nodes.natGateways);
    await vi.waitFor(() =>
      expect(resources.has("ManagedNatAddressRelease")).toBe(true),
    );

    expect(resources.get("ManagedNatAddressRelease")?.inputs).toMatchObject({
      vpcId: "ManagedVpc_id",
      allocationIds: ["ManagedElasticIp1_id", "ManagedElasticIp2_id"],
      natType: "managed",
      region: "us-east-2",
    });
    for (const gateway of ["ManagedNatGateway1", "ManagedNatGateway2"])
      expect(namesOf(options.get(gateway)?.dependsOn as any)).toContain(
        "ManagedNatAddressRelease",
      );
  });

  // The NAT instances take the addresses only after the NAT gateways a VPC
  // switching from "managed" had are deleted
  it("associates the addresses with the NAT instances after they're released", async () => {
    const vpc = new Vpc("Ec2", { nat: "ec2" });
    await resolveOutput(vpc.nodes.natInstances);
    await vi.waitFor(() =>
      expect(resources.has("Ec2NatInstanceEipAssociation2")).toBe(true),
    );

    expect(resources.get("Ec2NatAddressRelease")?.inputs).toMatchObject({
      vpcId: "Ec2Vpc_id",
      allocationIds: ["Ec2ElasticIp1_id", "Ec2ElasticIp2_id"],
      natType: "ec2",
    });
    for (const association of [
      "Ec2NatInstanceEipAssociation1",
      "Ec2NatInstanceEipAssociation2",
    ])
      expect(namesOf(options.get(association)?.dependsOn as any)).toContain(
        "Ec2NatAddressRelease",
      );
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
      expect(resources.has("OwnIpsNatAddressRelease")).toBe(true),
    );

    expect(
      resources.get("OwnIpsNatAddressRelease")?.inputs.allocationIds,
    ).toEqual(["eipalloc-own1", "eipalloc-own2"]);
    // Read by their IDs, not created
    expect(resources.get("OwnIpsElasticIp1")?.id).toBe("eipalloc-own1");
    expect(resources.get("OwnIpsElasticIp2")?.id).toBe("eipalloc-own2");
  });

  it("makes no release without a NAT", async () => {
    const vpc = new Vpc("NoNat");
    await resolveOutput(vpc.nodes.privateSubnets);

    expect(resources.has("NoNatNatAddressRelease")).toBe(false);
  });
});
