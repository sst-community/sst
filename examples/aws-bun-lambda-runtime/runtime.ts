import { handler } from "./handler";

const runtimeApi = process.env.AWS_LAMBDA_RUNTIME_API;
if (!runtimeApi) throw new Error("AWS_LAMBDA_RUNTIME_API is not set");

const runtimeUrl = `http://${runtimeApi}/2018-06-01/runtime`;

while (true) {
  const invocation = await fetch(`${runtimeUrl}/invocation/next`);
  const requestId = invocation.headers.get("lambda-runtime-aws-request-id");
  if (!requestId) throw new Error("Lambda invocation did not include a request ID");

  const traceId = invocation.headers.get("lambda-runtime-trace-id");
  if (traceId) process.env._X_AMZN_TRACE_ID = traceId;
  const deadlineMs = Number(invocation.headers.get("lambda-runtime-deadline-ms"));

  const event = await invocation.json();
  const context = {
    awsRequestId: requestId,
    functionName: process.env.AWS_LAMBDA_FUNCTION_NAME,
    functionVersion: process.env.AWS_LAMBDA_FUNCTION_VERSION,
    invokedFunctionArn: process.env.AWS_LAMBDA_FUNCTION_ARN,
    memoryLimitInMB: process.env.AWS_LAMBDA_FUNCTION_MEMORY_SIZE,
    getRemainingTimeInMillis: () => Math.max(0, deadlineMs - Date.now()),
  };

  let result: unknown;
  try {
    result = await handler(event, context);
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    const response = await fetch(`${runtimeUrl}/invocation/${requestId}/error`, {
      method: "POST",
      headers: {
        "content-type": "application/vnd.aws.lambda.error+json",
        "lambda-runtime-function-error-type": error.name,
      },
      body: JSON.stringify({
        errorType: error.name,
        errorMessage: error.message,
        stackTrace: error.stack?.split("\n") ?? [],
      }),
    });
    if (!response.ok) throw new Error(`Lambda runtime rejected invocation error: ${response.status}`);
    continue;
  }

  const response = await fetch(`${runtimeUrl}/invocation/${requestId}/response`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(result),
  });
  if (!response.ok) throw new Error(`Lambda runtime rejected invocation response: ${response.status}`);
}
