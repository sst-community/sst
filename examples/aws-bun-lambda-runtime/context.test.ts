import { describe, expect, it } from "bun:test";
import { invocationContext } from "./context";

describe("Lambda invocation context", () => {
  it("uses the Runtime API invoked-function ARN header", () => {
    const context = invocationContext(
      new Headers({
        "lambda-runtime-invoked-function-arn":
          "arn:aws:lambda:us-east-1:account:function:example",
      }),
      "request-id",
      { AWS_LAMBDA_FUNCTION_ARN: "arn:from-environment" },
    );

    expect(context.invokedFunctionArn).toBe(
      "arn:aws:lambda:us-east-1:account:function:example",
    );
  });

  it("returns zero when the deadline header is invalid", () => {
    const context = invocationContext(
      new Headers({ "lambda-runtime-deadline-ms": "not-a-number" }),
      "request-id",
    );

    expect(context.getRemainingTimeInMillis()).toBe(0);
  });
});
