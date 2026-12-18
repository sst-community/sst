package eject

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/pulumi/pulumi/sdk/v3/go/common/resource"
	"github.com/pulumi/pulumi/sdk/v3/go/common/resource/sig"
	"github.com/pulumi/pulumi/sdk/v3/go/common/tokens"
)

// What the eject knows of SST: which of a state's resources are SST's
// components, their parts, SST's own resources and the names SST's
// TypeScript gives what it makes, and what each becomes. Keep it in step
// with the components (platform/src/components) and SST's provider
// (pkg/provider).

type role int

const (
	// The program's own, which the eject leaves as it is
	roleProgram role = iota
	// One of SST's components, or a component in one
	roleComponent
	// A resource a component made, which the module writes
	rolePart
	// What leaves the state
	roleRemove
	// An AWS provider SST makes for a region (`useProvider`), which the
	// module makes the same way
	roleRegionProvider
)

// Names SST's TypeScript gives what it makes once for a stack, which the
// eject knows them by (contract_test.go checks the components still do)
const (
	// The AWS provider SST makes for a region, followed by the region
	// (aws/helpers/provider.ts)
	RegionProviderPrefix = "AwsProvider.sst."
	// The key links are encrypted with (aws/helpers/function-shared.ts)
	linkKeyName = "LambdaEncryptionKey"
	// The dev stub's code, followed by its region and bundle (aws/function.ts)
	devStubCodePrefix = "DevBridgeCode"
)

// The two of SST's own resources the module makes something in the place of
const (
	// addEnvironment's update: what it added goes in the function's
	// environment in the module
	envUpdateType = "sst:aws:FunctionEnvironmentUpdate"
	// A Worker's workers.dev URL, which the module turns on or off with
	// Pulumi's WorkersScriptSubdomain
	workerURLType = "sst:cloudflare:WorkerUrl"
)

// refusedResources are SST's own resources the eject doesn't take out of the
// state yet, by type, with why
var refusedResources = map[string]string{
	"sst:aws:OriginAccessControl": "adopting it with Pulumi's resource needs its name, which isn't in the state",
}

// ownResources are SST's own resources the eject takes out of the state, with
// what's left of what they made
var ownResources = map[string]string{
	"sst:aws:BucketFiles":                  "the site's files, which stay as last deployed",
	"sst:aws:KvKeys":                       "entries in a site's or a router's key-value store, which stay as last deployed",
	"sst:aws:KvRoutesUpdate":               "a route's entry in the router's key-value store, which stays as last deployed",
	"sst:aws:DistributionInvalidation":     "an invalidation of the CDN's cache, with nothing to keep",
	"sst:aws:DistributionDeploymentWaiter": "a wait for the CDN to deploy, with nothing in the cloud",
	"sst:aws:RdsRoleLookup":                "a wait for the role RDS gives a proxy, which is there now: nothing in the cloud",
	"sst:aws:MicrovmImagePrune":            "the deletion of a MicroVM image's old versions after each build, with nothing in the cloud: nothing deletes them after the eject, and an image keeps up to 50",
	"sst:cloudflare:DnsRecord":             "a DNS record, like the CAA record a certificate needs, which stays: SST's never deletes one",
	"sst:cloudflare:WorkerPlacement":       "where the Worker runs, which stays until its script is next uploaded, and is Cloudflare's default after that: Pulumi's Cloudflare provider can't set it",
	"sst:vercel:DnsRecord":                 "a DNS record, like the CAA record a certificate needs, which stays: SST's never deletes one",
}

// ssrSites are SST's components that serve a site with a function whose
// code is the site's own build, from its framework, which nodeBuild()
// doesn't make (the components that extend SsrSite, in aws/ssr-site.ts)
var ssrSites = map[string]bool{
	"sst:aws:Analog": true, "sst:aws:Astro": true, "sst:aws:Nextjs": true,
	"sst:aws:Nuxt": true, "sst:aws:React": true, "sst:aws:Remix": true,
	"sst:aws:SolidStart": true, "sst:aws:SvelteKit": true, "sst:aws:TanstackStart": true,
}

