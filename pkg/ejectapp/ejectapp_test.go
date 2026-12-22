package ejectapp

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"github.com/pulumi/pulumi/pkg/v3/resource/stack"
	"github.com/pulumi/pulumi/pkg/v3/secrets/b64"
	"github.com/pulumi/pulumi/pkg/v3/secrets/passphrase"
	"github.com/pulumi/pulumi/sdk/v3/go/common/apitype"
	"github.com/pulumi/pulumi/sdk/v3/go/common/resource"
	"github.com/sst/sst/v3/pkg/eject"
	"github.com/sst/sst/v3/pkg/project/provider"
)

const testPassphrase = "correct horse battery staple"

// homeWithStage keeps pkg/eject's fixture in a local home as an app's stage:
// encrypted with the stage's passphrase, as SST keeps a state
func homeWithStage(t *testing.T, app, stage string) provider.Home {
	t.Helper()
	home := provider.NewLocalHomeAt(t.TempDir())
	putStage(t, home, app, stage, true)
	return home
}

// putStage puts the stage in the home, with the marker of SST 5's components
// when it's on them, and more resources
func putStage(t *testing.T, home provider.Home, app, stage string, moved bool, more ...apitype.ResourceV3) {
	t.Helper()
	ctx := context.Background()
	// state.Decrypt sets it, and it's put back after the test
	t.Setenv("PULUMI_CONFIG_PASSPHRASE", "")
	data, err := os.ReadFile("../eject/testdata/state.json")
	if err != nil {
		t.Fatal(err)
	}
	var untyped apitype.UntypedDeployment
	if err := json.Unmarshal(data, &untyped); err != nil {
		t.Fatal(err)
	}
	var deployment apitype.DeploymentV3
	if err := json.Unmarshal(untyped.Deployment, &deployment); err != nil {
		t.Fatal(err)
	}
	if moved {
		deployment.Resources = append(deployment.Resources, apitype.ResourceV3{
			URN:    resource.URN("urn:pulumi:dev::shop::sst:sst:Moved::Moved"),
			Type:   "sst:sst:Moved",
			Parent: deployment.Resources[0].URN,
		})
	}
	deployment.Resources = append(deployment.Resources, more...)
	// Its secrets are in plaintext, which needs no secrets provider to read
	deployment.SecretsProviders = nil
	snapshot, err := stack.DeserializeDeploymentV3(ctx, deployment, b64.Base64SecretsProvider)
	if err != nil {
		t.Fatal(err)
	}
	_, manager, err := passphrase.NewPassphraseSecretsManager(testPassphrase)
	if err != nil {
		t.Fatal(err)
	}
	snapshot.SecretsManager = manager
	// As a deploy writes it, which pulumi stack import checks
	snapshot.Manifest.Magic = snapshot.Manifest.NewMagic()
	encrypted, err := stack.SerializeDeployment(ctx, snapshot, false)
	if err != nil {
		t.Fatal(err)
	}
	checkpoint, err := json.Marshal(apitype.CheckpointV3{Stack: "dev", Latest: encrypted})
	if err != nil {
		t.Fatal(err)
	}
	versioned, err := json.Marshal(apitype.VersionedCheckpoint{Version: 3, Checkpoint: checkpoint})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(versioned), "c2VjcmV0LWtleQ==") {
		t.Fatal("the stored state has a secret in plaintext")
	}
	if err := home.Put(ctx, provider.Key{Kind: "app", App: app, Stage: stage}, versioned, provider.PutOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := home.CreatePassphrase(ctx, app, stage, testPassphrase); err != nil {
		t.Fatal(err)
	}
}

func TestReadStageShowsTheSecrets(t *testing.T) {
	home := homeWithStage(t, "shop", "dev")
	shown, err := ReadStage(context.Background(), home, "shop", "dev")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(shown), `c2VjcmV0LWtleQ==`) {
		t.Errorf("the secret isn't shown:\n%s", shown)
	}
	var untyped apitype.UntypedDeployment
	if err := json.Unmarshal(shown, &untyped); err != nil {
		t.Fatal(err)
	}
	if untyped.Version != 3 {
		t.Errorf("version %d, want 3", untyped.Version)
	}
	// The stage's passphrase isn't left for the Pulumi CLI the eject runs
	if got := os.Getenv("PULUMI_CONFIG_PASSPHRASE"); got != "" {
		t.Errorf("PULUMI_CONFIG_PASSPHRASE is %q after", got)
	}
}

