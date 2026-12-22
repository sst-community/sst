package ejectapp

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"strings"

	"github.com/pulumi/pulumi/sdk/v3/go/common/resource"
	"github.com/sst/sst/v3/internal/pulumicli"
	"github.com/sst/sst/v3/pkg/eject"
	"golang.org/x/sync/errgroup"
	"gopkg.in/yaml.v3"
)

// The stacks an eject makes: what it runs pulumi with, and how it edits and
// reads their states.

// runner runs pulumi in a project's folder, on the backend the project names
type runner struct {
	cli     string
	dir     string
	backend string
}

// run runs pulumi on the backend, even where the shell names another with
// PULUMI_BACKEND_URL, which Pulumi takes before the project's own
func (r runner) run(stdin io.Reader, args ...string) ([]byte, error) {
	return pulumicli.RunWith(r.cli, r.dir, []string{"PULUMI_BACKEND_URL=" + r.backend}, stdin, args...)
}

// otherBackend is the backend the shell names with PULUMI_BACKEND_URL, when
// it isn't the one given
func otherBackend(backend string) string {
	if url := os.Getenv("PULUMI_BACKEND_URL"); url != "" && url != backend {
		return url
	}
	return ""
}

// The most text given to one pulumi command as arguments, under what Windows
// takes
const argumentsLimit = 16 * 1024

// setConfig puts the settings in a stack's config: the plain ones many at a
// time, and then the secrets
func (r runner) setConfig(stack string, settings []eject.Setting) error {
	set := func(keys []string, args []string) error {
		if len(keys) == 0 {
			return nil
		}
		if _, err := r.run(nil, append([]string{"config", "set-all", "--stack", stack}, args...)...); err != nil {
			return fmt.Errorf("Could not put %s in the %q stack's config: %w", strings.Join(keys, ", "), stack, err)
		}
		return nil
	}
	var keys, args []string
	var secrets []eject.Setting
	size := 0
	for _, setting := range settings {
		if setting.Secret {
			secrets = append(secrets, setting)
			continue
		}
		if len(setting.Key)+len(setting.Value) > argumentsLimit/2 {
			if err := r.setOne(stack, setting); err != nil {
				return err
			}
			continue
		}
		length := len(setting.Key) + len(setting.Value) + 16
		if size+length > argumentsLimit {
			if err := set(keys, args); err != nil {
				return err
			}
			keys, args, size = nil, nil, 0
		}
		keys = append(keys, setting.Key)
		args = append(args, "--plaintext", setting.Key+"="+setting.Value)
		size += length
	}
	if err := set(keys, args); err != nil {
		return err
	}
	return r.setSecrets(stack, secrets)
}

// setOne puts a setting in a stack's config, on pulumi's input, as arguments
// can be read by others on the machine and have a limit
func (r runner) setOne(stack string, setting eject.Setting, more ...string) error {
	kind := "--plaintext"
	if setting.Secret {
		kind = "--secret"
	}
	args := append([]string{"config", "set", setting.Key, "--stack", stack, kind}, more...)
	if _, err := r.run(strings.NewReader(setting.Value), args...); err != nil {
		return fmt.Errorf("Could not put %s in the %q stack's config: %w", setting.Key, stack, err)
	}
	return nil
}

// How many pulumi commands set a stack's secrets at a time
const secretSetters = 8

