package journal

import (
	"context"
	"errors"
	"io"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/pulumi/pulumi/pkg/v3/backend/httpstate/client"
	"github.com/pulumi/pulumi/pkg/v3/engine"
	"github.com/pulumi/pulumi/sdk/v3/go/common/apitype"
	"github.com/pulumi/pulumi/sdk/v3/go/common/diag"
	"github.com/pulumi/pulumi/sdk/v3/go/common/diag/colors"
	"github.com/pulumi/pulumi/sdk/v3/go/common/resource"
	"github.com/pulumi/pulumi/sdk/v3/go/common/tokens"
	"github.com/pulumi/pulumi/sdk/v3/go/common/workspace"
)

// The end-to-end tests run only where the pinned Pulumi CLI is installed, and
// CI has none. This test makes an update's calls with the client that CLI
// makes them with, pkg/backend/httpstate/client of the same Pulumi version,
// so CI holds the backend to what the client sends and expects.

// leaseToken is an update's lease token, as the client takes it.
type leaseToken string

func (t leaseToken) GetToken(context.Context) (string, error) { return string(t), nil }

// statusOf is the status code of a call the client reports as failed.
func statusOf(err error) int {
	var response *apitype.ErrorResponse
	if errors.As(err, &response) {
		return response.Code
	}
	return 0
}

func TestAnUpdateThroughPulumisClient(t *testing.T) {
	s, statePath := startOn(t)
	ctx := context.Background()
	pc := client.NewClient(s.URL(), s.token, false, diag.DefaultSink(io.Discard, io.Discard, diag.FormatOptions{Color: colors.Never}))

	capabilities, err := pc.GetCapabilities(ctx)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := capabilities.Parse()
	if err != nil {
		t.Fatal(err)
	}
	if parsed.DeploymentSchemaVersion != apitype.DeploymentSchemaVersionLatest {
		t.Errorf("the client reads deployment schema %d, want %d",
			parsed.DeploymentSchemaVersion, apitype.DeploymentSchemaVersionLatest)
	}

	stack := client.StackIdentifier{Owner: "organization", Project: "bench", Stack: tokens.MustParseStackName("dev")}
	project := &workspace.Project{Name: "bench", Runtime: workspace.NewProjectRuntimeInfo("nodejs", nil)}
	update, _, err := pc.CreateUpdate(ctx, apitype.UpdateUpdate, stack, project, nil,
		apitype.UpdateMetadata{}, engine.UpdateOptions{}, false, "")
	if err != nil {
		t.Fatalf("creating the update: %v", err)
	}
	_, token, journalVersion, err := pc.StartUpdate(ctx, update, nil)
	if err != nil {
		t.Fatalf("starting the update: %v", err)
	}
	if journalVersion != apitype.LatestJournalVersion {
		t.Errorf("the update journals with version %d, want %d", journalVersion, apitype.LatestJournalVersion)
	}
	lease := leaseToken(token)

	// Five minutes is the longest renewal the backend grants.
	if _, err := pc.RenewUpdateLease(ctx, update, token, 5*time.Minute); err != nil {
		t.Errorf("renewing the lease for 5 minutes: %v", err)
	}
	if _, err := pc.RenewUpdateLease(ctx, update, token, 6*time.Minute); statusOf(err) != http.StatusBadRequest {
		t.Errorf("renewing the lease for 6 minutes: %v, want a 400", err)
	}

	events := apitype.EngineEventBatch{Events: []apitype.EngineEvent{{Sequence: 1, Timestamp: int(time.Now().Unix())}}}
	if err := pc.RecordEngineEvents(ctx, update, events, lease); err != nil {
		t.Errorf("recording events: %v", err)
	}
	if err := pc.SaveJournalEntries(ctx, update, creation(bucket(0)).Entries, lease); err != nil {
		t.Fatalf("saving journal entries: %v", err)
	}
	if err := pc.CompleteUpdate(ctx, update, apitype.StatusSucceeded, lease, nil); err != nil {
		t.Fatalf("completing the update: %v", err)
	}
	if got := bucketIDs(t, statePath); !slices.Equal(got, []resource.ID{bucket(0).ID}) {
		t.Errorf("buckets in the file: %v, want the one journaled", got)
	}

	// Completed, the update takes no more calls.
	if _, err := pc.RenewUpdateLease(ctx, update, token, time.Minute); statusOf(err) != http.StatusConflict {
		t.Errorf("renewing the lease once completed: %v, want a 409", err)
	}
	if err := pc.SaveJournalEntries(ctx, update, creation(bucket(1)).Entries, lease); statusOf(err) != http.StatusConflict {
		t.Errorf("saving journal entries once completed: %v, want a 409", err)
	}
	if err := pc.CompleteUpdate(ctx, update, apitype.StatusSucceeded, lease, nil); statusOf(err) != http.StatusConflict {
		t.Errorf("completing it again: %v, want a 409", err)
	}
}
