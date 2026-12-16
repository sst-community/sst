package ui

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"maps"
	"net/url"
	"os"
	"runtime/debug"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/charmbracelet/lipgloss"
	"github.com/charmbracelet/x/ansi"
	"github.com/pulumi/pulumi/sdk/v3/go/common/apitype"
	"github.com/pulumi/pulumi/sdk/v3/go/common/resource"
	"github.com/sst/sst/v3/cmd/sst/mosaic/aws"
	"github.com/sst/sst/v3/cmd/sst/mosaic/cloudflare"
	"github.com/sst/sst/v3/cmd/sst/mosaic/deployer"
	"github.com/sst/sst/v3/cmd/sst/mosaic/socket"
	"github.com/sst/sst/v3/cmd/sst/mosaic/ui/common"
	"github.com/sst/sst/v3/cmd/sst/mosaic/watcher"
	"github.com/sst/sst/v3/pkg/flag"
	"github.com/sst/sst/v3/pkg/global"
	"github.com/sst/sst/v3/pkg/journal"
	"github.com/sst/sst/v3/pkg/project"
	"github.com/sst/sst/v3/pkg/runtime"
	"github.com/sst/sst/v3/pkg/types/typescript"

	"golang.org/x/crypto/ssh/terminal"
)

type ProgressMode string

var IGNORED_RESOURCES = []string{"sst:sst:Version", "sst:sst:LinkRef", "sst:sst:Moved", "pulumi:pulumi:Stack"}

const (
	ProgressModeDeploy  ProgressMode = "deploy"
	ProgressModeRemove  ProgressMode = "remove"
	ProgressModeRefresh ProgressMode = "refresh"
	ProgressModeDiff    ProgressMode = "diff"
)

const (
	IconX     = "✕"
	IconCheck = "✓"
)

type UI struct {
	mode       ProgressMode
	dedupe     map[string]bool
	timing     map[string]time.Time
	parents    map[string]string
	workerTime map[string]time.Time
	colors     map[string]lipgloss.Style
	// the palette index workerColor looks from next
	colorIndex int
	complete   *project.CompleteEvent
	footer     *footer
	buffer     []interface{}
	hasBlank   bool
	hasHeader  bool
	hasUpdate  bool
	options    *Options
	log        *os.File
	// the functions whose build the command said
	built map[string]bool
}

type Options struct {
	Silent bool
	Log    *os.File
	Filter string
}

type PaneFilterEvent struct {
	PaneKey string `json:"paneKey"`
	Value   string `json:"value"`
}

type Option func(*Options)

func WithSilent(u *Options) {
	u.Silent = true
}

func (u *UI) SetFilter(filter string, paneKey string) {
	icons := map[string]string{"function": "λ", "task": "⧉"}
	icon := icons[paneKey]
	u.options.Filter = filter
	u.blank()
	if filter != "" {
		u.println(TEXT_HIGHLIGHT.Render(icon), "  ", TEXT_NORMAL_BOLD.Render("Filter"), "   ", TEXT_GRAY.Render(filter))
	} else {
		u.println(TEXT_DANGER.Render(icon), "  ", TEXT_NORMAL_BOLD.Render("Filter"), "   ", TEXT_DIM.Render("Removed"))
	}
	u.blank()
}

func WithLog(file *os.File) Option {
	return func(opts *Options) {
		opts.Log = file
	}
}

func New(ctx context.Context, options ...Option) *UI {
	opts := &Options{}
	for _, option := range options {
		option(opts)
	}
	isTTY := terminal.IsTerminal(int(os.Stdout.Fd()))
	slog.Info("initializing ui", "isTTY", isTTY)
	result := &UI{
		workerTime: map[string]time.Time{},
		colors:     map[string]lipgloss.Style{},
		hasBlank:   false,
		options:    opts,
	}
	if opts.Log != nil {
		result.log = opts.Log
	}
	if isTTY && !opts.Silent {
		result.footer = NewFooter()
		go result.footer.Start(ctx)
	}
	result.reset()
	return result
}