func TestReadStageSaysAStageIsntDeployed(t *testing.T) {
	home := homeWithStage(t, "shop", "dev")
	_, err := ReadStage(context.Background(), home, "shop", "production")
	if err == nil || !strings.Contains(err.Error(), `"production" stage has no state`) {
		t.Fatalf("got %v", err)
	}
}

// appRoot is an app's folder, with the copy of SST's platform it was
// deployed with
func appRoot(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".sst", "platform"), 0755); err != nil {
		t.Fatal(err)
	}
	pkg := `{"dependencies": {"@pulumi/pulumi": "v3.270.0", "@pulumi/aws": "7.50.0", "@pulumi/random": "4.21.2"}}`
	if err := os.WriteFile(filepath.Join(root, ".sst", "platform", "package.json"), []byte(pkg), 0644); err != nil {
		t.Fatal(err)
	}
	return root
}

func TestPlanEjectsAStage(t *testing.T) {
	home := homeWithStage(t, "shop", "dev")
	root := appRoot(t)
	e, err := Plan(context.Background(), home, Options{App: "shop", Stages: []string{"dev"}, Root: root, Dir: filepath.Join(root, "infra"), Backend: "s3://state", Date: "2026-12-05"})
	if err != nil {
		t.Fatal(err)
	}
	if len(e.Plan.Stacks) != 1 || e.Plan.Stacks[0].Name != "dev" {
		t.Fatalf("stacks: %+v", e.Plan.Stacks)
	}
	if !strings.Contains(e.Plan.Module, `"sst:aws:Bucket"`) {
		t.Errorf("the module doesn't write the bucket's component:\n%s", e.Plan.Module)
	}
	// What's secret in the state stays secret: in the config, not the module
	if strings.Contains(e.Plan.Module, "c2VjcmV0LWtleQ==") {
		t.Error("the module has a secret in it")
	}
}

func TestPlanWritesTheProject(t *testing.T) {
	home := homeWithStage(t, "shop", "dev")
	root := appRoot(t)
	e, err := Plan(context.Background(), home, Options{App: "shop", Stages: []string{"dev"}, Root: root, Dir: filepath.Join(root, "infra"), Backend: "s3://state", Date: "2026-12-05"})
	if err != nil {
		t.Fatal(err)
	}
	project := e.Files[ProjectFile]
	for _, want := range []string{"name: shop\n", "runtime: nodejs\n", "backend:\n  url: \"s3://state\"\n"} {
		if !strings.Contains(project, want) {
			t.Errorf("Pulumi.yaml has no %q:\n%s", want, project)
		}
	}
	var pkg struct {
		Dependencies map[string]string `json:"dependencies"`
	}
	if err := json.Unmarshal([]byte(e.Files[PackageFile]), &pkg); err != nil {
		t.Fatal(err)
	}
	// A provider's version is the state's, as its default provider is named
	// for it, and the rest are the platform's
	if pkg.Dependencies["@pulumi/aws"] != "7.54.0" || pkg.Dependencies["@pulumi/pulumi"] != "3.270.0" {
		t.Errorf("dependencies: %v", pkg.Dependencies)
	}
	if !strings.Contains(e.Files[IndexFile], `import { ejected } from "./sst-ejected";`) {
		t.Errorf("index.ts:\n%s", e.Files[IndexFile])
	}
	// The default provider's config, without its version, and the account it's
	// limited to
	want := []eject.Setting{{Key: "aws:region", Value: "us-west-2"}, {Key: "aws:allowedAccountIds", Value: `["123456789012"]`}}
	if got := e.Config["dev"]; !reflect.DeepEqual(got, want) {
		t.Errorf("config: %+v, want %+v", got, want)
	}
}

