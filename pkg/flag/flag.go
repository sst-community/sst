package flag

import (
	"os"
)

var SST_LOG = os.Getenv("SST_LOG")
var SST_LOG_CHILDREN = isTrue("SST_LOG_CHILDREN")
var SST_PRINT_LOGS = isTrue("SST_PRINT_LOGS")
var SST_NO_CLEANUP = isTrue("SST_NO_CLEANUP")
var SST_PASSPHRASE = os.Getenv("SST_PASSPHRASE")
var SST_PULUMI_PATH = os.Getenv("SST_PULUMI_PATH")
var SST_BUN_PATH = os.Getenv("SST_BUN_PATH")

// SST_BUILD_CONCURRENCY is deprecated, use SST_FUNCTION_BUILD_CONCURRENCY instead
var SST_BUILD_CONCURRENCY = os.Getenv("SST_BUILD_CONCURRENCY")
var SST_BUILD_CONCURRENCY_FUNCTION = os.Getenv("SST_BUILD_CONCURRENCY_FUNCTION")

// SST_BUILD_CONTEXT_CACHE is the max number of esbuild build contexts kept
// alive in dev mode for fast incremental rebuilds. 0 disables the cache.
var SST_BUILD_CONTEXT_CACHE = os.Getenv("SST_BUILD_CONTEXT_CACHE")

// SST_PPROF exposes Go pprof handlers under /debug/pprof/ on the local SST server
// that `sst dev`, `deploy`, `diff`, `remove` and `refresh` start. The server's URL,
// with its token, is in .sst/<stage>.server while it runs.
var SST_PPROF = isTrue("SST_PPROF")
var SST_SKIP_DEPENDENCY_CHECK = isTrue("SST_SKIP_DEPENDENCY_CHECK")
var SST_TELEMETRY_DISABLED = isTrue("SST_TELEMETRY_DISABLED") || isTrue("DO_NOT_TRACK")
var SST_BUN_VERSION = os.Getenv("SST_BUN_VERSION")
var SST_VERBOSE = isTrue("SST_VERBOSE")
var SST_EXPERIMENTAL = isTrue("SST_EXPERIMENTAL") || isTrue("SST_EXPERIMENTAL_RUN")
var SST_RUN_ID = os.Getenv("SST_RUN_ID")
var SST_SKIP_APPSYNC = isTrue("SST_SKIP_APPSYNC")

// SST_NO_CONSOLE stops `sst dev` serving the SST Console's local connection,
// the socket on localhost:13557 (and 14557 with `sst cert`'s certificate)
// that console.sst.dev shows the function calls of `sst dev` through.
// `sst pulumi dev` never serves it.
var SST_NO_CONSOLE = isTrue("SST_NO_CONSOLE")

// SST_ALLOW_MISSING_STATE lets a deploy go ahead on a stage whose history
// says it was deployed but whose state the home can't find. Without it, the
// deploy is refused, since it would create every resource again.
var SST_ALLOW_MISSING_STATE = isTrue("SST_ALLOW_MISSING_STATE")

// SST_SKIP_UPDATE_CHECK stops the CLI looking for a newer SST once a day. CI
// never looks.
var SST_SKIP_UPDATE_CHECK = isTrue("SST_SKIP_UPDATE_CHECK")

// SST_DEV_CLOUDWATCH_LOGS has sst dev send what functions and tasks print
// locally to the stubs deployed in their place, which print it in their log
// groups.
var SST_DEV_CLOUDWATCH_LOGS = isTrue("SST_DEV_CLOUDWATCH_LOGS")

// SST_DEV_INVOCATION_LOGS sets how big each function's log in
// .sst/log/lambda gets, in MB, before it's rotated, or turns the logs off
// with off, false or 0.
var SST_DEV_INVOCATION_LOGS = os.Getenv("SST_DEV_INVOCATION_LOGS")

// SST_DEV_INVOCATION_LOGS_TOTAL sets how much all the logs in .sst/log/lambda
// take together, in MB, before the oldest are removed.
var SST_DEV_INVOCATION_LOGS_TOTAL = os.Getenv("SST_DEV_INVOCATION_LOGS_TOTAL")

// SST_DEV_HTTP_PUBLISH has sst dev publish its replies to functions' bridges
// over HTTPS only, not over its AppSync WebSocket.
var SST_DEV_HTTP_PUBLISH = isTrue("SST_DEV_HTTP_PUBLISH")

// SST_PULUMI_JOURNALING has Pulumi journal each step to a backend SST serves
// on 127.0.0.1, instead of rewriting the whole state file after each one, for
// deploy, refresh and remove.
var SST_PULUMI_JOURNALING = isTrue("SST_PULUMI_JOURNALING")

// SST_PULUMI_JOURNALING_LOGS prints what the journaling backend of
// SST_PULUMI_JOURNALING does, which it otherwise logs to sst.log only: when it
// starts, each save of the state, what goes wrong, and a summary at the end.
// deploy, refresh and remove print the lines with their own, and sst dev in a
// pane of their own.
var SST_PULUMI_JOURNALING_LOGS = isTrue("SST_PULUMI_JOURNALING_LOGS")

var SST_NO_BUN = isTrue("NO_BUN") || isTrue("SST_NO_BUN")

func isTrue(name string) bool {
	val, ok := os.LookupEnv(name)
	if !ok {
		return false
	}
	if val == "1" {
		return true
	}
	if val == "true" {
		return true
	}
	return false
}
