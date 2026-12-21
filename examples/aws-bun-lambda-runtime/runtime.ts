import { handler } from "./handler";
import { invocationContext } from "./context";

const runtimeApi = process.env.AWS_LAMBDA_RUNTIME_API;
if (!runtimeApi) throw new Error("AWS_LAMBDA_RUNTIME_API is not set");

const runtimeUrl = `http://${runtimeApi}/2018-06-01/runtime`;

while (true) {
  const invocation = await fetch(`${runtimeUrl}/invocation/next`);
  if (!invocation.ok) {
    throw new Error(
      `Lambda runtime rejected invocation poll: ${invocation.status}`,
    );
  }
  const requestId = invocation.headers.get("lambda-runtime-aws-request-id");
  if (!requestId) throw new Error("Lambda invocation did not include a request ID");

  const traceId = invocation.headers.get("lambda-runtime-trace-id");
  if (traceId) process.env._X_AMZN_TRACE_ID = traceId;

  let responseBody: string;
  try {
    const event = (await invocation.json()) as Parameters<typeof handler>[0];
    const context = invocationContext(invocation.headers, requestId);
    const result = await handler(event, context);
    const serializedResult = JSON.stringify(result);
    if (serializedResult === undefined) {
      throw new Error("Lambda handler returned a non-serializable result");
    }
    responseBody = serializedResult;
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
    body: responseBody,
  });
  if (!response.ok) throw new Error(`Lambda runtime rejected invocation response: ${response.status}`);
}