func TestProviderConfigKeepsSecretsAndObjects(t *testing.T) {
	resources := []stateResource{
		{URN: "urn:pulumi:dev::shop::pulumi:providers:aws::default_7_54_0", Type: "pulumi:providers:aws", Inputs: map[string]any{
			"region":      "ca-central-1",
			"defaultTags": `{"tags":{"sst:app":"shop"}}`,
			"assumeRole":  map[string]any{"roleArn": "arn:aws:iam::1:role/deploy"},
			"secretKey":   map[string]any{secretSig: secretSigValue, "plaintext": `"hunter2"`},
			"version":     "7.54.0",
			"__internal":  map[string]any{},
		}},
		// One SST made for a region, which the module makes
		{URN: "urn:pulumi:dev::shop::pulumi:providers:aws::AwsProvider.sst.us-east-1", Type: "pulumi:providers:aws", Inputs: map[string]any{"region": "us-east-1"}},
		// One that leaves the state
		{URN: "urn:pulumi:dev::shop::pulumi:providers:random::default_4_21_2", Type: "pulumi:providers:random", Inputs: map[string]any{"version": "4.21.2", "x": "y"}},
		{URN: "urn:pulumi:dev::shop::pulumi:providers:sst::default", Type: "pulumi:providers:sst"},
	}
	got := providerConfig(resources, map[resource.URN]bool{"urn:pulumi:dev::shop::pulumi:providers:random::default_4_21_2": true})
	want := []eject.Setting{
		{Key: "aws:assumeRole", Value: `{"roleArn":"arn:aws:iam::1:role/deploy"}`},
		{Key: "aws:defaultTags", Value: `{"tags":{"sst:app":"shop"}}`},
		{Key: "aws:region", Value: "ca-central-1"},
		{Key: "aws:secretKey", Value: "hunter2", Secret: true},
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %+v\nwant %+v", got, want)
	}
}

func TestPlanRefusesStagesOnTwoVersions(t *testing.T) {
	e := &Ejection{Plan: &eject.Plan{Stacks: []*eject.StackPlan{{Name: "dev"}, {Name: "prod"}}, Module: `import * as aws from "@pulumi/aws";`}}
	_, err := e.versions(map[string][]stateResource{
		"dev":  {{Type: "pulumi:providers:aws", Inputs: map[string]any{"version": "7.54.0"}}},
		"prod": {{Type: "pulumi:providers:aws", Inputs: map[string]any{"version": "7.50.0"}}},
	})
	if err == nil || !strings.Contains(err.Error(), "same version of SST") {
		t.Fatalf("got %v", err)
	}
}

func TestWithSecretsProviderTakesTheStacks(t *testing.T) {
	state := []byte(`{"version":3,"deployment":{"manifest":{"magic":"m"},"secrets_providers":{"type":"passphrase","state":{"salt":"old"}},"resources":[]}}`)
	fresh := []byte(`{"version":3,"deployment":{"secrets_providers":{"type":"awskms","state":{"url":"awskms://alias/x"}}}}`)
	got, err := withSecretsProvider(state, fresh)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(got), `"awskms://alias/x"`) || strings.Contains(string(got), `"old"`) || !strings.Contains(string(got), `"magic":"m"`) {
		t.Errorf("got %s", got)
	}
	// A stack with none, as on Pulumi Cloud before its first deploy, leaves
	// the state with none, for the backend's own
	got, err = withSecretsProvider(state, []byte(`{"version":3,"deployment":{}}`))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(got), "secrets_providers") {
		t.Errorf("got %s", got)
	}
}

func TestProtectedProtectsOnlyWhatsNamed(t *testing.T) {
	state := []byte(`{"version":3,"deployment":{"resources":[{"urn":"urn:pulumi:dev::shop::aws:s3/bucket:Bucket::A","custom":true},{"urn":"urn:pulumi:dev::shop::aws:s3/bucket:Bucket::B","custom":true}]}}`)
	got, err := protected(state, []resource.URN{"urn:pulumi:dev::shop::aws:s3/bucket:Bucket::B"})
	if err != nil {
		t.Fatal(err)
	}
	var parsed struct {
		Deployment struct {
			Resources []struct {
				Protect bool `json:"protect"`
			} `json:"resources"`
		} `json:"deployment"`
	}
	if err := json.Unmarshal(got, &parsed); err != nil {
		t.Fatal(err)
	}
	if r := parsed.Deployment.Resources; r[0].Protect || !r[1].Protect {
		t.Errorf("got %s", got)
	}
	if _, err := protected(state, []resource.URN{"urn:pulumi:dev::shop::aws:s3/bucket:Bucket::C"}); err == nil {
		t.Error("a resource that isn't in the state was protected")
	}
}

