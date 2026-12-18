package eject

import (
	"strings"
	"testing"
)

// buildApp ejects the fixture as an SST app's stage, whose program doesn't
// stay
func buildApp(t *testing.T, shown []byte) *Plan {
	t.Helper()
	opts := fixtureOptions
	opts.App = true
	plan, err := Build([]StackState{{Stack: "dev", Shown: shown}}, opts)
	if err != nil {
		t.Fatal(err)
	}
	return plan
}

func TestAnAppsOwnResourceIsWritten(t *testing.T) {
	plan := buildApp(t, readFixture(t))
	module := plan.Module
	// The Readme the app made itself, with its bucket a reference to the
	// Files component's
	for _, want := range []string{
		"// Readme, a aws:s3/bucketObjectv2:BucketObjectv2 the app made itself",
		`new aws.s3.BucketObjectv2(`,
		`"Readme"`,
		"bucket: filesBucket.",
		"Readme: readme,",
	} {
		if !strings.Contains(module, want) {
			t.Errorf("the module has no %q:\n%s", want, module)
		}
	}
	if kept := plan.Stacks[0].Kept; len(kept) != 0 {
		t.Errorf("kept in the state: %v", kept)
	}
	for _, use := range plan.Uses {
		if strings.Contains(use, "Readme") {
			t.Errorf("the Readme is still the program's: %s", use)
		}
	}
}

func TestAProgramsOwnResourceIsKept(t *testing.T) {
	plan, err := build(t, readFixture(t))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(plan.Module, `"Readme"`) {
		t.Error("the program's own Readme is in the module")
	}
	kept := plan.Stacks[0].Kept
	if len(kept) != 1 || !strings.HasSuffix(string(kept[0]), "::Readme") {
		t.Errorf("kept in the state: %v", kept)
	}
}

func TestAnAppsOwnComponentIsWritten(t *testing.T) {
	shown := editFixture(t, func(resources []map[string]any) []map[string]any {
		stack := "urn:pulumi:dev::shop::pulumi:pulumi:Stack::shop-dev"
		shop := "urn:pulumi:dev::shop::acme:Shop::Shop"
		var out []map[string]any
		for _, r := range resources {
			out = append(out, r)
			if r["urn"] == stack {
				out = append(out, map[string]any{"urn": shop, "custom": false, "type": "acme:Shop", "parent": stack})
			}
			// The Readme is the app's own component's
			if strings.HasSuffix(r["urn"].(string), "::Readme") {
				r["urn"] = "urn:pulumi:dev::shop::acme:Shop$aws:s3/bucketObjectv2:BucketObjectv2::Readme"
				r["parent"] = shop
			}
		}
		return out
	})
	plan := buildApp(t, shown)
	for _, want := range []string{
		"// Shop, the app's own acme:Shop",
		`new pulumi.ComponentResource("acme:Shop", "Shop")`,
		"{ parent: shop, ",
		"Shop: { readme: readme },",
	} {
		if !strings.Contains(plan.Module, want) {
			t.Errorf("the module has no %q:\n%s", want, plan.Module)
		}
	}
}

// A read, with .get(), at the app's top level, as ApiGatewayRest reads the
// account, is written as a read
func TestAnAppsReadIsWrittenAsARead(t *testing.T) {
	shown := editFixture(t, func(resources []map[string]any) []map[string]any {
		for _, r := range resources {
			if strings.HasSuffix(r["urn"].(string), "::Readme") {
				r["external"] = true
			}
		}
		return resources
	})
	plan := buildApp(t, shown)
	if !strings.Contains(plan.Module, `aws.s3.BucketObjectv2.get("Readme"`) {
		t.Errorf("the read isn't written as one:\n%s", plan.Module)
	}
}

