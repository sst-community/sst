package eject

import (
	"encoding/json"
	"testing"
)

func withFrames(t *testing.T, frames ...string) *stateResource {
	t.Helper()
	var trace []map[string]string
	for _, frame := range frames {
		trace = append(trace, map[string]string{"sourcePosition": frame})
	}
	data, err := json.Marshal(map[string]any{"urn": "urn:pulumi:dev::app::sst:aws:CronV2::Tick", "stackTrace": trace})
	if err != nil {
		t.Fatal(err)
	}
	var r stateResource
	if err := json.Unmarshal(data, &r); err != nil {
		t.Fatal(err)
	}
	return &r
}

func TestMadeAtInAPulumiProgram(t *testing.T) {
	r := withFrames(t,
		"project:///node_modules/sst/platform/src/components/component.ts#12,3",
		"project:///index.ts#4,1",
	)
	if got := r.madeAt(""); got != "index.ts:4" {
		t.Errorf("got %q", got)
	}
}

// The frames an SST app's state has, as a deploy of one wrote
// them: SST's components in .sst/platform first, then the config
func TestMadeAtInAnSSTApp(t *testing.T) {
	r := withFrames(t,
		"project:///../../../file:/home/user/lab/.sst/platform/src/components/parts-component.ts#243,5",
		"project:///../../../file:/home/user/lab/.sst/platform/src/components/aws/cron-v2.ts#310,5",
		"project:///../../../file:/home/user/lab/sst.config.ts#102,3",
		"project:///../../platform/node_modules/@pulumi/cmd/run/run.ts#523,33",
	)
	if got := r.madeAt("/home/user/lab"); got != "sst.config.ts:102" {
		t.Errorf("got %q", got)
	}
	// Without the app's folder, it can't tell the app's files from SST's
	if got := r.madeAt(""); got != "" {
		t.Errorf("without a root, got %q", got)
	}
	// A file outside the app isn't its own
	if got := r.madeAt("/home/user/other"); got != "" {
		t.Errorf("outside the app, got %q", got)
	}
}