func (u *UI) print(args ...interface{}) {
	u.buffer = append(u.buffer, args...)
}

func (u *UI) printf(tmpl string, args ...interface{}) {
	u.buffer = append(u.buffer, fmt.Sprintf(tmpl, args...))
}

func (u *UI) println(args ...interface{}) {
	u.buffer = append(u.buffer, args...)
	line := fmt.Sprint(u.buffer...)
	if u.footer == nil {
		fmt.Println(line)
	}
	if u.footer != nil {
		u.footer.Send(lineMsg(line))
	}
	if u.log != nil {
		stripped := ansi.Strip(line)
		u.log.WriteString(stripped + "\n")
	}
	u.buffer = []interface{}{}
	u.hasBlank = false
}

func (u *UI) blank() {
	if u.hasBlank {
		return
	}
	u.println()
	u.hasBlank = true
}

func (u *UI) reset() {
	u.complete = nil
	u.parents = map[string]string{}
	u.dedupe = map[string]bool{}
	u.timing = map[string]time.Time{}
	u.built = map[string]bool{}
	u.buffer = []interface{}{}
}

func (u *UI) Event(unknown interface{}) {
	// The UI runs in the process that deploys with `sst deploy` and
	// `sst dev --mode=basic`. An event it can't print is logged and skipped,
	// so a bug here can't stop a deploy and leave the stage locked (#310).
	defer func() {
		if r := recover(); r != nil {
			slog.Error("ui event panicked", "event", fmt.Sprintf("%T", unknown), "err", r, "stack", string(debug.Stack()))
			u.buffer = []interface{}{}
		}
	}()
	if u.footer != nil {
		defer u.footer.Send(unknown)
	}
	switch evt := unknown.(type) {

	case *common.StdoutEvent:
		u.println(evt.Line)

	case *aws.TaskProvisionEvent:
		if !u.matchFilter(evt.Name) {
			return
		}
		u.printEvent(GetColor(""), fmt.Sprintf("%-11s", "Provision"), evt.Name)

	case *aws.TaskStartEvent:
		if !u.matchFilter(evt.TaskID) {
			return
		}
		u.workerTime[evt.WorkerID] = time.Now()
		u.printWorkerEvent(evt.WorkerID, evt.TaskID, fmt.Sprintf("%-11s", "Start"), evt.Command)

	case *aws.TaskLogEvent:
		if !u.matchFilter(evt.TaskID) {
			return
		}
		duration := time.Since(u.workerTime[evt.WorkerID]).Round(time.Millisecond)
		formattedDuration := fmt.Sprintf("%.9s", fmt.Sprintf("+%v", duration))
		u.printWorkerEvent(evt.WorkerID, evt.TaskID, formattedDuration, evt.Line)

	case *aws.TaskCompleteEvent:
		// nothing more prints for its worker, though the filter hides it
		defer u.forgetWorker(evt.WorkerID)
		if !u.matchFilter(evt.TaskID) {
			return
		}
		duration := time.Since(u.workerTime[evt.WorkerID]).Round(time.Millisecond)
		formattedDuration := fmt.Sprintf("took %.9s", fmt.Sprintf("+%v", duration))
		u.printWorkerEvent(evt.WorkerID, evt.TaskID, "Done", formattedDuration)

	case *aws.TaskMissingCommandEvent:
		if !u.matchFilter(evt.Name) {
			return
		}
		u.printEvent(TEXT_DANGER, fmt.Sprintf("%-11s", "Missing"), fmt.Sprintf("Dev command not configured for the \"%s\" task. Set `dev.command` to configure how the task works in `sst dev`.", evt.Name))

	case *aws.FunctionWorkerForgottenEvent:
		u.forgetWorker(evt.WorkerID)

	case *aws.FunctionInvokedEvent:
		if !u.matchFilter(evt.FunctionID) {
			return
		}
		u.workerTime[evt.WorkerID] = time.Now()
		u.printWorkerEvent(evt.WorkerID, evt.FunctionID, TEXT_NORMAL_BOLD.Render(fmt.Sprintf("%-11s", "Invoke")), u.functionName(evt.FunctionID))

	case *aws.FunctionResponseEvent:
		if !u.matchFilter(evt.FunctionID) {
			return
		}
		duration := time.Since(u.workerTime[evt.WorkerID]).Round(time.Millisecond)
		formattedDuration := fmt.Sprintf("took %.9s", fmt.Sprintf("+%v", duration))
		u.printWorkerEvent(evt.WorkerID, evt.FunctionID, "Done", formattedDuration)

	case *aws.FunctionLogEvent:
		if !u.matchFilter(evt.FunctionID) {
			return
		}
		duration := time.Since(u.workerTime[evt.WorkerID]).Round(time.Millisecond)
		formattedDuration := fmt.Sprintf("%.9s", fmt.Sprintf("+%v", duration))
		u.printWorkerEvent(evt.WorkerID, evt.FunctionID, formattedDuration, u.formatFunctionLogLine(evt.Line))

	case *aws.FunctionBuildEvent:
		if !u.matchFilter(evt.FunctionID) {
			return
		}
		if len(evt.Errors) > 0 {
			u.printEvent(TEXT_DANGER, "Build Error", u.functionName(evt.FunctionID))
			for _, item := range evt.Errors {
				u.printEvent(TEXT_DANGER, "", "  "+strings.TrimSpace(item))
			}
			return
		}
		u.printEvent(TEXT_SUCCESS, "Build", withDuration(u.functionName(evt.FunctionID), evt.Duration))

	case *runtime.BuildEvent:
		// A line for every function it has is too much for a deploy. One that
		// previews first builds in each phase, and says it once.
		if evt.Duration > time.Second && !u.built[evt.FunctionID] {
			u.built[evt.FunctionID] = true
			u.printEvent(TEXT_SUCCESS, "Build", withDuration(strings.TrimPrefix(evt.Handler, "./"), evt.Duration))
		}

	case *journal.ReportEvent:
		color := TEXT_SUCCESS
		if evt.Error {
			color = TEXT_DANGER
		}
		u.printEvent(color, "Journal", evt.Message)

	case *aws.FunctionErrorEvent:
		if !u.matchFilter(evt.FunctionID) {
			return
		}
		u.printWorkerEvent(evt.WorkerID, evt.FunctionID, TEXT_DANGER.Render(fmt.Sprintf("%-11s", "Error")), u.functionName(evt.FunctionID))
		u.printWorkerEvent(evt.WorkerID, evt.FunctionID, "", evt.ErrorMessage)
		for _, item := range evt.Trace {
			if strings.Contains(item, "Error:") {
				continue
			}
			u.printWorkerEvent(evt.WorkerID, evt.FunctionID, "", "↳ "+strings.TrimSpace(item))
		}

	case *project.ConcurrentUpdateEvent:
		u.reset()
		u.printEvent(TEXT_DANGER, "Locked", "A concurrent update was detected on the app. Run `sst unlock` to remove the lock and try again.")

	case *deployer.DeployFailedEvent:
		u.reset()
		if evt.Error != "" {
			u.printEvent(TEXT_DANGER, "Error", evt.Error)
		}

	case *project.PolicyAdvisoryEvent:
		u.printEvent(TEXT_WARNING, "Warning", u.FormatURN(evt.URN)+" "+evt.Policy+": "+evt.Message)

	case *typescript.WarningEvent:
		u.printEvent(TEXT_WARNING, "Warning", evt.Message)

	case *aws.ConcurrencyWarningEvent:
		u.printEvent(TEXT_WARNING, "Warning", evt.Message)

	case *socket.WarningEvent:
		u.printEvent(TEXT_WARNING, "Warning", evt.Message)

	case *watcher.WarningEvent:
		u.printEvent(TEXT_WARNING, "Warning", evt.Message)

	case *project.StackCommandEvent:
		u.reset()
		u.header(evt.Version, evt.App, evt.Stage)
		u.update(evt.Version)
		u.blank()
		if evt.Command == "deploy" {
			u.mode = ProgressModeDeploy
			u.println(
				TEXT_WARNING_BOLD.Render("~"),
				TEXT_NORMAL_BOLD.Render("  Deploy"),
			)
		}
		if evt.Command == "remove" {
			u.mode = ProgressModeRemove
			u.println(
				TEXT_DANGER_BOLD.Render("~"),
				TEXT_NORMAL_BOLD.Render("  Remove"),
			)
		}
		if evt.Command == "refresh" {
			u.mode = ProgressModeRefresh
			u.println(
				TEXT_INFO_BOLD.Render("~"),
				TEXT_NORMAL_BOLD.Render("  Refresh"),
			)
		}
		if evt.Command == "diff" {
			u.mode = ProgressModeDiff
			u.println(
				TEXT_INFO_BOLD.Render("~"),
				TEXT_NORMAL_BOLD.Render("  Diff"),
			)
		}
		u.blank()

	case *project.BuildFailedEvent:
		u.reset()
		u.printEvent(TEXT_DANGER, "Error", evt.Error)
		break

	case *project.SkipEvent:
		u.println(
			TEXT_INFO_BOLD.Render("~"),
			TEXT_NORMAL_BOLD.Render("  No changes"),
		)
		u.reset()
		break

	case *apitype.ResourcePreEvent:
		u.timing[evt.Metadata.URN] = time.Now()
		if slices.Contains(IGNORED_RESOURCES, evt.Metadata.Type) {
			return
		}

		if evt.Metadata.Old != nil && evt.Metadata.Old.Parent != "" {
			u.parents[evt.Metadata.URN] = evt.Metadata.Old.Parent
		}

		if evt.Metadata.New != nil && evt.Metadata.New.Parent != "" {
			u.parents[evt.Metadata.URN] = evt.Metadata.New.Parent
		}

		if evt.Metadata.Op == apitype.OpSame {
			return
		}

	case *apitype.ResOpFailedEvent:
		break

	case *apitype.ResOutputsEvent:
		if slices.Contains(IGNORED_RESOURCES, evt.Metadata.Type) {
			return
		}

		duration := time.Since(u.timing[evt.Metadata.URN]).Round(time.Millisecond)
		if evt.Metadata.Op == apitype.OpSame && u.mode == ProgressModeRefresh {
			u.printProgress(
				TEXT_SUCCESS,
				"Refreshed",
				duration,
				evt.Metadata.URN,
			)
			return
		}
		if evt.Metadata.Op == apitype.OpImport {
			u.printProgress(
				TEXT_SUCCESS,
				"Imported",
				duration,
				evt.Metadata.URN,
			)
		}
		if evt.Metadata.Op == apitype.OpCreate {
			u.printProgress(
				TEXT_SUCCESS,
				"Created",
				duration,
				evt.Metadata.URN,
			)
		}
		if evt.Metadata.Op == apitype.OpUpdate {
			u.printProgress(
				TEXT_SUCCESS,
				"Updated",
				duration,
				evt.Metadata.URN,
			)
		}
		if evt.Metadata.Op == apitype.OpDelete {
			u.printProgress(
				TEXT_DIM,
				"Deleted",
				duration,
				evt.Metadata.URN,
			)
		}
		if evt.Metadata.Op == apitype.OpDeleteReplaced {
			u.printProgress(
				TEXT_DIM,
				"Deleted",
				duration,
				evt.Metadata.URN,
			)
		}
		if evt.Metadata.Op == apitype.OpCreateReplacement {
			u.printProgress(
				TEXT_SUCCESS,
				"Created",
				duration,
				evt.Metadata.URN,
			)
		}
		if evt.Metadata.Op == apitype.OpReplace {
		}

	case *apitype.DiagnosticEvent:
		if evt.Severity == "error" {
			message := []string{u.FormatURN(evt.URN)}
			message = append(message, parseError(strings.TrimSpace(evt.Message))...)
			u.printEvent(TEXT_DANGER, "Error", message...)
		}

		if evt.Severity == "info" {
			for _, line := range strings.Split(strings.TrimRightFunc(ansi.Strip(evt.Message), unicode.IsSpace), "\n") {
				u.println(TEXT_DIM.Render(line))
			}
		}

		if evt.Severity == "info#err" {
			u.println(strings.TrimRightFunc(ansi.Strip(evt.Message), unicode.IsSpace))
		}

	case *apitype.ProgressEvent:
		if evt.Done && evt.Type == apitype.PluginDownload {
			splits := strings.Split(evt.ID, ":")
			u.printEvent(TEXT_INFO, "Info", "Downloaded provider "+splits[1])
		}

	case *project.CompleteEvent:
		u.complete = evt
		if evt.Old {
			break
		}

		u.blank()
		if len(evt.Errors) == 0 && evt.Finished {
			u.print(TEXT_SUCCESS_BOLD.Render(IconCheck))
			if len(u.timing) == 0 {
				if u.mode == ProgressModeRemove {
					u.print(TEXT_NORMAL_BOLD.Render("  No resources to remove"))
				} else {
					u.print(TEXT_NORMAL_BOLD.Render("  No changes"))
				}
			}
			if len(u.timing) > 0 {
				label := ""
				if u.mode == ProgressModeRemove {
					label = "Removed"
				}
				if u.mode == ProgressModeDeploy {
					label = "Complete"
				}
				if u.mode == ProgressModeRefresh {
					label = "Refreshed"
				}
				if u.mode == ProgressModeDiff {
					label = "Generated"
				}
				u.print(TEXT_NORMAL_BOLD.Render("  " + label + "    "))
			}
			u.println()
			if len(evt.Hints) > 0 {
				for _, k := range slices.Sorted(maps.Keys(evt.Hints)) {
					v := evt.Hints[k]
					splits := strings.Split(k, "::")
					u.println(
						TEXT_GRAY_BOLD.Render("   "),
						TEXT_GRAY_BOLD.Render(splits[len(splits)-1]+": "),
						TEXT_NORMAL.Render(v),
					)
				}
			}
			if len(evt.Outputs) > 0 {
				if len(evt.Hints) > 0 {
					u.println(TEXT_GRAY_BOLD.Render("   ---"))
				}
				for k, v := range evt.Outputs {
					u.println(
						TEXT_GRAY_BOLD.Render("   "),
						TEXT_GRAY_BOLD.Render(k+": "),
						TEXT_NORMAL.Render(fmt.Sprint(v)),
					)
				}
			}
		}
		if len(evt.Errors) == 0 && !evt.Finished {
			u.println(
				TEXT_DANGER_BOLD.Render(IconX),
				TEXT_NORMAL_BOLD.Render("  Interrupted    "),
			)
		}
		if len(evt.Errors) > 0 {
			u.println(
				TEXT_DANGER_BOLD.Render(IconX),
				TEXT_NORMAL_BOLD.Render("  Failed    "),
			)

			u.blank()
			for _, status := range evt.Errors {
				if status.URN != "" {
					u.println(TEXT_DANGER_BOLD.Render(u.FormatURN(status.URN)))
				}
				for _, line := range parseError(status.Message) {
					u.println(TEXT_NORMAL.Render(line))
				}
				for i, line := range status.Help {
					if i == 0 {
						u.println()
					}
					u.println(TEXT_NORMAL.Render(line))
				}

				importDiffs, ok := evt.ImportDiffs[status.URN]
				if ok {
					isSSTComponent := strings.Contains(status.URN, "::sst")
					if isSSTComponent {
						u.println(TEXT_NORMAL.Render("\n\nSet the following in your transform:"))
					}
					if !isSSTComponent {
						u.println(TEXT_NORMAL.Render("\n\nSet the following:"))
					}
					for _, diff := range importDiffs {
						oldValue, _ := json.MarshalIndent(diff.Old, "     ", "  ")
						newValue, _ := json.MarshalIndent(diff.New, "     ", "  ")
						if diff.Old == nil {
							oldValue = []byte("undefined")
						}
						if diff.New == nil {
							newValue = []byte("undefined")
						}
						oldStr := string(oldValue)
						newStr := string(newValue)
						isComplex := strings.Contains(oldStr, "\n") || strings.Contains(newStr, "\n")
						u.print(TEXT_NORMAL.Render("   - "))
						if isSSTComponent {
							if isComplex {
								u.println(TEXT_INFO.Render("`args." + string(diff.Input) + " = " + oldStr + ";`"))
								u.println(TEXT_DIM.Render("     Trying to set: " + newStr))
							} else {
								u.println(TEXT_INFO.Render("`args." + string(diff.Input) + " = " + oldStr + ";`"))
							}
						}
						if !isSSTComponent {
							if isComplex {
								u.println(TEXT_INFO.Render("`" + string(diff.Input) + ": " + oldStr + ",`"))
								u.println(TEXT_DIM.Render("     Trying to set: " + newStr))
							} else {
								u.println(TEXT_INFO.Render("`" + string(diff.Input) + ": " + oldStr + ",`"))
							}
						}
						u.blank()
					}
					u.println(TEXT_DIM.Render("   For more details, check: .sst/log/pulumi.log"))
				} else {
					u.blank()
				}
			}

		}
		u.blank()
	case *cloudflare.WorkerBuildEvent:
		if !u.matchFilter(evt.WorkerID) {
			return
		}
		if len(evt.Errors) > 0 {
			u.printEvent(TEXT_DANGER, "Build Error", u.functionName(evt.WorkerID)+" "+strings.Join(evt.Errors, "\n"))
			return
		}
		u.printEvent(TEXT_INFO, "Build", u.functionName(evt.WorkerID))
	case *cloudflare.WorkerUpdatedEvent:
		if !u.matchFilter(evt.WorkerID) {
			return
		}
		u.printEvent(TEXT_INFO, "Reload", u.functionName(evt.WorkerID))
	case *cloudflare.WorkerInvokedEvent:
		if !u.matchFilter(evt.WorkerID) {
			return
		}
		url, _ := url.Parse(evt.TailEvent.Event.Request.URL)
		u.printWorkerEvent(
			evt.WorkerID,
			evt.WorkerID,
			TEXT_NORMAL_BOLD.Render(fmt.Sprintf("%-11s", "Invoke")),
			u.functionName(evt.WorkerID)+" "+evt.TailEvent.Event.Request.Method+" "+url.Path,
		)
		for _, log := range evt.TailEvent.Logs {
			duration := time.UnixMilli(log.Timestamp).Sub(time.UnixMilli(evt.TailEvent.EventTimestamp))
			formattedDuration := fmt.Sprintf("%.9s", fmt.Sprintf("+%v", duration))

			line := []string{}
			for _, part := range log.Message {
				switch v := part.(type) {
				case string:
					line = append(line, v)
				case map[string]interface{}:
					data, _ := json.Marshal(v)
					line = append(line, string(data))
				}
			}

			for _, item := range strings.Split(strings.Join(line, " "), "\n") {
				u.printWorkerEvent(evt.WorkerID, evt.WorkerID, formattedDuration, item)
			}
		}
		u.printWorkerEvent(evt.WorkerID, evt.WorkerID, "Done", evt.TailEvent.Outcome)
	}

}

