import * as pulumi from "@pulumi/pulumi";
import { beforeAll, describe, expect, it } from "vitest";

process.on("unhandledRejection", (err: any) => {
  if (err?.code === "ERR_TRACE_EVENTS_UNAVAILABLE") return;
  throw err;
});

// @ts-ignore
global.$app = { name: "app", stage: "test" };
global.$util = pulumi;
// @ts-ignore
global.$dev = false;
// @ts-ignore
global.$jsonStringify = pulumi.jsonStringify;
// @ts-ignore
global.$cli = {
  paths: { root: "/", work: "/.sst", platform: "/" },
  state: { version: {} },
};

interface Created {
  type: string;
  name: string;
  inputs: any;
}

let created: Created[] = [];

pulumi.runtime.setMocks(
  {
    newResource: (args) => {
      created.push({ type: args.type, name: args.name, inputs: args.inputs });
      return {
        id: `${args.name}_id`,
        state: { ...args.inputs, arn: `arn:test:${args.name}` },
      };
    },
    call: (args) => {
      if (args.token === "aws:index/getPartition:getPartition")
        return { partition: "aws" };
      if (args.token === "aws:iam/getPolicyDocument:getPolicyDocument")
        return { ...args.inputs, json: JSON.stringify(args.inputs.statements) };
      return args.inputs;
    },
  },
  "project",
  "stack",
  false,
);

async function settle() {
  let count = -1;
  let quiet = 0;
  for (let i = 0; i < 400 && quiet < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    quiet = created.length === count ? quiet + 1 : 0;
    count = created.length;
  }
}

let sfn: typeof import("../../src/components/aws/step-functions").StepFunctions;

beforeAll(async () => {
  sfn = (await import("../../src/components/aws/step-functions")).StepFunctions;
});

let count = 0;

function resolve(value: any): Promise<string> {
  return new Promise((done) => pulumi.output(value).apply(done as any));
}

// The definition JSON and the role policy JSON the state machine is created with
async function machine(state: any) {
  created = [];
  new sfn(`Machine${count++}`, { definition: state });
  await settle();
  const sm = created.find(
    (r) => r.type === "aws:sfn/stateMachine:StateMachine",
  );
  const role = created.find((r) => r.type === "aws:iam/role:Role");
  expect(sm).toBeDefined();
  expect(role).toBeDefined();
  const definition = await resolve(sm!.inputs.definition);
  const policy = await resolve(role!.inputs.inlinePolicies[0].policy);
  const out = JSON.parse(definition);
  return {
    startAt: out.StartAt as string,
    names: Object.keys(out.States).sort(),
    states: out.States,
    definition,
    policy,
  };
}

const lessThan3 = "{% $states.input.count < 3 %}" as const;
const increment = () =>
  sfn.pass({
    name: "Increment",
    output: "{% {'count': $states.input.count + 1} %}",
  });

