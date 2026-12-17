package resource

import (
	"fmt"
	"log/slog"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/ec2"
	"github.com/aws/aws-sdk-go-v2/service/ec2/types"
)

// NatAddressRelease frees a VPC's NAT Elastic IPs from the kind of NAT the VPC
// used before, when its `nat` switches between "managed" and "ec2". The new
// NAT takes the same addresses, and AWS doesn't give an address to one while
// the other still holds it. Pulumi deletes the old NAT only at the end of the
// deploy, after the new one has failed.
//
// The Vpc component calls it over the RPC, as Aws.NatAddressRelease.Release,
// from a hook that runs right before a NAT gateway or a NAT instance's Elastic
// IP association is created. So it adds nothing to the state, and runs only
// when a new NAT takes the addresses, after what that NAT depends on.
//
// With "ec2", it deletes the VPC's NAT gateways that hold the addresses. With
// "managed", it takes the addresses off the VPC's NAT instances. It changes
// nothing when the addresses are free or already on the right kind of NAT.
//
// It runs with the stage's AWS credentials, in the VPC's region. When it can't
// look the addresses up, as for a VPC in another account, it leaves them as
// they are and says why in its result, which the component shows the user;
// the deploy goes on as it did before.
type NatAddressRelease struct {
	*AwsResource
}

type NatAddressReleaseInputs struct {
	VpcId         string   `json:"vpcId"`
	AllocationIds []string `json:"allocationIds"`
	NatType       string   `json:"natType"`
	Region        string   `json:"region"`
}

type NatAddressReleaseOutputs struct {
	// Warning says why the addresses were left as they are, when they
	// couldn't be looked up
	Warning string `json:"warning,omitempty"`
}

// natReleasePoll is how often the release looks whether the old NAT has let
// go of the addresses
var natReleasePoll = 5 * time.Second

// natReleaseTimeout is how long the release waits for it
var natReleaseTimeout = 10 * time.Minute

func (r *NatAddressRelease) Release(input *NatAddressReleaseInputs, output *NatAddressReleaseOutputs) error {
	warning, err := r.release(input)
	if err != nil {
		return err
	}
	*output = NatAddressReleaseOutputs{Warning: warning}
	return nil
}

// natAddress is an Elastic IP and what holds it, if anything
type natAddress struct {
	AllocationId  string
	AssociationId string
	InstanceId    string
}

// natAddressHolders are what's in the VPC that can hold its NAT addresses: the
// NAT gateways not yet deleted, by the allocation ID of their address, the
// ones of those already being deleted, and the NAT instances SST made
type natAddressHolders struct {
	Gateways  map[string]string
	Deleting  map[string]bool
	Instances map[string]bool
}

// natAddressesToRelease says what to do so the addresses can go to the kind of
// NAT natType is: the NAT gateways to delete, and the associations with NAT
// instances to take off. Anything else that holds an address is left alone,
// and the AWS call that needs the address fails as it did before.
func natAddressesToRelease(natType string, addresses []natAddress, holders natAddressHolders) (gateways []string, associations []string) {
	seen := map[string]bool{}
	for _, a := range addresses {
		if a.AssociationId == "" {
			continue
		}
		switch natType {
		case "ec2":
			if gw, ok := holders.Gateways[a.AllocationId]; ok && !seen[gw] {
				seen[gw] = true
				gateways = append(gateways, gw)
			}
		case "managed":
			if a.InstanceId != "" && holders.Instances[a.InstanceId] {
				associations = append(associations, a.AssociationId)
			}
		}
	}
	return gateways, associations
}

