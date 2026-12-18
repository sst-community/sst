package eject

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/pulumi/pulumi/sdk/v3/go/common/resource/archive"
	"github.com/pulumi/pulumi/sdk/v3/go/common/resource/sig"
)

// withFolder is the fixture with the function's code a folder, as a Router's
// edge signing function's is
func withFolder(t *testing.T, path, hash string) []byte {
	return editFixture(t, func(resources []map[string]any) []map[string]any {
		inputs := named(resources, "ApiFunction")["inputs"].(map[string]any)
		for _, key := range []string{"s3Bucket", "s3Key", "s3ObjectVersion"} {
			delete(inputs, key)
		}
		inputs["code"] = map[string]any{sig.Key: sig.ArchiveSig, "path": path, "hash": hash}
		return resources
	})
}

func TestAFolderAPartTakesIsCopied(t *testing.T) {
	root := t.TempDir()
	signer := filepath.Join(root, ".sst", "platform", "dist", "oac-edge-signer")
	if err := os.MkdirAll(signer, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(signer, "index.mjs"), []byte("export const handler = 1;\n"), 0644); err != nil {
		t.Fatal(err)
	}
	hashed, err := archive.FromPath(signer)
	if err != nil {
		t.Fatal(err)
	}
	opts := fixtureOptions
	opts.App, opts.Root, opts.Dir = true, root, filepath.Join(root, "pulumi")
	for name, path := range map[string]string{
		"deployed here":                 signer,
		"deployed by another machine":   "/home/ci/shop/.sst/platform/dist/oac-edge-signer",
		"deployed by a Windows machine": `C:\shop\.sst\platform\dist\oac-edge-signer`,
	} {
		t.Run(name, func(t *testing.T) {
			plan, err := Build([]StackState{{Stack: "dev", Shown: withFolder(t, path, hashed.Hash)}}, opts)
			if err != nil {
				t.Fatal(err)
			}
			to := "sst-ejected-files/oac-edge-signer-" + hashed.Hash[:8]
			if want := `code: new pulumi.asset.FileArchive(path.join(projectRoot, "` + to + `"))`; !strings.Contains(strings.Join(strings.Fields(plan.Module), " "), want) {
				t.Errorf("the module has no %s:\n%s", want, plan.Module)
			}
			if len(plan.Files) != 1 || plan.Files[0].Path != to+"/index.mjs" || plan.Files[0].From != filepath.Join(signer, "index.mjs") {
				t.Errorf("the eject copies %+v", plan.Files)
			}
		})
	}
	// Another version's isn't what's deployed
	_, err = Build([]StackState{{Stack: "dev", Shown: withFolder(t, signer, "0000")}}, opts)
	if err == nil || !strings.Contains(err.Error(), "has changed since") {
		t.Errorf("another version's folder: %v", err)
	}
}

// The hooks the Vpc's NAT parts have run when they're created, which is done
func TestHooksForCreatingAreLeftOut(t *testing.T) {
	hooked := func(kind string) []byte {
		return editFixture(t, func(resources []map[string]any) []map[string]any {
			named(resources, "ApiRole")["resourceHooks"] = map[string]any{kind: []any{"release"}}
			return resources
		})
	}
	if plan := buildApp(t, hooked("BeforeCreate")); strings.Contains(plan.Module, "hooks") {
		t.Errorf("the module has the hooks:\n%s", plan.Module)
	}
	if _, err := build(t, hooked("BeforeDelete")); err == nil || !strings.Contains(err.Error(), "has resource hooks") {
		t.Errorf("a hook for deleting: %v", err)
	}
}
