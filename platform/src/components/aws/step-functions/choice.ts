import { ComponentResourceOptions } from "@pulumi/pulumi";
import { FunctionPermissionArgs } from "../function.js";
import { isJSONata, JSONata, State, StateArgs } from "./state";

export interface ChoiceArgs extends StateArgs { }

/**
 * The `Choice` state is internally used by the `StepFunctions` component to add a [Choice
 * workflow state](https://docs.aws.amazon.com/step-functions/latest/dg/state-choice.html)
 * to a state machine.
 *
 * :::note
 * This component is not intended to be created directly.
 * :::
 *
 * You'll find this component returned by the `choice` method of the `StepFunctions` component.
 */
export class Choice extends State {
  private choices: {
    condition: JSONata;
    next: State;
  }[] = [];
  private defaultNext?: State;

  constructor(protected args: ChoiceArgs) {
    super(args);
  }

  /**
   * Add a matching condition to the `Choice` state. If the given condition matches,
   * it'll continue execution to the given state.
   *
   * The condition needs to be a JSONata expression that evaluates to a boolean.
   *
   * @example
   *
   * ```ts
   * sst.aws.StepFunctions.choice({
   *   // ...
   * })
   * .when(
   *   "{% $states.input.status === 'unpaid' %}",
   *   state
   * );
   * ```
   *
   * To run a chain of states in this branch, pass the first state of the chain.
   * `a.next(b)` returns `b`, so passing it starts the branch at `b` and `a`
   * doesn't run.
   *
   * ```ts
   * const a = sst.aws.StepFunctions.pass({ name: "A" });
   * a.next(sst.aws.StepFunctions.pass({ name: "B" }));
   *
   * sst.aws.StepFunctions.choice({
   *   // ...
   * })
   * .when("{% $states.input.status === 'unpaid' %}", a);
   * ```
   *
   * @param condition The JSONata condition to evaluate.
   * @param next The state to transition to.
   */
  public when(condition: JSONata, next: State) {
    if (!isJSONata(condition))
      throw new Error("Condition must start with '{%' and end with '%}'.");

    this.addChoiceBranch(next);
    this.choices.push({ condition, next });
    return this;
  }

  /**
   * Add a default next state to the `Choice` state. If no other condition matches,
   * continue execution with the given state.
   *
   * As with `when`, to run a chain of states, pass the first state of the chain.
   */
  public otherwise(next: State) {
    this.addChoiceBranch(next);
    this.defaultNext = next;
    return this;
  }

  /**
   * Continue every branch of the `Choice` state to the same state, once the branch
   * is done. Call it after `when` and `otherwise`.
   *
   * A branch continues from its last state. So if a branch `a` already has a
   * next state, as in `a.next(b)`, it's `b` that continues to the given state.
   * Branches that end in a `Succeed` or `Fail` state stay as they are, and so do
   * branches that already go to the given state. If a branch is another `Choice`
   * state, its own branches continue to the given state. A `Choice` state
   * without `otherwise` still fails when no condition matches. The states a
   * `catch` goes to stay as they are too: an error still goes where its `catch`
   * sends it.
   *
   * It returns an object with a `next` method that takes that state. `next`
   * returns the given state, so you can keep adding states with `next`.
   *
   * @example
   *
   * ```ts
   * sst.aws.StepFunctions.choice({
   *   // ...
   * })
   * .when("{% $states.input.status === 'unpaid' %}", makePayment)
   * .otherwise(skipPayment)
   * .afterwards()
   * .next(sendReceipt);
   * ```
   *
   * To continue to a chain of states, pass the first state of the chain, and
   * add the rest with `next` on what it returns. `a.next(b)` returns `b`, so
   * passing it continues to `b` and `a` doesn't run.
   *
   * ```ts
   * sst.aws.StepFunctions.choice({
   *   // ...
   * })
   * .when("{% $states.input.status === 'unpaid' %}", makePayment)
   * .otherwise(skipPayment)
   * .afterwards()
   * .next(sendReceipt)
   * .next(archive);
   * ```
   */
  public afterwards() {
    return {
      next: <T extends State>(state: T): T => {
        // A branch that already goes to the given state is left as it is:
        // pointing its last state at the given state would make a loop.
        const ends = this.getEnds(new Set([state]));
        if (!ends.length && !this.reaches(state))
          throw new Error(
            `The "${this.name}" state has no branch that can continue to "${state.name}". Each branch ends in a Succeed or Fail state, or there are no branches yet.`,
          );
        return this.addNextToEnds(ends, state);
      },
    };
  }

  /**
   * Whether a branch already goes to the given state.
   */
  private reaches(state: State) {
    const seen = new Set<State>();
    this.getEnds(seen);
    return seen.has(state);
  }

  /**
   * @internal
   */
  public getEnds(seen: Set<State> = new Set()): State[] {
    if (seen.has(this)) return [];
    seen.add(this);
    return [
      ...this.choices.flatMap((c) => c.next.getEnds(seen)),
      ...(this.defaultNext?.getEnds(seen) ?? []),
    ];
  }

  /**
   * @internal
   */
  public assertStateNameUnique(
    states: Map<string, State> = new Map(),
    path: State[] = [],
  ) {
    if (path.includes(this)) return;
    const inner: State[] = [...path, this];
    super.assertStateNameUnique(states, path);
    this.choices.forEach((c) => c.next.assertStateNameUnique(states, inner));
    this.defaultNext?.assertStateNameUnique(states, inner);
  }

  /**
   * @internal
   */
  public assertStateNotReused(
    states: Map<State, string> = new Map(),
    graphId: string = "main",
    path: State[] = [],
  ) {
    if (path.includes(this)) return;
    const inner: State[] = [...path, this];
    super.assertStateNotReused(states, graphId, path);
    this.choices.forEach((c) =>
      c.next.assertStateNotReused(states, graphId, inner),
    );
    this.defaultNext?.assertStateNotReused(states, graphId, inner);
  }

  /**
   * @internal
   */
  public getPermissions(
    opts?: ComponentResourceOptions,
    path: State[] = [],
  ): FunctionPermissionArgs[] {
    if (path.includes(this)) return [];
    const inner: State[] = [...path, this];
    return [
      ...this.choices.flatMap((c) => c.next.getPermissions(opts, inner)),
      ...(this.defaultNext?.getPermissions(opts, inner) || []),
      ...super.getPermissions(opts, path),
    ];
  }

  /**
   * @internal
   */
  public serialize(path: State[] = []): Record<string, any> {
    if (path.includes(this)) return {};
    const inner: State[] = [...path, this];
    return {
      ...super.serialize(path),
      ...this.defaultNext?.serialize(inner),
      ...this.choices.reduce(
        (acc, c) => ({ ...acc, ...c.next.serialize(inner) }),
        {},
      ),
    };
  }

  protected toJSON() {
    return {
      Type: "Choice",
      Choices: this.choices.map((c) => ({
        Condition: c.condition,
        Next: c.next.name,
      })),
      Default: this.defaultNext?.name,
      ...super.toJSON(),
      End: undefined,
    };
  }
}