func (r *NatAddressRelease) release(input *NatAddressReleaseInputs) (string, error) {
	if len(input.AllocationIds) == 0 || input.VpcId == "" {
		return "", nil
	}
	cfg, err := r.config()
	if err != nil {
		return "", err
	}
	if input.Region != "" {
		cfg.Region = input.Region
	}
	client := ec2.NewFromConfig(cfg)

	addresses, err := r.addresses(client, input.AllocationIds)
	if err != nil {
		slog.Warn("couldn't look up the nat addresses, leaving them as they are", "vpc", input.VpcId, "err", err)
		return lookupWarning(input, err), nil
	}
	held := false
	for _, a := range addresses {
		if a.AssociationId != "" {
			held = true
		}
	}
	if !held {
		return "", nil
	}

	holders, err := r.holders(client, input.VpcId)
	if err != nil {
		slog.Warn("couldn't look up the vpc's nat, leaving its addresses as they are", "vpc", input.VpcId, "err", err)
		return lookupWarning(input, err), nil
	}
	gateways, associations := natAddressesToRelease(input.NatType, addresses, holders)
	if len(gateways) == 0 && len(associations) == 0 {
		return "", nil
	}

	for _, gw := range gateways {
		if holders.Deleting[gw] {
			continue
		}
		slog.Info("deleting the nat gateway that holds the nat address", "vpc", input.VpcId, "natGateway", gw)
		_, err := client.DeleteNatGateway(r.context, &ec2.DeleteNatGatewayInput{NatGatewayId: aws.String(gw)})
		if err != nil {
			return "", fmt.Errorf("deleting NAT gateway %s, which holds the Elastic IP the NAT instance needs: %w", gw, err)
		}
	}
	for _, association := range associations {
		slog.Info("taking the nat address off the nat instance", "vpc", input.VpcId, "association", association)
		_, err := client.DisassociateAddress(r.context, &ec2.DisassociateAddressInput{AssociationId: aws.String(association)})
		if err != nil {
			return "", fmt.Errorf("taking the Elastic IP off the NAT instance (%s), for the NAT gateway: %w", association, err)
		}
	}

	// A NAT gateway lets go of its address when it's deleted, a few minutes later
	deadline := time.Now().Add(natReleaseTimeout)
	for {
		addresses, err := r.addresses(client, input.AllocationIds)
		if err != nil {
			return "", err
		}
		gateways, associations = natAddressesToRelease(input.NatType, addresses, holders)
		if len(gateways) == 0 && len(associations) == 0 {
			return "", nil
		}
		if time.Now().After(deadline) {
			return "", fmt.Errorf("the Elastic IPs of VPC %s are still held by its old NAT after %v", input.VpcId, natReleaseTimeout)
		}
		select {
		case <-r.context.Done():
			return "", r.context.Err()
		case <-time.After(natReleasePoll):
		}
	}
}

// lookupWarning is what the user is told when the addresses or the VPC's NAT
// can't be looked up, and so are left where they are
func lookupWarning(input *NatAddressReleaseInputs, err error) string {
	return fmt.Sprintf(
		"Couldn't look up the NAT Elastic IPs of VPC %s with the stage's AWS credentials in %s, so they're left on the NAT that has them. "+
			"If the VPC's `nat` is switching between \"managed\" and \"ec2\", the new NAT can't take them until the old one lets go. %v",
		input.VpcId, input.Region, err,
	)
}

func (r *NatAddressRelease) addresses(client *ec2.Client, allocationIds []string) ([]natAddress, error) {
	out, err := client.DescribeAddresses(r.context, &ec2.DescribeAddressesInput{AllocationIds: allocationIds})
	if err != nil {
		return nil, err
	}
	var result []natAddress
	for _, a := range out.Addresses {
		result = append(result, natAddress{
			AllocationId:  aws.ToString(a.AllocationId),
			AssociationId: aws.ToString(a.AssociationId),
			InstanceId:    aws.ToString(a.InstanceId),
		})
	}
	return result, nil
}

func (r *NatAddressRelease) holders(client *ec2.Client, vpcId string) (natAddressHolders, error) {
	holders := natAddressHolders{Gateways: map[string]string{}, Deleting: map[string]bool{}, Instances: map[string]bool{}}

	// Pages by hand: the SDK's paginators take the client as an interface,
	// which keeps every one of EC2's operations in the binary
	input := &ec2.DescribeNatGatewaysInput{
		Filter: []types.Filter{
			{Name: aws.String("vpc-id"), Values: []string{vpcId}},
			{Name: aws.String("state"), Values: []string{"pending", "available", "deleting"}},
		},
	}
	for {
		page, err := client.DescribeNatGateways(r.context, input)
		if err != nil {
			return holders, err
		}
		for _, gw := range page.NatGateways {
			if gw.State == types.NatGatewayStateDeleting {
				holders.Deleting[aws.ToString(gw.NatGatewayId)] = true
			}
			for _, a := range gw.NatGatewayAddresses {
				if a.AllocationId != nil {
					holders.Gateways[*a.AllocationId] = aws.ToString(gw.NatGatewayId)
				}
			}
		}
		if aws.ToString(page.NextToken) == "" {
			break
		}
		input.NextToken = page.NextToken
	}

	instances := &ec2.DescribeInstancesInput{
		Filters: []types.Filter{
			{Name: aws.String("vpc-id"), Values: []string{vpcId}},
			{Name: aws.String("tag:sst:is-nat"), Values: []string{"true"}},
		},
	}
	for {
		page, err := client.DescribeInstances(r.context, instances)
		if err != nil {
			return holders, err
		}
		for _, reservation := range page.Reservations {
			for _, instance := range reservation.Instances {
				holders.Instances[aws.ToString(instance.InstanceId)] = true
			}
		}
		if aws.ToString(page.NextToken) == "" {
			break
		}
		instances.NextToken = page.NextToken
	}
	return holders, nil
}
