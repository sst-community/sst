package ejectapp

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/pulumi/pulumi/sdk/v3/go/common/resource"
	"github.com/sst/sst/v3/pkg/eject"
)

// The AWS account a stage is in. SST keeps the app's AWS profile out of the
// state, so after the eject Pulumi runs with the shell's own credentials. In
// another account, a preview would still say nothing changes, and a refresh
// would find nothing there and drop every resource from the state. So the
// stack's AWS provider is limited to the account its resources are in, in the
// stack's config and in its state alike, which changes nothing.

// allowedAccounts is the AWS provider's input that limits it to the accounts
// listed, as JSON, which is how Pulumi gives a provider its config
const allowedAccounts = "allowedAccountIds"

var accountPattern = regexp.MustCompile(`^arn:[a-z-]+:[a-z0-9-]+:[a-z0-9-]*:([0-9]{12}):`)

// account is a stage's AWS account, and the providers that are limited to
// it: the default one, and those SST made for a region, which the module
// makes from the same config
type account struct {
	ID        string
	Providers []resource.URN
}

func (a account) value() string {
	return fmt.Sprintf("[%q]", a.ID)
}

// accountOf is the account of what the stage's AWS providers made, from its
// ARNs, or one with no ID when that isn't sure, or the app limits its
// providers itself
func accountOf(resources []stateResource, removed map[resource.URN]bool) account {
	var result account
	providers := map[resource.URN]bool{}
	for _, r := range resources {
		name := r.URN.Name()
		if r.Type != "pulumi:providers:aws" || removed[r.URN] || !(eject.IsDefaultProvider(r.URN, r.Parent) || strings.HasPrefix(name, eject.RegionProviderPrefix)) {
			continue
		}
		for _, key := range []string{allowedAccounts, "forbiddenAccountIds", "skipRequestingAccountId"} {
			if r.Inputs[key] != nil {
				return account{}
			}
		}
		providers[r.URN] = true
		result.Providers = append(result.Providers, r.URN)
	}
	for _, r := range resources {
		// What's read can be another account's, like a subnet it shares
		if !r.Custom || r.External || !providers[r.providerURN()] {
			continue
		}
		arn, _ := reveal(r.Outputs["arn"])
		text, _ := arn.(string)
		match := accountPattern.FindStringSubmatch(text)
		if match == nil {
			continue
		}
		if result.ID != "" && result.ID != match[1] {
			return account{}
		}
		result.ID = match[1]
	}
	if result.ID == "" {
		return account{}
	}
	return result
}
