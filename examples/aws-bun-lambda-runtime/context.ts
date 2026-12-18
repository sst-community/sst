type RuntimeEnvironment = Record<string, string | undefined>;

export function invocationContext(
  headers: Headers,
  requestId: string,
  env: RuntimeEnvironment = process.env,
) {
  const deadlineMs = Number(headers.get("lambda-runtime-deadline-ms"));

  return {
    awsRequestId: requestId,
    functionName: env.AWS_LAMBDA_FUNCTION_NAME,
    functionVersion: env.AWS_LAMBDA_FUNCTION_VERSION,
    invokedFunctionArn:
      headers.get("lambda-runtime-invoked-function-arn") ?? undefined,
    memoryLimitInMB: env.AWS_LAMBDA_FUNCTION_MEMORY_SIZE,
    getRemainingTimeInMillis: () => {
      const remaining = deadlineMs - Date.now();
      return Number.isFinite(remaining) ? Math.max(0, remaining) : 0;
    },
  };
}
