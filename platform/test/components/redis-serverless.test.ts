import { describe, beforeAll, beforeEach, it, expect } from "vitest";
import * as pulumi from "@pulumi/pulumi";

process.on("unhandledRejection", (err: any) => {
  if (err?.code === "ERR_TRACE_EVENTS_UNAVAILABLE") return;
  throw err;
});

// @ts-ignore
global.$app = { name: "app", stage: "test" };
// @ts-ignore
global.$dev = false;
// @ts-ignore
global.$cli = { state: { version: {} } };
global.$util = pulumi;

interface CreatedResource {
  type: string;
  name: string;
  inputs: any;
}

let createdResources: CreatedResource[] = [];

pulumi.runtime.setMocks(
  {
    newResource: function (args: pulumi.runtime.MockResourceArgs) {
      createdResources.push({
        type: args.type,
        name: args.name,
        inputs: args.inputs,
      });
      return {
        id: args.name + "_id",
        state: {
          ...args.inputs,
          arn: `arn:aws:elasticache:us-east-1:123456789012:serverlesscache:${args.name}`,
          endpoints: [{ address: "cache.example.com", port: 6379 }],
        },
      };
    },
    call: function (args: pulumi.runtime.MockCallArgs) {
      return args.inputs;
    },
  },
  "project",
  "stack",
  false,
);

