package resource

import (
	"reflect"
	"testing"
)

func TestNatAddressesToRelease(t *testing.T) {
	holders := natAddressHolders{
		Gateways:  map[string]string{"eipalloc-1": "nat-1", "eipalloc-2": "nat-2"},
		Deleting:  map[string]bool{},
		Instances: map[string]bool{"i-nat1": true, "i-nat2": true},
	}
	cases := []struct {
		name             string
		natType          string
		addresses        []natAddress
		wantGateways     []string
		wantAssociations []string
	}{
		{
			name:    "to ec2: deletes the NAT gateways that hold the addresses",
			natType: "ec2",
			addresses: []natAddress{
				{AllocationId: "eipalloc-1", AssociationId: "eipassoc-1"},
				{AllocationId: "eipalloc-2", AssociationId: "eipassoc-2"},
			},
			wantGateways: []string{"nat-1", "nat-2"},
		},
		{
			name:    "to managed: takes the addresses off the NAT instances",
			natType: "managed",
			addresses: []natAddress{
				{AllocationId: "eipalloc-3", AssociationId: "eipassoc-3", InstanceId: "i-nat1"},
				{AllocationId: "eipalloc-4", AssociationId: "eipassoc-4", InstanceId: "i-nat2"},
			},
			wantAssociations: []string{"eipassoc-3", "eipassoc-4"},
		},
		{
			name:    "managed, on its own NAT gateways: nothing",
			natType: "managed",
			addresses: []natAddress{
				{AllocationId: "eipalloc-1", AssociationId: "eipassoc-1"},
			},
		},
		{
			name:    "ec2, on its own NAT instances: nothing",
			natType: "ec2",
			addresses: []natAddress{
				{AllocationId: "eipalloc-3", AssociationId: "eipassoc-3", InstanceId: "i-nat1"},
			},
		},
		{
			name:    "free addresses: nothing",
			natType: "ec2",
			addresses: []natAddress{
				{AllocationId: "eipalloc-1"},
				{AllocationId: "eipalloc-3"},
			},
		},
		{
			name:    "held by something that isn't the VPC's NAT: left alone",
			natType: "managed",
			addresses: []natAddress{
				{AllocationId: "eipalloc-5", AssociationId: "eipassoc-5", InstanceId: "i-other"},
			},
		},
		{
			name:    "ec2, held by an instance that isn't a NAT gateway: left alone",
			natType: "ec2",
			addresses: []natAddress{
				{AllocationId: "eipalloc-5", AssociationId: "eipassoc-5", InstanceId: "i-other"},
			},
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			gateways, associations := natAddressesToRelease(c.natType, c.addresses, holders)
			if !reflect.DeepEqual(gateways, c.wantGateways) {
				t.Errorf("gateways = %v, want %v", gateways, c.wantGateways)
			}
			if !reflect.DeepEqual(associations, c.wantAssociations) {
				t.Errorf("associations = %v, want %v", associations, c.wantAssociations)
			}
		})
	}
}
