package ejectapp

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/pulumi/pulumi/sdk/v3/go/common/apitype"
	"github.com/pulumi/pulumi/sdk/v3/go/common/resource"
	"github.com/sst/sst/v3/pkg/eject"
	"github.com/sst/sst/v3/pkg/project/provider"
)

// ejectedStage ejects the fixture's stage into a backend in a folder
func ejectedStage(t *testing.T) (provider.Home, Options, runner) {
	t.Helper()
	cli, err := findPulumi()
	if err != nil {
		t.Skip("no pulumi on the PATH, or installed by SST")
	}
	home := homeWithStage(t, "shop", "dev")
	root := appRoot(t)
	t.Setenv("PULUMI_CONFIG_PASSPHRASE", "the stacks' own")
	opts := Options{App: "shop", Stages: []string{"dev"}, Root: root, Dir: filepath.Join(root, "pulumi"), Backend: "file://" + t.TempDir(), Date: "2026-12-05"}
	if err := Eject(context.Background(), home, "test", opts, &bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	return home, opts, runner{cli: cli, dir: opts.Dir, backend: opts.Backend}
}

// The stacks go in the backend named, whatever the shell's is
func TestEjectGoesInTheBackendNamed(t *testing.T) {
	other := t.TempDir()
	t.Setenv("PULUMI_BACKEND_URL", "file://"+other)
	_, _, pulumi := ejectedStage(t)
	if exists, err := pulumi.exists("dev"); err != nil || !exists {
		t.Errorf("the stack isn't in the backend named: %v, %v", exists, err)
	}
	pulumi.backend = "file://" + other
	if exists, _ := pulumi.exists("dev"); exists {
		t.Error("the stack is in the shell's backend")
	}
}

func TestEjectLeavesAStageItDidntEjectAsItWas(t *testing.T) {
	if _, err := findPulumi(); err != nil {
		t.Skip("no pulumi on the PATH, or installed by SST")
	}
	root := appRoot(t)
	opts := Options{App: "shop", Root: root, Dir: filepath.Join(root, "pulumi"), Backend: "file://" + t.TempDir()}
	for name, test := range map[string]struct {
		moved  bool
		stages []string
		want   string
	}{
		"a stage with no state":     {true, []string{"dev", "typo"}, `"typo" stage has no state`},
		"a stage on SST 4":          {false, []string{"dev"}, "deployed with SST 4's components"},
		"a stage on SST 4 in a dry": {false, []string{"dev"}, "sst migrate"},
	} {
		t.Run(name, func(t *testing.T) {
			home := provider.NewLocalHomeAt(t.TempDir())
			putStage(t, home, "shop", "dev", test.moved)
			opts.Stages = test.stages
			err := Eject(context.Background(), home, "test", opts, &bytes.Buffer{})
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("got %v", err)
			}
			// SST 4 finds no lock of SST 5's
			for _, stage := range test.stages {
				if tombstone, err := provider.HasTombstone(home, "shop", stage); err != nil || tombstone {
					t.Errorf("%s has a tombstone: %v, %v", stage, tombstone, err)
				}
			}
		})
	}
}

func TestEjectStopsWhenInterrupted(t *testing.T) {
	if _, err := findPulumi(); err != nil {
		t.Skip("no pulumi on the PATH, or installed by SST")
	}
	home := homeWithStage(t, "shop", "dev")
	root := appRoot(t)
	t.Setenv("PULUMI_CONFIG_PASSPHRASE", "the stacks' own")
	ctx, cancel := context.WithCancel(context.Background())
	opts := Options{App: "shop", Stages: []string{"dev"}, Root: root, Dir: filepath.Join(root, "pulumi"), Backend: "file://" + t.TempDir(),
		// Ctrl-C while it copies the links, which it goes on without otherwise
		Fetch: func(ctx context.Context, _, _ string) ([]byte, error) {
			cancel()
			return nil, ctx.Err()
		}}
	err := Eject(ctx, home, "test", opts, &bytes.Buffer{})
	if err == nil || !strings.Contains(err.Error(), "interrupted") || !strings.Contains(err.Error(), "took out what it made") {
		t.Fatalf("got %v", err)
	}
	if record, _ := provider.GetEjected(home, "shop", "dev"); record != nil {
		t.Error("the stage is recorded as ejected")
	}
	if _, err := os.Stat(opts.Dir); err == nil {
		t.Error("the folder is still there")
	}
}

