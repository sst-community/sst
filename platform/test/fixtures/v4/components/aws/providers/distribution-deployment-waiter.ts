import { CustomResourceOptions, Input, Output, dynamic } from "@pulumi/pulumi";
import { rpc } from "../../../../../../src/components/rpc/rpc.js";

export interface DistributionDeploymentWaiterInputs {
  distributionId: Input<string>;
  etag: Input<string>;
  wait: Input<boolean>;
}

export interface DistributionDeploymentWaiter {
  isDone: Output<boolean>;
}

export class DistributionDeploymentWaiter extends dynamic.Resource {
  constructor(
    name: string,
    args: DistributionDeploymentWaiterInputs,
    opts?: CustomResourceOptions,
  ) {
    super(
      new rpc.Provider("Aws.DistributionDeploymentWaiter"),
      `${name}.sst.aws.DistributionDeploymentWaiter`,
      // Pulumi makes an output only of a property given here, so isDone,
      // which only the provider sets, is given as undefined. Without it the
      // waiter has no isDone, and Cdn's distribution doesn't wait for it.
      { ...args, isDone: undefined },
      opts,
    );
  }
}
