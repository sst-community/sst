import { randomBytes } from "crypto";
import { ComponentResourceOptions } from "@pulumi/pulumi";
import { Duration, toSeconds } from "../../duration";
import { Input } from "../../input";
import { FunctionPermissionArgs } from "../function.js";

export type JSONata = `{% ${string} %}`;

export function isJSONata(value: string) {
  return value.startsWith("{%") && value.endsWith("%}");
}

type DefaultError =
  | "States.ALL"
  | "States.DataLimitExceeded"
  | "States.ExceedToleratedFailureThreshold"
  | "States.HeartbeatTimeout"
  | "States.Http.Socket"
  | "States.IntrinsicFailure"
  | "States.ItemReaderFailed"
  | "States.NoChoiceMatched"
  | "States.ParameterPathFailure"
  | "States.Permissions"
  | "States.ResultPathMatchFailure"
  | "States.ResultWriterFailed"
  | "States.Runtime"
  | "States.TaskFailed"
  | "States.Timeout";

/**
 * @internal
 */
export interface Nextable {
  next: (state: State) => State;
}

/**
 * @internal
 */
export interface Failable {
  retry: (props?: RetryArgs) => State;
  catch: (state: State, props?: CatchArgs) => State;
}

export interface RetryArgs {
  /**
   * A list of errors that are being retried. By default, this retries all errors.
   *
   * @default `["States.ALL"]`
   */
  errors?: string[];
  /**
   * The amount of time to wait before the first retry attempt. The maximum value is
   * `99999999 seconds`.
   *
   * Following attempts will retry based on the `backoffRate` multiplier.
   *
   * @default `"1 second"`
   */
  interval?: Duration;
  /**
   * The maximum number of retries before it falls back to the normal error handling.
   *
   * A value of `0` means the error won't be retried. The maximum value is
   * `99999999`.
   *
   * @default `3`
   */
  maxAttempts?: number;
  /**
   * The backoff rate. This is a multiplier that increases the interval between
   * retries.
   *
   * For example, if the interval is `1 second` and the backoff rate is `2`, the
   * first retry will happen after `1 second`, and the second retry will happen
   * after `2 * 1 second = 2 seconds`.
   *
   * @default `2`
   */
  backoffRate?: number;
  /**
   * The maximum delay between retry attempts. This limits the exponential growth
   * of wait times when using `backoffRate`.
   *
   * Must be greater than `0` and less than `31622401 seconds`.
   *
   * For example, if the interval is `1 second`, the backoff rate is `2`, and the
   * max delay is `5 seconds`, the retry attempts will be: `1s`, `2s`, `4s`, `5s`,
   * `5s`, ... (capped at 5 seconds).
   *
   * @example
   * ```ts
   * {
   *   maxDelay: "10 seconds"
   * }
   * ```
   */
  maxDelay?: Duration;
  /**
   * Whether to add jitter to the retry intervals. Jitter helps reduce simultaneous
   * retries by adding randomness to the wait times.
   *
   * - `"FULL"` - Adds jitter to retry intervals
   * - `"NONE"` - No jitter (default)
   *
   * @default `"NONE"`
   * @example
   * ```ts
   * {
   *   jitterStrategy: "FULL"
   * }
   * ```
   */
  jitterStrategy?: "FULL" | "NONE";
}

export interface CatchArgs {
  /**
   * A list of errors that are being caught. By default, this catches all errors.
   *
   * @default `["States.ALL"]`
   */
  errors?: string[];
}