func TestOutputsAreExportedFromTheParts(t *testing.T) {
	secret := map[string]any{"4dabf18193072939515e22adb298388d": "1b47061264138c4ac30d75fd1eb44270", "plaintext": `"hunter2"`}
	stage := func(name, url string) []stateResource {
		return []stateResource{
			{URN: resource.URN("urn:pulumi:" + name + "::shop::pulumi:pulumi:Stack::shop-" + name), Type: "pulumi:pulumi:Stack", Outputs: map[string]any{
				"api":      url,
				"site":     map[string]any{"url": url, "bucket": "files-" + name},
				"computed": "https://" + name + ".example.com",
				"graph":    "https://graph-" + name + ".example.com/graphql",
				"rest":     "https://rest-" + name + ".example.com/" + name + "/",
				"token":    secret,
				"_protect": true,
			}},
			{URN: resource.URN("urn:pulumi:" + name + "::shop::sst:aws:Function$aws:lambda/functionUrl:FunctionUrl::ApiUrl"), Custom: true, ID: "api-url", Type: "aws:lambda/functionUrl:FunctionUrl", Outputs: map[string]any{"functionUrl": url, "urlId": "x", "uris": map[string]any{"GRAPHQL": "https://graph-" + name + ".example.com/graphql"}, "invokeUrl": "https://rest-" + name + ".example.com/" + name}},
			{URN: resource.URN("urn:pulumi:" + name + "::shop::sst:aws:Bucket$aws:s3/bucketV2:BucketV2::FilesBucket"), Custom: true, ID: "files-" + name, Type: "aws:s3/bucketV2:BucketV2", Outputs: map[string]any{"bucket": "files-" + name, "arn": "arn:aws:s3:::files-" + name}},
		}
	}
	e := &Ejection{Opts: Options{App: "shop", Stages: []string{"dev", "prod"}}, Plan: &eject.Plan{
		Stacks: []*eject.StackPlan{{Name: "dev"}, {Name: "prod"}},
		Paths: map[string]string{
			"sst:aws:Function$aws:lambda/functionUrl:FunctionUrl::ApiUrl": ".Api.url",
			"sst:aws:Bucket$aws:s3/bucketV2:BucketV2::FilesBucket":        ".Files.bucket",
		},
	}}
	outputs := e.outputs(map[string][]stateResource{"dev": stage("dev", "https://a.lambda"), "prod": stage("prod", "https://b.lambda")})
	index := e.index(outputs)
	for _, want := range []string{
		"export const api = parts.Api.url.functionUrl;",
		"export const site = { bucket: parts.Files.bucket.bucket, url: parts.Api.url.functionUrl };",
		"//   computed\n//     dev: https://dev.example.com\n//     prod: https://prod.example.com\n",
		"//   token, a secret\n",
		`export const graph = parts.Api.url.uris.apply((uris) => uris["GRAPHQL"]);`,
		"export const rest = pulumi.interpolate`${parts.Api.url.invokeUrl}/`;",
		`import * as pulumi from "@pulumi/pulumi";`,
	} {
		if !strings.Contains(index, want) {
			t.Errorf("index.ts has no %q:\n%s", want, index)
		}
	}
	if strings.Contains(index, "hunter2") || strings.Contains(index, "_protect") {
		t.Errorf("index.ts:\n%s", index)
	}
}

// What index.ts says of an output is never code, or a secret
func TestOutputsDontLeakIntoTheCode(t *testing.T) {
	secret := func(text string) map[string]any {
		return map[string]any{secretSig: secretSigValue, "plaintext": strconv.Quote(text)}
	}
	e := &Ejection{Opts: Options{App: "shop", Stages: []string{"dev"}}, Plan: &eject.Plan{
		Stacks: []*eject.StackPlan{{Name: "dev"}},
		Paths:  map[string]string{"aws:x/db:Db::Db": ".Db"},
	}}
	index := e.index(e.outputs(map[string][]stateResource{"dev": {
		{URN: "urn:pulumi:dev::shop::pulumi:pulumi:Stack::shop-dev", Type: "pulumi:pulumi:Stack", Outputs: map[string]any{
			"lines":  "one\nprocess.exit(1)",
			"around": secret("pw:db.example.com:s3cr3t"),
			"whole":  secret("db.example.com"),
			"nested": map[string]any{"password": secret("hunter2")},
		}},
		{URN: "urn:pulumi:dev::shop::aws:x/db:Db::Db", Custom: true, Type: "aws:x/db:Db", Outputs: map[string]any{"endpoint": "db.example.com"}},
	}}))
	for _, want := range []string{`//     dev: "one\nprocess.exit(1)"`, "//   around, a secret", "//   nested, a secret", "export const whole = pulumi.secret(parts.Db.endpoint);"} {
		if !strings.Contains(index, want) {
			t.Errorf("index.ts has no %q:\n%s", want, index)
		}
	}
	if strings.Contains(index, "s3cr3t") || strings.Contains(index, "hunter2") || strings.Contains(index, "\nprocess.exit") {
		t.Errorf("index.ts:\n%s", index)
	}
}