var Colors = []lipgloss.Style{
	lipgloss.NewStyle().Foreground(lipgloss.Color("13")),
	lipgloss.NewStyle().Foreground(lipgloss.Color("14")),
	lipgloss.NewStyle().Foreground(lipgloss.Color("2")),
	lipgloss.NewStyle().Foreground(lipgloss.Color("12")),
	// Fixed 256-color hues that stay clear of the red/yellow status colors and
	// keep at least 3:1 contrast on both black and white backgrounds.
	lipgloss.NewStyle().Foreground(lipgloss.Color("166")),
	lipgloss.NewStyle().Foreground(lipgloss.Color("134")),
	lipgloss.NewStyle().Foreground(lipgloss.Color("32")),
	lipgloss.NewStyle().Foreground(lipgloss.Color("169")),
}

func GetColor(input string) lipgloss.Style {
	hash := 0
	for _, c := range input {
		hash += int(c)
	}
	return Colors[hash%len(Colors)]
}

// workerColor hands out the next palette color in turn that no worker it
// keeps has, so workers seen together (concurrent cold starts) don't share a
// color while it keeps fewer than len(Colors). Past that, it takes the next in
// turn. GetColor's hash can collide with just two.
func (u *UI) workerColor(workerID string) lipgloss.Style {
	if style, ok := u.colors[workerID]; ok {
		return style
	}
	taken := map[lipgloss.TerminalColor]bool{}
	for _, style := range u.colors {
		taken[style.GetForeground()] = true
	}
	next := u.colorIndex % len(Colors)
	for i := range len(Colors) {
		candidate := (u.colorIndex + i) % len(Colors)
		if !taken[Colors[candidate].GetForeground()] {
			next = candidate
			break
		}
	}
	u.colorIndex = next + 1
	u.colors[workerID] = Colors[next]
	return Colors[next]
}