// siteCommandType is the command SST builds a site with as it deploys
// (aws/helpers/site-builder.ts). It's done once the site is built, and its
// environment is the deploying shell's, so it leaves the state.
const siteCommandType = "command:local:Command"

// dynamicPrefix starts the type of a dynamic resource, whose provider is
// code in the program
const dynamicPrefix = "pulumi-nodejs:"

// deletesFirst are the types of the parts SST's components replace by
// deleting first (deleteBeforeReplace), as the cloud takes one at a time. The
// state doesn't say which are, so the eject knows them by type.
var deletesFirst = map[string]bool{
	"aws:cognito/userPoolDomain:UserPoolDomain": true,
	"aws:efs/mountTarget:MountTarget":           true,
	"aws:rds/instance:Instance":                 true,
}

// replacedByDeleting is whether one of SST's components made the part so
// that it's deleted before it's replaced
func (g *generator) replacedByDeleting(r *stateResource) bool {
	parent := g.byURN[r.Parent]
	if !deletesFirst[r.Type] || parent == nil || !strings.HasPrefix(parent.Type, "sst:") {
		return false
	}
	// A read replica isn't
	return r.Inputs["replicateSourceDb"] == nil
}

// hooksDone is whether the hooks of one of SST's parts only run when it's
// created, which is done, like the Vpc's, which free a NAT's Elastic IPs when
// `nat` switches. They're SST's CLI's to run, and the module leaves them out.
func (g *generator) hooksDone(r *stateResource) bool {
	if g.appsOwn(r) {
		return false
	}
	for kind := range r.ResourceHooks {
		if kind != string(resource.BeforeCreate) && kind != string(resource.AfterCreate) {
			return false
		}
	}
	return true
}

// customKubernetes is a resource of a group with a domain, which is a custom
// one's but for Kubernetes' own and Helm's
var customKubernetes = regexp.MustCompile(`^kubernetes:[^/:]*\.[^/:]*/`)

// unwritable is why the module can't make one of an SST app's own resources,
// or "" when it can. It's then kept in the state, protected.
func unwritable(r *stateResource) string {
	switch {
	case strings.HasPrefix(r.Type, dynamicPrefix):
		return "its provider is code in sst.config.ts"
	case customKubernetes.MatchString(r.Type) && !strings.Contains(r.Type, "k8s.io/") && !strings.HasPrefix(r.Type, "kubernetes:helm.sh/"):
		return "it's a custom resource of Kubernetes', which Pulumi's package has no class for"
	case hasFile(r.Inputs):
		return "it takes a file or a folder"
	case len(r.ReplaceWith) > 0:
		return "it's replaced with another resource (replaceWith)"
	case r.ReplacementTrigger != nil:
		return "it has a replacement trigger"
	case len(r.ResourceHooks) > 0:
		return "it has resource hooks"
	case r.ViewOf != "":
		return "it's a view of another resource"
	}
	return ""
}

// appsOwn is whether an SST app made the resource itself, in a component of
// its own, and not in one of SST's
func (g *generator) appsOwn(r *stateResource) bool {
	if !g.shared.opts.App {
		return false
	}
	for in := g.byURN[r.Parent]; in != nil; in = g.byURN[in.Parent] {
		if strings.HasPrefix(in.Type, "sst:") {
			return false
		}
	}
	return true
}

// hasFile is whether a value has a Pulumi asset or archive in it
func hasFile(value any) bool {
	switch value := revealed(value).(type) {
	case map[string]any:
		if kind, _ := value[sig.Key].(string); kind == sig.AssetSig || kind == sig.ArchiveSig {
			return true
		}
		for _, v := range value {
			if hasFile(v) {
				return true
			}
		}
	case []any:
		for _, v := range value {
			if hasFile(v) {
				return true
			}
		}
	}
	return false
}

