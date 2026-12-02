package ui

import (
	"fmt"
	"strings"
	"testing"

	"github.com/pulumi/pulumi/sdk/v3/go/common/apitype"
	"github.com/sst/sst/v3/pkg/project"
)

// a footer of a deploy with so many resources in flight
func footerInFlight(resources int) *footer {
	f := NewFooter()
	f.Update(&project.StackCommandEvent{Command: "deploy"})
	for i := range resources {
		f.Update(&apitype.ResourcePreEvent{Metadata: apitype.StepEventMetadata{
			Op:   apitype.OpCreate,
			URN:  fmt.Sprintf("urn:pulumi:stage::app::aws:lambda/function:Function::Handler%d", i),
			Type: "aws:lambda/function:Function",
		}})
	}
	return f
}

// The footer is drawn again over itself. One taller than the terminal would
// leave a copy of itself in the scrollback at every redraw.
func TestFooterFitsTheTerminal(t *testing.T) {
	f := footerInFlight(500)
	f.handle(&spinnerTick{}, 200, 40)
	lines := strings.Split(f.previous, "\n")
	if len(lines) != 39 {
		t.Fatalf("got %d lines on 40 rows, want 39", len(lines))
	}
	if !strings.Contains(lines[0], "Creating") || !strings.Contains(lines[0], "Handler0 ") {
		t.Errorf("the first line isn't the first resource in flight: %q", lines[0])
	}
	if !strings.Contains(lines[38], "Deploying") {
		t.Errorf("the last line isn't the status: %q", lines[38])
	}
}

func TestFooterThatFitsIsWhole(t *testing.T) {
	view := footerInFlight(10).View(200)
	// the height isn't known when the output isn't a terminal
	for _, height := range []int{40, 12, 0} {
		if got := fitHeight(view, height); got != view {
			t.Errorf("with %d rows, the footer of %d lines changed:\n%s", height, strings.Count(view, "\n")+1, got)
		}
	}
}
