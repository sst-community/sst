package resource

import (
	"net/http"
	"net/url"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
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

// fakeEc2 is an EC2 API that answers each action from the VPC it's given:
// the addresses' holders in turn (one list per DescribeAddresses call, the
// last one repeated), the NAT gateways in pages of one, and the NAT instances.
// It keeps the actions it was called with.
type fakeEc2 struct {
	addresses [][]natAddress
	gateways  []fakeGateway
	instances []string
	failOn    string
	calls     []string
	vpcs      []string
}

type fakeGateway struct {
	id, state, allocationId string
}

func (f *fakeEc2) serve(t *testing.T) *AwsResource {
	t.Helper()
	described := 0
	r, _ := fakeAws(t, func(r *http.Request, body string) (int, string) {
		form, _ := url.ParseQuery(body)
		action := form.Get("Action")
		call := action
		for _, key := range []string{"NatGatewayId", "AssociationId", "NextToken"} {
			if v := form.Get(key); v != "" {
				call += " " + v
			}
		}
		f.calls = append(f.calls, call)
		for key, values := range form {
			if strings.HasPrefix(key, "Filter.") && strings.HasSuffix(key, ".Name") && values[0] == "vpc-id" {
				f.vpcs = append(f.vpcs, form.Get(strings.TrimSuffix(key, "Name")+"Value.1"))
			}
		}
		if action == f.failOn {
			return 403, `<Response><Errors><Error><Code>UnauthorizedOperation</Code><Message>You are not authorized to perform this operation.</Message></Error></Errors><RequestID>r</RequestID></Response>`
		}
		switch action {
		case "DescribeAddresses":
			set := f.addresses[min(described, len(f.addresses)-1)]
			described++
			items := ""
			for _, a := range set {
				items += "<item><allocationId>" + a.AllocationId + "</allocationId><domain>vpc</domain>"
				if a.AssociationId != "" {
					items += "<associationId>" + a.AssociationId + "</associationId>"
				}
				if a.InstanceId != "" {
					items += "<instanceId>" + a.InstanceId + "</instanceId>"
				}
				items += "</item>"
			}
			return 200, `<DescribeAddressesResponse><requestId>r</requestId><addressesSet>` + items + `</addressesSet></DescribeAddressesResponse>`
		case "DescribeNatGateways":
			page := 0
			if token := form.Get("NextToken"); token != "" {
				page, _ = strconv.Atoi(token)
			}
			items, next := "", ""
			if page < len(f.gateways) {
				g := f.gateways[page]
				items = "<item><natGatewayId>" + g.id + "</natGatewayId><state>" + g.state + "</state><natGatewayAddressSet><item><allocationId>" + g.allocationId + "</allocationId></item></natGatewayAddressSet></item>"
				if page+1 < len(f.gateways) {
					next = "<nextToken>" + strconv.Itoa(page+1) + "</nextToken>"
				}
			}
			return 200, `<DescribeNatGatewaysResponse><requestId>r</requestId><natGatewaySet>` + items + `</natGatewaySet>` + next + `</DescribeNatGatewaysResponse>`
		case "DescribeInstances":
			items := ""
			for _, id := range f.instances {
				items += "<item><instanceId>" + id + "</instanceId></item>"
			}
			return 200, `<DescribeInstancesResponse><requestId>r</requestId><reservationSet><item><instancesSet>` + items + `</instancesSet></item></reservationSet></DescribeInstancesResponse>`
		case "DeleteNatGateway":
			return 200, `<DeleteNatGatewayResponse><requestId>r</requestId><natGatewayId>` + form.Get("NatGatewayId") + `</natGatewayId></DeleteNatGatewayResponse>`
		case "DisassociateAddress":
			return 200, `<DisassociateAddressResponse><requestId>r</requestId><return>true</return></DisassociateAddressResponse>`
		}
		t.Errorf("unexpected action %q", action)
		return 400, ""
	})
	return r
}

// Release, with the real EC2 client against a fake EC2 API: what it calls in
// each case, and what it gives back
func TestNatAddressRelease(t *testing.T) {
	poll, timeout := natReleasePoll, natReleaseTimeout
	natReleasePoll = time.Millisecond
	t.Cleanup(func() { natReleasePoll, natReleaseTimeout = poll, timeout })

	held := natAddress{AllocationId: "eipalloc-1", AssociationId: "eipassoc-1"}
	onInstance := natAddress{AllocationId: "eipalloc-1", AssociationId: "eipassoc-1", InstanceId: "i-nat1"}
	free := natAddress{AllocationId: "eipalloc-1"}
	cases := []struct {
		name      string
		natType   string
		fake      fakeEc2
		timeout   time.Duration
		wantCalls []string
		wantErr   string
		wantWarn  string
	}{
		{
			name:    "to ec2: deletes the NAT gateway that holds the address and waits until it lets go",
			natType: "ec2",
			fake: fakeEc2{
				addresses: [][]natAddress{{held}, {held}, {free}},
				gateways:  []fakeGateway{{"nat-other", "available", "eipalloc-9"}, {"nat-1", "available", "eipalloc-1"}},
			},
			wantCalls: []string{
				"DescribeAddresses",
				"DescribeNatGateways", "DescribeNatGateways 1", "DescribeInstances",
				"DeleteNatGateway nat-1",
				"DescribeAddresses", "DescribeAddresses",
			},
		},
		{
			name:    "to ec2: a NAT gateway already being deleted is waited for, not deleted again",
			natType: "ec2",
			fake: fakeEc2{
				addresses: [][]natAddress{{held}, {free}},
				gateways:  []fakeGateway{{"nat-1", "deleting", "eipalloc-1"}},
			},
			wantCalls: []string{"DescribeAddresses", "DescribeNatGateways", "DescribeInstances", "DescribeAddresses"},
		},
		{
			name:    "to managed: takes the address off the NAT instance",
			natType: "managed",
			fake: fakeEc2{
				addresses: [][]natAddress{{onInstance}, {free}},
				instances: []string{"i-nat1"},
			},
			wantCalls: []string{
				"DescribeAddresses", "DescribeNatGateways", "DescribeInstances",
				"DisassociateAddress eipassoc-1",
				"DescribeAddresses",
			},
		},
		{
			name:      "a free address: only looked up",
			natType:   "ec2",
			fake:      fakeEc2{addresses: [][]natAddress{{free}}},
			wantCalls: []string{"DescribeAddresses"},
		},
		{
			name:    "to managed, on an instance that isn't the VPC's NAT: left alone",
			natType: "managed",
			fake: fakeEc2{
				addresses: [][]natAddress{{onInstance}},
				instances: []string{"i-other"},
			},
			wantCalls: []string{"DescribeAddresses", "DescribeNatGateways", "DescribeInstances"},
		},
		{
			name:      "the address can't be looked up: left alone, with a warning",
			natType:   "ec2",
			fake:      fakeEc2{failOn: "DescribeAddresses"},
			wantCalls: []string{"DescribeAddresses"},
			wantWarn:  "Couldn't look up the NAT Elastic IPs of VPC vpc-1 with the stage's AWS credentials in us-east-2",
		},
		{
			name:      "the VPC's NAT can't be looked up: left alone, with a warning",
			natType:   "ec2",
			fake:      fakeEc2{addresses: [][]natAddress{{held}}, failOn: "DescribeNatGateways"},
			wantCalls: []string{"DescribeAddresses", "DescribeNatGateways"},
			wantWarn:  "UnauthorizedOperation",
		},
		{
			name:    "the NAT gateway can't be deleted: the deploy fails",
			natType: "ec2",
			fake: fakeEc2{
				addresses: [][]natAddress{{held}},
				gateways:  []fakeGateway{{"nat-1", "available", "eipalloc-1"}},
				failOn:    "DeleteNatGateway",
			},
			wantCalls: []string{"DescribeAddresses", "DescribeNatGateways", "DescribeInstances", "DeleteNatGateway nat-1"},
			wantErr:   "deleting NAT gateway nat-1",
		},
		{
			name:    "the old NAT never lets go: the deploy fails",
			natType: "ec2",
			fake: fakeEc2{
				addresses: [][]natAddress{{held}},
				gateways:  []fakeGateway{{"nat-1", "deleting", "eipalloc-1"}},
			},
			timeout: time.Nanosecond,
			wantErr: "still held by its old NAT",
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			natReleaseTimeout = timeout
			if c.timeout != 0 {
				natReleaseTimeout = c.timeout
			}
			fake := c.fake
			release := &NatAddressRelease{AwsResource: fake.serve(t)}
			var output NatAddressReleaseOutputs
			err := release.Release(&NatAddressReleaseInputs{
				VpcId:         "vpc-1",
				AllocationIds: []string{"eipalloc-1"},
				NatType:       c.natType,
				Region:        "us-east-2",
			}, &output)
			if c.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), c.wantErr) {
					t.Fatalf("err = %v, want %q", err, c.wantErr)
				}
			} else if err != nil {
				t.Fatalf("err = %v", err)
			}
			if c.wantCalls != nil && !reflect.DeepEqual(fake.calls, c.wantCalls) {
				t.Errorf("calls = %v\nwant    %v", fake.calls, c.wantCalls)
			}
			if !strings.Contains(output.Warning, c.wantWarn) || (c.wantWarn == "") != (output.Warning == "") {
				t.Errorf("warning = %q, want %q", output.Warning, c.wantWarn)
			}
			for _, vpc := range fake.vpcs {
				if vpc != "vpc-1" {
					t.Errorf("looked in VPC %q", vpc)
				}
			}
		})
	}
}