// The type of Pulumi's resource the module makes a Worker's workers.dev URL
// with, in place of SST's
const subdomainType = "cloudflare:index/workersScriptSubdomain:WorkersScriptSubdomain"

func (g *generator) remove(r *stateResource, why string) {
	g.role[r.URN] = roleRemove
	g.plan.Remove = append(g.plan.Remove, r.URN)
	g.plan.Removed = append(g.plan.Removed, Removed{Name: r.name(), Type: r.Type, Why: why})
}

// classify says what the eject does with each resource
func (g *generator) classify() error {
	var stack resource.URN
	for _, r := range g.resources {
		g.byURN[r.URN] = r
		name := r.name()
		switch {
		case r.Delete:
			return fmt.Errorf("The stack's state has %s waiting to be deleted. Run `pulumi up` first, and eject once it's clean.", name)
		case r.PendingReplacement || r.Taint:
			return fmt.Errorf("The stack's state has %s waiting to be replaced. Run `pulumi up` first, and eject once it's clean.", name)
		}
		parent := g.role[r.Parent]
		inComponent := r.Parent != "" && parent == roleComponent
		switch {
		case r.Type == "pulumi:pulumi:Stack":
			stack = r.URN
			g.role[r.URN] = roleProgram
		case r.Type == "pulumi:providers:sst":
			g.remove(r, "SST's provider, which SST's own resources were made with")
		case r.Type == "pulumi:providers:aws" && r.Parent == stack && strings.HasPrefix(name, RegionProviderPrefix):
			g.role[r.URN] = roleRegionProvider
		case g.shared.opts.App && strings.HasPrefix(r.Type, "pulumi:providers:") && !isDefaultProvider(r):
			// A provider an SST app made itself, which the module makes the
			// same way, with the inputs it was made with
			g.role[r.URN] = rolePart
		case strings.HasPrefix(r.Type, "pulumi:providers:"):
			if inComponent {
				return fmt.Errorf("%s, one of SST's components, made a provider of its own, %s, which sst eject doesn't write yet.", r.Parent.Name(), name)
			}
			g.role[r.URN] = roleProgram
		case !r.Custom && r.Type == "sst:sst:LinkRef":
			g.remove(r, "a record of what links to "+strings.TrimSuffix(name, "LinkRef")+", with nothing in the cloud")
		case !r.Custom && (strings.HasPrefix(r.Type, "sst:") || inComponent || (g.shared.opts.App && r.Parent == stack)):
			// In one of the program's own components: the module is given it
			if r.Parent != stack && !inComponent && !containsURN(g.parents, r.Parent) {
				g.parents = append(g.parents, r.Parent)
			}
			if dev, _ := recordedFunction(r)["dev"].(bool); dev {
				return fmt.Errorf("The %q stack was last deployed by sst dev, so its functions run the stub that sends their calls to your machine. Run `pulumi up` first, which deploys their code, then eject.", g.plan.Name)
			}
			g.role[r.URN] = roleComponent
			if !inComponent {
				g.components = append(g.components, Component{Name: name, Type: r.Type, MadeAt: r.madeAt(g.shared.opts.Root)})
			}
		case r.Custom && r.providerURN().Type() == "pulumi:providers:sst" && r.Type == envUpdateType:
			// addEnvironment's: what it added goes in the function's
			// environment in the module
			fn, _ := r.Inputs["functionName"].(string)
			added, _ := revealed(r.Inputs["environment"]).(map[string]any)
			// What's added as one secret stays a secret, each value of it
			if wrapped, ok := r.Inputs["environment"].(map[string]any); ok && wrapped[sig.Key] == sig.Secret {
				for key, value := range added {
					added[key] = asSecret(value)
				}
			}
			if fn == "" {
				return fmt.Errorf("%s (%s) names no function.", name, r.Type)
			}
			if g.envUpdates[fn] == nil {
				g.envUpdates[fn] = map[string]any{}
			}
			for key, value := range added {
				g.envUpdates[fn][key] = value
			}
			g.remove(r, "what addEnvironment added to "+fn+"'s environment, which the module puts in its environment")
		case r.Custom && r.providerURN().Type() == "pulumi:providers:sst" && r.Type == workerURLType:
			// The URL is turned on or off by Pulumi's resource in the module
			if g.scriptOf(r) == nil {
				return fmt.Errorf("%s (%s) is for a Worker's script that isn't in the state.", name, r.Type)
			}
			g.remove(r, "the Worker's workers.dev URL, which the module turns on or off with Pulumi's WorkersScriptSubdomain")
		case r.Custom && r.providerURN().Type() == "pulumi:providers:sst":
			why, ok := ownResources[r.Type]
			if !ok {
				reason := ""
				if refused, ok := refusedResources[r.Type]; ok {
					reason = ": " + refused
				}
				return fmt.Errorf("%s (%s) is one of SST's own resources, which sst eject doesn't take out of the state yet%s.", name, r.Type, reason)
			}
			g.remove(r, why)
		case r.Custom && r.Parent == stack && r.Type == "random:index/randomBytes:RandomBytes" && name == linkKeyName:
			g.remove(r, "the key SST encrypts links with, with nothing in the cloud: each function has it in its environment")
		case r.Custom && r.Parent == stack && strings.HasPrefix(name, devStubCodePrefix):
			return fmt.Errorf("The %q stack has been deployed by sst dev, and its state still has the stub's code. Run `pulumi up` first, then eject.", g.plan.Name)
		case r.Custom && inComponent && r.Type == siteCommandType && strings.HasPrefix(g.byURN[r.Parent].Type, "sst:"):
			g.remove(r, "the command that built the site, which is done, with nothing in the cloud")
		case r.Custom && inComponent && g.appsOwn(r) && unwritable(r) != "":
			g.role[r.URN] = roleProgram
			g.keptWhy[r.URN] = unwritable(r)
		case r.Custom && inComponent:
			if built(r) && !g.appsOwn(r) {
				// In SST's bootstrap, which no stack has, it stays; in a bucket
				// of the stack's, like the program's Assets, it goes with the
				// bucket, which is emptied when it's deleted
				where := "s3://" + r.ID
				own := len(r.PropertyDependencies["bucket"]) > 0
				key, _ := revealed(r.Inputs["key"]).(string)
				switch {
				case strings.HasPrefix(key, "sourcemap/") && own:
					g.remove(r, "a source map of SST's build, which stays at "+where+" until the stack's bucket is deleted")
				case strings.HasPrefix(key, "sourcemap/"):
					g.remove(r, "a source map of SST's build, which stays at "+where)
				default:
					// A function's code, or the code a MicroVM's image was
					// built from
					what := "the code SST built, which stays at " + where + " while the function points at it: delete it once the function has a build of its own"
					if parent := g.byURN[r.Parent]; parent != nil && parent.Type == "sst:aws:MicroVm" {
						what = "the code the image was built from, which stays at " + where + " while the image points at it"
					}
					if own {
						what += ", or it goes with the stack's bucket"
					}
					g.remove(r, what)
				}
			} else {
				g.role[r.URN] = rolePart
			}
		case g.shared.opts.App && r.Custom && r.Parent == stack:
			// What an SST app made itself, with Pulumi's own resources
			if why := unwritable(r); why != "" {
				g.role[r.URN] = roleProgram
				g.keptWhy[r.URN] = why
				continue
			}
			g.role[r.URN] = rolePart
		default:
			g.role[r.URN] = roleProgram
		}
	}
	// What addEnvironment added, by the function it's added to
	for fn, added := range g.envUpdates {
		var found *stateResource
		for _, r := range g.resources {
			if g.role[r.URN] == rolePart && r.Type == "aws:lambda/function:Function" && (r.ID == fn || r.Outputs["name"] == fn) {
				found = r
			}
		}
		if found == nil {
			return fmt.Errorf("addEnvironment added to the environment of %s, which isn't one of the functions SST's components made here.", fn)
		}
		g.addedEnv[found.URN] = added
		keys := sortedKeys(added)
		g.plan.Updates = append(g.plan.Updates, fmt.Sprintf("%s's environment gets %s, which addEnvironment added after it was made", found.name(), strings.Join(keys, ", ")))
	}
	// A Worker's URL, made with Pulumi's resource where SST's was, which the
	// first `pulumi up` creates by turning the URL on or off, as it already is
	var withSubdomains []*stateResource
	for _, r := range g.resources {
		withSubdomains = append(withSubdomains, r)
		if g.role[r.URN] != roleRemove || r.Type != workerURLType {
			continue
		}
		sub := g.subdomainOf(r)
		withSubdomains = append(withSubdomains, sub)
		g.byURN[sub.URN] = sub
		g.role[sub.URN] = rolePart
		state := "off"
		if on, _ := sub.Inputs["enabled"].(bool); on {
			state = "on"
		}
		g.plan.Updates = append(g.plan.Updates, fmt.Sprintf("%s is made with Pulumi's WorkersScriptSubdomain, which turns the Worker's workers.dev URL %s, as it already is", sub.name(), state))
	}
	g.resources = withSubdomains
	sort.Strings(g.plan.Updates)
	if err := g.copyWorkers(); err != nil {
		return err
	}
	// A part made with a provider of the program's is given it by name, and
	// one SST made isn't written yet
	for _, r := range g.resources {
		if _, ok := providerPackage(r.Type); g.role[r.URN] != rolePart || ok {
			continue
		}
		provider := g.byURN[r.providerURN()]
		if provider == nil {
			return fmt.Errorf("%s was made with a provider that isn't in the state.", r.name())
		}
		if isDefaultProvider(provider) {
			continue
		}
		if g.role[provider.URN] == roleRegionProvider {
			g.shared.usesRegionProvider = true
			continue
		}
		if g.role[provider.URN] == rolePart {
			continue
		}
		if g.role[provider.URN] != roleProgram {
			return fmt.Errorf("%s was made with %s, which sst eject doesn't write yet.", r.name(), provider.name())
		}
		if !containsURN(g.providers, provider.URN) {
			g.providers = append(g.providers, provider.URN)
		}
	}
	// A component with nothing in it, like a DevCommand, which only tells
	// sst dev what to run, has nothing in the cloud either, and leaves. Its
	// components go first, as they may be empty once theirs have gone.
	for i := len(g.resources) - 1; i >= 0; i-- {
		r := g.resources[i]
		if g.role[r.URN] != roleComponent || g.hasChildren(r.URN) {
			continue
		}
		why := "a component with nothing in it, and nothing in the cloud"
		if r.Type == "sst:x:DevCommand" {
			why = "a dev command for sst dev, with nothing in the cloud"
		}
		g.remove(r, why)
		for j, c := range g.components {
			if c.Name == r.name() && c.Type == r.Type {
				g.components = append(g.components[:j], g.components[j+1:]...)
				break
			}
		}
	}
	// A default provider that only what leaves the state used, like
	// random's for the links' key, goes too, as the next deploy would
	// delete it
	inUse := map[resource.URN]bool{}
	for _, r := range g.resources {
		if g.role[r.URN] != roleRemove && r.Provider != "" {
			inUse[r.providerURN()] = true
		}
	}
	for _, r := range g.resources {
		if strings.HasPrefix(r.Type, "pulumi:providers:") && g.role[r.URN] == roleProgram && isDefaultProvider(r) && !inUse[r.URN] {
			g.remove(r, "a default provider nothing else in the state uses")
		}
	}
	for _, r := range g.resources {
		if g.role[r.URN] == roleProgram && r.Custom && !strings.HasPrefix(r.Type, "pulumi:providers:") {
			g.plan.Kept = append(g.plan.Kept, r.URN)
			if why := g.keptWhy[r.URN]; why != "" {
				if g.plan.KeptWhy == nil {
					g.plan.KeptWhy = map[resource.URN]string{}
				}
				g.plan.KeptWhy[r.URN] = why
			}
		}
	}
	return nil
}

