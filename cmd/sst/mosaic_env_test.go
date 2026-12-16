package main

import "testing"

// Each pane appends its own SST_LOG to the environment they share, and a pane
// started again later reads its environment again, so each must keep its own.
func TestEachPaneKeepsItsOwnLog(t *testing.T) {
	// room left after it, as the CLI's environment can have
	base := append(make([]string, 0, 8), "HOME=/home/me")
	env := paneEnv(base, "http://localhost:13557", "dev")

	deploy := append(env, "SST_LOG=ui-deploy.log")
	function := append(env, "SST_LOG=ui-function.log")
	task := append(env, "SST_LOG=ui-task.log")

	for _, pane := range []struct {
		env  []string
		want string
	}{
		{deploy, "SST_LOG=ui-deploy.log"},
		{function, "SST_LOG=ui-function.log"},
		{task, "SST_LOG=ui-task.log"},
	} {
		if got := pane.env[len(pane.env)-1]; got != pane.want {
			t.Errorf("a pane given %s has %s", pane.want, got)
		}
	}
	if got := base[:cap(base)][1]; got != "" {
		t.Errorf("the CLI's environment got %q after its end", got)
	}
}