func TestAnAppsOwnProviderIsWritten(t *testing.T) {
	shown := editFixture(t, func(resources []map[string]any) []map[string]any {
		east := named(resources, "east")
		inputs := east["inputs"].(map[string]any)
		// As Pulumi has a provider's config that isn't a string
		inputs["defaultTags"] = `{"tags":{"team":"shop"}}`
		inputs["skipCredentialsValidation"] = "true"
		east["additionalSecretOutputs"] = []any{"accessKey"}
		return resources
	})
	plan := buildApp(t, shown)
	module := plan.Module
	for _, want := range []string{
		`const east = new aws.Provider(`,
		`"east"`,
		`region: "us-east-1"`,
		`defaultTags: { tags: { team: "shop" } }`,
		`skipCredentialsValidation: true`,
		"provider: east",
		"export function ejected() {",
	} {
		if !strings.Contains(module, want) {
			t.Errorf("the module has no %q:\n%s", want, module)
		}
	}
	if strings.Contains(module, "version") || strings.Contains(module, "program.providers") || strings.Contains(module, `"accessKey"`) {
		t.Errorf("the module:\n%s", module)
	}
	if len(plan.Takes) != 0 {
		t.Errorf("takes: %v", plan.Takes)
	}
}

func TestAFunctionIsBuiltInTheProgram(t *testing.T) {
	opts := fixtureOptions
	opts.App = true
	opts.Build = true
	plan, err := Build([]StackState{{Stack: "dev", Shown: readFixture(t)}}, opts)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		`...nodeBuild("functions/api.handler", {`,
		`links: path.join(projectRoot, "sst-ejected-links", pulumi.getStack(), "ApiFunction.enc")`,
		`import { nodeBuild } from "./sst-ejected-build";`,
	} {
		if !strings.Contains(plan.Module, want) {
			t.Errorf("the module has no %q:\n%s", want, plan.Module)
		}
	}
	for _, unwanted := range []string{"s3Key", "s3Bucket", `handler: "`, "To build it here"} {
		if strings.Contains(plan.Module, unwanted) {
			t.Errorf("the module has %q:\n%s", unwanted, plan.Module)
		}
	}
	builds := plan.Stacks[0].Builds
	if len(builds) != 1 || builds[0].Name != "ApiFunction" || builds[0].KeyFile != "resource.enc" || builds[0].Key != "assets/Api-code-1234.zip" || builds[0].Path != "sst-ejected-links/dev/ApiFunction.enc" {
		t.Errorf("builds: %+v", builds)
	}
	for _, setting := range plan.Stacks[0].Config {
		if strings.HasSuffix(setting.Key, ".s3Key") {
			t.Errorf("the config has %s, which the module doesn't read", setting.Key)
		}
	}
}

// with is the fixture with more in it
func with(t *testing.T, more ...map[string]any) []byte {
	t.Helper()
	return editFixture(t, func(resources []map[string]any) []map[string]any {
		return append(resources, more...)
	})
}

const (
	fixtureStack = "urn:pulumi:dev::shop::pulumi:pulumi:Stack::shop-dev"
	fixtureAWS   = "urn:pulumi:dev::shop::pulumi:providers:aws::default_7_54_0::0bbb"
)

func TestAStackReferenceIsWritten(t *testing.T) {
	plan := buildApp(t, with(t,
		map[string]any{"urn": "urn:pulumi:dev::shop::pulumi:providers:pulumi::default", "custom": true, "id": "0eee", "type": "pulumi:providers:pulumi"},
		map[string]any{"urn": "urn:pulumi:dev::shop::pulumi:pulumi:StackReference::Network", "custom": true, "external": true, "id": "acme/network/prod", "type": "pulumi:pulumi:StackReference", "parent": fixtureStack,
			"inputs": map[string]any{"name": "acme/network/prod"}, "outputs": map[string]any{"name": "acme/network/prod", "outputs": map[string]any{}},
			"provider": "urn:pulumi:dev::shop::pulumi:providers:pulumi::default::0eee"},
	))
	if !strings.Contains(plan.Module, "new pulumi.StackReference(\n") || !strings.Contains(plan.Module, `{ name: "acme/network/prod" },`) {
		t.Errorf("the module:\n%s", plan.Module)
	}
	if n := strings.Count(plan.Module, `from "@pulumi/pulumi"`); n != 1 {
		t.Errorf("the module imports Pulumi %d times", n)
	}
}