// copyWorkers copies each Worker's code, its last build in the project's
// .sst, which a checkout of the program doesn't have, beside the module. The
// module and the state point at the copy, which has the same content, so
// nothing changes in the cloud.
func (g *generator) copyWorkers() error {
	root := g.shared.opts.Root
	if root == "" {
		return nil
	}
	work := filepath.Join(root, ".sst") + string(filepath.Separator)
	for _, r := range g.resources {
		if g.role[r.URN] != rolePart || r.Type != "cloudflare:index/workersScript:WorkersScript" {
			continue
		}
		file, _ := r.Inputs["contentFile"].(string)
		if !strings.HasPrefix(file, work) {
			continue
		}
		data, err := os.ReadFile(file)
		sum := fmt.Sprintf("%x", sha256.Sum256(data))
		if err != nil || sum != r.Inputs["contentSha256"] {
			return fmt.Errorf("%s's code is its last build, at %s, which isn't there now, or is another build. Run `pulumi up` on the %q stack, then eject.", r.name(), file, g.plan.Name)
		}
		rel := WorkerFolder + "/" + r.name() + ".js"
		// Another stack's copy of it, which has to be the same build
		copied := false
		for _, file := range g.shared.files {
			if file.Path != rel {
				continue
			}
			if file.Sum != sum {
				return fmt.Errorf("%s's code isn't the same in every stack, and sst eject keeps one build of each Worker. Deploy each stack with the same code, then eject.", r.name())
			}
			copied = true
		}
		if !copied {
			g.shared.files = append(g.shared.files, CopiedFile{Path: rel, From: file, Sum: sum})
		}
		g.workerFiles[r.URN] = rel
		if g.plan.Inputs == nil {
			g.plan.Inputs = map[resource.URN]map[string]string{}
		}
		g.plan.Inputs[r.URN] = map[string]string{"contentFile": filepath.Join(g.shared.opts.projectDir(), filepath.FromSlash(rel))}
	}
	return nil
}