// forgetWorker drops what's kept for a worker that won't print again
func (u *UI) forgetWorker(workerID string) {
	delete(u.workerTime, workerID)
	delete(u.colors, workerID)
}

func (u *UI) functionName(functionID string) string {
	if u.complete == nil {
		return functionID
	}
	if fn, ok := u.complete.Functions[functionID]; ok && fn.Handler != "" {
		return strings.TrimPrefix(fn.Handler, "./")
	}
	return functionID
}

func (u *UI) printProgress(barColor lipgloss.Style, label string, duration time.Duration, urn string) {
	u.printEvent(barColor, label, withDuration(u.FormatURN(urn), duration))
}

// withDuration adds how long it took to the message, if it's over a second.
func withDuration(message string, duration time.Duration) string {
	if duration > time.Second {
		message += fmt.Sprintf(" (%.1fs)", duration.Seconds())
	}
	return message
}

// update says when the last check found a newer SST, once for the UI, as
// `sst dev` deploys again on each change
func (u *UI) update(version string) {
	if u.hasUpdate {
		return
	}
	newest, ok := global.NewerVersion(version)
	if !ok {
		return
	}
	u.hasUpdate = true
	u.printEvent(TEXT_INFO, "Info", fmt.Sprintf("SST %s is available. Run `sst upgrade` to update.", newest))
}