func TestUndoDryRunChangesNothing(t *testing.T) {
	home, _, pulumi := ejectedStage(t)
	var out bytes.Buffer
	if err := Undo(context.Background(), home, "shop", []string{"dev"}, true, &out); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), `Would give the "dev" stage back`) {
		t.Errorf("printed %s", out.String())
	}
	if exists, err := pulumi.exists("dev"); err != nil || !exists {
		t.Errorf("the stack is gone: %v", err)
	}
	if record, _ := provider.GetEjected(home, "shop", "dev"); record == nil || record.Undoing {
		t.Errorf("the record: %+v", record)
	}
}

// A pulumi up that's killed partway writes no history in a backend that's a
// folder or a bucket, but changes the state
func TestUndoRefusesAStackThatChanged(t *testing.T) {
	home, _, pulumi := ejectedStage(t)
	state, err := pulumi.run(nil, "stack", "export", "--show-secrets", "--stack", "dev")
	if err != nil {
		t.Fatal(err)
	}
	changed := bytes.Replace(state, []byte("shop-dev-ApiRole-abcdefgh"), []byte("shop-dev-ApiRole-replaced"), -1)
	if bytes.Equal(state, changed) {
		t.Fatal("nothing changed")
	}
	if _, err := pulumi.run(bytes.NewReader(changed), "stack", "import", "--stack", "dev"); err != nil {
		t.Fatal(err)
	}
	err = Undo(context.Background(), home, "shop", []string{"dev"}, false, &bytes.Buffer{})
	if err == nil || !strings.Contains(err.Error(), "can't be undone") {
		t.Fatalf("got %v", err)
	}
	if exists, _ := pulumi.exists("dev"); !exists {
		t.Error("the refused undo removed the stack")
	}
}