// scriptOf is the Worker's script one of SST's Worker resources is for: the
// one its scriptName is from, or the one of that name
func (g *generator) scriptOf(r *stateResource) *stateResource {
	for _, urn := range r.PropertyDependencies["scriptName"] {
		if found := g.byURN[urn]; found != nil && found.Type == "cloudflare:index/workersScript:WorkersScript" {
			return found
		}
	}
	name, _ := revealed(r.Inputs["scriptName"]).(string)
	for _, found := range g.byURN {
		if found.Type == "cloudflare:index/workersScript:WorkersScript" && name != "" && (found.Inputs["scriptName"] == name || found.Outputs["scriptName"] == name) {
			return found
		}
	}
	return nil
}

// subdomainOf is Pulumi's resource for a Worker's workers.dev URL that SST's
// WorkerUrl turned on or off: of the same name, in the same Worker, with the
// script's provider
func (g *generator) subdomainOf(r *stateResource) *stateResource {
	script := g.scriptOf(r)
	parentType := ""
	if qualified := string(r.URN.QualifiedType()); strings.Contains(qualified, "$") {
		parentType = qualified[:strings.LastIndex(qualified, "$")]
	}
	enabled, _ := revealed(r.Inputs["enabled"]).(bool)
	return &stateResource{
		URN:    resource.NewURN(r.URN.Stack(), r.URN.Project(), tokens.Type(parentType), subdomainType, r.URN.Name()),
		Custom: true,
		Type:   subdomainType,
		Inputs: map[string]any{
			"accountId":  r.Inputs["accountId"],
			"scriptName": r.Inputs["scriptName"],
			"enabled":    enabled,
		},
		Parent:       r.Parent,
		Dependencies: []resource.URN{script.URN},
		Provider:     script.Provider,
		PropertyDependencies: map[string][]resource.URN{
			"accountId":  r.PropertyDependencies["accountId"],
			"scriptName": {script.URN},
		},
	}
}