export interface StateArgs {
  /**
   * The name of the state. This needs to be unique within the state machine.
   */
  name: string;
  /**
   * Optionally add a comment that describes the state.
   * @internal
   */
  comment?: Input<string>;
  /**
   * Transform the output of the state. When specified, the value overrides the
   * default output from the state.
   *
   * This takes any JSON value; object, array, string, number, boolean, null.
   *
   * ```ts
   * {
   *   output: {
   *     charged: true
   *   }
   * }
   * ```
   *
   * Or, you can pass in a JSONata expression.
   *
   * ```ts
   * {
   *   output: {
   *     product: "{% $states.input.product %}"
   *   }
   * }
   * ```
   *
   * Learn more about [transforming data with JSONata](https://docs.aws.amazon.com/step-functions/latest/dg/transforming-data.html).
   */
  output?: Input<JSONata | Record<string, any>>;
  /**
   * Store variables that can be accessed by any state later in the workflow,
   * instead of passing it through each state.
   *
   * This takes a set of key/value pairs. Where the key is the name of the variable
   * that can be accessed by any subsequent state.
   *
   * @example
   *
   * The value can be any JSON value; object, array, string, number, boolean, null.
   *
   * ```ts
   * {
   *   assign: {
   *     productName: "product1",
   *     count: 42,
   *     available: true
   *   }
   * }
   * ```
   *
   * Or, you can pass in a JSONata expression.
   *
   * ```ts
   * {
   *   assign: {
   *     product: "{% $states.input.order.product %}",
   *     currentPrice: "{% $states.result.Payload.current_price %}"
   *   }
   * }
   * ```
   *
   * Learn more about [passing data between states with variables](https://docs.aws.amazon.com/step-functions/latest/dg/workflow-variables.html).
   */
  assign?: Record<string, any>;
}

/**
 * The `State` class is the base class for all states in `StepFunctions` state
 * machine.
 *
 * :::note
 * This component is not intended to be created directly.
 * :::
 *
 * This is used for reference only.
 */
export abstract class State {
  protected _parentGraphState?: State; // only used for Parallel, Map
  protected _childGraphStates: State[] = []; // only used for Parallel, Map
  protected _choiceState?: State; // the Choice that points at this state
  protected _prevState?: State;
  protected _nextState?: State;
  protected _retries?: RetryArgs[];
  protected _catches?: { next: State; props: CatchArgs }[];

  constructor(protected args: StateArgs) {}

  protected addChildGraph<T extends State>(state: T): T {
    if (state._parentGraphState)
      throw new Error(
        `Cannot reuse the "${state.name}" state. States cannot be reused in Map or Parallel branches.`,
      );

    this._childGraphStates.push(state);
    state._parentGraphState = this;
    return state;
  }

  protected addNext<T extends State>(state: T): T {
    if (this._nextState)
      throw new Error(
        `The "${this.name}" state already has a next state. States cannot have multiple next states.`,
      );

    this._nextState = state;
    if (!this.comesAfter(state)) state._prevState = this;
    return state;
  }

  protected addChoiceBranch(state: State) {
    if (!this.comesAfter(state)) state._choiceState = this;
  }

  /**
   * Whether the given state is this state or comes before it, following the links
   * back to earlier states that `getRoot()` follows. A transition to such a state
   * is a loop, and it adds no link back: the state already has its place in the
   * chain, and a link back would make `getRoot()` go round the loop forever.
   */
  private comesAfter(state: State) {
    for (
      let s: State | undefined = this;
      s;
      s = s._prevState ?? s._parentGraphState ?? s._choiceState
    )
      if (s === state) return true;
    return false;
  }

  /**
   * Point every state in `ends` to the given `state`, and link `state` back to this
   * state as its previous state, as `next` does, unless `state` already comes
   * before this state (a loop). The chain continues from this
   * state, so both `getRoot()` and `getHead()` walk up to it. `addChoiceBranch` is
   * not enough here: `getHead()` doesn't follow it, so a `Parallel` branch or a
   * `Map` processor would start at `state` instead of this state.
   */
  protected addNextToEnds<T extends State>(ends: State[], state: T): T {
    ends.forEach((end) => (end._nextState = state));
    if (!this.comesAfter(state)) state._prevState = this;
    return state;
  }

  protected addRetry(args?: RetryArgs) {
    this._retries = this._retries || [];
    this._retries.push({
      errors: ["States.ALL"],
      backoffRate: 2,
      interval: "1 second",
      maxAttempts: 3,
      ...args,
    });
    return this;
  }

  protected addCatch(state: State, args: CatchArgs = {}) {
    this._catches = this._catches || [];
    this._catches.push({
      next: state.getHead(),
      props: {
        errors: args.errors ?? ["States.ALL"],
      },
    });
    return this;
  }

  /**
   * @internal
   */
  public get name() {
    return this.args.name;
  }

  /**
   * @internal
   */
  public getRoot(): State {
    return (
      this._prevState?.getRoot() ??
      this._parentGraphState?.getRoot() ??
      this._choiceState?.getRoot() ??
      this
    );
  }