func (u *UI) printEvent(barColor lipgloss.Style, label string, message ...string) {
	u.print(barColor.Copy().Bold(true).Render("|  "))
	if label != "" {
		u.print(TEXT_DIM.Render(fmt.Sprint(fmt.Sprintf("%-11s", label), " ")))
	}
	if len(message) > 0 {
		u.print(TEXT_NORMAL.Render(message[0]))
	}
	u.println()
	for _, msg := range message[1:] {
		u.println(TEXT_NORMAL.Render(msg))
	}
}

// workerTagWidth is the widest name shown inside a worker line's [tag].
const workerTagWidth = 16

// workerTag formats a function, worker or task ID as a fixed-width tag.
// IDs that don't fit first lose the "Handler"/"Function" suffix SST adds to
// generated functions, then are shortened in the middle so both the component
// name and the route or subscriber suffix that tells siblings apart survive.
func workerTag(id string) string {
	name := []rune(id)
	if len(name) > workerTagWidth {
		for _, suffix := range []string{"Handler", "Function"} {
			if trimmed := strings.TrimSuffix(id, suffix); trimmed != id && trimmed != "" {
				name = []rune(trimmed)
				break
			}
		}
	}
	if len(name) > workerTagWidth {
		head := (workerTagWidth - 1) / 2
		tail := workerTagWidth - 1 - head
		name = []rune(string(name[:head]) + "…" + string(name[len(name)-tail:]))
	}
	return fmt.Sprintf("%-*s", workerTagWidth+2, "["+string(name)+"]")
}