// setSecrets puts secrets in a stack's config. Pulumi takes many in one
// command only as arguments, so each has a command of its own, which reads
// the stack from the backend first: a second or more on S3. So a few run at a
// time, each on a copy of the stack's config file, as they'd write over each
// other in one, and what they encrypted is put in the stack's own after.
func (r runner) setSecrets(stack string, secrets []eject.Setting) error {
	setters := min(secretSetters, len(secrets))
	if setters < 2 {
		for _, setting := range secrets {
			if err := r.setOne(stack, setting); err != nil {
				return err
			}
		}
		return nil
	}
	file := filepath.Join(r.dir, "Pulumi."+stack+".yaml")
	// With what the stack's secrets are encrypted with. Pulumi Cloud's has
	// nothing of it, and may have no file yet.
	original, err := os.ReadFile(file)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	dir, err := os.MkdirTemp("", "sst-eject-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	var group errgroup.Group
	copies := make([]string, setters)
	for i := range copies {
		copies[i] = filepath.Join(dir, fmt.Sprintf("%d.yaml", i))
		if err := os.WriteFile(copies[i], original, 0600); err != nil {
			return err
		}
		group.Go(func() error {
			for j := i; j < len(secrets); j += setters {
				if err := r.setOne(stack, secrets[j], "--config-file", copies[i]); err != nil {
					return err
				}
			}
			return nil
		})
	}
	if err := group.Wait(); err != nil {
		return err
	}
	// Each copy has what the file had, and its own secrets
	merged := map[string]any{}
	config := map[string]any{}
	for _, path := range copies {
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		var parsed map[string]any
		if err := yaml.Unmarshal(data, &parsed); err != nil {
			return err
		}
		values, _ := parsed["config"].(map[string]any)
		maps.Copy(config, values)
		maps.Copy(merged, parsed)
	}
	merged["config"] = config
	data, err := yaml.Marshal(merged)
	if err != nil {
		return err
	}
	return os.WriteFile(file, data, 0644)
}

// digest is of what a stack has: its resources, with their secrets shown, as
// they're encrypted anew each time, and the operations Pulumi began and
// didn't finish. A deploy changes it, even one that was killed partway.
func (r runner) digest(stack string) (string, error) {
	data, err := r.run(nil, "stack", "export", "--show-secrets", "--stack", stack)
	if err != nil {
		return "", err
	}
	return digestOf(data)
}

func digestOf(export []byte) (string, error) {
	decoder := json.NewDecoder(bytes.NewReader(export))
	decoder.UseNumber()
	var parsed struct {
		Deployment struct {
			Resources         []any `json:"resources"`
			PendingOperations []any `json:"pending_operations"`
		} `json:"deployment"`
	}
	if err := decoder.Decode(&parsed); err != nil {
		return "", err
	}
	// Its keys sorted, however they were written
	data, err := json.Marshal([]any{parsed.Deployment.Resources, append([]any{}, parsed.Deployment.PendingOperations...)})
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", sha256.Sum256(data)), nil
}

// exists is whether the project has the stack in the backend
func (r runner) exists(stack string) (bool, error) {
	data, err := r.run(nil, "stack", "ls", "--json")
	if err != nil {
		return false, err
	}
	var stacks []struct {
		Name string `json:"name"`
	}
	if err := json.Unmarshal(data, &stacks); err != nil {
		return false, err
	}
	for _, s := range stacks {
		if s.Name[strings.LastIndex(s.Name, "/")+1:] == stack {
			return true, nil
		}
	}
	return false, nil
}

// projectBackend is the backend the ejected project in dir names now, and
// whether the project is there
func projectBackend(app, dir string) (string, bool) {
	project, err := pulumicli.ReadProject(filepath.Join(dir, ProjectFile))
	if err != nil || project.Name != app {
		return "", false
	}
	return project.Backend, true
}

// projectFor is a folder to run pulumi in for an ejected stage: the
// project's, where it was written, or one with a Pulumi.yaml of the same name
// and backend, as from another checkout or in CI, with a function that
// removes what it made
func projectFor(app, dir, backend string) (string, func(), error) {
	project, err := pulumicli.ReadProject(filepath.Join(dir, ProjectFile))
	if err == nil && project.Name == app {
		return dir, func() {}, nil
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return "", nil, err
	}
	temp, err := os.MkdirTemp("", "sst-eject-")
	if err != nil {
		return "", nil, err
	}
	clean := func() { os.RemoveAll(temp) }
	if err := os.WriteFile(filepath.Join(temp, ProjectFile), []byte(projectYAML(app, backend)), 0644); err != nil {
		clean()
		return "", nil, err
	}
	return temp, clean, nil
}

// editDeployment is a state, as `pulumi stack export` prints it, with its
// deployment edited
func editDeployment(state []byte, edit func(deployment map[string]json.RawMessage) error) ([]byte, error) {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(state, &top); err != nil {
		return nil, err
	}
	var deployment map[string]json.RawMessage
	if err := json.Unmarshal(top["deployment"], &deployment); err != nil {
		return nil, err
	}
	if err := edit(deployment); err != nil {
		return nil, err
	}
	var err error
	if top["deployment"], err = json.Marshal(deployment); err != nil {
		return nil, err
	}
	return json.Marshal(top)
}

// editResources is a state with each resource of urns edited
func editResources(state []byte, urns []resource.URN, edit func(r map[string]json.RawMessage) error) ([]byte, error) {
	if len(urns) == 0 {
		return state, nil
	}
	wanted := map[resource.URN]bool{}
	for _, urn := range urns {
		wanted[urn] = true
	}
	return editDeployment(state, func(deployment map[string]json.RawMessage) error {
		var resources []map[string]json.RawMessage
		if err := json.Unmarshal(deployment["resources"], &resources); err != nil {
			return err
		}
		found := 0
		for _, r := range resources {
			var urn resource.URN
			if err := json.Unmarshal(r["urn"], &urn); err != nil {
				return err
			}
			if !wanted[urn] {
				continue
			}
			found++
			if err := edit(r); err != nil {
				return err
			}
		}
		if found != len(wanted) {
			return fmt.Errorf("the state changed while it was read")
		}
		var err error
		deployment["resources"], err = json.Marshal(resources)
		return err
	})
}

// protected is the state with each resource of urns protected, so a deploy
// that would delete it fails
func protected(state []byte, urns []resource.URN) ([]byte, error) {
	return editResources(state, urns, func(r map[string]json.RawMessage) error {
		r["protect"] = json.RawMessage("true")
		return nil
	})
}

// withInput is the state with an input of each resource of urns set, and
// its output of the same name, as the provider gives back what it's given
func withInput(state []byte, urns []resource.URN, key, value string) ([]byte, error) {
	return editResources(state, urns, func(r map[string]json.RawMessage) error {
		for _, field := range []string{"inputs", "outputs"} {
			fields := map[string]json.RawMessage{}
			if raw, ok := r[field]; ok {
				if err := json.Unmarshal(raw, &fields); err != nil {
					return err
				}
			} else if field == "outputs" {
				continue
			}
			var err error
			if fields[key], err = json.Marshal(value); err != nil {
				return err
			}
			if r[field], err = json.Marshal(fields); err != nil {
				return err
			}
		}
		return nil
	})
}

// withSecretsProvider is the state with the secrets provider of the stack
// export from, which `pulumi stack import` encrypts its secrets with
func withSecretsProvider(state, from []byte) ([]byte, error) {
	var source struct {
		Deployment struct {
			SecretsProviders json.RawMessage `json:"secrets_providers"`
		} `json:"deployment"`
	}
	if err := json.Unmarshal(from, &source); err != nil {
		return nil, err
	}
	return editDeployment(state, func(deployment map[string]json.RawMessage) error {
		if len(source.Deployment.SecretsProviders) == 0 || string(source.Deployment.SecretsProviders) == "null" {
			delete(deployment, "secrets_providers")
		} else {
			deployment["secrets_providers"] = source.Deployment.SecretsProviders
		}
		return nil
	})
}
