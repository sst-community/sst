package journal

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/pulumi/pulumi/sdk/v3/go/common/apitype"
)

// encodeJSON writes v as Pulumi writes the state file, with the characters
// HTML gives a meaning to left as they are. Map keys are sorted, which is what
// lets SST skip the upload of a state that has not changed, since it compares
// a hash of the bytes.
func encodeJSON(w io.Writer, v any) error {
	encoder := json.NewEncoder(w)
	encoder.SetEscapeHTML(false)
	return encoder.Encode(v)
}

// checkpoint is a VersionedCheckpoint's body with the deployment kept as raw
// bytes, so the stack name and its config go back to the file exactly as they
// were read, and only `latest` is ever rewritten.
type checkpoint struct {
	Stack  json.RawMessage `json:"stack"`
	Config json.RawMessage `json:"config,omitempty"`
	Latest json.RawMessage `json:"latest,omitempty"`
}

// state is the checkpoint file SST pulled before the update started.
type state struct {
	version  int
	features []string
	body     checkpoint
	// base is the deployment the update starts from. Pulumi gets the same
	// bytes from the export endpoint, so the indices its journal entries
	// carry point into this resource list.
	base *apitype.DeploymentV3
}

func readState(path string) (*state, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var versioned apitype.VersionedCheckpoint
	if err := json.Unmarshal(data, &versioned); err != nil {
		return nil, fmt.Errorf("reading %s: %w", path, err)
	}
	result := &state{
		version:  versioned.Version,
		features: versioned.Features,
		base:     &apitype.DeploymentV3{},
	}
	if err := json.Unmarshal(versioned.Checkpoint, &result.body); err != nil {
		return nil, fmt.Errorf("reading the checkpoint in %s: %w", path, err)
	}
	if isNull(result.body.Latest) {
		// A stage that `pulumi stack init` just created has no deployment yet.
		result.body.Latest = nil
		return result, nil
	}
	if err := json.Unmarshal(result.body.Latest, result.base); err != nil {
		return nil, fmt.Errorf("reading the deployment in %s: %w", path, err)
	}
	return result, nil
}

// export is the body of the export endpoint: the deployment as it was read,
// untouched, so it decodes to exactly the base the journal applies to.
func (s *state) export() apitype.UntypedDeployment {
	version := s.version
	if version == 0 {
		version = apitype.DeploymentSchemaVersionCurrent
	}
	deployment := s.body.Latest
	if deployment == nil {
		deployment = json.RawMessage("{}")
	}
	return apitype.UntypedDeployment{
		Version:    version,
		Features:   s.features,
		Deployment: deployment,
	}
}

// snapshot is a deployment to save, with the schema version and the features
// it was written for.
type snapshot struct {
	version  int
	features []string
	// deployment is the *apitype.DeploymentV3 the journal rebuilt, or a whole
	// checkpoint's json.RawMessage, as Pulumi sent it.
	deployment any
	resources  int
}

// encode writes the checkpoint file for a deployment into buf: the stack and
// the config as they were read, and the new deployment as `latest`.
func (s *state) encode(buf *bytes.Buffer, deployment snapshot) error {
	buf.Reset()
	fmt.Fprintf(buf, `{"version":%d,`, deployment.version)
	if len(deployment.features) > 0 {
		buf.WriteString(`"features":`)
		if err := encodeJSON(buf, deployment.features); err != nil {
			return err
		}
		buf.WriteByte(',')
	}
	buf.WriteString(`"checkpoint":{"stack":`)
	buf.Write(s.body.Stack)
	if len(s.body.Config) > 0 && !isNull(s.body.Config) {
		buf.WriteString(`,"config":`)
		buf.Write(s.body.Config)
	}
	buf.WriteString(`,"latest":`)
	if err := encodeJSON(buf, deployment.deployment); err != nil {
		return err
	}
	buf.WriteString("}}\n")
	return nil
}

// writeFile replaces path with data in one step. SST reads the file to push it
// while the update runs, and a rename means it only ever sees a whole one.
func writeFile(path string, data []byte) (err error) {
	tmp, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			err = errors.Join(err, os.Remove(tmp.Name()))
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		return errors.Join(err, tmp.Close())
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

func isNull(v json.RawMessage) bool {
	return len(v) == 0 || string(bytes.TrimSpace(v)) == "null"
}
