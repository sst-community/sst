import fs from "fs";
import os from "os";
import path from "path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { output } from "@pulumi/pulumi";
import { mockPulumi, setSide, sided } from "../../helpers/graph";
import { applyErrors } from "../../helpers/apply-errors";

const SERVICE = "aws:ecs/service:Service";
const TASK_DEFINITION = "aws:ecs/taskDefinition:TaskDefinition";
const CLOUDMAP_SERVICE = "aws:servicediscovery/service:Service";
const LOG_GROUP = "aws:cloudwatch/logGroup:LogGroup";
const IMAGE = "docker-build:index:Image";
const ROLE = "aws:iam/role:Role";
const LOAD_BALANCER = "aws:lb/loadBalancer:LoadBalancer";
const DEV_COMMAND = "sst:sst:DevCommand";
const ALB_ARN =
  "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/shared/1";
const CERT_ARN = "arn:aws:acm:us-east-1:123456789012:certificate/abc";
const mockArn = (name: string) => `arn:aws:mock:us-east-1:123456789012:${name}`;

// Whether Docker is checked at the start of a deploy, without running it
const docker = vi.hoisted(() => ({ warnIfDockerIsDown: vi.fn() }));
vi.mock("../../../src/util/docker", async (original) => ({
  ...(await original<typeof import("../../../src/util/docker")>()),
  warnIfDockerIsDown: docker.warnIfDockerIsDown,
}));

const pulumi = mockPulumi({
  state: (args) => {
    if (args.type === IMAGE) return { digest: `sha256:${args.name}` };
    // What's looked up: a task definition with the role its containers run
    // as, an ECS service, and the Cloud Map service it's registered in
    if (args.type === TASK_DEFINITION && args.id)
      return {
        arn: args.id,
        taskRoleArn: "arn:aws:iam::123456789012:role/their-task-role",
      };
    if (args.type === SERVICE && args.id)
      return { name: args.id.split("/").pop() };
    if (args.type === CLOUDMAP_SERVICE && args.id)
      return { name: "their-service" };
    // A role that's looked up has the ARN it has
    if (args.type === ROLE && args.id)
      return { arn: `arn:aws:iam::123456789012:role/${args.id}` };
    // A load balancer that's looked up
    if (args.type === LOAD_BALANCER && args.id)
      return {
        arn: args.id,
        dnsName: "shared.us-east-1.elb.amazonaws.com",
        vpcId: "vpc-1",
        securityGroups: ["sg-alb"],
      };
    if (args.type === LOAD_BALANCER)
      return {
        arn: `arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/${args.name}/50dc6c495c0c9188`,
        dnsName: `${args.name}.us-east-1.elb.amazonaws.com`,
        zoneId: "Z35SXDOTRQ7X7K",
      };
    if (args.type === "aws:lb/targetGroup:TargetGroup")
      return {
        arn: `arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/${args.name}/73e2d6bc24d8a067`,
      };
    return {};
  },
  call: (args) => {
    if (args.token === "aws:index/getAvailabilityZones:getAvailabilityZones")
      return { names: ["us-east-1a", "us-east-1b"] };
    if (args.token === "aws:ecr/getAuthorizationToken:getAuthorizationToken")
      return {
        proxyEndpoint: "https://123456789012.dkr.ecr.us-east-1.amazonaws.com",
        userName: "AWS",
        password: "token",
      };
    if (args.token === "aws:lb/getListener:getListener")
      return { arn: `${ALB_ARN}/listener/${args.inputs.port}` };
    // The region is the provider's, as AWS answers
    if (
      args.token === "aws:index/getRegion:getRegion" &&
      String(args.provider ?? "").includes("::West::")
    )
      return { name: "us-west-2", region: "us-west-2", id: "us-west-2" };
    return undefined;
  },
});

type ServiceClass =
  | typeof import("../../fixtures/v4/components/aws/service").Service
  | typeof import("../../../src/components/aws/service").Service;

