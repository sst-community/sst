import { CustomResourceOptions, Input, dynamic } from "@pulumi/pulumi";
import { rpc } from "../../rpc/rpc";

export interface NatAddressReleaseInputs {
  /**
   * The ID of the VPC.
   */
  vpcId: Input<string>;
  /**
   * The allocation IDs of the VPC's NAT Elastic IPs.
   */
  allocationIds: Input<Input<string>[]>;
  /**
   * The kind of NAT the addresses go to.
   */
  natType: Input<"managed" | "ec2">;
  /**
   * The region of the VPC.
   */
  region: Input<string>;
}

/**
 * The `NatAddressRelease` component is internally used by the `Vpc` component to
 * free its NAT Elastic IPs from the kind of NAT it used before, when its `nat`
 * switches between `"managed"` and `"ec2"`. The new NAT takes the same addresses,
 * and Pulumi deletes the old one only at the end of the deploy.
 *
 * It changes nothing when the addresses are free or already on the right kind of NAT.
 *
 * :::note
 * This component is not intended to be created directly.
 * :::
 */
export class NatAddressRelease extends dynamic.Resource {
  constructor(
    name: string,
    args: NatAddressReleaseInputs,
    opts?: CustomResourceOptions,
  ) {
    super(
      new rpc.Provider("Aws.NatAddressRelease"),
      `${name}.sst.aws.NatAddressRelease`,
      args,
      opts,
    );
  }
}