describe("StepFunctions definition with a loop (upstream #6247)", () => {
  it("loops back to a state in the middle from a Choice branch", async () => {
    const build = () => {
      const start = sfn.pass({ name: "Start", output: { count: 0 } });
      const wait = sfn.wait({ name: "Wait", time: "1 second" });
      const check = sfn.choice({ name: "Check" });
      const done = sfn.succeed({ name: "Done" });
      start.next(wait).next(increment()).next(check);
      check.when(lessThan3, wait).otherwise(done);
      return { start, check, done };
    };
    for (const pick of ["start", "check", "done"] as const) {
      const out = await machine(build()[pick]);
      expect(out.startAt).toBe("Start");
      expect(out.names).toEqual([
        "Check",
        "Done",
        "Increment",
        "Start",
        "Wait",
      ]);
      expect(out.states.Check.Choices).toEqual([
        { Condition: lessThan3, Next: "Wait" },
      ]);
      expect(out.states.Check.Default).toBe("Done");
      expect(out.states.Increment.Next).toBe("Check");
    }
  });

  it("loops back to a state in the middle with next", async () => {
    const build = () => {
      const start = sfn.pass({ name: "Start", output: { count: 0 } });
      const wait = sfn.wait({ name: "Wait", time: "1 second" });
      const inc = increment();
      const check = sfn.choice({ name: "Check" });
      const done = sfn.succeed({ name: "Done" });
      start.next(wait).next(check);
      check.when(lessThan3, inc).otherwise(done);
      inc.next(wait);
      return { start, inc, done };
    };
    for (const pick of ["start", "inc", "done"] as const) {
      const out = await machine(build()[pick]);
      expect(out.startAt).toBe("Start");
      expect(out.names).toEqual([
        "Check",
        "Done",
        "Increment",
        "Start",
        "Wait",
      ]);
      expect(out.states.Increment.Next).toBe("Wait");
      expect(out.states.Wait.Next).toBe("Check");
    }
  });

  it("loops back to the first state", async () => {
    const build = () => {
      const wait = sfn.wait({ name: "Wait", time: "1 second" });
      const check = sfn.choice({ name: "Check" });
      const done = sfn.succeed({ name: "Done" });
      wait.next(increment()).next(check);
      check.when(lessThan3, wait).otherwise(done);
      return { wait, check, done };
    };
    for (const pick of ["wait", "check", "done"] as const) {
      const out = await machine(build()[pick]);
      expect(out.startAt).toBe("Wait");
      expect(out.names).toEqual(["Check", "Done", "Increment", "Wait"]);
      expect(out.states.Check.Choices[0].Next).toBe("Wait");
    }
  });

  it("starts at the Choice when the Choice is written first, as in the report", async () => {
    const build = () => {
      const wait = sfn.wait({ name: "Wait", time: "30 seconds" });
      const finished = sfn.pass({ name: "Finished" });
      const check = sfn
        .choice({ name: "CheckState" })
        .when("{% $states.input.done = true %}", finished)
        .otherwise(wait);
      wait.next(check);
      return { wait, check, finished };
    };
    for (const pick of ["wait", "check", "finished"] as const) {
      const out = await machine(build()[pick]);
      expect(out.startAt).toBe("CheckState");
      expect(out.names).toEqual(["CheckState", "Finished", "Wait"]);
      expect(out.states.CheckState.Default).toBe("Wait");
      expect(out.states.Wait.Next).toBe("CheckState");
    }
  });

  it("loops inside a Map processor and a Parallel branch", async () => {
    const loop = (prefix: string) => {
      const wait = sfn.wait({ name: `${prefix}Wait`, time: "1 second" });
      const check = sfn.choice({ name: `${prefix}Check` });
      wait.next(check);
      check
        .when(lessThan3, wait)
        .otherwise(sfn.succeed({ name: `${prefix}Done` }));
      return check;
    };
    const map = sfn.map({
      name: "Map",
      processor: loop("Map"),
      items: [1, 2],
    });
    const parallel = sfn.parallel({ name: "Parallel" }).branch(loop("Par"));
    const out = await machine(map.next(parallel));
    expect(out.startAt).toBe("Map");
    expect(out.names).toEqual(["Map", "Parallel"]);
    const processor = out.states.Map.ItemProcessor;
    expect(processor.StartAt).toBe("MapWait");
    expect(Object.keys(processor.States).sort()).toEqual([
      "MapCheck",
      "MapDone",
      "MapWait",
    ]);
    expect(processor.States.MapCheck.Choices[0].Next).toBe("MapWait");
    const branch = out.states.Parallel.Branches[0];
    expect(branch.StartAt).toBe("ParWait");
    expect(branch.States.ParCheck.Choices[0].Next).toBe("ParWait");
  });

  it("adds the permissions of a Task in a loop once", async () => {
    const task = sfn.task({
      name: "Poll",
      resource: "arn:aws:states:::aws-sdk:sqs:getQueueAttributes",
      permissions: [{ actions: ["sqs:GetQueueAttributes"], resources: ["*"] }],
    });
    const check = sfn.choice({ name: "Check" });
    task.next(check);
    check.when(lessThan3, task).otherwise(sfn.succeed({ name: "Done" }));
    const out = await machine(task);
    expect(out.startAt).toBe("Poll");
    const sqs = JSON.parse(out.policy).filter((s: any) =>
      s.actions.includes("sqs:GetQueueAttributes"),
    );
    expect(sqs).toHaveLength(1);
  });
});