// recordedFunction is the function one of SST's components recorded for
// SST's CLI, or nil
func recordedFunction(r *stateResource) map[string]any {
	if r == nil {
		return nil
	}
	record, _ := r.Outputs["_sst"].(map[string]any)
	fn, _ := record["function"].(map[string]any)
	return fn
}

// built is whether a part is a file uploaded from SST's build, like a
// function's code or its source map: an object whose source is a file
func built(r *stateResource) bool {
	if r.Type != "aws:s3/bucketObjectv2:BucketObjectv2" && r.Type != "aws:s3/bucketObject:BucketObject" {
		return false
	}
	source, _ := revealed(r.Inputs["source"]).(map[string]any)
	kind, _ := source[sig.Key].(string)
	return kind == sig.AssetSig || kind == sig.ArchiveSig
}

// regionProviderHelper makes an AWS provider for a region as SST's
// components made it (useProvider in aws/helpers/provider.ts): from the
// stack's AWS config, with the region, so its inputs are the same
const regionProviderHelper = `
/**
 * An AWS provider for a region, as SST made it: the stack's AWS config, in
 * that region.
 */
function regionProvider(region: string) {
  const config: Record<string, any> = {};
  for (const [key, value] of Object.entries(pulumi.runtime.allConfig())) {
    const [namespace, name] = key.split(":");
    if (namespace !== "aws") continue;
    try {
      config[name] = JSON.parse(value);
    } catch {
      config[name] = value;
    }
  }
  return new aws.Provider(` + "`" + RegionProviderPrefix + "${region}`" + `, {
    ...config,
    region: region as aws.Region,
  });
}
`