// printWorkerEvent prints one line of a function, worker or task invocation.
// The bar is colored per worker and the tag names the source, so interleaved
// output stays attributable even without color (NO_COLOR, piped output,
// `sst dev --mode=mono`). Multi-line messages are split so every physical line
// carries the bar and tag.
func (u *UI) printWorkerEvent(workerID string, sourceID string, label string, message string) {
	prefix := u.workerColor(workerID).Copy().Bold(true).Render("|  " + workerTag(sourceID) + " ")
	for i, line := range strings.Split(strings.TrimRight(message, "\r\n"), "\n") {
		u.print(prefix)
		if label != "" && i == 0 {
			u.print(TEXT_DIM.Render(fmt.Sprint(fmt.Sprintf("%-11s", label), " ")))
		} else if label != "" {
			u.print(strings.Repeat(" ", 12))
		}
		u.println(TEXT_NORMAL.Render(strings.TrimSuffix(line, "\r")))
	}
}

func (u *UI) Destroy() {
	if u.footer != nil {
		u.footer.Destroy()
	}
	if u.log != nil {
		u.log.Close()
	}
}

// Distribution names a downstream build of the CLI, such as "sst-community".
// Upstream builds leave it empty. Set it at link time:
//
//	-ldflags "-X github.com/sst/sst/v3/cmd/sst/mosaic/ui.Distribution=sst-community"
var Distribution = ""