// What can't be written from the state stays in it, and the rest is ejected
func TestWhatTheModuleCantMakeIsKept(t *testing.T) {
	plan := buildApp(t, with(t,
		map[string]any{"urn": "urn:pulumi:dev::shop::pulumi-nodejs:dynamic:Resource::Seed", "custom": true, "id": "seed", "type": "pulumi-nodejs:dynamic:Resource", "parent": fixtureStack, "inputs": map[string]any{"__provider": "..."}, "provider": fixtureAWS},
		map[string]any{"urn": "urn:pulumi:dev::shop::aws:lambda/layerVersion:LayerVersion::Layer", "custom": true, "id": "layer", "type": "aws:lambda/layerVersion:LayerVersion", "parent": fixtureStack, "provider": fixtureAWS,
			"inputs": map[string]any{"layerName": "layer", "code": map[string]any{"4dabf18193072939515e22adb298388d": "0def7320c3a5731c473e5ecbe6d01bc7", "path": "layer", "hash": "ab"}}},
	))
	var why []string
	for _, urn := range plan.Stacks[0].Kept {
		why = append(why, urn.Name()+": "+plan.Stacks[0].KeptWhy[urn])
	}
	if got := strings.Join(why, ", "); got != "Seed: its provider is code in sst.config.ts, Layer: it takes a file or a folder" {
		t.Errorf("kept %s", got)
	}
	if strings.Contains(plan.Module, "pulumi-nodejs") || strings.Contains(plan.Module, `"Layer"`) {
		t.Errorf("the module has them:\n%s", plan.Module)
	}
}

func TestAPartThatsDeletedFirstSaysSo(t *testing.T) {
	db := "urn:pulumi:dev::shop::sst:aws:Postgres::Db"
	instance := func(name string, inputs map[string]any) map[string]any {
		return map[string]any{"urn": "urn:pulumi:dev::shop::sst:aws:Postgres$aws:rds/instance:Instance::" + name, "custom": true, "id": name, "type": "aws:rds/instance:Instance", "parent": db, "inputs": inputs, "provider": fixtureAWS}
	}
	plan := buildApp(t, with(t,
		map[string]any{"urn": db, "type": "sst:aws:Postgres", "parent": fixtureStack},
		instance("DbInstance", map[string]any{"instanceClass": "db.t4g.micro"}),
		instance("DbReplica", map[string]any{"instanceClass": "db.t4g.micro", "replicateSourceDb": "primary"}),
		map[string]any{"urn": "urn:pulumi:dev::shop::aws:rds/instance:Instance::Own", "custom": true, "id": "own", "type": "aws:rds/instance:Instance", "parent": fixtureStack, "inputs": map[string]any{"instanceClass": "db.t4g.micro"}, "provider": fixtureAWS},
	))
	if n := strings.Count(plan.Module, "deleteBeforeReplace: true"); n != 1 {
		t.Errorf("%d parts are deleted first, want the database's alone:\n%s", n, plan.Module)
	}
}

// The command that built a site ran on the machine that deployed, with its
// environment, and is done
func TestTheCommandThatBuiltASiteLeaves(t *testing.T) {
	site := "urn:pulumi:dev::shop::sst:aws:StaticSite::Web"
	command := "urn:pulumi:dev::shop::pulumi:providers:command::default_1_1_0"
	plan := buildApp(t, with(t,
		map[string]any{"urn": command, "custom": true, "id": "0fff", "type": "pulumi:providers:command", "inputs": map[string]any{"version": "1.1.0"}},
		map[string]any{"urn": site, "type": "sst:aws:StaticSite", "parent": fixtureStack},
		map[string]any{"urn": "urn:pulumi:dev::shop::sst:aws:StaticSite$command:local:Command::WebBuilder", "custom": true, "id": "cmd", "type": "command:local:Command", "parent": site, "inputs": map[string]any{"create": "npm run build"}, "provider": command + "::0fff"},
		map[string]any{"urn": "urn:pulumi:dev::shop::sst:aws:StaticSite$aws:s3/bucket:Bucket::WebAssets", "custom": true, "id": "web-assets-bucket", "type": "aws:s3/bucket:Bucket", "parent": site, "inputs": map[string]any{"bucket": "web-assets-bucket"}, "provider": fixtureAWS,
			"dependencies": []string{"urn:pulumi:dev::shop::sst:aws:StaticSite$command:local:Command::WebBuilder"}},
	))
	if strings.Contains(plan.Module, "command") {
		t.Errorf("the module has the command:\n%s", plan.Module)
	}
	removed := map[string]bool{}
	for _, r := range plan.Stacks[0].Removed {
		removed[r.Name] = true
	}
	if !removed["WebBuilder"] || !removed["default_1_1_0"] {
		t.Errorf("removed %v", removed)
	}
}