// withEnvironment is a function's environment input with what's added to
// its variables. If either has a secret, the variables are a secret, and an
// environment that's a secret as a whole stays one.
func withEnvironment(environment any, added map[string]any) any {
	whole := false
	if wrapped, ok := environment.(map[string]any); ok && wrapped[sig.Key] == sig.Secret {
		whole = true
		environment = revealed(wrapped)
	}
	result := map[string]any{}
	if given, ok := environment.(map[string]any); ok {
		for key, value := range given {
			result[key] = value
		}
	}
	variables := map[string]any{}
	secret := false
	given := result["variables"]
	if wrapped, ok := given.(map[string]any); ok && wrapped[sig.Key] == sig.Secret {
		secret = true
		given = revealed(wrapped)
	}
	if given, ok := given.(map[string]any); ok {
		for key, value := range given {
			variables[key] = value
		}
	}
	for key, value := range added {
		if wrapped, ok := value.(map[string]any); ok && wrapped[sig.Key] == sig.Secret {
			secret = true
			value = revealed(wrapped)
		}
		variables[key] = value
	}
	if whole {
		result["variables"] = variables
		return asSecret(result)
	}
	if !secret {
		result["variables"] = variables
		return result
	}
	result["variables"] = asSecret(variables)
	return result
}

// nodeFunction is the handler of a Node.js function SST built, from the
// folder of the project's Pulumi.yaml, or "" for another function
func (g *generator) nodeFunction(r *stateResource) string {
	if r.Type != "aws:lambda/function:Function" {
		return ""
	}
	runtime, _ := r.Inputs["runtime"].(string)
	if !strings.HasPrefix(runtime, "nodejs") || r.Inputs["s3Key"] == nil {
		return ""
	}
	fn := g.byURN[r.Parent]
	handler, _ := recordedFunction(fn)["handler"].(string)
	if handler == "" {
		return ""
	}
	// One given a bundle, which the app builds itself: its links are in a
	// folder of its own in it, not at its root
	if build := g.functionBuild(r); build != nil && strings.HasPrefix(build.KeyFile, ".sst/") {
		return ""
	}
	// A site's server, or another function in a site, built by its
	// framework
	for in := g.byURN[fn.Parent]; in != nil; in = g.byURN[in.Parent] {
		if ssrSites[in.Type] {
			return ""
		}
	}
	// SST's handler is from the app's folder
	opts := g.shared.opts
	if opts.Root != "" && opts.projectDir() != opts.Root {
		if rel, err := filepath.Rel(opts.projectDir(), opts.Root); err == nil {
			handler = filepath.ToSlash(filepath.Join(rel, handler))
		}
	}
	return handler
}