// Upstream is the SST release a downstream build is built on, such as
// "4.17.1", which `sst version` shows next to Distribution. Set it at link
// time like Distribution. It's empty in SST's own builds and in local ones.
var Upstream = ""

func (u *UI) header(version, app, stage string) {
	if u.hasHeader {
		return
	}
	if flag.SST_EXPERIMENTAL {
		version = version + " (experimental)"
	}
	if Distribution != "" {
		version = version + " (" + Distribution + ")"
	}
	u.println(
		TEXT_HIGHLIGHT_BOLD.Render("SST "+version),
		TEXT_GRAY.Render(" ready!"),
	)
	u.blank()
	u.println(
		TEXT_HIGHLIGHT_BOLD.Render("➜  "),
		TEXT_NORMAL_BOLD.Render(fmt.Sprintf("%-12s", "App:")),
		TEXT_GRAY.Render(app),
	)
	u.println(
		TEXT_NORMAL_BOLD.Render(fmt.Sprintf("   %-12s", "Stage:")),
		TEXT_GRAY.Render(stage),
	)

	u.blank()
	u.hasHeader = true
}

func (u *UI) FormatURN(urn string) string {
	if urn == "" {
		return ""
	}

	child := resource.URN(urn)
	name := child.Name()
	typeName := child.Type().DisplayName()
	splits := strings.SplitN(child.Name(), ".", 2)
	if len(splits) > 1 {
		name = splits[0]
		typeName = strings.ReplaceAll(splits[1], ".", ":")
	}
	result := name + " " + typeName

	for {
		parent := resource.URN(u.parents[string(child)])
		if parent == "" {
			break
		}
		if slices.Contains(IGNORED_RESOURCES, parent.Type().DisplayName()) {
			break
		}
		child = parent
	}
	if string(child) != urn {
		result = child.Name() + " " + child.Type().DisplayName() + " → " + result
	}
	return result
}

func Success(msg string) {
	fmt.Fprintln(os.Stderr, strings.TrimSpace(TEXT_SUCCESS_BOLD.Render(IconCheck)+"  "+TEXT_NORMAL.Render(msg)))
}

func Error(msg string) {
	fmt.Fprintln(os.Stderr, strings.TrimSpace(TEXT_DANGER_BOLD.Render(IconX)+"  "+TEXT_NORMAL.Render(msg)))
}

func (u *UI) matchFilter(id string) bool {
	if u.options.Filter == "" {
		return true
	}
	filter := strings.ToLower(u.options.Filter)
	if strings.Contains(strings.ToLower(id), filter) {
		return true
	}
	name := u.functionName(id)
	if strings.Contains(strings.ToLower(name), filter) {
		return true
	}
	return false
}