// A function given a bundle isn't built by nodeBuild(), which would look for
// its handler in the app's folder
func TestAFunctionWithABundleKeepsItsBuild(t *testing.T) {
	shown := editFixture(t, func(resources []map[string]any) []map[string]any { return resources })
	shown = []byte(strings.ReplaceAll(string(shown), `\"resource.enc\"`, `\".sst/Api/resource.enc\"`))
	shown = []byte(strings.ReplaceAll(string(shown), `"resource.enc"`, `".sst/Api/resource.enc"`))
	opts := fixtureOptions
	opts.App, opts.Build = true, true
	plan, err := Build([]StackState{{Stack: "dev", Shown: shown}}, opts)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(plan.Module, "nodeBuild") || len(plan.Stacks[0].Builds) != 0 {
		t.Errorf("it's built in the program:\n%s", plan.Module)
	}
	if got := plan.Stacks[0].Prebuilt; len(got) != 1 || got[0] != "ApiFunction" {
		t.Errorf("prebuilt: %v", got)
	}
}

func TestAProvidersNumbersAreWritten(t *testing.T) {
	plan := buildApp(t, editFixture(t, func(resources []map[string]any) []map[string]any {
		for _, r := range resources {
			if strings.HasSuffix(r["urn"].(string), "aws::east") {
				r["inputs"] = map[string]any{"region": "us-east-1", "maxRetries": "5", "profile": "123", "assumeRole": `{"durationSeconds":900}`}
			}
		}
		return resources
	}))
	for _, want := range []string{"maxRetries: 5", `profile: "123"`, "durationSeconds: 900"} {
		if !strings.Contains(plan.Module, want) {
			t.Errorf("the module has no %q:\n%s", want, plan.Module)
		}
	}
}

// A function whose handler isn't the same in each stage is built from each
// one's own
func TestAFunctionIsBuiltFromItsStagesHandler(t *testing.T) {
	dev := readFixture(t)
	prod := []byte(strings.ReplaceAll(strings.ReplaceAll(string(dev), "functions/api.handler", "src/api/index.handler"), "urn:pulumi:dev::", "urn:pulumi:prod::"))
	opts := fixtureOptions
	opts.App, opts.Build = true, true
	plan, err := Build([]StackState{{Stack: "dev", Shown: dev}, {Stack: "prod", Shown: prod}}, opts)
	if err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(plan.Module, "...byStack({"); n != 1 || strings.Contains(plan.Module, "...nodeBuild(") {
		t.Errorf("the build isn't picked by stack:\n%s", plan.Module)
	}
}

// The app's own provider can have a name like one of Pulumi's default ones
func TestAnAppsProviderNamedDefaultIsWritten(t *testing.T) {
	shown := []byte(strings.ReplaceAll(string(readFixture(t)), "pulumi:providers:aws::east", "pulumi:providers:aws::defaultEast"))
	plan := buildApp(t, shown)
	if !strings.Contains(plan.Module, `new aws.Provider("defaultEast"`) || !strings.Contains(plan.Module, "provider: defaultEast") {
		t.Errorf("the module:\n%s", plan.Module)
	}
}