// functionBuild is where SST's last build of a Node.js function is, and
// where its links are in it, for the eject to copy its links out of
func (g *generator) functionBuild(r *stateResource) *FunctionBuild {
	bucket, _ := revealed(r.Inputs["s3Bucket"]).(string)
	key, _ := revealed(r.Inputs["s3Key"]).(string)
	environment, _ := revealed(r.Inputs["environment"]).(map[string]any)
	variables, _ := revealed(environment["variables"]).(map[string]any)
	keyFile, _ := revealed(variables["SST_KEY_FILE"]).(string)
	if bucket == "" || key == "" || keyFile == "" || variables["SST_KEY"] == nil {
		return nil
	}
	return &FunctionBuild{Name: r.name(), Bucket: bucket, Key: key, KeyFile: keyFile, Path: LinksFolder + "/" + g.plan.Name + "/" + g.linksFile(r)}
}

// linksFile is the file a function's links are copied to. Two functions can
// have one name, in components of two types, and are told apart by their URNs.
func (g *generator) linksFile(r *stateResource) string {
	for _, other := range g.resources {
		if other.URN != r.URN && other.Type == r.Type && other.name() == r.name() {
			sum := sha256.Sum256([]byte(keyOf(r.URN)))
			return fmt.Sprintf("%s-%x.enc", r.name(), sum[:4])
		}
	}
	return r.name() + ".enc"
}

// nodeBuildCall is the call to nodeBuild() that builds a Node.js function
// in the program, with the links SST built it with, copied beside the
// module, where the eject finds them
func (g *generator) nodeBuildCall(r *stateResource, handler string) string {
	g.shared.nodeBuild = true
	build := g.functionBuild(r)
	// In a Pulumi program, nothing copies them
	if build == nil || !g.shared.opts.App {
		return fmt.Sprintf("nodeBuild(%s)", quote(handler))
	}
	g.shared.usesPath = true
	at := ""
	if build.KeyFile != "resource.enc" {
		at = ", linksAt: " + quote(build.KeyFile)
	}
	return fmt.Sprintf("nodeBuild(%s, { links: path.join(projectRoot, %s, pulumi.getStack(), %s)%s })", quote(handler), quote(LinksFolder), quote(g.linksFile(r)), at)
}

// buildComment says how to switch a Node.js function from the last build
// SST made to one made in the program
func (g *generator) buildComment(r *stateResource) string {
	handler := g.nodeFunction(r)
	if handler == "" || g.shared.opts.Build {
		return ""
	}
	call := g.nodeBuildCall(r, handler)
	text := fmt.Sprintf("The last build SST made of %s, in the asset bucket. To build it here, take out handler, s3Bucket and s3Key, and add ...%s from ./%s.", handler, call, strings.TrimSuffix(BuildFile, ".ts"))
	if !g.shared.opts.App {
		text += " SST_KEY and SST_KEY_FILE in its environment are for the links in SST's build: give the handler what it links to in its environment instead."
	}
	return comment(text, "  ")
}