// The output of these definitions on `main`, before loops were handled. They
// have no loop, so it has to stay the same, byte for byte.
describe("StepFunctions definitions without a loop stay the same", () => {
  // Shaped like examples/aws-step-functions, with a Task with permissions, a
  // catch, a retry, and two Choice branches that meet again.
  function example() {
    const invoke = sfn.task({
      name: "Invoke",
      resource: "arn:aws:states:::lambda:invoke",
      arguments: { FunctionName: "my-function", Payload: { foo: "bar" } },
      permissions: [{ actions: ["lambda:InvokeFunction"], resources: ["*"] }],
    });
    const fail = sfn.fail({ name: "Fail" });
    const notify = sfn.task({
      name: "Notify",
      resource: "arn:aws:states:::sns:publish",
      permissions: [{ actions: ["sns:Publish"], resources: ["*"] }],
    });
    const a = sfn.pass({ name: "A" });
    const b = sfn.pass({ name: "B" });
    const map = sfn.map({
      name: "Map",
      processor: sfn.pass({ name: "MapA" }).next(sfn.pass({ name: "MapB" })),
      items: ["a", "b", "c"],
    });
    const parallel = sfn
      .parallel({ name: "Parallel" })
      .branch(
        sfn.pass({ name: "ParallelA" }).next(sfn.pass({ name: "ParallelB" })),
      )
      .branch(sfn.pass({ name: "ParallelC" }));
    const choice = sfn
      .choice({ name: "Choice" })
      .when("{% 1+1 = 2 %}", a)
      .otherwise(b);
    a.next(notify);
    b.next(notify);
    notify.next(sfn.succeed({ name: "Succeed" }));
    invoke
      .retry()
      .catch(fail)
      .next(sfn.wait({ name: "Wait", time: "2 seconds" }))
      .next(parallel)
      .next(map)
      .next(choice);
    return { invoke, notify };
  }

  it("keeps the definition and the role policy", async () => {
    for (const pick of ["invoke", "notify"] as const) {
      const out = await machine(example()[pick]);
      expect(out.definition).toBe(EXAMPLE_DEFINITION);
      expect(out.policy).toBe(EXAMPLE_POLICY);
    }
  });
});

const EXAMPLE_DEFINITION =
  '{"StartAt":"Invoke","States":{"Invoke":{"Type":"Task","QueryLanguage":"JSONata","Next":"Wait","Retry":[{"ErrorEquals":["States.ALL"],"IntervalSeconds":1,"MaxAttempts":3,"BackoffRate":2}],"Catch":[{"ErrorEquals":["States.ALL"],"Next":"Fail"}],"Resource":"arn:aws:states:::lambda:invoke","Arguments":{"FunctionName":"my-function","Payload":{"foo":"bar"}}},"Wait":{"Type":"Wait","Seconds":2,"QueryLanguage":"JSONata","Next":"Parallel"},"Parallel":{"Type":"Parallel","Branches":[{"StartAt":"ParallelA","States":{"ParallelA":{"Type":"Pass","QueryLanguage":"JSONata","Next":"ParallelB"},"ParallelB":{"Type":"Pass","QueryLanguage":"JSONata","End":true}}},{"StartAt":"ParallelC","States":{"ParallelC":{"Type":"Pass","QueryLanguage":"JSONata","End":true}}}],"QueryLanguage":"JSONata","Next":"Map"},"Map":{"Type":"Map","Items":["a","b","c"],"ItemProcessor":{"ProcessorConfig":{"Mode":"INLINE"},"StartAt":"MapA","States":{"MapA":{"Type":"Pass","QueryLanguage":"JSONata","Next":"MapB"},"MapB":{"Type":"Pass","QueryLanguage":"JSONata","End":true}}},"QueryLanguage":"JSONata","Next":"Choice"},"Choice":{"Type":"Choice","Choices":[{"Condition":"{% 1+1 = 2 %}","Next":"A"}],"Default":"B","QueryLanguage":"JSONata"},"B":{"Type":"Pass","QueryLanguage":"JSONata","Next":"Notify"},"Notify":{"Type":"Task","QueryLanguage":"JSONata","Next":"Succeed","Resource":"arn:aws:states:::sns:publish"},"Succeed":{"Type":"Succeed","QueryLanguage":"JSONata"},"A":{"Type":"Pass","QueryLanguage":"JSONata","Next":"Notify"},"Fail":{"Type":"Fail","QueryLanguage":"JSONata"}}}';
const EXAMPLE_POLICY =
  '[{"actions":["events:*"],"resources":["*"]},{"actions":["logs:CreateLogDelivery","logs:CreateLogStream","logs:GetLogDelivery","logs:UpdateLogDelivery","logs:DeleteLogDelivery","logs:ListLogDeliveries","logs:PutLogEvents","logs:PutResourcePolicy","logs:DescribeResourcePolicies","logs:DescribeLogGroups"],"resources":["*"]},{"actions":["states:StartExecution","states:StopExecution","states:DescribeExecution","states:RedriveExecution"],"resources":["*"]},{"actions":["lambda:InvokeFunction"],"resources":["*"]},{"actions":["sns:Publish"],"resources":["*"]},{"actions":["sns:Publish"],"resources":["*"]}]';