// In a component of the app's own, what can't be written is kept as it is at
// the top level, and a file isn't taken for SST's build
func TestWhatAnAppsComponentHasThatCantBeWrittenIsKept(t *testing.T) {
	shop := "urn:pulumi:dev::shop::acme:Shop::Shop"
	file := map[string]any{"4dabf18193072939515e22adb298388d": "c44067f5952c0a294b673a41bacd8c17", "path": "config.json", "hash": "ab"}
	plan := buildApp(t, with(t,
		map[string]any{"urn": shop, "type": "acme:Shop", "parent": fixtureStack},
		map[string]any{"urn": "urn:pulumi:dev::shop::acme:Shop$aws:s3/bucketObjectv2:BucketObjectv2::Config", "custom": true, "id": "config", "type": "aws:s3/bucketObjectv2:BucketObjectv2", "parent": shop, "inputs": map[string]any{"bucket": "a-bucket", "key": "config.json", "source": file}, "provider": fixtureAWS},
	))
	stack := plan.Stacks[0]
	if len(stack.Kept) != 1 || stack.Kept[0].Name() != "Config" {
		t.Errorf("kept %v", stack.Kept)
	}
	for _, r := range stack.Removed {
		if r.Name == "Config" || r.Name == "Shop" {
			t.Errorf("%s left the state", r.Name)
		}
	}
	if !strings.Contains(plan.Module, `new pulumi.ComponentResource("acme:Shop", "Shop")`) {
		t.Errorf("the module doesn't make the component:\n%s", plan.Module)
	}
}

func TestTwoOfOneNameAreBothReturned(t *testing.T) {
	plan := buildApp(t, with(t,
		map[string]any{"urn": "urn:pulumi:dev::shop::aws:ssm/parameter:Parameter::Files", "custom": true, "id": "files", "type": "aws:ssm/parameter:Parameter", "parent": fixtureStack, "inputs": map[string]any{"type": "String", "value": "x"}, "provider": fixtureAWS},
	))
	if got := plan.Paths["aws:ssm/parameter:Parameter::Files"]; got != ".Files2" {
		t.Errorf("the parameter is at %q", got)
	}
	if got := plan.Paths["sst:aws:Bucket$aws:s3/bucket:Bucket::FilesBucket"]; got != ".Files.bucket" {
		t.Errorf("the bucket is at %q", got)
	}
	if !strings.Contains(plan.Module, "Files2: ") {
		t.Errorf("the module:\n%s", plan.Module)
	}
}

func TestClass(t *testing.T) {
	g := &generator{shared: &ejector{imports: map[string]string{"aws": "aws", "kubernetes": "kubernetes"}}}
	for token, want := range map[string]string{
		"aws:lambda/function:Function":            "aws.lambda.Function",
		"aws:lex/v2modelsBot:V2modelsBot":         "aws.lex.V2modelsBot",
		"kubernetes:apps/v1:Deployment":           "kubernetes.apps.v1.Deployment",
		"kubernetes:networking.k8s.io/v1:Ingress": "kubernetes.networking.v1.Ingress",
		"kubernetes:helm.sh/v3:Release":           "kubernetes.helm.v3.Release",
		"pulumi:pulumi:StackReference":            "pulumi.StackReference",
		"pulumi:providers:aws":                    "aws.Provider",
	} {
		if got, err := g.class(token); err != nil || got != want {
			t.Errorf("%s is %s, %v, want %s", token, got, err, want)
		}
	}
	for token, kept := range map[string]bool{"kubernetes:stable.example.com/v1:CronTab": true, "kubernetes:apps/v1:Deployment": false, "kubernetes:helm.sh/v3:Release": false, "kubernetes:networking.k8s.io/v1:Ingress": false} {
		if got := unwritable(&stateResource{Type: token}) != ""; got != kept {
			t.Errorf("%s is kept: %v", token, got)
		}
	}
}

func TestAProvidersPackageIsTheAppsOwn(t *testing.T) {
	opts := fixtureOptions
	opts.App = true
	opts.Packages = map[string]string{"vercel": "@pulumiverse/vercel"}
	provider := "urn:pulumi:dev::shop::pulumi:providers:vercel::default_1_11_0"
	plan, err := Build([]StackState{{Stack: "dev", Shown: with(t,
		map[string]any{"urn": provider, "custom": true, "id": "0abc", "type": "pulumi:providers:vercel", "inputs": map[string]any{"version": "1.11.0"}},
		map[string]any{"urn": "urn:pulumi:dev::shop::vercel:index/project:Project::Web", "custom": true, "id": "prj", "type": "vercel:index/project:Project", "parent": fixtureStack, "inputs": map[string]any{"name": "web"}, "provider": provider + "::0abc"},
	)}}, opts)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(plan.Module, `import * as vercel from "@pulumiverse/vercel";`) || !strings.Contains(plan.Module, "new vercel.Project(") {
		t.Errorf("the module:\n%s", plan.Module)
	}
}
