package ejectapp

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sst/sst/v3/internal/pulumicli"
	"github.com/sst/sst/v3/pkg/project/provider"
)

// TestEjectMovesTheStageAndUndoes ejects a stage into a backend in a folder,
// with the Pulumi CLI, and undoes it
func TestEjectMovesTheStageAndUndoes(t *testing.T) {
	cli, err := findPulumi()
	if err != nil {
		t.Skip("no pulumi on the PATH, or installed by SST")
	}
	home := homeWithStage(t, "shop", "dev")
	root := appRoot(t)
	backend := t.TempDir()
	dir := filepath.Join(root, "infra")
	// The new stacks' passphrase, which isn't the stage's
	t.Setenv("PULUMI_CONFIG_PASSPHRASE", "the stacks' own")
	t.Setenv("PULUMI_SKIP_UPDATE_CHECK", "true")
	opts := Options{App: "shop", Stages: []string{"dev"}, Root: root, Dir: dir, Backend: "file://" + backend, Date: "2026-12-05", Fetch: buildWithLinks(t, "resource.enc", "the links")}
	var out bytes.Buffer
	if err := Eject(context.Background(), home, "test", opts, &out); err != nil {
		t.Fatal(err)
	}
	t.Log(out.String())
	for _, name := range []string{ProjectFile, PackageFile, TSConfigFile, IndexFile, "sst-ejected.ts", "Pulumi.dev.yaml"} {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			t.Errorf("no %s: %v", name, err)
		}
	}
	// The function's links, out of SST's last build, for nodeBuild()
	if links, err := os.ReadFile(filepath.Join(dir, "sst-ejected-links", "dev", "ApiFunction.enc")); err != nil || string(links) != "the links" {
		t.Errorf("links: %q, %v", links, err)
	}
	manual, _ := os.ReadFile(filepath.Join(dir, ManualFile))
	if !strings.Contains(string(manual), "## What's left to do by hand") || !strings.Contains(string(manual), "switch it to nodeBuild()") || strings.Contains(string(manual), "Could not copy") {
		t.Errorf("%s:\n%s", ManualFile, manual)
	}
	if !strings.Contains(out.String(), "What's left to do by hand") {
		t.Error("the eject doesn't say what's left to do by hand")
	}
	config, _ := os.ReadFile(filepath.Join(dir, "Pulumi.dev.yaml"))
	if !strings.Contains(string(config), "aws:region: us-west-2") || !strings.Contains(string(config), "secure:") {
		t.Errorf("Pulumi.dev.yaml:\n%s", config)
	}
	encrypted, err := pulumicli.Run(cli, dir, nil, "stack", "export", "--stack", "dev")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encrypted), "c2VjcmV0LWtleQ==") {
		t.Error("the stack's state has a secret in plaintext")
	}
	shown, err := pulumicli.Run(cli, dir, nil, "stack", "export", "--stack", "dev", "--show-secrets")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(shown), "c2VjcmV0LWtleQ==") {
		t.Error("the stack's state lost a secret, or it's encrypted with another passphrase")
	}
	if strings.Contains(string(shown), "sst:sst:LinkRef") {
		t.Error("SST's own resources are still in the stack's state")
	}
	// What the app made itself is in the module, and nothing new is
	// protected: ApiUrlInvoke is in the fixture already
	module, _ := os.ReadFile(filepath.Join(dir, "sst-ejected.ts"))
	if !strings.Contains(string(module), `"Readme"`) {
		t.Error("the module doesn't write the app's own Readme")
	}
	var export struct {
		Deployment struct {
			Resources []struct {
				URN     string `json:"urn"`
				Protect bool   `json:"protect"`
			} `json:"resources"`
		} `json:"deployment"`
	}
	if err := json.Unmarshal(shown, &export); err != nil {
		t.Fatal(err)
	}
	for _, r := range export.Deployment.Resources {
		if r.Protect && !strings.HasSuffix(r.URN, "::ApiUrlInvoke") {
			t.Errorf("%s is protected", r.URN)
		}
	}
	// The eject is in the stage's history, finished
	history, err := home.List(context.Background(), provider.Key{Kind: "update", App: "shop", Stage: "dev"})
	if err != nil || len(history) != 1 {
		t.Fatalf("history: %v, %v", history, err)
	}
	var recorded provider.Update
	data, _ := home.Get(context.Background(), history[0])
	if err := json.Unmarshal(data, &recorded); err != nil || recorded.Command != "eject" || recorded.TimeCompleted == "" {
		t.Errorf("the eject's update: %+v, %v", recorded, err)
	}
	if _, err := provider.Lock(home, "test", "deploy", "shop", "dev"); err == nil || !strings.Contains(err.Error(), "ejected") {
		t.Fatalf("SST locked the ejected stage: %v", err)
	}
	// A second eject is refused before it writes anything
	if err := Eject(context.Background(), home, "test", Options{App: "shop", Stages: []string{"dev"}, Root: root, Dir: filepath.Join(root, "again"), Backend: opts.Backend}, &out); err == nil {
		t.Error("the stage was ejected again")
	}
	if _, err := os.Stat(filepath.Join(root, "again")); err == nil {
		t.Error("the refused eject wrote a folder")
	}

	out.Reset()
	if err := Undo(context.Background(), home, "shop", []string{"dev"}, false, &out); err != nil {
		t.Fatal(err)
	}
	if _, err := pulumicli.Run(cli, dir, nil, "stack", "export", "--stack", "dev"); err == nil {
		t.Error("the stack is still there")
	}
	update, err := provider.Lock(home, "test", "deploy", "shop", "dev")
	if err != nil {
		t.Fatalf("SST can't lock the stage after the undo: %v", err)
	}
	provider.Unlock(home, "shop", "dev", update, provider.StageAfter{Moved: true})
}