func TestAnOutputOfSomeStagesIsExportedOnThem(t *testing.T) {
	stack := func(name string, outputs map[string]any) stateResource {
		return stateResource{URN: resource.URN("urn:pulumi:" + name + "::shop::pulumi:pulumi:Stack::shop-" + name), Type: "pulumi:pulumi:Stack", Outputs: outputs}
	}
	cdn := stateResource{URN: "urn:pulumi:prod::shop::sst:aws:Router$aws:cloudfront/distribution:Distribution::RouterCdn", Custom: true, ID: "E123", Type: "aws:cloudfront/distribution:Distribution", Outputs: map[string]any{"domainName": "d1abcdefgh.cloudfront.net"}}
	e := &Ejection{Opts: Options{App: "shop", Stages: []string{"dev", "prod"}}, Plan: &eject.Plan{
		Stacks:      []*eject.StackPlan{{Name: "dev"}, {Name: "prod"}},
		Paths:       map[string]string{"sst:aws:Router$aws:cloudfront/distribution:Distribution::RouterCdn": ".Router.cdn"},
		Conditional: map[string]bool{"sst:aws:Router$aws:cloudfront/distribution:Distribution::RouterCdn": true},
	}}
	outputs := e.outputs(map[string][]stateResource{
		"dev":  {stack("dev", map[string]any{})},
		"prod": {stack("prod", map[string]any{"router": "https://d1abcdefgh.cloudfront.net"}), cdn},
	})
	want := "export const router = [\"prod\"].includes(pulumi.getStack())\n  ? pulumi.interpolate`https://${parts.Router.cdn!.domainName}`\n  : undefined;"
	if len(outputs) != 1 || outputs[0].Export != want {
		t.Errorf("outputs: %+v", outputs)
	}
}

// An output can have a name that index.ts can't give a constant
func TestAnOutputNamedAsAWordIsExported(t *testing.T) {
	e := &Ejection{Opts: Options{App: "shop", Stages: []string{"dev"}}, Plan: &eject.Plan{
		Stacks: []*eject.StackPlan{{Name: "dev"}},
		Paths:  map[string]string{"aws:x/db:Db::Db": ".Db"},
	}}
	index := e.index(e.outputs(map[string][]stateResource{"dev": {
		{URN: "urn:pulumi:dev::shop::pulumi:pulumi:Stack::shop-dev", Type: "pulumi:pulumi:Stack", Outputs: map[string]any{"function": "db.example.com", "parts": "db.example.com", "default": "db.example.com"}},
		{URN: "urn:pulumi:dev::shop::aws:x/db:Db::Db", Custom: true, Type: "aws:x/db:Db", Outputs: map[string]any{"endpoint": "db.example.com"}},
	}}))
	for _, want := range []string{
		"\nconst output_function = parts.Db.endpoint;\nexport { output_function as function };",
		"\nconst output_parts = parts.Db.endpoint;\nexport { output_parts as parts };",
		"//   default\n",
	} {
		if !strings.Contains(index, want) {
			t.Errorf("index.ts has no %q:\n%s", want, index)
		}
	}
}

func TestPackagesAreTheOnesSSTInstalled(t *testing.T) {
	root := appRoot(t)
	write := func(path, text string) {
		path = filepath.Join(root, ".sst", path)
		os.MkdirAll(filepath.Dir(path), 0755)
		if err := os.WriteFile(path, []byte(text), 0644); err != nil {
			t.Fatal(err)
		}
	}
	write("provider-lock.json", `[{"name": "aws", "package": "@pulumi/aws"}, {"name": "vercel", "package": "@pulumiverse/vercel"}, {"name": "ps", "package": "pulumi-planetscale"}]`)
	write("platform/node_modules/pulumi-planetscale/package.json", `{"pulumi": {"name": "planetscale"}}`)
	want := map[string]string{"aws": "@pulumi/aws", "vercel": "@pulumiverse/vercel", "planetscale": "pulumi-planetscale"}
	if got := packages(root); !reflect.DeepEqual(got, want) {
		t.Errorf("got %v, want %v", got, want)
	}
}
