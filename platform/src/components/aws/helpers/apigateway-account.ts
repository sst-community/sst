import { getPartitionOutput, apigateway, iam } from "@pulumi/aws";
import {
  ComponentResourceOptions,
  Output,
  ProviderResource,
  jsonStringify,
  interpolate,
  output,
} from "@pulumi/pulumi";
import { $print } from "../../component";
import { lazy } from "../../../util/lazy";

// The account is a singleton per provider, so gateways on the same provider
// share one read. The read uses the first gateway's
// `<Name>APIGatewayAccount` name.
const useAccountReads = lazy(
  () => new Map<ProviderResource | undefined, apigateway.Account>(),
);

function useAccountRead(namePrefix: string, opts: ComponentResourceOptions) {
  const reads = useAccountReads();
  const existing = reads.get(opts.provider);
  if (existing) return existing;

  const account = apigateway.Account.get(
    `${namePrefix}APIGatewayAccount`,
    "APIGatewayAccount",
    undefined,
    { provider: opts.provider },
  );
  reads.set(opts.provider, account);
  return account;
}

// IAM role names are account-wide, so every app, stage and region in an
// account uses this one role. The API Gateway setting that points at it can
// be cleared by other stacks in a shared account; when that happens, the
// next deploy finds the role by name and points the setting at it again,
// instead of creating another role each time.
const CLOUDWATCH_ROLE_NAME = "sst-APIGatewayPushToCloudWatchLogsRole";

let cloudWatchRoleArn: Output<string> | undefined;

function useCloudWatchRoleArn(opts: ComponentResourceOptions) {
  cloudWatchRoleArn ??= output(
    iam
      .getRole({ name: CLOUDWATCH_ROLE_NAME }, { provider: opts.provider })
      .then(
        (role) => role.arn,
        // Not found (or not readable): create it.
        () => undefined,
      ),
  ).apply((arn) => (arn ? output(arn) : createCloudWatchRole(opts).arn));
  return cloudWatchRoleArn;
}

function createCloudWatchRole(opts: ComponentResourceOptions) {
  const partition = getPartitionOutput(undefined, opts).partition;
  return new iam.Role(
    `APIGatewayPushToCloudWatchLogsRole`,
    {
      name: CLOUDWATCH_ROLE_NAME,
      assumeRolePolicy: jsonStringify({
        Version: "2012-10-17",
        Statement: [
          {
            Effect: "Allow",
            Principal: {
              Service: "apigateway.amazonaws.com",
            },
            Action: "sts:AssumeRole",
          },
        ],
      }),
      managedPolicyArns: [
        interpolate`arn:${partition}:iam::aws:policy/service-role/AmazonAPIGatewayPushToCloudWatchLogs`,
      ],
    },
    { retainOnDelete: true, provider: opts.provider },
  );
}

export function setupApiGatewayAccount(
  namePrefix: string,
  opts: ComponentResourceOptions,
) {
  const account = useAccountRead(namePrefix, opts);

  return account.cloudwatchRoleArn.apply((arn) => {
    if (arn) return account;

    return new apigateway.Account(
      `${namePrefix}APIGatewayAccountSetup`,
      {
        cloudwatchRoleArn: useCloudWatchRoleArn(opts),
      },
      { retainOnDelete: true, provider: opts.provider },
    );
  });
}