func TestEjectStopsAndTakesOutWhatItMade(t *testing.T) {
	if _, err := findPulumi(); err != nil {
		t.Skip("no pulumi on the PATH, or installed by SST")
	}
	home := homeWithStage(t, "shop", "dev")
	root := appRoot(t)
	dir := filepath.Join(root, "infra")
	t.Setenv("PULUMI_CONFIG_PASSPHRASE", "the stacks' own")
	t.Setenv("PULUMI_SKIP_UPDATE_CHECK", "true")
	// A backend Pulumi can't make a stack in
	opts := Options{App: "shop", Stages: []string{"dev"}, Root: root, Dir: dir, Backend: "file:///dev/null/nowhere", Date: "2026-12-05"}
	err := Eject(context.Background(), home, "test", opts, &bytes.Buffer{})
	if err == nil || !strings.Contains(err.Error(), "took out what it made") {
		t.Fatalf("got %v", err)
	}
	if _, err := os.Stat(dir); err == nil {
		t.Error("the folder is still there")
	}
	if ejected, _ := provider.GetEjected(home, "shop", "dev"); ejected != nil {
		t.Error("the stage is recorded as ejected")
	}
	// The eject that didn't happen isn't in the stage's history
	if history, _ := home.List(context.Background(), provider.Key{Kind: "update", App: "shop", Stage: "dev"}); len(history) != 0 {
		t.Errorf("history: %v", history)
	}
	update, err := provider.Lock(home, "test", "deploy", "shop", "dev")
	if err != nil {
		t.Fatalf("the stage is still locked: %v", err)
	}
	provider.Unlock(home, "shop", "dev", update, provider.StageAfter{Moved: true})
}

// buildWithLinks reads SST's last build of a function as a zip with its
// links at the path given
func buildWithLinks(t *testing.T, at, links string) func(context.Context, string, string) ([]byte, error) {
	t.Helper()
	var b bytes.Buffer
	w := zip.NewWriter(&b)
	for name, content := range map[string]string{"index.mjs": "export const handler = 1", at: links} {
		f, err := w.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		f.Write([]byte(content))
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return func(_ context.Context, bucket, key string) ([]byte, error) {
		if key != "assets/Api-code-1234.zip" {
			return nil, fmt.Errorf("no %s in %s", key, bucket)
		}
		return b.Bytes(), nil
	}
}

func TestEjectSaysItCouldntCopyTheLinks(t *testing.T) {
	if _, err := findPulumi(); err != nil {
		t.Skip("no pulumi on the PATH, or installed by SST")
	}
	home := homeWithStage(t, "shop", "dev")
	root := appRoot(t)
	dir := filepath.Join(root, "infra")
	t.Setenv("PULUMI_CONFIG_PASSPHRASE", "the stacks' own")
	t.Setenv("PULUMI_SKIP_UPDATE_CHECK", "true")
	opts := Options{App: "shop", Stages: []string{"dev"}, Root: root, Dir: dir, Backend: "file://" + t.TempDir(), Date: "2026-12-05"}
	var out bytes.Buffer
	if err := Eject(context.Background(), home, "test", opts, &out); err != nil {
		t.Fatal(err)
	}
	manual, _ := os.ReadFile(filepath.Join(dir, ManualFile))
	if !strings.Contains(string(manual), "Could not copy ApiFunction's links") || !strings.Contains(out.String(), "Could not copy ApiFunction's links") {
		t.Errorf("%s:\n%s\nout:\n%s", ManualFile, manual, out.String())
	}
}

func TestEjectStopsWhenItCantCopyTheLinksOfWhatItBuilds(t *testing.T) {
	if _, err := findPulumi(); err != nil {
		t.Skip("no pulumi on the PATH, or installed by SST")
	}
	home := homeWithStage(t, "shop", "dev")
	root := appRoot(t)
	dir := filepath.Join(root, "infra")
	t.Setenv("PULUMI_CONFIG_PASSPHRASE", "the stacks' own")
	t.Setenv("PULUMI_SKIP_UPDATE_CHECK", "true")
	opts := Options{App: "shop", Stages: []string{"dev"}, Root: root, Dir: dir, Backend: "file://" + t.TempDir(), Date: "2026-12-05", Build: true, Fetch: buildWithLinks(t, "elsewhere.enc", "x")}
	err := Eject(context.Background(), home, "test", opts, &bytes.Buffer{})
	if err == nil || !strings.Contains(err.Error(), "the build has no resource.enc") || !strings.Contains(err.Error(), "took out what it made") {
		t.Fatalf("got %v", err)
	}
	if _, err := os.Stat(dir); err == nil {
		t.Error("the folder is still there")
	}
}