describe("Service", () => {
  let OriginalService: typeof import("../../fixtures/v4/components/aws/service").Service;
  let Service: typeof import("../../../src/components/aws/service").Service;
  // SST 4's for SST 4's Service, SST 5's for SST 5's
  let Vpc: any;
  let ClusterClass: any;
  let Alb: any;
  let Efs: any;
  let Bucket: typeof import("../../../src/components/aws/bucket").Bucket;
  // Where the Dockerfiles are. Building an image adds `.sst` to the ignore
  // file next to its Dockerfile.
  let app: string;
  let admin: string;

  beforeAll(async () => {
    OriginalService = (await import("../../fixtures/v4/components/aws/service"))
      .Service;
    Service = (await import("../../../src/components/aws/service")).Service;
    const v4 = {
      vpc: await import("../../fixtures/v4/components/aws/vpc"),
      cluster: await import("../../fixtures/v4/components/aws/cluster"),
      alb: await import("../../fixtures/v4/components/aws/alb"),
      efs: await import("../../fixtures/v4/components/aws/efs"),
    };
    const v5 = {
      vpc: await import("../../../src/components/aws/vpc"),
      cluster: await import("../../../src/components/aws/cluster"),
      alb: await import("../../../src/components/aws/alb"),
      efs: await import("../../../src/components/aws/efs"),
    };
    Vpc = sided(
      () => v4.vpc.Vpc,
      () => v5.vpc.Vpc,
    );
    ClusterClass = sided(
      () => v4.cluster.Cluster,
      () => v5.cluster.Cluster,
    );
    Alb = sided(
      () => v4.alb.Alb,
      () => v5.alb.Alb,
    );
    Efs = sided(
      () => v4.efs.Efs,
      () => v5.efs.Efs,
    );
    for (const name of ["vpc", "cluster", "alb", "efs"])
      await import(`../../../src/components/aws/takeover/${name}`);
    Bucket = (await import("../../../src/components/aws/bucket")).Bucket;
    await import("../../../src/components/aws/takeover/service");
    // What the V5 one creates for a domain takes over 4.x's by this
    await import(
      "../../../src/components/aws/takeover/dns-validated-certificate"
    );
    await import("../../../src/components/aws/takeover/bucket");

    app = fs.mkdtempSync(path.join(os.tmpdir(), "sst-service-"));
    admin = path.join(app, "admin");
    fs.mkdirSync(admin);
  });

  afterAll(() => fs.rmSync(app, { recursive: true, force: true }));

  beforeEach(() => {
    pulumi.reset();
    // @ts-ignore
    global.$dev = false;
  });

  const resource = (name: string) =>
    pulumi.resources.find((r) => r.name === name)!;
  const named = (prefix: string) =>
    pulumi.resources
      .filter((r) => r.name.startsWith(prefix))
      .map((r) => r.name)
      .sort();
  const cluster = () =>
    new ClusterClass("MyCluster", { vpc: new Vpc("MyVpc") });
  const customVpc = {
    id: "vpc-1",
    securityGroups: ["sg-1"],
    containerSubnets: ["subnet-private-1", "subnet-private-2"],
    loadBalancerSubnets: ["subnet-public-1", "subnet-public-2"],
  };
  const customCluster = (vpc: object = {}) =>
    new ClusterClass("MyCluster", { vpc: { ...customVpc, ...vpc } });
  const alb = () =>
    new Alb("MyAlb", {
      vpc: {
        id: "vpc-1",
        publicSubnets: ["subnet-public-1", "subnet-public-2"],
        privateSubnets: ["subnet-private-1", "subnet-private-2"],
      },
      listeners: [
        { port: 80, protocol: "http" },
        { port: 8080, protocol: "http" },
      ],
    });
  // The definitions are a secret when an image is built: it's pushed with
  // the registry's password
  const definitions = (name = "MyServiceTaskDefinition") => {
    const json = resource(name).inputs.containerDefinitions;
    return JSON.parse(typeof json === "string" ? json : json.value);
  };
  // What `sst dev` runs, by the title of its pane: what SST 4's DevCommand
  // registered as `_dev`, or what SST 5's reports. `sst dev` runs nothing for
  // one without a command.
  const devCommands = () =>
    Object.fromEntries(
      pulumi.resources
        .filter((r) => r.type === DEV_COMMAND)
        .map((r) => {
          const outputs = pulumi.outputsOf(r.name)!;
          return outputs._dev ?? outputs._sst?.dev;
        })
        .filter((dev) => dev?.command)
        .map((dev) => [dev.title, dev]),
    );

  // Each case deploys the 4.x Service, then the same thing as the V5 one.
  // Everything the 4.x one created has to be kept by the V5 one, with the same
  // inputs. What `sst dev` runs for a container with a command was kept at the top of the
  // app, with nothing in AWS behind it. The V5 one keeps it inside the service.
  describe("takes over a deployed Service", () => {
    pulumi.takeoverCases({
      original: () => OriginalService,
      v5: () => Service,
      // The 4.x Service's load balancer depends on the ECS cluster, which it
      // has nothing to do with
      needlessOrder: /^MyServiceLoadBalancer before MyClusterCluster$/,
      // What the CLI shows as the service's URL, its report's hint, is compared with
      // the rest. The cases with a load balancer check that there is one.
      check: () => expect(resource("MyServiceService").type).toBe(SERVICE),
      cases: {
        "an image that's pulled": (Service, opts) => {
          new Service(
            "MyService",
            { cluster: cluster(), image: "nginx:latest" },
            opts,
          );
        },
        "an image built with every setting": (Service, opts) => {
          new Service(
            "MyService",
            {
              cluster: cluster(),
              architecture: "arm64",
              cpu: "1 vCPU",
              memory: "4 GB",
              storage: "50 GB",
              image: {
                context: app,
                dockerfile: "Dockerfile.service",
                args: { NODE_ENV: "production" },
                secrets: { NPM_TOKEN: "token" },
                tags: ["latest", "v1"],
                target: "runner",
                cache: false,
              },
            },
            opts,
          );
        },
        "what the container runs with": {
          create: (Service, opts) => {
            new Service(
              "MyService",
              {
                cluster: cluster(),
                image: "nginx:latest",
                command: ["node", "index.js"],
                entrypoint: ["/usr/bin/tini", "--"],
                environment: { STAGE: "test", LEVEL: "debug" },
                environmentFiles: ["arn:aws:s3:::my-bucket/my-env-file.env"],
                ssm: {
                  API_KEY: "arn:aws:ssm:us-east-1:123456789012:parameter/key",
                },
                logging: { retention: "1 week", name: "/custom/service" },
                health: {
                  command: [
                    "CMD-SHELL",
                    "curl -f http://localhost:3000/ || exit 1",
                  ],
                  startPeriod: "60 seconds",
                  timeout: "5 seconds",
                  interval: "30 seconds",
                  retries: 3,
                },
                permissions: [
                  {
                    actions: ["s3:GetObject"],
                    resources: ["arn:aws:s3:::my-bucket/*"],
                  },
                ],
                dev: { command: "node dev.js", directory: "packages/app" },
              },
              opts,
            );
          },
          // What `sst dev` runs, which SST 4 kept at the top of the app
          unclaimed: [`${DEV_COMMAND}::MyServiceDev`],
        },
        "linked resources": (Service, opts) => {
          new Service(
            "MyService",
            {
              cluster: cluster(),
              image: { context: app },
              link: [new Bucket("MyBucket")],
            },
            opts,
          );
        },
        "settings given as outputs": (Service, opts) => {
          new Service(
            "MyService",
            {
              cluster: cluster(),
              architecture: output("arm64" as const),
              image: output({ context: output(app), target: "runner" }),
              command: output(["node", output("index.js")]),
              environment: output({ STAGE: output("test") }),
              logging: output({ retention: "1 week" as const }),
              health: output({ command: output(["CMD", "true"]) }),
              wait: output(true),
              capacity: output("spot" as const),
              serviceRegistry: output({ port: 8080 }),
            },
            opts,
          );
        },
        "several containers": {
          create: (Service, opts) => {
            new Service(
              "MyService",
              {
                cluster: cluster(),
                containers: [
                  {
                    name: "app",
                    image: "nginxdemos/hello:plain-text",
                    cpu: "0.125 vCPU",
                    memory: "0.25 GB",
                    environment: { ROLE: "app" },
                    health: { command: ["CMD", "true"], retries: 5 },
                    dev: { command: "node app.js" },
                  },
                  {
                    name: "admin-panel",
                    image: { context: admin },
                    command: ["node", "admin.js"],
                    logging: { retention: "3 days" },
                    dev: {
                      command: "node admin.js",
                      autostart: false,
                      directory: "packages/admin",
                    },
                  },
                ],
              },
              opts,
            );
          },
          unclaimed: [
            `${DEV_COMMAND}::MyServiceadmin-panelDev`,
            `${DEV_COMMAND}::MyServiceappDev`,
          ],
        },
        "a volume several containers mount": {
          create: (Service, opts) => {
            const efs = new Efs("MyEfs", {
              vpc: { id: "vpc-1", subnets: ["subnet-1"] },
            });
            new Service(
              "MyService",
              {
                cluster: cluster(),
                containers: [
                  {
                    name: "app",
                    image: "nginx:latest",
                    volumes: [{ efs, path: "/mnt/efs" }],
                  },
                  {
                    name: "worker",
                    image: "nginx:latest",
                    volumes: [
                      { efs, path: "/data" },
                      {
                        efs: { fileSystem: "fs-2", accessPoint: "fsap-2" },
                        path: "/more",
                      },
                    ],
                  },
                ],
              },
              opts,
            );
          },
        },
        "a service that waits, with a port in the registry": (
          Service,
          opts,
        ) => {
          new Service(
            "MyService",
            {
              cluster: cluster(),
              image: "nginx:latest",
              wait: true,
              serviceRegistry: { port: 80 },
            },
            opts,
          );
        },
        "all spot capacity": (Service, opts) => {
          new Service(
            "MyService",
            { cluster: cluster(), image: "nginx:latest", capacity: "spot" },
            opts,
          );
        },
        "a share of spot capacity": (Service, opts) => {
          new Service(
            "MyService",
            {
              cluster: cluster(),
              image: "nginx:latest",
              capacity: {
                fargate: { weight: 1, base: 2 },
                spot: { weight: 3 },
              },
            },
            opts,
          );
        },
        "spot capacity alone": (Service, opts) => {
          new Service(
            "MyService",
            {
              cluster: cluster(),
              image: "nginx:latest",
              capacity: { spot: { weight: 1 } },
            },
            opts,
          );
        },
        "scaling on cpu and memory": (Service, opts) => {
          new Service(
            "MyService",
            {
              cluster: cluster(),
              image: "nginx:latest",
              scaling: {
                min: 4,
                max: 16,
                cpuUtilization: 50,
                memoryUtilization: 60,
                scaleInCooldown: "60 seconds",
                scaleOutCooldown: "2 minutes",
              },
            },
            opts,
          );
        },
        "scaling on neither cpu nor memory": {
          create: (Service, opts) => {
            new Service(
              "MyService",
              {
                cluster: cluster(),
                image: "nginx:latest",
                scaling: {
                  max: output(3),
                  cpuUtilization: false,
                  memoryUtilization: false,
                },
              },
              opts,
            );
          },
          check: () =>
            expect(named("MyServiceAutoScaling")).toEqual([
              "MyServiceAutoScalingTarget",
            ]),
        },
        "scaling on the requests a load balancer gets": (Service, opts) => {
          new Service(
            "MyService",
            {
              cluster: cluster(),
              image: "nginx:latest",
              loadBalancer: { rules: [{ listen: "80/http" }] },
              scaling: { max: 4, requestCount: 1500, memoryUtilization: false },
            },
            opts,
          );
        },
        "a load balancer": {
          create: (Service, opts) => {
            new Service(
              "MyService",
              {
                cluster: cluster(),
                image: "nginx:latest",
                loadBalancer: {
                  rules: [{ listen: "80/http", forward: "8080/http" }],
                },
              },
              opts,
            );
          },
          check: () =>
            expect(pulumi.reportOf("MyService")?.hint).toBe(
              "http://MyServiceLoadBalancer.us-east-1.elb.amazonaws.com",
            ),
        },
        "a private load balancer with a health check": (Service, opts) => {
          new Service(
            "MyService",
            {
              cluster: cluster(),
              image: "nginx:latest",
              loadBalancer: {
                public: false,
                rules: [
                  { listen: "80/http", forward: "8080/http" },
                  { listen: "8000/http", forward: "9000/http" },
                ],
                health: {
                  "8080/http": {
                    path: "/health",
                    interval: "10 seconds",
                    timeout: "3 seconds",
                    healthyThreshold: 2,
                    unhealthyThreshold: 3,
                    successCodes: "200-299",
                  },
                  "9000/http": {},
                },
              },
            },
            opts,
          );
        },
        "a domain on Route 53, with http sent to https": {
          create: (Service, opts) => {
            new Service(
              "MyService",
              {
                cluster: cluster(),
                image: "nginx:latest",
                loadBalancer: {
                  domain: "example.com",
                  rules: [
                    { listen: "80/http", redirect: "443/https" },
                    { listen: "443/https", forward: "80/http" },
                  ],
                },
              },
              opts,
            );
          },
          check: () => {
            // The certificate, its record and the alias records are all there
            const types = pulumi.resources.map((r) => r.type);
            expect(types).toContain("sst:aws:Certificate");
            expect(
              types.filter((type) => type === "aws:route53/record:Record")
                .length,
            ).toBe(3);
            expect(pulumi.reportOf("MyService")?.hint).toBe(
              "https://example.com/",
            );
          },
        },
        "a domain with aliases": {
          create: (Service, opts) => {
            new Service(
              "MyService",
              {
                cluster: cluster(),
                image: "nginx:latest",
                loadBalancer: {
                  domain: {
                    name: "app.example.com",
                    aliases: ["www.example.com", "*.app.example.com"],
                  },
                  rules: [{ listen: "443/https", forward: "80/http" }],
                },
              },
              opts,
            );
          },
          // Two validation records, one for the domain and its wildcard and
          // one for "www.", and an A and an AAAA record for each of the three
          check: () =>
            expect(
              pulumi.resources.filter(
                (r) => r.type === "aws:route53/record:Record",
              ).length,
            ).toBe(8),
        },
        "a domain with a certificate of its own": {
          create: (Service, opts) => {
            new Service(
              "MyService",
              {
                cluster: cluster(),
                image: "nginx:latest",
                loadBalancer: {
                  domain: { name: "example.com", dns: false, cert: CERT_ARN },
                  rules: [{ listen: "443/https", forward: "80/http" }],
                },
              },
              opts,
            );
          },
          check: () =>
            expect(resource("MyServiceListenerHTTPS443").inputs).toMatchObject({
              certificateArn: CERT_ARN,
            }),
        },
        "rules with conditions": {
          create: (Service, opts) => {
            new Service(
              "MyService",
              {
                cluster: cluster(),
                containers: [
                  { name: "app", image: "nginx:latest" },
                  { name: "admin-panel", image: "nginx:latest" },
                ],
                loadBalancer: {
                  rules: [
                    {
                      listen: "80/http",
                      container: "app",
                      conditions: { path: "/api/*" },
                    },
                    {
                      listen: "80/http",
                      forward: "8080/http",
                      container: "admin-panel",
                      conditions: {
                        path: "/admin/*",
                        query: [
                          { key: "version", value: "v1" },
                          { value: "x" },
                        ],
                        header: { name: "X-Team", values: ["a", "b*"] },
                      },
                    },
                    { listen: "8000/http", container: "admin-panel" },
                    {
                      listen: "8000/http",
                      redirect: "80/http",
                      container: "app",
                      conditions: { header: { name: "X-Old", values: ["1"] } },
                    },
                  ],
                },
              },
              opts,
            );
          },
          check: () =>
            expect(
              pulumi.resources.filter(
                (r) => r.type === "aws:lb/listenerRule:ListenerRule",
              ).length,
            ).toBe(3),
        },
        "a network load balancer": {
          create: (Service, opts) => {
            new Service(
              "MyService",
              {
                cluster: cluster(),
                image: "nginx:latest",
                loadBalancer: {
                  domain: "example.com",
                  rules: [
                    { listen: "80/tcp" },
                    { listen: "53/tcp_udp", forward: "5353/tcp_udp" },
                    { listen: "514/udp" },
                    { listen: "443/tls", forward: "8443/tcp" },
                  ],
                  health: { "5353/tcp_udp": { interval: "10 seconds" } },
                },
              },
              opts,
            );
          },
          check: () =>
            expect(resource("MyServiceLoadBalancer").inputs).toMatchObject({
              loadBalancerType: "network",
            }),
        },
        "a load balancer it shares": {
          create: (Service, opts) => {
            new Service(
              "MyService",
              {
                cluster: customCluster(),
                image: "nginx:latest",
                loadBalancer: {
                  instance: alb(),
                  rules: [
                    {
                      listen: "80/http",
                      forward: "8080/http",
                      conditions: { path: "/api/*" },
                      priority: 100,
                    },
                    {
                      listen: "8080/http",
                      forward: "8080/http",
                      conditions: {
                        query: [{ key: "version", value: "v1" }],
                        header: { name: "X-Team", values: ["a"] },
                      },
                      priority: 200,
                    },
                    {
                      listen: "80/http",
                      forward: "9000/http",
                      conditions: { path: "/admin/*" },
                      priority: 101,
                    },
                  ],
                  health: {
                    "9000/http": { path: "/health", interval: "10 seconds" },
                  },
                },
                scaling: { requestCount: 500 },
              },
              opts,
            );
          },
          check: () =>
            expect(pulumi.reportOf("MyService")?.hint).toBe(
              "http://MyAlbLoadBalancer.us-east-1.elb.amazonaws.com",
            ),
        },
        "several containers behind a load balancer it shares": {
          create: (Service, opts) => {
            new Service(
              "MyService",
              {
                cluster: customCluster(),
                containers: [
                  { name: "app", image: "nginx:latest" },
                  { name: "admin-panel", image: "nginx:latest" },
                ],
                loadBalancer: {
                  instance: alb(),
                  rules: [
                    {
                      listen: "80/http",
                      forward: "8080/http",
                      container: "app",
                      conditions: { path: output("/api/*") },
                      priority: 100,
                    },
                    {
                      listen: "80/http",
                      forward: "8080/http",
                      container: "admin-panel",
                      conditions: {
                        header: output({ name: "X-Team", values: ["a"] }),
                      },
                      priority: 200,
                    },
                  ],
                },
              },
              opts,
            );
          },
        },
        "a load balancer it shares, referenced by its ARN": {
          create: (Service, opts) => {
            new Service(
              "MyService",
              {
                cluster: customCluster(),
                image: "nginx:latest",
                loadBalancer: {
                  instance: Alb.get("MyAlb", ALB_ARN),
                  rules: [
                    {
                      listen: "443/https",
                      forward: "8080/http",
                      conditions: { path: "/api/*" },
                      priority: 100,
                    },
                  ],
                },
              },
              opts,
            );
          },
          check: () => {
            // The listener is looked up on the load balancer
            expect(resource("MyAlbListenerHTTPS443")).toMatchObject({
              kind: "read",
              options: { id: `${ALB_ARN}/listener/443` },
            });
            expect(
              resource("MyServiceListenerRuleHTTPS443P100").inputs.listenerArn,
            ).toBe(mockArn("MyAlbListenerHTTPS443"));
            expect(pulumi.reportOf("MyService")?.hint).toBe(
              "http://shared.us-east-1.elb.amazonaws.com",
            );
          },
        },
        // The namespace is in the app, so the Cloud Map service has to be
        // removed before it
        "a VPC given by the ids of a Vpc in the app": {
          create: (Service, opts) => {
            const vpc = new Vpc("MyVpc");
            const cluster = new ClusterClass("MyCluster", {
              vpc: {
                id: vpc.id,
                securityGroups: vpc.securityGroups,
                containerSubnets: vpc.privateSubnets,
                loadBalancerSubnets: vpc.publicSubnets,
                cloudmapNamespaceId: vpc.nodes.cloudmapNamespace.id,
                cloudmapNamespaceName: vpc.nodes.cloudmapNamespace.name,
              },
            });
            new Service(
              "MyService",
              {
                cluster,
                image: "nginx:latest",
                loadBalancer: { rules: [{ listen: "80/http" }] },
              },
              opts,
            );
          },
          check: () =>
            expect(
              pulumi.dependsOn(
                "MyServiceCloudmapService",
                "MyVpcCloudmapNamespace",
              ),
            ).toBe(true),
        },
        "a VPC of your own": {
          create: (Service, opts) => {
            new Service(
              "MyService",
              {
                cluster: customCluster(),
                image: "nginx:latest",
                loadBalancer: { rules: [{ listen: "80/http" }] },
              },
              opts,
            );
          },
          check: () => {
            expect(named("MyServiceCloudmap")).toEqual([]);
            expect(resource("MyServiceService").inputs).toMatchObject({
              networkConfiguration: {
                assignPublicIp: false,
                subnets: ["subnet-private-1", "subnet-private-2"],
                securityGroups: ["sg-1"],
              },
            });
            expect(resource("MyServiceLoadBalancer").inputs.subnets).toEqual([
              "subnet-public-1",
              "subnet-public-2",
            ]);
          },
        },
        "a VPC of your own with a Cloud Map namespace": {
          create: (Service, opts) => {
            new Service(
              "MyService",
              {
                cluster: customCluster({
                  cloudmapNamespaceId: output("ns-1"),
                  cloudmapNamespaceName: "internal",
                }),
                image: "nginx:latest",
                serviceRegistry: { port: 80 },
              },
              opts,
            );
          },
          check: () =>
            expect(resource("MyServiceCloudmapService").inputs).toMatchObject({
              namespaceId: "ns-1",
            }),
        },
        transforms: (Service, opts) => {
          new Service(
            "MyService",
            {
              cluster: cluster(),
              image: { context: app },
              loadBalancer: { rules: [{ listen: "80/http" }] },
              transform: {
                taskRole: { description: "Runs the service" },
                executionRole: (args, opts) => {
                  args.description = "Starts the service";
                  opts.protect = true;
                },
                taskDefinition: (args) => {
                  args.family = "custom-family";
                },
                logGroup: { kmsKeyId: "key-1" },
                image: (args: any) => {
                  args.noCache = true;
                  return undefined;
                },
                service: (args) => {
                  args.enableExecuteCommand = false;
                },
                loadBalancer: { idleTimeout: 120 },
                loadBalancerSecurityGroup: { description: "Mine" },
                listener: (args: any) => {
                  args.sslPolicy = "ELBSecurityPolicy-TLS13-1-2-2021-06";
                  return undefined;
                },
                target: { deregistrationDelay: 10 },
                autoScalingTarget: (args, opts) => {
                  opts.ignoreChanges = ["minCapacity"];
                },
              },
            },
            opts,
          );
        },
        "a transform of the rules on a load balancer it shares": (
          Service,
          opts,
        ) => {
          new Service(
            "MyService",
            {
              cluster: customCluster(),
              image: "nginx:latest",
              loadBalancer: {
                instance: alb(),
                rules: [
                  {
                    listen: "80/http",
                    forward: "8080/http",
                    conditions: { path: "/api/*" },
                    priority: 100,
                  },
                ],
              },
              transform: { listenerRule: { tags: { team: "api" } } },
            },
            opts,
          );
        },
        "roles you already have": {
          original: (opts) =>
            new OriginalService(
              "MyService",
              {
                cluster: cluster(),
                image: "nginx:latest",
                taskRole: "my-task-role",
                executionRole: "my-execution-role",
              },
              opts,
            ),
          v5: (opts) =>
            new Service(
              "MyService",
              {
                cluster: cluster(),
                image: "nginx:latest",
                existing: {
                  taskRole: "my-task-role",
                  executionRole: "my-execution-role",
                },
              },
              opts,
            ),
          check: () => {
            expect(resource("MyServiceTaskRole")).toMatchObject({
              kind: "read",
              options: { id: "my-task-role" },
            });
            expect(resource("MyServiceTaskDefinition").inputs).toMatchObject({
              taskRoleArn: "arn:aws:iam::123456789012:role/my-task-role",
              executionRoleArn:
                "arn:aws:iam::123456789012:role/my-execution-role",
            });
          },
        },
        // What the 4.x Service deprecated, written the way it's written now
        "a public endpoint, its ports and a rule's path": {
          original: (opts) =>
            new OriginalService(
              "MyService",
              {
                cluster: cluster(),
                image: "nginx:latest",
                public: {
                  ports: [
                    { listen: "80/http", forward: "8080/http" },
                    { listen: "80/http", path: "/api/*" },
                  ],
                },
              },
              opts,
            ),
          v5: (opts) =>
            new Service(
              "MyService",
              {
                cluster: cluster(),
                image: "nginx:latest",
                loadBalancer: {
                  rules: [
                    { listen: "80/http", forward: "8080/http" },
                    { listen: "80/http", conditions: { path: "/api/*" } },
                  ],
                },
              },
              opts,
            ),
        },
        // What the 4.x Service takes as an output and the V5 one doesn't
        "a load balancer and scaling given as outputs": {
          original: (opts) =>
            new OriginalService(
              "MyService",
              {
                cluster: cluster(),
                image: "nginx:latest",
                loadBalancer: output({
                  domain: output({
                    name: output("example.com"),
                    aliases: output(["www.example.com"]),
                  }),
                  public: output(false),
                  rules: output([
                    {
                      listen: output("443/https" as const),
                      forward: output("8080/http" as const),
                      conditions: output({ path: output("/api/*") }),
                    },
                    { listen: "443/https" as const },
                  ]),
                  health: output({ "8080/http": output({ path: "/up" }) }),
                }),
                scaling: output({
                  min: output(2),
                  max: 4,
                  cpuUtilization: output(false as const),
                  requestCount: output(100),
                }),
              },
              opts,
            ),
          v5: (opts) =>
            new Service(
              "MyService",
              {
                cluster: cluster(),
                image: "nginx:latest",
                loadBalancer: {
                  // A plain value: the DNS records are named after it
                  domain: {
                    name: "example.com",
                    aliases: ["www.example.com"],
                  },
                  public: output(false),
                  rules: [
                    {
                      listen: "443/https",
                      forward: "8080/http",
                      conditions: { path: "/api/*" },
                    },
                    { listen: "443/https" },
                  ],
                  health: { "8080/http": output({ path: "/up" }) },
                },
                scaling: {
                  min: output(2),
                  max: 4,
                  cpuUtilization: false,
                  requestCount: 100,
                },
              },
              opts,
            ),
        },
        // V5 merges an object transform into the defaults. 4.x replaced a
        // nested object whole, which dropped half of the circuit breaker here.
        "an object transform that sets part of the circuit breaker": {
          create: (Service, opts) => {
            new Service(
              "MyService",
              {
                cluster: cluster(),
                image: "nginx:latest",
                transform: {
                  // Half of it isn't something the 4.x type allows
                  service: {
                    deploymentCircuitBreaker: { rollback: false },
                  } as any,
                },
              },
              opts,
            );
          },
          changed: [["MyServiceService", ["deploymentCircuitBreaker"]]],
          check: () =>
            expect(
              resource("MyServiceService").inputs.deploymentCircuitBreaker,
            ).toEqual({ enable: true, rollback: false }),
        },
      },
    });

    // What something that uses the service reads has to come out the same,
    // wherever the service is and however it's reached
    const placements: Record<string, (Service: ServiceClass) => any> = {
      "in an SST VPC": (Service) =>
        new Service("MyService", {
          cluster: cluster(),
          image: "nginx:latest",
          dev: { command: "npm start" },
        }),
      "behind a load balancer": (Service) =>
        new Service("MyService", {
          cluster: cluster(),
          image: "nginx:latest",
          dev: { command: "npm start" },
          loadBalancer: { rules: [{ listen: "80/http" }] },
        }),
      "behind a load balancer with a domain": (Service) =>
        new Service("MyService", {
          cluster: cluster(),
          image: "nginx:latest",
          dev: { command: "npm start" },
          loadBalancer: {
            domain: { name: "example.com", dns: false, cert: CERT_ARN },
            rules: [{ listen: "443/https", forward: "80/http" }],
          },
        }),
      "behind a load balancer it shares": (Service) =>
        new Service("MyService", {
          cluster: customCluster({
            cloudmapNamespaceId: "ns-1",
            cloudmapNamespaceName: "internal",
          }),
          image: "nginx:latest",
          dev: { command: "npm start" },
          loadBalancer: {
            instance: alb(),
            rules: [
              {
                listen: "80/http",
                forward: "8080/http",
                conditions: { path: "/api/*" },
                priority: 100,
              },
            ],
          },
        }),
      "in a VPC of your own with a Cloud Map namespace": (Service) =>
        new Service("MyService", {
          cluster: customCluster({
            cloudmapNamespaceId: "ns-1",
            cloudmapNamespaceName: "internal",
          }),
          image: "nginx:latest",
          dev: { command: "npm start" },
        }),
    };

    for (const dev of [false, true])
      for (const [name, create] of Object.entries(placements)) {
        it(`is reached the same way ${name}${
          dev ? ", in sst dev" : ""
        }`, async () => {
          const read = async (Service: ServiceClass) => {
            pulumi.reset();
            setSide(Service === OriginalService ? "original" : "v5");
            // @ts-ignore
            global.$dev = dev;
            const service = create(Service);
            await pulumi.settle();
            // Reading the URL fails for a service with no load balancer.
            // Each says why in its own words.
            const url = () => {
              try {
                return service.url;
              } catch {
                return "(fails)";
              }
            };
            return pulumi.resolve({
              url: url(),
              service: service.service,
              link: service.getSSTLink().properties,
              role: service.nodes.taskRole.arn,
              // What `sst dev` runs, which matters to it alone
              dev: dev ? devCommands() : {},
            });
          };

          const original = await read(OriginalService);
          expect(await read(Service)).toEqual(original);
          expect(original.service).toMatch(dev ? /^dev\./ : /^MyService\./);
          if (dev) expect(original.dev.MyService.aws.role).toBe(original.role);
        });
      }

    // With no image settings the Dockerfile at the root of the app is built
    it("a service with no image settings", async () => {
      // @ts-ignore
      const paths = global.$cli.paths;
      const root = paths.root;
      paths.root = app;
      try {
        const create = (Service: ServiceClass) => () => {
          setSide(Service === OriginalService ? "original" : "v5");
          return new Service("MyService", { cluster: cluster() });
        };

        const result = await pulumi.takesOver(
          create(OriginalService),
          create(Service),
        );
        expect(result.changed).toEqual([]);
        // SST 4's version markers, of the cluster and the VPC too
        expect(result.unclaimed.sort()).toEqual([
          "sst:sst:Version::MyClusterVersion",
          "sst:sst:Version::MyVpcVersion",
        ]);
        expect(resource("MyServiceImageMyService").inputs).toMatchObject({
          context: { location: app },
          dockerfile: { location: path.join(app, "Dockerfile") },
        });
      } finally {
        paths.root = root;
      }
    });

    // The task definition and the certificate are named after their parts,
    // and what's named after a container or a protocol is named the way a
    // name is written
    it("keeps what it renames", async () => {
      const create = (Service: ServiceClass) => {
        setSide(Service === OriginalService ? "original" : "v5");
        return new Service("MyService", {
          cluster: cluster(),
          containers: [
            { name: "app", image: { context: app } },
            { name: "admin-panel", image: { context: admin } },
          ],
          loadBalancer: {
            domain: "example.com",
            rules: [
              { listen: "53/tcp_udp", container: "admin-panel" },
              { listen: "443/tls", forward: "8443/tcp", container: "app" },
            ],
          },
        });
      };
      const own = () =>
        pulumi.resources
          .filter((r) => r.parent.endsWith("::MyService"))
          .map((r) => r.name)
          // Not what the DNS adapter creates, or the dev commands
          .filter((name) => !/Record|ZoneLookup|Dev/.test(name))
          .sort();

      create(OriginalService);
      await pulumi.settle();
      const original = pulumi.graph();
      expect(own()).toEqual([
        "MyServiceAutoScalingCpuPolicy",
        "MyServiceAutoScalingMemoryPolicy",
        "MyServiceAutoScalingTarget",
        "MyServiceCloudmapService",
        "MyServiceExecutionRole",
        "MyServiceImageadmin-panel",
        "MyServiceImageapp",
        "MyServiceListenerTCP_UDP53",
        "MyServiceListenerTLS443",
        "MyServiceLoadBalancer",
        "MyServiceLoadBalancerSecurityGroup",
        "MyServiceLogGroupadmin-panel",
        "MyServiceLogGroupapp",
        "MyServiceService",
        "MyServiceSsl",
        "MyServiceTargetadmin-panelTCP_UDP53",
        "MyServiceTargetappTCP8443",
        "MyServiceTask",
        "MyServiceTaskRole",
      ]);

      pulumi.reset();
      create(Service);
      await pulumi.settle();
      expect(own()).toEqual([
        "MyServiceAutoScalingCpuPolicy",
        "MyServiceAutoScalingMemoryPolicy",
        "MyServiceAutoScalingTarget",
        "MyServiceCertificate",
        "MyServiceCloudmapService",
        "MyServiceExecutionRole",
        "MyServiceImageAdminpanel",
        "MyServiceImageApp",
        "MyServiceListenerTCPUDP53",
        "MyServiceListenerTLS443",
        "MyServiceLoadBalancer",
        "MyServiceLoadBalancerSecurityGroup",
        "MyServiceLogGroupAdminpanel",
        "MyServiceLogGroupApp",
        "MyServiceService",
        "MyServiceTargetAdminpanelTCPUDP53",
        "MyServiceTargetAppTCP8443",
        "MyServiceTaskDefinition",
        "MyServiceTaskRole",
      ]);
      const result = pulumi.takeover(original);
      expect(result.changed).toEqual([]);
      expect(result.unclaimed.sort()).toEqual([
        "sst:sst:Version::MyClusterVersion",
        "sst:sst:Version::MyVpcVersion",
      ]);
    });
  });

  describe("in sst dev", () => {
    beforeEach(() => {
      // @ts-ignore
      global.$dev = true;
    });

    pulumi.takeoverCases({
      original: () => OriginalService,
      v5: () => Service,
      needlessOrder: /^MyServiceLoadBalancer before MyClusterCluster$/,
      cases: {
        "a service with a command to run": {
          unclaimed: [`${DEV_COMMAND}::MyServiceDev`],
          create: (Service, opts) => {
            new Service(
              "MyService",
              {
                cluster: cluster(),
                image: { context: app },
                loadBalancer: { rules: [{ listen: "80/http" }] },
                link: [new Bucket("MyBucket")],
                dev: { command: "node dev.js", url: "http://localhost:3000" },
              },
              opts,
            );
          },
          // The role alone: the service runs on the user's machine
          check: () =>
            expect(named("MyService")).toEqual([
              "MyService",
              "MyServiceDevCommandMyService",
              "MyServiceTaskRole",
            ]),
        },
        "a service that's deployed all the same": {
          create: (Service, opts) => {
            new Service(
              "MyService",
              {
                cluster: cluster(),
                image: "nginx:latest",
                loadBalancer: { rules: [{ listen: "80/http" }] },
                dev: false,
              },
              opts,
            );
          },
          check: () => expect(resource("MyServiceService").type).toBe(SERVICE),
        },
      },
    });

    it("gives a container with no command, or an empty one, no pane", async () => {
      new Service("MyService", {
        cluster: cluster(),
        containers: [
          { name: "none", image: "nginx:latest" },
          { name: "empty", image: "nginx:latest", dev: { command: "" } },
          {
            name: "app",
            image: "nginx:latest",
            dev: { command: "node app.js" },
          },
        ],
      });
      await pulumi.settle();

      expect(Object.keys(devCommands())).toEqual(["MyServiceapp"]);
      expect(
        pulumi.resources
          .filter((r) => r.type === DEV_COMMAND)
          .map((r) => r.name),
      ).toEqual(["MyServiceDevCommandApp"]);
    });

    it("runs each container's command in place of the service", async () => {
      const create = (Service: ServiceClass) =>
        new Service("MyService", {
          cluster: cluster(),
          containers: [
            {
              name: "app",
              image: { context: app },
              environment: { ROLE: "app" },
              dev: { command: "node app.js" },
            },
            {
              name: "admin-panel",
              image: "nginx:latest",
              environment: output({ ROLE: output("admin") }),
              dev: {
                command: output("node admin.js"),
                autostart: output(false),
                directory: "packages/admin",
              },
            },
          ],
          link: [new Bucket("MyBucket")],
        });

      create(OriginalService);
      await pulumi.settle();
      const original = devCommands();

      pulumi.reset();
      const service = create(Service) as InstanceType<typeof Service>;
      await pulumi.settle();
      expect(devCommands()).toEqual(original);
      expect(devCommands()).toEqual({
        MyServiceapp: {
          title: "MyServiceapp",
          command: "node app.js",
          autostart: true,
          directory: app,
          links: ["MyBucket"],
          environment: { ROLE: "app", AWS_REGION: "us-east-1" },
          aws: { role: mockArn("MyServiceTaskRole") },
        },
        "MyServiceadmin-panel": {
          title: "MyServiceadmin-panel",
          command: "node admin.js",
          autostart: false,
          directory: "packages/admin",
          links: ["MyBucket"],
          environment: { ROLE: "admin", AWS_REGION: "us-east-1" },
          aws: { role: mockArn("MyServiceTaskRole") },
        },
      });

      // Nothing is built or deployed but the role the commands run as, which
      // the account can assume
      expect(named("MyService")).toEqual([
        "MyService",
        "MyServiceDevCommandAdminpanel",
        "MyServiceDevCommandApp",
        "MyServiceTaskRole",
      ]);
      expect(
        resource("MyServiceTaskRole").inputs.assumeRolePolicy,
      ).toMatchObject({
        Statement: [
          {
            Principal: {
              Service: "ecs-tasks.amazonaws.com",
              AWS: "123456789012",
            },
          },
        ],
      });
      expect(service.nodes.taskRole!.urn).toBeDefined();
      expect(Object.keys(service.nodes.devCommand).sort()).toEqual([
        "admin-panel",
        "app",
      ]);
      expect(() => service.nodes.service).toThrow(
        /Cannot access `nodes.service` of "MyService" in `sst dev`. It runs locally there/,
      );
      expect(() => service.nodes.cloudmapService).toThrow(/in `sst dev`/);
      expect(() => service.nodes.listener).toThrow(/in `sst dev`/);
      expect(pulumi.outputsOf("MyService")).toEqual({});
    });

    // As SST 4's does from 4.26.0 (#267)
    it("runs the service's own command when none of its containers has one", async () => {
      const create = (Service: ServiceClass) =>
        new Service("MyService", {
          cluster: cluster(),
          containers: [
            { name: "app", image: { context: app } },
            { name: "sidecar", image: "nginx:latest" },
          ],
          link: [new Bucket("MyBucket")],
          dev: {
            command: output("npm run dev"),
            autostart: false,
            directory: "packages/web",
          },
        });

      create(OriginalService);
      await pulumi.settle();
      const original = devCommands();

      pulumi.reset();
      const service = create(Service) as InstanceType<typeof Service>;
      await pulumi.settle();
      expect(devCommands()).toEqual(original);
      expect(devCommands()).toEqual({
        MyService: {
          title: "MyService",
          command: "npm run dev",
          autostart: false,
          directory: "packages/web",
          links: ["MyBucket"],
          environment: { AWS_REGION: "us-east-1" },
          aws: { role: mockArn("MyServiceTaskRole") },
        },
      });
      expect(Object.keys(service.nodes.devCommand)).toEqual(["MyService"]);
    });

    it("has a placeholder for the URL of a load balancer", async () => {
      const service = new Service("MyService", {
        cluster: cluster(),
        image: "nginx:latest",
        loadBalancer: { rules: [{ listen: "80/http" }] },
      });
      await pulumi.settle();

      expect(await pulumi.resolve(service.url)).toBe(
        "http://url-unavailable-in-dev.mode",
      );
      expect(
        await pulumi.resolve((service as any).getSSTLink().properties),
      ).toEqual({
        url: "http://url-unavailable-in-dev.mode",
        service: "dev.sst",
      });
    });

    it("has no URL without a load balancer", async () => {
      const service = new Service("MyService", {
        cluster: cluster(),
        image: "nginx:latest",
        dev: { url: "http://localhost:3000" },
      });
      await pulumi.settle();

      expect(() => service.url).toThrow(
        `The "MyService" service has no "url": it has no "loadBalancer".`,
      );
    });

    it("checks the load balancer it isn't deploying", () => {
      expect(
        () =>
          new Service("MyService", {
            cluster: cluster(),
            image: "nginx:latest",
            loadBalancer: { rules: [{ listen: "443/https" }] },
          }),
      ).toThrow(
        `A rule of the load balancer of the "MyService" service listens on https, which needs a certificate. Set the "domain" of the load balancer.`,
      );
    });
  });

  it("runs one container named after the service by default", async () => {
    const service = new Service("MyService", {
      cluster: cluster(),
      image: "nginx:latest",
    });
    await pulumi.settle();

    expect(named("MyService")).toEqual([
      "MyService",
      "MyServiceAutoScalingCpuPolicy",
      "MyServiceAutoScalingMemoryPolicy",
      "MyServiceAutoScalingTarget",
      "MyServiceCloudmapService",
      "MyServiceExecutionRole",
      "MyServiceLogGroupMyService",
      "MyServiceService",
      "MyServiceTaskDefinition",
      "MyServiceTaskRole",
    ]);
    expect(definitions()).toMatchObject([
      { name: "MyService", image: "nginx:latest" },
    ]);
    expect(resource("MyServiceService").inputs).toEqual({
      name: "MyService",
      cluster: mockArn("MyClusterCluster"),
      taskDefinition: mockArn("MyServiceTaskDefinition"),
      desiredCount: 1,
      launchType: "FARGATE",
      networkConfiguration: {
        assignPublicIp: true,
        subnets: ["MyVpcPublicSubnet1_id", "MyVpcPublicSubnet2_id"],
        securityGroups: ["MyVpcSecurityGroup_id"],
      },
      deploymentCircuitBreaker: { enable: true, rollback: true },
      loadBalancers: [],
      enableExecuteCommand: true,
      serviceRegistries: { registryArn: mockArn("MyServiceCloudmapService") },
      waitForSteadyState: false,
    });
    expect(resource("MyServiceCloudmapService").inputs).toEqual({
      name: "MyService.test.app",
      namespaceId: "MyVpcCloudmapNamespace_id",
      forceDestroy: true,
      dnsConfig: {
        namespaceId: "MyVpcCloudmapNamespace_id",
        dnsRecords: [{ ttl: 60, type: "A" }],
      },
    });
    expect(resource("MyServiceAutoScalingTarget").inputs).toMatchObject({
      resourceId: expect.stringMatching(/^service\/.+\/MyService$/),
      minCapacity: 1,
      maxCapacity: 1,
    });
    expect(
      resource("MyServiceAutoScalingCpuPolicy").inputs
        .targetTrackingScalingPolicyConfiguration,
    ).toEqual({
      predefinedMetricSpecification: {
        predefinedMetricType: "ECSServiceAverageCPUUtilization",
      },
      targetValue: 70,
    });

    // The resources, and the Cloud Map service as an output of it
    expect(service.nodes.service.urn).toBeDefined();
    expect(service.nodes.taskDefinition!.urn).toBeDefined();
    expect(service.nodes.loadBalancer).toBe(undefined);
    expect(service.nodes.autoScalingRequestCountPolicy).toBe(undefined);
    expect(await pulumi.resolve(service.nodes.cloudmapService.arn)).toBe(
      mockArn("MyServiceCloudmapService"),
    );
    expect(() => service.url).toThrow(/it has no "loadBalancer"/);
    expect(await pulumi.resolve(service.service)).toBe(
      "MyService.test.app.sst",
    );
    expect(
      await pulumi.resolve((service as any).getSSTLink().properties),
    ).toEqual({ service: "MyService.test.app.sst" });
    expect(pulumi.outputsOf("MyService")).toEqual({});
  });

  it("listens, forwards and redirects with a load balancer of its own", async () => {
    const service = new Service("MyService", {
      cluster: cluster(),
      containers: [
        { name: "app", image: "nginx:latest" },
        { name: "admin", image: "nginx:latest" },
      ],
      loadBalancer: {
        domain: { name: "example.com", dns: false, cert: CERT_ARN },
        rules: [
          { listen: "80/http", redirect: "443/https" },
          { listen: "443/https", forward: "8080/http", container: "app" },
          {
            listen: "443/https",
            forward: "8080/http",
            container: "app",
            conditions: { path: "/api/*" },
          },
          {
            listen: "443/https",
            forward: "9000/http",
            container: "admin",
            conditions: { path: "/admin/*" },
          },
        ],
        health: { "9000/http": { path: "/up" } },
      },
      transform: {
        target: (args, _opts, _name, id) => {
          args.tags = { target: id };
        },
        listener: (args, _opts, _name, id) => {
          args.tags = { listener: id };
        },
        listenerRule: (args, _opts, _name, id) => {
          args.tags = { rule: id };
        },
      },
    });
    await pulumi.settle();

    // A target group for each container port, a listener for each port, and
    // a listener rule for each rule with conditions
    expect(Object.keys(service.nodes.target)).toEqual([
      "appHTTP8080",
      "adminHTTP9000",
    ]);
    expect(Object.keys(service.nodes.listener)).toEqual(["HTTP80", "HTTPS443"]);
    const rules = Object.keys(service.nodes.listenerRule);
    expect(rules).toEqual([
      expect.stringMatching(/^HTTPS443Rule[a-z]{4}$/),
      expect.stringMatching(/^HTTPS443Rule[a-z]{4}$/),
    ]);

    expect(resource("MyServiceLoadBalancer").inputs).toMatchObject({
      internal: false,
      loadBalancerType: "application",
      subnets: ["MyVpcPublicSubnet1_id", "MyVpcPublicSubnet2_id"],
      securityGroups: ["MyServiceLoadBalancerSecurityGroup_id"],
      enableCrossZoneLoadBalancing: true,
    });
    expect(resource("MyServiceTargetAppHTTP8080").inputs).toEqual({
      namePrefix: "HTTP",
      port: 8080,
      protocol: "HTTP",
      targetType: "ip",
      vpcId: "MyVpcVpc_id",
      tags: { target: "appHTTP8080" },
    });
    expect(resource("MyServiceTargetAdminHTTP9000").inputs.healthCheck).toEqual(
      {
        path: "/up",
        interval: 30,
        timeout: 5,
        healthyThreshold: 5,
        unhealthyThreshold: 2,
        matcher: "200",
      },
    );
    expect(resource("MyServiceListenerHTTP80").inputs).toMatchObject({
      port: 80,
      protocol: "HTTP",
      defaultActions: [
        {
          type: "redirect",
          redirect: { port: "443", protocol: "HTTPS", statusCode: "HTTP_301" },
        },
      ],
      tags: { listener: "HTTP80" },
    });
    expect(resource("MyServiceListenerHTTPS443").inputs).toMatchObject({
      certificateArn: CERT_ARN,
      defaultActions: [
        {
          type: "forward",
          targetGroupArn: expect.stringContaining(
            "/MyServiceTargetAppHTTP8080/",
          ),
        },
      ],
    });
    const rule = pulumi.resources.find(
      (r) => r.inputs.tags?.rule === rules[1],
    )!;
    expect(rule.name).toBe(`MyServiceListenerRule${rules[1]}`);
    expect(rule.inputs).toMatchObject({
      listenerArn: mockArn("MyServiceListenerHTTPS443"),
      actions: [
        {
          type: "forward",
          targetGroupArn: expect.stringContaining(
            "/MyServiceTargetAdminHTTP9000/",
          ),
        },
      ],
      conditions: [{ pathPattern: { values: ["/admin/*"] } }],
    });
    // The service registers each target once
    expect(resource("MyServiceService").inputs.loadBalancers).toEqual([
      {
        targetGroupArn: expect.stringContaining("/MyServiceTargetAppHTTP8080/"),
        containerName: "app",
        containerPort: 8080,
      },
      {
        targetGroupArn: expect.stringContaining(
          "/MyServiceTargetAdminHTTP9000/",
        ),
        containerName: "admin",
        containerPort: 9000,
      },
    ]);

    expect(await pulumi.resolve(service.url)).toBe("https://example.com/");
    expect(pulumi.outputsOf("MyService")).toEqual({
      _sst: { contract: 1, hint: "https://example.com/" },
    });
    expect(
      await pulumi.resolve((service as any).getSSTLink().properties),
    ).toEqual({
      url: "https://example.com/",
      service: "MyService.test.app.sst",
    });
  });

  // A target group has to be on a load balancer before a service can use it
  it("waits for what sends traffic to its targets", async () => {
    new Service("MyService", {
      cluster: cluster(),
      image: "nginx:latest",
      loadBalancer: {
        rules: [
          { listen: "80/http" },
          {
            listen: "80/http",
            forward: "8080/http",
            conditions: { path: "/api/*" },
          },
        ],
      },
    });
    await pulumi.settle();

    const waitsFor = resource("MyServiceService").options.dependencies.map(
      (urn: string) => urn.split("::").pop(),
    );
    expect(waitsFor).toContain("MyServiceListenerHTTP80");
    expect(waitsFor).toContainEqual(
      expect.stringMatching(/^MyServiceListenerRuleHTTP80Rule/),
    );
  });

  it("answers what matches no rule with a 403", async () => {
    new Service("MyService", {
      cluster: cluster(),
      image: "nginx:latest",
      loadBalancer: {
        rules: [{ listen: "80/http", conditions: { path: "/api/*" } }],
      },
    });
    await pulumi.settle();

    expect(resource("MyServiceListenerHTTP80").inputs.defaultActions).toEqual([
      {
        type: "fixed-response",
        fixedResponse: {
          statusCode: "403",
          contentType: "text/plain",
          messageBody: "Forbidden",
        },
      },
    ]);
  });

  it("puts a private load balancer in the private subnets", async () => {
    new Service("MyService", {
      cluster: cluster(),
      image: "nginx:latest",
      loadBalancer: { public: false, rules: [{ listen: "80/http" }] },
    });
    await pulumi.settle();

    expect(resource("MyServiceLoadBalancer").inputs).toMatchObject({
      internal: true,
      subnets: ["MyVpcPrivateSubnet1_id", "MyVpcPrivateSubnet2_id"],
    });
  });

  it("adds its targets and rules to a load balancer it shares", async () => {
    const service = new Service("MyService", {
      cluster: customCluster(),
      image: "nginx:latest",
      loadBalancer: {
        instance: alb(),
        rules: [
          {
            listen: "80/http",
            forward: "8080/http",
            conditions: { path: "/api/*" },
            priority: 100,
          },
          {
            listen: "8080/http",
            forward: "8080/http",
            conditions: { path: "/v2/*" },
            priority: 5,
          },
        ],
      },
      scaling: { requestCount: 500 },
    });
    await pulumi.settle();

    expect(Object.keys(service.nodes.target)).toEqual(["MyServiceHTTP8080"]);
    expect(Object.keys(service.nodes.listenerRule)).toEqual([
      "HTTP80P100",
      "HTTP8080P5",
    ]);
    expect(service.nodes.loadBalancer).toBe(undefined);
    expect(named("MyServiceLoadBalancer")).toEqual([]);
    expect(resource("MyServiceTargetMyServiceHTTP8080").inputs).toMatchObject({
      vpcId: "vpc-1",
      healthCheck: {
        path: "/",
        interval: 30,
        timeout: 5,
        healthyThreshold: 5,
        unhealthyThreshold: 2,
        matcher: "200",
      },
    });
    expect(resource("MyServiceListenerRuleHTTP80P100").inputs).toMatchObject({
      listenerArn: mockArn("MyAlbListenerHTTP80"),
      priority: 100,
      conditions: [{ pathPattern: { values: ["/api/*"] } }],
    });
    expect(resource("MyServiceService").inputs.loadBalancers).toEqual([
      {
        targetGroupArn: expect.stringContaining(
          "/MyServiceTargetMyServiceHTTP8080/",
        ),
        containerName: "MyService",
        containerPort: 8080,
      },
    ]);
    expect(
      resource("MyServiceAutoScalingRequestCountPolicy").inputs
        .targetTrackingScalingPolicyConfiguration,
    ).toEqual({
      predefinedMetricSpecification: {
        predefinedMetricType: "ALBRequestCountPerTarget",
        resourceLabel:
          "app/MyAlbLoadBalancer/50dc6c495c0c9188/targetgroup/MyServiceTargetMyServiceHTTP8080/73e2d6bc24d8a067",
      },
      targetValue: 500,
    });
    expect(await pulumi.resolve(service.url)).toBe(
      "http://MyAlbLoadBalancer.us-east-1.elb.amazonaws.com",
    );
  });

  it("has no Cloud Map service in a VPC without a namespace", async () => {
    const service = new Service("MyService", {
      cluster: customCluster(),
      image: "nginx:latest",
    });
    await pulumi.settle();

    expect(named("MyServiceCloudmap")).toEqual([]);
    expect(resource("MyServiceService").inputs.serviceRegistries).toBe(
      undefined,
    );
    expect(
      await pulumi.resolve((service as any).getSSTLink().properties),
    ).toEqual({});
  });

  it("registers in the Cloud Map namespace of a VPC of your own", async () => {
    const service = new Service("MyService", {
      cluster: customCluster({
        cloudmapNamespaceId: "ns-1",
        cloudmapNamespaceName: "internal",
      }),
      image: "nginx:latest",
      serviceRegistry: { port: 8080 },
      transform: { cloudmapService: { description: "Mine" } },
    });
    await pulumi.settle();

    expect(resource("MyServiceCloudmapService").inputs).toMatchObject({
      namespaceId: "ns-1",
      description: "Mine",
      dnsConfig: {
        dnsRecords: [
          { ttl: 60, type: "SRV" },
          { ttl: 60, type: "A" },
        ],
      },
    });
    expect(resource("MyServiceService").inputs.serviceRegistries).toEqual({
      registryArn: mockArn("MyServiceCloudmapService"),
      port: 8080,
    });
    expect(await pulumi.resolve(service.nodes.cloudmapService.arn)).toBe(
      mockArn("MyServiceCloudmapService"),
    );
    expect(await pulumi.resolve(service.service)).toBe(
      "MyService.test.app.internal",
    );
  });

  it("uses a Cloud Map service you already have", async () => {
    const service = new Service("MyService", {
      cluster: cluster(),
      image: "nginx:latest",
      existing: { cloudmapService: "srv-1" },
    });
    await pulumi.settle();

    expect(resource("MyServiceCloudmapService")).toMatchObject({
      kind: "read",
      options: { id: "srv-1" },
    });
    expect(await pulumi.resolve(service.nodes.cloudmapService.id)).toBe(
      "srv-1",
    );
  });

  // What a deploy removes first. AWS refuses to delete what's still in use.
  describe("when it's removed", () => {
    // The load balancer is what holds on to the certificate, and nothing
    // it's given says so (anomalyco/sst#6934)
    it("removes its load balancer before the certificate", async () => {
      new Service("MyService", {
        cluster: cluster(),
        image: "nginx:latest",
        loadBalancer: {
          domain: "example.com",
          rules: [{ listen: "443/https", forward: "8080/http" }],
        },
      });
      await pulumi.settle();

      expect(
        pulumi.dependsOn("MyServiceLoadBalancer", /^MyServiceCertificate/),
      ).toBe(true);
    });

    it("removes its Cloud Map service before the namespace", async () => {
      new Service("MyService", { cluster: cluster(), image: "nginx:latest" });
      await pulumi.settle();

      expect(
        pulumi.dependsOn("MyServiceCloudmapService", "MyVpcCloudmapNamespace"),
      ).toBe(true);
    });

    it("removes the ECS service before the listeners its target groups are on", async () => {
      new Service("MyService", {
        cluster: cluster(),
        image: "nginx:latest",
        loadBalancer: { rules: [{ listen: "80/http", forward: "8080/http" }] },
      });
      await pulumi.settle();

      expect(
        pulumi.dependsOn("MyServiceService", "MyServiceListenerHTTP80"),
      ).toBe(true);
    });
  });

  it("is in the region of the provider it's given", async () => {
    const { Provider } = await import("@pulumi/aws");
    new Service(
      "MyService",
      { cluster: cluster(), image: "nginx:latest" },
      { providers: [new Provider("West", { region: "us-west-2" })] },
    );
    await pulumi.settle();

    const [container] = JSON.parse(
      resource("MyServiceTaskDefinition").inputs.containerDefinitions,
    );
    expect(container.logConfiguration.options["awslogs-region"]).toBe(
      "us-west-2",
    );
  });

  it("lets each container read its own environment files", async () => {
    new Service("MyService", {
      cluster: cluster(),
      containers: [
        {
          name: "app",
          image: "nginx:latest",
          environmentFiles: ["arn:aws:s3:::my-bucket/app.env"],
        },
        {
          name: "worker",
          image: "nginx:latest",
          environmentFiles: output(["arn:aws:s3:::my-bucket/worker.env"]),
        },
      ],
    });
    await pulumi.settle();

    expect(
      JSON.parse(
        resource("MyServiceExecutionRole").inputs.inlinePolicies[0].policy,
      ).statements,
    ).toContainEqual({
      sid: "ReadEnvironmentFiles",
      actions: ["s3:GetObject"],
      resources: [
        "arn:aws:s3:::my-bucket/app.env",
        "arn:aws:s3:::my-bucket/worker.env",
      ],
    });
  });

  // It's run the way it is: nothing it would be made with is created
  describe("with a task definition you already have", () => {
    const ARN = "arn:aws:ecs:us-east-1:123456789012:task-definition/theirs:3";
    const given = (args: object = {}, existing: object = {}) =>
      new Service("MyService", {
        cluster: cluster(),
        ...args,
        existing: { taskDefinition: ARN, ...existing },
      } as any);
    const made = () =>
      pulumi.resources
        .filter(
          (r) =>
            r.name.startsWith("MyService") &&
            [ROLE, IMAGE, LOG_GROUP, TASK_DEFINITION].includes(r.type),
        )
        .map((r) => [r.kind, r.name]);

    it("creates no roles, images or log groups", async () => {
      const service = given({
        loadBalancer: {
          rules: [
            { listen: "80/http", forward: "8080/http", container: "app" },
          ],
        },
      });
      await pulumi.settle();

      expect(made()).toEqual([["read", "MyServiceTaskDefinition"]]);
      expect(resource("MyServiceService").inputs).toMatchObject({
        taskDefinition: ARN,
        loadBalancers: [
          {
            containerName: "app",
            containerPort: 8080,
            targetGroupArn: expect.stringContaining(
              "MyServiceTargetAppHTTP8080",
            ),
          },
        ],
      });
      expect(service.nodes.taskRole).toBeUndefined();
      expect(service.nodes.executionRole).toBeUndefined();
      expect(await pulumi.resolve(service.nodes.taskDefinition!.arn)).toBe(ARN);
      expect(Object.keys(service.nodes.logGroup)).toEqual([]);
    });

    // Its containers aren't the service's to know
    it("has a rule name the container it forwards to", () => {
      expect(() =>
        given({ loadBalancer: { rules: [{ listen: "80/http" }] } }),
      ).toThrow(
        `Rule 1 of the load balancer of the "MyService" service has to name the "container" it forwards to, one of the containers of the existing "taskDefinition" the service is given.`,
      );
    });

    it("runs a dev command as its task role in sst dev", async () => {
      // @ts-ignore
      global.$dev = true;
      given({ dev: { command: "npm run dev" } });
      await pulumi.settle();

      expect(made()).toEqual([["read", "MyServiceTaskDefinition"]]);
      expect(devCommands()).toMatchObject({
        MyService: {
          command: "npm run dev",
          directory: ".",
          aws: { role: "arn:aws:iam::123456789012:role/their-task-role" },
        },
      });
    });

    it("refuses what would make one", async () => {
      expect(() =>
        given({
          image: "nginx:latest",
          health: { command: ["CMD", "true"] },
          link: [],
        }),
      ).toThrow(
        `The "MyService" service is given an existing "taskDefinition", which it uses the way it is. Remove "image", "link", "health" from its args.`,
      );
      expect(() =>
        given({ containers: [{ name: "app" }], permissions: [] }),
      ).toThrow(/Remove "containers", "permissions" from its args/);
      // How it's run is the service's
      expect(() =>
        given({
          scaling: { max: 2 },
          capacity: "spot",
          wait: true,
          dev: { command: "npm run dev" },
        }),
      ).not.toThrow();
      for (const key of ["taskRole", "executionRole", "logGroup"])
        expect(() => given({}, { [key]: "theirs" })).toThrow(
          `"existing.${key}" isn't an option for the "MyService" service. It's given an existing "taskDefinition", which it uses the way it is, so it creates nothing this would stand in for. Remove it.`,
        );
      await pulumi.settle();
    });
  });

  // An ECS service that's already deployed is only referenced
  describe("with an ECS service you already have", () => {
    const given = (args: object = {}, existing: object = {}) =>
      new Service("MyService", {
        cluster: cluster(),
        ...args,
        existing: { service: "my-cluster/their-service", ...existing },
      } as any);

    it("creates nothing", async () => {
      const service = given();
      await pulumi.settle();

      expect(
        pulumi.resources
          .filter((r) => r.name.startsWith("MyService"))
          .map((r) => [r.kind, r.name]),
      ).toEqual([
        ["register", "MyService"],
        ["read", "MyServiceService"],
      ]);
      expect(await pulumi.resolve(service.nodes.service.name)).toBe(
        "their-service",
      );
      expect(service.nodes.taskDefinition).toBeUndefined();
      expect(service.nodes.taskRole).toBeUndefined();
      expect(service.nodes.autoScalingTarget).toBeUndefined();
      expect(() => service.nodes.cloudmapService).toThrow(
        `The "MyService" service has no "nodes.cloudmapService": it's given an existing "service", and no "cloudmapService" with it.`,
      );
      expect(() => service.url).toThrow(/it has no "loadBalancer"/);
      expect(
        await pulumi.resolve((service as any).getSSTLink().properties),
      ).toEqual({});
      expect(pulumi.outputsOf("MyService")).toEqual({});
    });

    it("is reached by the Cloud Map service it's registered in", async () => {
      const service = given({}, { cloudmapService: "srv-1" });
      await pulumi.settle();

      expect(resource("MyServiceCloudmapService")).toMatchObject({
        kind: "read",
        options: { id: "srv-1" },
      });
      expect(await pulumi.resolve(service.service)).toBe("their-service.sst");
    });

    it("is the same in sst dev", async () => {
      // @ts-ignore
      global.$dev = true;
      const service = given();
      await pulumi.settle();

      expect(named("MyService")).toEqual(["MyService", "MyServiceService"]);
      expect(service.nodes.service).toBeDefined();
    });

    it("refuses what would configure it", async () => {
      expect(() =>
        given({
          image: "nginx:latest",
          loadBalancer: { rules: [{ listen: "80/http" }] },
          scaling: { max: 2 },
          dev: { command: "npm run dev" },
        }),
      ).toThrow(
        `The "MyService" service is given an existing "service", which it uses the way it is. Remove "image", "loadBalancer", "scaling", "dev" from its args.`,
      );
      expect(() => given({ dev: false })).not.toThrow();
      for (const key of ["taskDefinition", "loadBalancer", "taskRole"])
        expect(() => given({}, { [key]: "theirs" })).toThrow(
          `"existing.${key}" isn't an option for the "MyService" service. It's given an existing "service", which it uses the way it is, so it creates nothing this would stand in for. Remove it.`,
        );
      await pulumi.settle();
    });

    // Made when it's read
    it("says why it has no host name", async () => {
      const errors = await applyErrors(() => given().service, pulumi.settle);
      expect([...new Set(errors)]).toEqual([
        `The "MyService" service has no Cloud Map "service" name: it's given an existing "service", and no "cloudmapService" with it.`,
      ]);
    });
  });

  describe("what it's given", () => {
    const create = (args: object) => () =>
      new Service("MyService", {
        cluster: cluster(),
        image: "nginx:latest",
        ...args,
      } as any);
    const balanced = (loadBalancer: object, args: object = {}) =>
      create({ loadBalancer, ...args });
    const shared = (rule: object, args: object = {}) =>
      create({
        cluster: customCluster(),
        loadBalancer: {
          instance: alb(),
          rules: [
            {
              listen: "80/http",
              forward: "8080/http",
              conditions: { path: "/api/*" },
              priority: 100,
              ...rule,
            },
          ],
        },
        ...args,
      });

    it("points taskRole and executionRole at existing", () => {
      expect(create({ taskRole: "my-task-role" })).toThrow(
        `"taskRole" isn't an option for the "MyService" service. Pass the role, or its name, as "existing: { taskRole }".`,
      );
      expect(create({ executionRole: "my-execution-role" })).toThrow(
        `"executionRole" isn't an option for the "MyService" service. Pass the role, or its name, as "existing: { executionRole }".`,
      );
    });

    it("points what the 4.x Service deprecated at what replaced it", () => {
      expect(create({ public: { rules: [{ listen: "80/http" }] } })).toThrow(
        `"public" isn't an option for the "MyService" service. It's "loadBalancer" now, with the same settings.`,
      );
      expect(balanced({ ports: [{ listen: "80/http" }] })).toThrow(
        `"ports" isn't an option for the load balancer of the "MyService" service. It's "rules" now.`,
      );
      expect(
        balanced({ rules: [{ listen: "80/http", path: "/api/*" }] }),
      ).toThrow(
        `"path" isn't an option for rule 1 of the load balancer of the "MyService" service. It's "conditions: { path }" now.`,
      );
    });

    it("takes an image you already have as the container's image", () => {
      expect(
        create({ existing: { image: { MyService: "my-image" } } }),
      ).toThrow(
        `"existing.image" isn't an option for the "MyService" service. Set the "image" of the container to the image's reference.`,
      );
    });

    it("can't have both containers and a top-level health check", () => {
      expect(
        create({
          image: undefined,
          health: { command: ["CMD", "true"] },
          containers: [{ name: "app", image: "nginx:latest" }],
        }),
      ).toThrow(
        `"health" isn't an option for the "MyService" service, which has "containers". Set it on each container.`,
      );
      // They'd be dropped
      expect(
        create({
          image: undefined,
          entrypoint: ["tini"],
          containers: [{ name: "app", image: "nginx:latest" }],
        }),
      ).toThrow(
        `"entrypoint" isn't an option for the "MyService" service, which has "containers". Set it on each container.`,
      );
      // The service's own command would never run next to a container's, and
      // what it's started with is only for it
      expect(
        create({
          image: undefined,
          dev: { command: "npm run dev" },
          containers: [
            { name: "app", image: "nginx:latest" },
            {
              name: "admin",
              image: "nginx:latest",
              dev: { command: "node admin.js" },
            },
          ],
        }),
      ).toThrow(
        `"dev.command" isn't an option for the "MyService" service, which has "containers": its "admin" container has a "dev.command" of its own, and only the containers' commands run. Set it in the "dev" of each container.`,
      );
      expect(
        create({
          image: undefined,
          dev: { autostart: false },
          containers: [{ name: "app", image: "nginx:latest" }],
        }),
      ).toThrow(
        `"dev.autostart" isn't an option for the "MyService" service, which has "containers" and no "dev.command": it's for the pane that command runs. Set "dev.command" too, or set it in the "dev" of each container.`,
      );
    });

    it("rejects what decides the resources given as an output", () => {
      expect(create({ containers: output([{ name: "app" }]) })).toThrow(
        /The "containers" of the "MyService" service has to be a plain value/,
      );
      expect(create({ loadBalancer: output({ rules: [] }) })).toThrow(
        /The "loadBalancer" of the "MyService" service has to be a plain value/,
      );
      expect(balanced({ rules: output([{ listen: "80/http" }]) })).toThrow(
        /The "rules" of the load balancer of the "MyService" service has to be a plain value/,
      );
      expect(balanced({ rules: [{ listen: output("80/http") }] })).toThrow(
        /Rule 1 of the load balancer of the "MyService" service has to be a plain value/,
      );
      expect(
        balanced({
          rules: [
            { listen: "80/http" },
            { listen: "80/http", conditions: { path: output("/api/*") } },
          ],
        }),
      ).toThrow(/Rule 2 of the load balancer of the "MyService" service/);
      expect(
        balanced({
          domain: output("example.com"),
          rules: [{ listen: "80/http" }],
        }),
      ).toThrow(/The "domain" of the load balancer of the "MyService" service/);
      expect(
        balanced({
          domain: { name: "example.com", aliases: output(["a.example.com"]) },
          rules: [{ listen: "80/http" }],
        }),
      ).toThrow(
        /The domain's "aliases" in the load balancer of the "MyService"/,
      );
      expect(create({ scaling: output({ max: 2 }) })).toThrow(
        /The "scaling" of the "MyService" service has to be a plain value/,
      );
      expect(create({ scaling: { cpuUtilization: output(50) } })).toThrow(
        /The "scaling.cpuUtilization" of the "MyService" service/,
      );
      expect(create({ dev: output(false) })).toThrow(
        /The "dev" of the "MyService" service has to be a plain value/,
      );
    });

    it("needs rules for a load balancer", () => {
      const message = `The load balancer of the "MyService" service has no "rules". Give it at least one.`;
      expect(balanced({})).toThrow(message);
      expect(balanced({ rules: [] })).toThrow(message);
    });

    it("needs a rule to name its container when there are several", () => {
      const containers = [
        { name: "app", image: "nginx:latest" },
        { name: "admin", image: "nginx:latest" },
      ];
      expect(
        balanced(
          { rules: [{ listen: "80/http" }] },
          { image: undefined, containers },
        ),
      ).toThrow(
        /Rule 1 of the load balancer of the "MyService" service has to name the "container" it forwards to. There's more than one: app, admin/,
      );
      // A redirect goes to no container
      expect(
        balanced(
          {
            domain: { name: "example.com", dns: false, cert: CERT_ARN },
            rules: [
              { listen: "80/http", redirect: "443/https" },
              { listen: "443/https", container: "app" },
            ],
          },
          { image: undefined, containers },
        ),
      ).not.toThrow();
    });

    it("rejects a rule for a container the service doesn't have", () => {
      expect(
        balanced({ rules: [{ listen: "80/http", container: "web" }] }),
      ).toThrow(
        /Rule 1 of the load balancer of the "MyService" service forwards to the container "web", which isn't one of the service's: MyService/,
      );
    });

    it("keeps to one kind of protocol", () => {
      expect(
        balanced({ rules: [{ listen: "80/http" }, { listen: "53/udp" }] }),
      ).toThrow(
        `The "rules" of the load balancer of the "MyService" service listen on http or https and on tcp, udp, tcp_udp or tls. Use one kind or the other.`,
      );
      expect(
        balanced({ rules: [{ listen: "80/http", forward: "80/tcp" }] }),
      ).toThrow(
        `Rule 1 of the load balancer of the "MyService" service listens on "80/http" and forwards to "80/tcp". Both have to be http or https, or both tcp, udp, tcp_udp or tls.`,
      );
      expect(
        balanced({ rules: [{ listen: "80/http", redirect: "443/tls" }] }),
      ).toThrow(
        `Rule 1 of the load balancer of the "MyService" service listens on "80/http" and redirects to "443/tls". Both have to be http or https, or both tcp, udp, tcp_udp or tls.`,
      );
      expect(
        balanced({
          rules: [{ listen: "80/tcp", conditions: { path: "/api/*" } }],
        }),
      ).toThrow(
        `Rule 1 of the load balancer of the "MyService" service listens on "80/tcp" and has "conditions". Only a rule that listens on http or https takes them.`,
      );
    });

    it("needs a domain to listen on https or tls", () => {
      expect(balanced({ rules: [{ listen: "443/https" }] })).toThrow(
        /listens on https, which needs a certificate. Set the "domain" of the load balancer/,
      );
      expect(balanced({ rules: [{ listen: "443/tls" }] })).toThrow(
        /listens on tls, which needs a certificate/,
      );
      expect(
        balanced({
          domain: { name: "example.com", dns: false },
          rules: [{ listen: "443/https" }],
        }),
      ).toThrow(/"cert" is required when "dns" is disabled/);
    });

    it("checks a health check is for a port traffic is forwarded to", () => {
      expect(
        balanced({
          rules: [{ listen: "80/http", forward: "8080/http" }],
          health: { "80/http": { path: "/up" } },
        }),
      ).toThrow(
        `The "health" of the load balancer of the "MyService" service has "80/http", which no rule forwards to. Forward to it in "rules", or remove it.`,
      );
      // On an `Alb` too, where it would be dropped
      expect(
        create({
          cluster: customCluster(),
          loadBalancer: {
            instance: alb(),
            rules: [
              {
                listen: "80/http",
                forward: "8080/http",
                conditions: { path: "/api/*" },
                priority: 100,
              },
            ],
            health: { "3000/http": { path: "/up" } },
          },
        }),
      ).toThrow(
        `The "health" of the load balancer of the "MyService" service has "3000/http", which no rule forwards to. Forward to it in "rules", or remove it.`,
      );
    });

    it("scales on requests only behind an application load balancer", () => {
      const message = `The "scaling.requestCount" of the "MyService" service needs a load balancer with http or https rules.`;
      expect(create({ scaling: { requestCount: 100 } })).toThrow(message);
      expect(
        balanced(
          { rules: [{ listen: "80/tcp" }] },
          { scaling: { requestCount: 100 } },
        ),
      ).toThrow(message);
      // There's no target to count the requests of
      expect(
        balanced(
          { rules: [{ listen: "80/http", redirect: "8080/http" }] },
          { scaling: { requestCount: 100 } },
        ),
      ).toThrow(
        /"scaling.requestCount" needs a rule that forwards to a container/,
      );
    });

    // What isn't created for the args it's given wouldn't be used
    it("refuses in existing what it doesn't create", () => {
      const refused = (args: object, key: string, instead: string) =>
        expect(create({ ...args, existing: { [key]: "theirs" } })).toThrow(
          `"existing.${key}" isn't an option for the "MyService" service. ${instead}`,
        );

      for (const key of ["loadBalancer", "listener", "target"])
        refused({}, key, `It's only created with "loadBalancer".`);
      refused(
        {
          cluster: customCluster(),
          loadBalancer: {
            instance: alb(),
            rules: [
              {
                listen: "80/http",
                forward: "8080/http",
                conditions: { path: "/api/*" },
                priority: 100,
              },
            ],
          },
        },
        "listener",
        `The service is attached to an "Alb", which has its own.`,
      );
      refused(
        { loadBalancer: { rules: [{ listen: "80/http" }] } },
        "certificate",
        `It's only created for the load balancer's "domain".`,
      );
      refused(
        { scaling: { cpuUtilization: false } },
        "autoScalingCpuPolicy",
        `It's only created when "scaling.cpuUtilization" isn't false.`,
      );
      refused(
        {},
        "autoScalingRequestCountPolicy",
        `It's only created with "scaling.requestCount".`,
      );
      refused(
        {},
        "devCommand",
        `It's only created for a container with a "dev.command", or with "containers" for the service's own.`,
      );
    });

    // The role is used the way it is
    it("refuses permissions for a task role it's given", () => {
      expect(
        create({
          permissions: [{ actions: ["s3:*"], resources: ["*"] }],
          existing: { taskRole: "my-task-role" },
        }),
      ).toThrow(
        `The "MyService" service is given an existing "taskRole", which it doesn't change. Add the "permissions" to the role itself.`,
      );
      // An empty list is taken
      expect(
        create({ permissions: [], existing: { taskRole: "my-task-role" } }),
      ).not.toThrow();
    });

    it("refuses what isn't a cluster", () => {
      expect(create({ cluster: { vpc: {} } })).toThrow(
        `The "cluster" of the "MyService" service isn't a "Cluster" component. Pass a "Cluster".`,
      );
    });

    it("checks the rules on a load balancer it shares", () => {
      expect(
        create({
          cluster: customCluster(),
          loadBalancer: { instance: alb(), rules: [] },
        }),
      ).toThrow(
        `The load balancer of the "MyService" service has no "rules". Give it at least one.`,
      );
      expect(shared({ priority: 0 })).toThrow(
        `The "priority" of rule 1 of the load balancer of the "MyService" service is 0. It has to be between 1 and 50000, and the services on an "Alb" each need their own range.`,
      );
      expect(shared({ conditions: {} })).toThrow(
        `Rule 1 of the load balancer of the "MyService" service has no "conditions". A rule on an "Alb" needs a path, a query or a header: the "Alb" answers what no rule matches.`,
      );
      // What its target group and its listener rule are named after
      expect(shared({ priority: output(100) })).toThrow(
        /Rule 1 of the load balancer of the "MyService" service has to be a plain value/,
      );
      expect(shared({ forward: output("8080/http") })).toThrow(
        /Rule 1 of the load balancer of the "MyService" service has to be a plain value/,
      );
      expect(shared({ container: "web" })).toThrow(
        /forwards to the container "web", which isn't one of the service's/,
      );
      expect(
        create({
          cluster: customCluster(),
          loadBalancer: {
            instance: alb(),
            rules: [1, 2].map(() => ({
              listen: "80/http",
              forward: "8080/http",
              conditions: { path: "/api/*" },
              priority: 100,
            })),
          },
        }),
      ).toThrow(
        `Rule 2 of the load balancer of the "MyService" service has the priority 100 on "80/http", which another of its rules has. Give each its own.`,
      );
      expect(
        create({
          loadBalancer: { instance: {}, rules: [{ listen: "80/http" }] },
        }),
      ).toThrow(
        /The "loadBalancer.instance" of the "MyService" service has to be an "Alb"/,
      );
    });
  });

  // #396: the build comes late in a deploy, after the rest is created
  describe("checks Docker at the start of a deploy", () => {
    // How often Docker is checked as the service is made, before anything is
    // resolved, and in all
    const checks = async (args: object) => {
      docker.warnIfDockerIsDown.mockClear();
      new Service("MyService", { cluster: cluster(), ...args } as any);
      const atStart = docker.warnIfDockerIsDown.mock.calls.length;
      await pulumi.settle();
      return [atStart, docker.warnIfDockerIsDown.mock.calls.length > 0];
    };

    it("when it builds an image", async () => {
      expect(await checks({ image: { context: app } })).toEqual([1, true]);
    });

    it("when one of its containers builds an image", async () => {
      expect(
        await checks({
          containers: [
            { name: "app", image: "nginx:latest" },
            { name: "admin", image: { context: admin } },
          ],
        }),
      ).toEqual([1, true]);
    });

    it("not for images that already exist", async () => {
      expect(
        await checks({
          containers: [
            { name: "app", image: "nginx:latest" },
            { name: "admin", image: output("redis:latest") },
          ],
        }),
      ).toEqual([0, false]);
    });

    it("not in sst dev, which builds nothing", async () => {
      // @ts-ignore
      global.$dev = true;
      expect(await checks({ image: { context: app } })).toEqual([0, false]);
    });

    it("not with a task definition or a service it's given", async () => {
      expect(
        await checks({
          existing: {
            taskDefinition:
              "arn:aws:ecs:us-east-1:123456789012:task-definition/theirs:3",
          },
        }),
      ).toEqual([0, false]);
      expect(
        await checks({ existing: { service: "my-cluster/their-service" } }),
      ).toEqual([0, false]);
    });
  });
});