async function settle() {
  for (let i = 0; i < 50; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const vpc = { subnets: ["subnet-a", "subnet-b"], securityGroups: ["sg-a"] };

function ofType(type: string) {
  return createdResources.filter((r) => r.type === type);
}

describe("Redis serverless", function () {
  let Redis: typeof import("../../src/components/aws/redis").Redis;

  beforeAll(async function () {
    Redis = (await import("../../src/components/aws/redis")).Redis;
  });

  beforeEach(function () {
    createdResources = [];
  });

  it("creates a provisioned cluster and no serverless cache by default", async () => {
    new Redis("Plain", { vpc });
    await settle();
    expect(ofType("aws:elasticache/replicationGroup:ReplicationGroup")).toHaveLength(1);
    expect(ofType("aws:elasticache/serverlessCache:ServerlessCache")).toHaveLength(0);
  });

  it("creates a provisioned cluster when serverless is false", async () => {
    new Redis("Off", { vpc, serverless: false });
    await settle();
    expect(ofType("aws:elasticache/replicationGroup:ReplicationGroup")).toHaveLength(1);
    expect(ofType("aws:elasticache/serverlessCache:ServerlessCache")).toHaveLength(0);
  });

  it("uses the default limits with serverless: true", async () => {
    const redis = new Redis("Defaults", { vpc, serverless: true });
    await settle();
    expect(ofType("aws:elasticache/replicationGroup:ReplicationGroup")).toHaveLength(0);
    const [cache] = ofType("aws:elasticache/serverlessCache:ServerlessCache");
    expect(cache.inputs.cacheUsageLimits.dataStorage).toMatchObject({
      maximum: 10,
      unit: "GB",
    });
    expect(cache.inputs.cacheUsageLimits.ecpuPerSeconds[0].maximum).toBe(5000);
    expect(cache.inputs.majorEngineVersion).toBe("7");
    expect(cache.inputs.securityGroupIds).toEqual(["sg-a"]);
    expect(cache.inputs.subnetIds).toEqual(["subnet-a", "subnet-b"]);
  });

  it("passes minimum and maximum limits through", async () => {
    new Redis("Limits", {
      vpc,
      serverless: {
        storage: { minimum: "1 GB", maximum: "20 GB" },
        ecpuPerSecond: { minimum: 1000, maximum: 6000 },
      },
    });
    await settle();
    const [cache] = ofType("aws:elasticache/serverlessCache:ServerlessCache");
    expect(cache.inputs.cacheUsageLimits.dataStorage).toMatchObject({
      minimum: 1,
      maximum: 20,
    });
    expect(cache.inputs.cacheUsageLimits.ecpuPerSeconds[0]).toMatchObject({
      minimum: 1000,
      maximum: 6000,
    });
  });

  it("protects the cache with a password by default", async () => {
    const redis = new Redis("Pw", { vpc, serverless: true });
    await settle();
    const [user] = ofType("aws:elasticache/user:User");
    // named by SST, lowercase and at most 40 characters
    expect(user.inputs.userId).toMatch(/^[a-z0-9-]{1,40}$/);
    expect(user.inputs.userName).toBe("default");
    expect(user.inputs.engine).toBe("redis");
    expect(user.inputs.authenticationMode.type).toBe("password");
    expect(user.inputs.authenticationMode.passwords).toHaveLength(1);
    const [group] = ofType("aws:elasticache/userGroup:UserGroup");
    expect(group.inputs.userGroupId).toMatch(/^[a-z0-9-]{1,40}$/);
    expect(group.inputs.engine).toBe("redis");
    const [cache] = ofType("aws:elasticache/serverlessCache:ServerlessCache");
    expect(cache.inputs.userGroupId).toBeDefined();
    // the password is not written to SSM
    expect(ofType("aws:ssm/parameter:Parameter")).toHaveLength(0);
    expect(redis.password).toBeDefined();
    const properties = (redis.getSSTLink() as any).properties;
    expect(Object.keys(properties).sort()).toEqual([
      "host",
      "password",
      "port",
      "username",
    ]);
  });

  it("uses the valkey engine for the user and the group", async () => {
    new Redis("Vk", { vpc, engine: "valkey", serverless: true });
    await settle();
    expect(ofType("aws:elasticache/user:User")[0].inputs.engine).toBe("valkey");
    expect(ofType("aws:elasticache/userGroup:UserGroup")[0].inputs.engine).toBe(
      "valkey",
    );
  });

  it("has no password, user or group with password: false", async () => {
    const redis = new Redis("NoPw", { vpc, serverless: { password: false } });
    await settle();
    expect(ofType("aws:elasticache/user:User")).toHaveLength(0);
    expect(ofType("aws:elasticache/userGroup:UserGroup")).toHaveLength(0);
    expect(ofType("aws:ssm/parameter:Parameter")).toHaveLength(0);
    const [cache] = ofType("aws:elasticache/serverlessCache:ServerlessCache");
    expect(cache.inputs.userGroupId).toBeUndefined();
    expect(redis.password).toBeUndefined();
    const properties = (redis.getSSTLink() as any).properties;
    expect(Object.keys(properties).sort()).toEqual(["host", "port", "username"]);
  });

  it("throws for the node of the other mode", async () => {
    const serverless = new Redis("A", { vpc, serverless: true });
    const plain = new Redis("B", { vpc });
    await settle();
    expect(() => serverless.nodes.cluster).toThrow(/serverless/);
    expect(() => plain.nodes.serverlessCache).toThrow(/not set/);
  });

  it("accepts limits that are outputs", async () => {
    new Redis("Outputs", {
      vpc,
      serverless: {
        storage: {
          minimum: pulumi.output("2 GB" as const),
          maximum: pulumi.output("30 GB" as const),
        },
        ecpuPerSecond: { minimum: pulumi.output(2000), maximum: pulumi.output(9000) },
      },
    });
    await settle();
    const [cache] = ofType("aws:elasticache/serverlessCache:ServerlessCache");
    expect(cache.inputs.cacheUsageLimits.dataStorage).toMatchObject({
      minimum: 2,
      maximum: 30,
    });
    expect(cache.inputs.cacheUsageLimits.ecpuPerSeconds[0]).toMatchObject({
      minimum: 2000,
      maximum: 9000,
    });
  });

  describe("public", function () {
    function value<T>(o: pulumi.Output<T>) {
      return new Promise<T>((resolve) => o.apply(resolve));
    }

    it("creates a public Valkey 9 cache with IAM auth and no VPC", async () => {
      const redis = new Redis("Pub", { serverless: { public: true } });
      await settle();
      const [cache] = ofType("aws:elasticache/serverlessCache:ServerlessCache");
      expect(cache.inputs.connectionType).toBe("public");
      expect(cache.inputs.engine).toBe("valkey");
      expect(cache.inputs.majorEngineVersion).toBe("9");
      expect(cache.inputs.userGroupId).toBe("default.iam-user-group");
      expect(cache.inputs.subnetIds).toBeUndefined();
      expect(cache.inputs.securityGroupIds).toBeUndefined();
      expect(ofType("aws:elasticache/user:User")).toHaveLength(0);
      expect(ofType("aws:elasticache/userGroup:UserGroup")).toHaveLength(0);
      expect(redis.password).toBeUndefined();
      expect(await value(redis.username)).toBe("default.iam-user");
    });

    it("links the cache name and the permission to connect", async () => {
      const redis = new Redis("PubLink", { serverless: { public: true } });
      await settle();
      const link = redis.getSSTLink() as any;
      expect(Object.keys(link.properties).sort()).toEqual([
        "cacheName",
        "host",
        "port",
        "username",
      ]);
      expect(link.include).toHaveLength(1);
      const [include] = link.include;
      expect(include.type).toBe("aws.permission");
      expect(include.actions).toEqual(["elasticache:Connect"]);
      const resources = await Promise.all(
        include.resources.map((r: pulumi.Output<string>) => value(r)),
      );
      expect(resources).toEqual([
        "arn:aws:elasticache:us-east-1:123456789012:serverlesscache:PubLinkServerlessCache",
        "arn:aws:elasticache:us-east-1:123456789012:user:default.iam-user",
      ]);
    });

    it("keeps a VPC cache on the default connection type with no permission", async () => {
      const redis = new Redis("Vpc", { vpc, serverless: true });
      await settle();
      const [cache] = ofType("aws:elasticache/serverlessCache:ServerlessCache");
      expect(cache.inputs.connectionType).toBeUndefined();
      expect(redis.cacheName).toBeUndefined();
      expect((redis.getSSTLink() as any).include).toBeUndefined();
      expect(await value(redis.username)).toBe("default");
    });

    it("accepts a later Valkey version", async () => {
      new Redis("PubV", {
        engine: "valkey",
        version: "9.1",
        serverless: { public: true },
      });
      await settle();
      const [cache] = ofType("aws:elasticache/serverlessCache:ServerlessCache");
      expect(cache.inputs.majorEngineVersion).toBe("9");
    });

    it("throws with a vpc", () => {
      expect(
        () => new Redis("PubVpc", { vpc, serverless: { public: true } }),
      ).toThrow(/can't be used with a `vpc`/);
    });

    it("throws with a password", () => {
      expect(
        () =>
          new Redis("PubPw", { serverless: { public: true, password: true } }),
      ).toThrow(/has no password/);
    });

    it("throws without a vpc when it's not public", () => {
      expect(() => new Redis("NoVpc", { serverless: true })).toThrow(
        /needs a `vpc`/,
      );
      expect(() => new Redis("NoVpcPlain", {})).toThrow(/needs a `vpc`/);
    });
  });
});