  /**
   * @internal
   */
  public getHead(): State {
    return this._prevState?.getHead() ?? this;
  }

  /**
   * The last states of the chain that starts here, that can take a next state.
   * `Succeed` and `Fail` states have none. A state reached twice is counted once.
   * @internal
   */
  public getEnds(seen: Set<State> = new Set()): State[] {
    if (seen.has(this)) return [];
    seen.add(this);
    if (this._nextState) return this._nextState.getEnds(seen);
    return "next" in this ? [this] : [];
  }

  /**
   * Assert that the state name is unique.
   * @internal
   */
  public assertStateNameUnique(
    states: Map<string, State> = new Map(),
    path: State[] = [],
  ) {
    if (path.includes(this)) return;
    const inner: State[] = [...path, this];
    const existing = states.get(this.name);
    if (existing && existing !== this)
      throw new Error(
        `Multiple states with the same name "${this.name}". State names must be unique.`,
      );

    states.set(this.name, this);

    this._nextState?.assertStateNameUnique(states, inner);
    this._catches?.forEach((c) => c.next.assertStateNameUnique(states, inner));
    this._childGraphStates.forEach((c) => c.assertStateNameUnique(states, inner));
  }

  /**
   * Assert that the state is not reused.
   * @internal
   */
  public assertStateNotReused(
    states: Map<State, string> = new Map(),
    graphId: string = "main",
    path: State[] = [],
  ) {
    if (path.includes(this)) return;
    const inner: State[] = [...path, this];
    const existing = states.get(this);
    if (existing && existing !== graphId)
      throw new Error(
        `Cannot reuse the "${this.name}" state. States cannot be reused in Map or Parallel branches.`,
      );

    states.set(this, graphId);

    this._nextState?.assertStateNotReused(states, graphId, inner);
    this._catches?.forEach((c) =>
      c.next.assertStateNotReused(states, graphId, inner),
    );
    this._childGraphStates.forEach((c) => {
      const childGraphId = randomBytes(16).toString("hex");
      c.assertStateNotReused(states, childGraphId, inner);
    });
  }

  /**
   * Get the permissions required for the state. The `opts` are the ones of the
   * `StepFunctions` component, for the permissions that depend on its provider.
   * The `path` is the states the walk is in. A loop back to one of them stops
   * there, as that state is already walked.
   * @internal
   */
  public getPermissions(
    opts?: ComponentResourceOptions,
    path: State[] = [],
  ): FunctionPermissionArgs[] {
    if (path.includes(this)) return [];
    const inner: State[] = [...path, this];
    return [
      ...(this._nextState?.getPermissions(opts, inner) || []),
      ...(this._catches || []).flatMap((c) =>
        c.next.getPermissions(opts, inner),
      ),
    ];
  }

  /**
   * Serialize the state into JSON state definition. As in `getPermissions`, a
   * loop back to a state of the `path` stops there.
   * @internal
   */
  public serialize(path: State[] = []): Record<string, any> {
    if (path.includes(this)) return {};
    const inner: State[] = [...path, this];
    return {
      [this.name]: this.toJSON(),
      ...this._nextState?.serialize(inner),
      ...this._catches?.reduce(
        (acc, c) => ({ ...acc, ...c.next.serialize(inner) }),
        {},
      ),
    };
  }

  protected toJSON(): Record<string, any> {
    return {
      QueryLanguage: "JSONata",
      Comment: this.args.comment,
      Output: this.args.output,
      Assign: this.args.assign,
      ...(this._nextState ? { Next: this._nextState.name } : { End: true }),
      Retry: this._retries?.map((r) => ({
        ErrorEquals: r.errors,
        IntervalSeconds: toSeconds(r.interval!),
        MaxAttempts: r.maxAttempts,
        BackoffRate: r.backoffRate,
        ...(r.maxDelay && { MaxDelaySeconds: toSeconds(r.maxDelay) }),
        ...(r.jitterStrategy && { JitterStrategy: r.jitterStrategy }),
      })),
      Catch: this._catches?.map((c) => ({
        ErrorEquals: c.props.errors,
        Next: c.next.name,
      })),
    };
  }
}