// From another checkout, or CI, the project isn't where it was written
func TestUndoWithoutTheProject(t *testing.T) {
	home, opts, _ := ejectedStage(t)
	if err := os.RemoveAll(opts.Dir); err != nil {
		t.Fatal(err)
	}
	if err := Undo(context.Background(), home, "shop", []string{"dev"}, false, &bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	update, err := provider.Lock(home, "test", "deploy", "shop", "dev")
	if err != nil {
		t.Fatalf("SST can't lock the stage after the undo: %v", err)
	}
	provider.Unlock(home, "shop", "dev", update, provider.StageAfter{Moved: true})
}

// An undo that removed the stack, and stopped before it took out the record
func TestUndoGoesOnAfterItStopped(t *testing.T) {
	home, _, pulumi := ejectedStage(t)
	if _, err := pulumi.run(nil, "stack", "rm", "dev", "--yes", "--force"); err != nil {
		t.Fatal(err)
	}
	// One that was removed by hand is refused
	if err := Undo(context.Background(), home, "shop", []string{"dev"}, false, &bytes.Buffer{}); err == nil {
		t.Fatal("an undo of a stack that's gone went on")
	}
	record, _ := provider.GetEjected(home, "shop", "dev")
	record.Undoing = true
	if err := provider.PutEjected(home, "shop", "dev", record); err != nil {
		t.Fatal(err)
	}
	if err := Undo(context.Background(), home, "shop", []string{"dev"}, false, &bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	if record, _ := provider.GetEjected(home, "shop", "dev"); record != nil {
		t.Error("the stage is still recorded as ejected")
	}
}

// The stack's AWS provider is limited to the stage's account, in its config
// and its state alike, so a preview finds no change
func TestTheProviderIsLimitedToTheAccount(t *testing.T) {
	_, opts, pulumi := ejectedStage(t)
	config, _ := os.ReadFile(filepath.Join(opts.Dir, "Pulumi.dev.yaml"))
	if !strings.Contains(string(config), `aws:allowedAccountIds: '["123456789012"]'`) {
		t.Errorf("Pulumi.dev.yaml:\n%s", config)
	}
	state, err := pulumi.run(nil, "stack", "export", "--stack", "dev")
	if err != nil {
		t.Fatal(err)
	}
	resources, err := readResources(state)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range resources {
		if r.Type != "pulumi:providers:aws" {
			continue
		}
		want := any(nil)
		if strings.HasPrefix(r.URN.Name(), "default") {
			want = `["123456789012"]`
		}
		if r.Inputs[allowedAccounts] != want {
			t.Errorf("%s is limited to %v, want %v", r.URN.Name(), r.Inputs[allowedAccounts], want)
		}
	}
	manual, _ := os.ReadFile(filepath.Join(opts.Dir, ManualFile))
	if !strings.Contains(string(manual), "AWS_PROFILE") || !strings.Contains(string(manual), `123456789012 for "dev"`) {
		t.Errorf("%s:\n%s", ManualFile, manual)
	}
}

func TestAccountOf(t *testing.T) {
	const providerURN = "urn:pulumi:dev::shop::pulumi:providers:aws::default_7_54_0"
	provided := func(inputs map[string]any) stateResource {
		return stateResource{URN: providerURN, Custom: true, Type: "pulumi:providers:aws", Inputs: inputs}
	}
	made := func(account string, external bool) stateResource {
		return stateResource{URN: "urn:pulumi:dev::shop::aws:iam/role:Role::R", Custom: true, External: external, Type: "aws:iam/role:Role", Provider: providerURN + "::0b", Outputs: map[string]any{"arn": "arn:aws:iam::" + account + ":role/r"}}
	}
	for name, test := range map[string]struct {
		resources []stateResource
		want      string
	}{
		"one account":             {[]stateResource{provided(nil), made("111111111111", false)}, "111111111111"},
		"a read of another's":     {[]stateResource{provided(nil), made("111111111111", false), made("222222222222", true)}, "111111111111"},
		"two accounts":            {[]stateResource{provided(nil), made("111111111111", false), made("222222222222", false)}, ""},
		"limited by the app":      {[]stateResource{provided(map[string]any{"allowedAccountIds": `["1"]`}), made("111111111111", false)}, ""},
		"nothing that has an ARN": {[]stateResource{provided(nil)}, ""},
	} {
		if got := accountOf(test.resources, nil); got.ID != test.want {
			t.Errorf("%s: %q, want %q", name, got.ID, test.want)
		}
	}
}

// A stack of the app's that's there already isn't the eject's to remove
func TestEjectLeavesAStackThatsThere(t *testing.T) {
	home, opts, pulumi := ejectedStage(t)
	if err := provider.RemoveEjected(home, "shop", "dev", ""); err != nil {
		t.Fatal(err)
	}
	opts.Dir = filepath.Join(opts.Root, "again")
	err := Eject(context.Background(), home, "test", opts, &bytes.Buffer{})
	if err == nil || !strings.Contains(err.Error(), "already") {
		t.Fatalf("got %v", err)
	}
	if exists, err := pulumi.exists("dev"); err != nil || !exists {
		t.Errorf("the stack that was there is gone: %v", err)
	}
}

// The provider SST makes for a region, as for a Router's edge signing
// function, is limited to the account too, as the state has the stack's AWS
// config: as JSON, which the module's regionProvider() gives it again
func TestARegionsProviderIsLimitedToTheAccount(t *testing.T) {
	if _, err := findPulumi(); err != nil {
		t.Skip("no pulumi on the PATH, or installed by SST")
	}
	const provided = "urn:pulumi:dev::shop::pulumi:providers:aws::AwsProvider.sst.us-east-1"
	stack := resource.URN("urn:pulumi:dev::shop::pulumi:pulumi:Stack::shop-dev")
	router := resource.URN("urn:pulumi:dev::shop::sst:aws:Router::Cdn")
	home := provider.NewLocalHomeAt(t.TempDir())
	config := map[string]any{"region": "us-east-1", "defaultTags": `{"tags":{"sst:app":"shop"}}`, "version": "7.54.0"}
	role := map[string]any{"name": "shop-dev-CdnEdgeRole", "assumeRolePolicy": "{}"}
	putStage(t, home, "shop", "dev", true,
		apitype.ResourceV3{URN: provided, Custom: true, ID: "0e57", Type: "pulumi:providers:aws", Parent: stack, Inputs: config, Outputs: config},
		apitype.ResourceV3{URN: router, Type: "sst:aws:Router", Parent: stack},
		apitype.ResourceV3{URN: "urn:pulumi:dev::shop::sst:aws:Router$aws:iam/role:Role::CdnEdgeFunctionRole", Custom: true, ID: "shop-dev-CdnEdgeRole", Type: "aws:iam/role:Role", Parent: router, Provider: provided + "::0e57",
			Inputs: role, Outputs: map[string]any{"name": "shop-dev-CdnEdgeRole", "arn": "arn:aws:iam::123456789012:role/shop-dev-CdnEdgeRole"}},
	)
	root := appRoot(t)
	t.Setenv("PULUMI_CONFIG_PASSPHRASE", "the stacks' own")
	opts := Options{App: "shop", Stages: []string{"dev"}, Root: root, Dir: filepath.Join(root, "pulumi"), Backend: "file://" + t.TempDir(), Date: "2026-12-05"}
	if err := Eject(context.Background(), home, "test", opts, &bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	cli, _ := findPulumi()
	state, err := runner{cli: cli, dir: opts.Dir, backend: opts.Backend}.run(nil, "stack", "export", "--stack", "dev")
	if err != nil {
		t.Fatal(err)
	}
	resources, err := readResources(state)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, r := range resources {
		if r.URN != provided {
			continue
		}
		found = true
		for _, fields := range []map[string]any{r.Inputs, r.Outputs} {
			if fields[allowedAccounts] != `["123456789012"]` || fields["defaultTags"] != config["defaultTags"] {
				t.Errorf("the region's provider has %v", fields)
			}
		}
	}
	if !found {
		t.Error("the region's provider isn't in the state")
	}
	module, _ := os.ReadFile(filepath.Join(opts.Dir, "sst-ejected.ts"))
	if !strings.Contains(string(module), `regionProvider("us-east-1")`) {
		t.Errorf("the module doesn't make the region's provider:\n%s", module)
	}
}

// Secrets set a few at a time are all there, as they were given, beside what
// the config had
func TestSetConfigKeepsEverySecret(t *testing.T) {
	_, _, pulumi := ejectedStage(t)
	settings := []eject.Setting{{Key: "sst-ejected:plain", Value: "0123"}}
	for i := range 20 {
		settings = append(settings, eject.Setting{Key: fmt.Sprintf("sst-ejected:Fn%d.env", i), Value: fmt.Sprintf("{\"KEY\":\"hunter%d\\n\"}", i), Secret: true})
	}
	read := func() map[string]struct {
		Value  string `json:"value"`
		Secret bool   `json:"secret"`
	} {
		data, err := pulumi.run(nil, "config", "--show-secrets", "--json", "--stack", "dev")
		if err != nil {
			t.Fatal(err)
		}
		var config map[string]struct {
			Value  string `json:"value"`
			Secret bool   `json:"secret"`
		}
		if err := json.Unmarshal(data, &config); err != nil {
			t.Fatal(err)
		}
		return config
	}
	before := read()
	if err := pulumi.setConfig("dev", settings); err != nil {
		t.Fatal(err)
	}
	after := read()
	if len(after) != len(before)+len(settings) {
		t.Errorf("%d values, from %d and %d", len(after), len(before), len(settings))
	}
	for key, value := range before {
		if after[key] != value {
			t.Errorf("%s was %+v, and is %+v", key, value, after[key])
		}
	}
	for _, setting := range settings {
		if got := after[setting.Key]; got.Value != setting.Value || got.Secret != setting.Secret {
			t.Errorf("%s is %+v, want %+v", setting.Key, got, setting)
		}
	}
	file, _ := os.ReadFile(filepath.Join(pulumi.dir, "Pulumi.dev.yaml"))
	if strings.Contains(string(file), "hunter") {
		t.Errorf("a secret isn't encrypted:\n%s", file)
	}
}

// A stack moved to another backend, and deployed there, leaves the old one as
// the eject made it
func TestUndoRefusesAStackThatMoved(t *testing.T) {
	home, opts, pulumi := ejectedStage(t)
	if err := os.WriteFile(filepath.Join(opts.Dir, ProjectFile), []byte(projectYAML("shop", "s3://elsewhere")), 0644); err != nil {
		t.Fatal(err)
	}
	err := Undo(context.Background(), home, "shop", []string{"dev"}, false, &bytes.Buffer{})
	if err == nil || !strings.Contains(err.Error(), "s3://elsewhere") {
		t.Fatalf("got %v", err)
	}
	if exists, err := pulumi.exists("dev"); err != nil || !exists {
		t.Errorf("the refused undo removed the stack: %v", err)
	}
}
