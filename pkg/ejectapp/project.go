package ejectapp

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode"

	"github.com/pulumi/pulumi/sdk/v3/go/common/resource"
	"github.com/sst/sst/v3/pkg/eject"
)

// The project's own files, besides the module and the build, which the plan
// has
const (
	ProjectFile  = "Pulumi.yaml"
	PackageFile  = "package.json"
	TSConfigFile = "tsconfig.json"
	IndexFile    = "index.ts"
	IgnoreFile   = ".gitignore"
	// What's left to do by hand, as the eject printed it
	ManualFile = "EJECTED.md"
)

// What a stage's state has of a resource, for the project
type stateResource struct {
	URN    resource.URN `json:"urn"`
	ID     string       `json:"id"`
	Custom bool         `json:"custom"`
	// A read of what's in the cloud, with .get(), which a program that
	// doesn't read it any more only forgets
	External bool           `json:"external"`
	Type     string         `json:"type"`
	Parent   resource.URN   `json:"parent"`
	Provider string         `json:"provider"`
	Inputs   map[string]any `json:"inputs"`
	Outputs  map[string]any `json:"outputs"`
}

// providerURN is the provider it was made with, from the reference the state
// has, `<urn>::<id>`
func (r stateResource) providerURN() resource.URN {
	if i := strings.LastIndex(r.Provider, "::"); i >= 0 {
		return resource.URN(r.Provider[:i])
	}
	return ""
}

func readResources(shown []byte) ([]stateResource, error) {
	var parsed struct {
		Deployment struct {
			Resources []stateResource `json:"resources"`
		} `json:"deployment"`
	}
	if err := json.Unmarshal(shown, &parsed); err != nil {
		return nil, err
	}
	return parsed.Deployment.Resources, nil
}

// project works out each stage's provider config, and the project's files
func (e *Ejection) project() error {
	resources := map[string][]stateResource{}
	for _, sp := range e.Plan.Stacks {
		list, err := readResources(e.States[sp.Name])
		if err != nil {
			return fmt.Errorf("Could not read the state of the %q stage: %w", sp.Name, err)
		}
		resources[sp.Name] = list
		removed := map[resource.URN]bool{}
		for _, urn := range sp.Remove {
			removed[urn] = true
		}
		e.Config[sp.Name] = providerConfig(list, removed)
		if account := accountOf(list, removed); account.ID != "" {
			e.Accounts[sp.Name] = account
			e.Config[sp.Name] = append(e.Config[sp.Name], eject.Setting{Key: "aws:" + allowedAccounts, Value: account.value()})
		}
		e.Kept[sp.Name] = sp.Kept
	}
	versions, err := e.versions(resources)
	if err != nil {
		return err
	}
	outputs := e.outputs(resources)
	e.Outputs = outputs
	if e.Plan.Build != "" {
		// What nodeBuild() builds with
		versions["esbuild"] = esbuildVersion
	}
	pkg, err := packageJSON(e.Opts.App, versions)
	if err != nil {
		return err
	}
	e.Files = map[string]string{
		ProjectFile:  e.projectYAML(),
		PackageFile:  pkg,
		TSConfigFile: tsconfig,
		IndexFile:    e.index(outputs),
		IgnoreFile:   "/bin/\n/node_modules/\n/.sst-ejected/\n",
	}
	return nil
}

// providerConfig is what the stage's default providers were configured
// with, which SST set from the app's providers, as the stack's config: a
// default provider is configured from it, and gets what it had
func providerConfig(resources []stateResource, removed map[resource.URN]bool) []eject.Setting {
	var settings []eject.Setting
	for _, r := range resources {
		pkg, ok := strings.CutPrefix(r.Type, "pulumi:providers:")
		if !ok || pkg == "sst" || removed[r.URN] || !eject.IsDefaultProvider(r.URN, r.Parent) {
			continue
		}
		keys := make([]string, 0, len(r.Inputs))
		for key := range r.Inputs {
			// The plugin's version is the package's, and the rest are Pulumi's
			if key != "version" && !strings.HasPrefix(key, "__") {
				keys = append(keys, key)
			}
		}
		sort.Strings(keys)
		for _, key := range keys {
			value, secret := reveal(r.Inputs[key])
			text, ok := value.(string)
			if !ok {
				data, _ := json.Marshal(value)
				text = string(data)
			}
			settings = append(settings, eject.Setting{Key: pkg + ":" + key, Value: text, Secret: secret})
		}
	}
	return settings
}

// The key and value Pulumi marks a secret with in a state
const (
	secretSig      = "4dabf18193072939515e22adb298388d"
	secretSigValue = "1b47061264138c4ac30d75fd1eb44270"
)

// reveal is a value with its secret shown, and whether it was one
func reveal(value any) (any, bool) {
	m, ok := value.(map[string]any)
	if !ok || m[secretSig] != secretSigValue {
		return value, false
	}
	text, _ := m["plaintext"].(string)
	var shown any
	if json.Unmarshal([]byte(text), &shown) != nil {
		return text, true
	}
	return shown, true
}

// holdsSecret is whether a value has a secret somewhere in it
func holdsSecret(value any) bool {
	if _, secret := reveal(value); secret {
		return true
	}
	switch value := value.(type) {
	case map[string]any:
		for _, inner := range value {
			if holdsSecret(inner) {
				return true
			}
		}
	case []any:
		for _, inner := range value {
			if holdsSecret(inner) {
				return true
			}
		}
	}
	return false
}

// oneLine is a value's text for a comment, with what would end its line, and
// make the rest of it code, escaped
func oneLine(text string) string {
	if strings.IndexFunc(text, func(r rune) bool { return !unicode.IsPrint(r) }) < 0 {
		return text
	}
	return strconv.Quote(text)
}

// The version of esbuild nodeBuild() is written for
const esbuildVersion = "^0.25.0"

// What's imported from a package of a provider's, or Pulumi's own, and not a
// file or a module of Node.js's
var importPattern = regexp.MustCompile(`import \* as [A-Za-z0-9_$]+ from "((?:@[a-z0-9._-]+/)?[a-z0-9._-]+)"`)

// packages is the npm package of each provider in the app's config, by
// Pulumi's name for it, from SST's record of what it installed. Pulumi's name
// is in the package's own manifest.
func packages(root string) map[string]string {
	result := map[string]string{}
	data, err := os.ReadFile(filepath.Join(root, ".sst", "provider-lock.json"))
	if err != nil {
		return result
	}
	var lock []struct {
		Package string `json:"package"`
	}
	if json.Unmarshal(data, &lock) != nil {
		return result
	}
	for _, entry := range lock {
		name := entry.Package[strings.LastIndex(entry.Package, "/")+1:]
		var manifest struct {
			Pulumi struct {
				Name string `json:"name"`
			} `json:"pulumi"`
		}
		path := filepath.Join(root, ".sst", "platform", "node_modules", filepath.FromSlash(entry.Package), "package.json")
		if data, err := os.ReadFile(path); err == nil && json.Unmarshal(data, &manifest) == nil && manifest.Pulumi.Name != "" {
			name = manifest.Pulumi.Name
		}
		result[name] = entry.Package
	}
	return result
}

// versions is the version of each of Pulumi's packages the module and the
// build import, pinned to what the stages were deployed with: a provider's
// from its plugin's version in the states, as a default provider's name has
// it, and the rest from the packages SST's platform had
func (e *Ejection) versions(resources map[string][]stateResource) (map[string]string, error) {
	fromState := map[string]string{}
	stageOf := map[string]string{}
	for _, sp := range e.Plan.Stacks {
		for _, r := range resources[sp.Name] {
			pkg, ok := strings.CutPrefix(r.Type, "pulumi:providers:")
			if !ok || pkg == "sst" {
				continue
			}
			version, _ := r.Inputs["version"].(string)
			if version == "" {
				continue
			}
			name := e.from.Package(pkg)
			if other, ok := fromState[name]; ok && other != version {
				return nil, fmt.Errorf("The %q stage was deployed with %s %s, and the %q stage with %s. A Pulumi project has one version of each package: deploy every stage with the same version of SST first.", stageOf[name], name, other, sp.Name, version)
			}
			fromState[name] = version
			stageOf[name] = sp.Name
		}
	}
	platform, platformErr := platformVersions(e.Opts.Root)
	// What SST itself deploys with, and the app's providers
	known := map[string]bool{}
	for name := range platform {
		known[name] = true
	}
	for _, name := range e.from.Packages {
		known[name] = true
	}
	versions := map[string]string{}
	for _, match := range importPattern.FindAllStringSubmatch(e.Plan.Module+e.Plan.Build, -1) {
		name := match[1]
		if name == "fs" || name == "path" {
			continue
		}
		if !known[name] {
			return nil, fmt.Errorf("The app made resources with a provider whose package sst eject can't find: %s isn't in .sst/provider-lock.json. Add the provider to your sst.config.ts with sst add, deploy, then eject.", name)
		}
		if version, ok := fromState[name]; ok {
			versions[name] = version
			continue
		}
		if version, ok := platform[name]; ok {
			// Pinned as npm takes it, without the v Pulumi's own is written with
			versions[name] = strings.TrimPrefix(version, "v")
			continue
		}
		if platformErr != nil {
			return nil, fmt.Errorf("Could not read which version of %s SST deployed with, from .sst/platform/package.json: %w. Run sst install, then eject.", name, platformErr)
		}
		return nil, fmt.Errorf("Could not find which version of %s SST deployed with.", name)
	}
	return versions, nil
}

// platformVersions is the versions of the packages in the app's copy of
// SST's platform, which it was deployed with
func platformVersions(root string) (map[string]string, error) {
	data, err := os.ReadFile(filepath.Join(root, ".sst", "platform", "package.json"))
	if err != nil {
		return nil, err
	}
	var parsed struct {
		Dependencies map[string]string `json:"dependencies"`
	}
	if err := json.Unmarshal(data, &parsed); err != nil {
		return nil, err
	}
	return parsed.Dependencies, nil
}

// keptList is what the module doesn't make, in every stage, as "Name
// (type)", with the stages it's in when it isn't in all
func (e *Ejection) keptList() []string {
	var order []string
	in := map[string][]string{}
	for _, sp := range e.Plan.Stacks {
		for _, urn := range e.Kept[sp.Name] {
			line := fmt.Sprintf("%s (%s)", urn.Name(), urn.Type())
			if why := sp.KeptWhy[urn]; why != "" {
				line += ": " + why
			}
			if in[line] == nil {
				order = append(order, line)
			}
			in[line] = append(in[line], sp.Name)
		}
	}
	for i, line := range order {
		if len(in[line]) < len(e.Plan.Stacks) {
			order[i] = line + ", in " + strings.Join(in[line], ", ")
		}
	}
	return order
}

func (e *Ejection) stagesPhrase() string {
	quoted := make([]string, len(e.Opts.Stages))
	for i, stage := range e.Opts.Stages {
		quoted[i] = fmt.Sprintf("%q", stage)
	}
	if len(quoted) == 1 {
		return quoted[0] + " stage"
	}
	return strings.Join(quoted[:len(quoted)-1], ", ") + " and " + quoted[len(quoted)-1] + " stages"
}

func (e *Ejection) projectYAML() string {
	var b strings.Builder
	fmt.Fprintf(&b, "# Written by sst eject on %s, from the %s of the SST app %s.\n", e.Opts.Date, e.stagesPhrase(), e.Opts.App)
	b.WriteString("# The project's name is the app's, so each resource keeps its URN.\n")
	b.WriteString(projectYAML(e.Opts.App, e.Opts.Backend))
	return b.String()
}

// projectYAML is a Pulumi.yaml for the app's stacks in the backend
func projectYAML(app, backend string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "name: %s\n", yamlString(app))
	b.WriteString("runtime: nodejs\n")
	fmt.Fprintf(&b, "description: %s\n", yamlString(app+", ejected from SST"))
	if backend != "" {
		fmt.Fprintf(&b, "backend:\n  url: %s\n", yamlString(backend))
	}
	return b.String()
}

// yamlString is a string as YAML reads it, quoted where it has to be
func yamlString(value string) string {
	if regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._/-]*$`).MatchString(value) {
		return value
	}
	data, _ := json.Marshal(value)
	return string(data)
}

func packageJSON(app string, versions map[string]string) (string, error) {
	data, err := json.MarshalIndent(struct {
		Name            string            `json:"name"`
		Private         bool              `json:"private"`
		Main            string            `json:"main"`
		Dependencies    map[string]string `json:"dependencies"`
		DevDependencies map[string]string `json:"devDependencies"`
	}{
		Name:         app + "-pulumi",
		Private:      true,
		Main:         IndexFile,
		Dependencies: versions,
		// Pulumi runs the program with ts-node, which checks its types
		DevDependencies: map[string]string{"@types/node": "^22", "typescript": "^5"},
	}, "", "  ")
	return string(data) + "\n", err
}

const tsconfig = `{
  "compilerOptions": {
    "strict": true,
    "outDir": "bin",
    "target": "es2022",
    "module": "commonjs",
    "moduleResolution": "node",
    "sourceMap": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true
  },
  "files": ["index.ts"]
}
`

// output is one of the stack's outputs, which run() returned: its value in
// each stage, and how index.ts exports it, or "" where it can't
type output struct {
	Name   string
	Values map[string]any
	// Whether it's a secret in a stage, whose value isn't written
	Secret bool
	Export string
}

// outputs are the stack's outputs, as run() returned them, without SST's
// own, which start with _
func (e *Ejection) outputs(resources map[string][]stateResource) []output {
	byName := map[string]*output{}
	var names []string
	for _, sp := range e.Plan.Stacks {
		for _, r := range resources[sp.Name] {
			if r.Type != "pulumi:pulumi:Stack" {
				continue
			}
			for key, value := range r.Outputs {
				if strings.HasPrefix(key, "_") {
					continue
				}
				if byName[key] == nil {
					byName[key] = &output{Name: key, Values: map[string]any{}}
					names = append(names, key)
				}
				shown, secret := reveal(value)
				byName[key].Values[sp.Name] = shown
				byName[key].Secret = byName[key].Secret || secret || holdsSecret(shown)
			}
		}
	}
	sort.Strings(names)
	// What each part has, in each stage, by its key
	parts := map[string]map[string]stateResource{}
	for _, sp := range e.Plan.Stacks {
		parts[sp.Name] = map[string]stateResource{}
		for _, r := range resources[sp.Name] {
			if _, ok := e.Plan.Paths[eject.Key(r.URN)]; ok {
				parts[sp.Name][eject.Key(r.URN)] = r
			}
		}
	}
	var result []output
	for _, name := range names {
		o := byName[name]
		if identifierPattern.MatchString(name) && name != "default" {
			if ref, ok := e.reference(o, parts); ok {
				// The part's output may not be one, and run() made it one
				if o.Secret {
					ref = "pulumi.secret(" + ref + ")"
				}
				// One that can't be a constant's name there is exported as it
				as := name
				if reserved[name] {
					as = "output_" + name
				}
				export := "export const " + as
				if as != name {
					export = "const " + as
				}
				o.Export = fmt.Sprintf("%s = %s;", export, ref)
				// Only the stacks that returned it have it
				if len(o.Values) < len(e.Plan.Stacks) {
					var stages []string
					for _, sp := range e.Plan.Stacks {
						if _, ok := o.Values[sp.Name]; ok {
							stages = append(stages, fmt.Sprintf("%q", sp.Name))
						}
					}
					o.Export = fmt.Sprintf("%s = [%s].includes(pulumi.getStack())\n  ? %s\n  : undefined;", export, strings.Join(stages, ", "), ref)
				}
				if as != name {
					o.Export += fmt.Sprintf("\nexport { %s as %s };", as, name)
				}
			}
		}
		result = append(result, *o)
	}
	return result
}

// reserved are the names an exported constant can't have in index.ts:
// TypeScript's words, and what it declares itself. Pulumi takes a default
// export as all of the outputs, so one named default isn't exported.
var reserved = map[string]bool{}

func init() {
	for _, word := range strings.Fields("parts ejected pulumi require module exports arguments await break case catch class const continue debugger delete do else enum eval export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof undefined var void while with yield") {
		reserved[word] = true
	}
}

var identifierPattern = regexp.MustCompile(`^[A-Za-z_$][A-Za-z0-9_$]*$`)

// reference is how index.ts reads an output from the parts: a part's
// output with its value in every stage, or an object of them
func (e *Ejection) reference(o *output, parts map[string]map[string]stateResource) (string, bool) {
	var first any
	for _, sp := range e.Plan.Stacks {
		if value, ok := o.Values[sp.Name]; ok {
			first = value
			break
		}
	}
	if fields, ok := first.(map[string]any); ok && len(fields) > 0 {
		keys := make([]string, 0, len(fields))
		for key := range fields {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		var written []string
		for _, key := range keys {
			values := map[string]any{}
			for stage, value := range o.Values {
				object, ok := value.(map[string]any)
				if !ok {
					return "", false
				}
				values[stage] = object[key]
			}
			ref, ok := e.partOutput(key, values, o.Secret, parts)
			if !ok {
				return "", false
			}
			name := key
			if !identifierPattern.MatchString(key) {
				name = fmt.Sprintf("%q", key)
			}
			written = append(written, name+": "+ref)
		}
		return "{ " + strings.Join(written, ", ") + " }", true
	}
	return e.partOutput(o.Name, o.Values, o.Secret, parts)
}

// partOutput is the output of a part whose value is the one given in each
// stage, read from the parts, like parts.Api.function.arn. Where more than
// one has it, an output of the name given goes first, then a URL, an ARN
// and a name. Of a secret, only the whole: text around it would be part of
// the secret, written in the code.
func (e *Ejection) partOutput(name string, values map[string]any, secret bool, parts map[string]map[string]stateResource) (string, bool) {
	byStage := map[string]string{}
	for stage, value := range values {
		text, ok := value.(string)
		if !ok || text == "" {
			return "", false
		}
		byStage[stage] = text
	}
	// What a part has, in a stage: its outputs, its ID as id, and what's in
	// an output that's an object of strings, like a GraphQL API's uris, by
	// how it's read
	readsOf := func(r stateResource) map[string]string {
		result := map[string]string{}
		if r.Custom && r.ID != "" {
			result[".id"] = r.ID
		}
		for prop, value := range r.Outputs {
			if !identifierPattern.MatchString(prop) {
				continue
			}
			shown, _ := reveal(value)
			switch shown := shown.(type) {
			case string:
				result["."+prop] = shown
			case map[string]any:
				for key, inner := range shown {
					if text, ok := inner.(string); ok {
						result[fmt.Sprintf(".%s.apply((%s) => %s[%q])", prop, prop, prop, key)] = text
					}
				}
			}
		}
		return result
	}
	stages := make([]string, 0, len(byStage))
	for stage := range byStage {
		stages = append(stages, stage)
	}
	sort.Strings(stages)
	var found, suffixed []string
	for key, path := range e.Plan.Paths {
		r, ok := parts[stages[0]][key]
		if !ok {
			continue
		}
		for read, value := range readsOf(r) {
			// The same, or in the same text in every stage, like a URL with /
			// after it, or a domain with https:// before it
			at := strings.Index(byStage[stages[0]], value)
			if at < 0 || len(value) == 0 {
				continue
			}
			prefix := byStage[stages[0]][:at]
			suffix := byStage[stages[0]][at+len(value):]
			if secret && (prefix != "" || suffix != "") {
				continue
			}
			if len(prefix) > 10 || len(suffix) > 16 || ((prefix != "" || suffix != "") && len(value) < 12) {
				continue
			}
			same := true
			for _, stage := range stages[1:] {
				part, ok := parts[stage][key]
				if !ok || prefix+readsOf(part)[read]+suffix != byStage[stage] {
					same = false
					break
				}
			}
			if !same {
				continue
			}
			ref := "parts" + path + read
			if e.Plan.Conditional[key] {
				ref = "parts" + path + "!" + read
			}
			if prefix == "" && suffix == "" {
				found = append(found, ref)
			} else if !strings.Contains(read, ".apply(") {
				escape := strings.NewReplacer("\\", "\\\\", "`", "\\`", "${", "\\${").Replace
				suffixed = append(suffixed, "pulumi.interpolate`"+escape(prefix)+"${"+ref+"}"+escape(suffix)+"`")
			}
		}
	}
	if len(found) == 0 {
		found = suffixed
	}
	if len(found) == 0 {
		return "", false
	}
	rank := func(ref string) int {
		prop := strings.TrimSuffix(ref[strings.LastIndex(ref, ".")+1:], "`")
		for i, want := range []string{name, "url", "arn", "name", "id"} {
			if strings.EqualFold(prop, want) {
				return i
			}
		}
		return 5
	}
	sort.Slice(found, func(i, j int) bool {
		if rank(found[i]) != rank(found[j]) {
			return rank(found[i]) < rank(found[j])
		}
		if len(found[i]) != len(found[j]) {
			return len(found[i]) < len(found[j])
		}
		return found[i] < found[j]
	})
	return found[0], true
}

func (e *Ejection) index(outputs []output) string {
	own := e.keptList()
	var b strings.Builder
	fmt.Fprintf(&b, "// Written by sst eject on %s, from the %s of the SST app %s.\n", e.Opts.Date, e.stagesPhrase(), e.Opts.App)
	b.WriteString("// It's yours to change from here.\n")
	for _, o := range outputs {
		if strings.Contains(o.Export, "pulumi.") {
			b.WriteString("import * as pulumi from \"@pulumi/pulumi\";\n")
			break
		}
	}
	fmt.Fprintf(&b, "import { ejected } from \"./%s\";\n\n", strings.TrimSuffix(eject.ModuleFile, ".ts"))
	b.WriteString("// What SST's components made, by component, and what the app made itself\n")
	b.WriteString("const parts = ejected();\n")
	if len(own) > 0 {
		b.WriteString("\n// What sst eject couldn't write from the state, as it says, is protected in\n")
		b.WriteString("// the state, so a deploy that would delete it fails. Bring its code over from\n")
		b.WriteString("// sst.config.ts, then run `pulumi state unprotect <urn>` on each:\n")
		b.WriteString("//\n")
		for _, line := range own {
			fmt.Fprintf(&b, "//   %s\n", oneLine(line))
		}
	}
	if len(e.Plan.Takes) > 0 {
		b.WriteString("\n// ejected() takes what the app made itself that sst eject doesn't write, like\n")
		b.WriteString("// a provider: bring it over from sst.config.ts, and give it to ejected():\n")
		for _, take := range e.Plan.Takes {
			fmt.Fprintf(&b, "//   %s\n", oneLine(take))
		}
	}
	var exported, left []output
	for _, o := range outputs {
		if o.Export != "" {
			exported = append(exported, o)
		} else {
			left = append(left, o)
		}
	}
	if len(exported) > 0 {
		b.WriteString("\n// What the app's run() returned, the stack's outputs, read from the parts\n")
		for _, o := range exported {
			b.WriteString(o.Export + "\n")
		}
	}
	if len(left) > 0 {
		b.WriteString("\n// The app's run() also returned these, which no part has as an output. They\n")
		b.WriteString("// were the stack's outputs: export what you need, worked out from the parts\n")
		b.WriteString("// as run() did, by stage:\n")
		b.WriteString("//\n")
		for _, o := range left {
			if o.Secret {
				fmt.Fprintf(&b, "//   %s, a secret\n", oneLine(o.Name))
				continue
			}
			fmt.Fprintf(&b, "//   %s\n", oneLine(o.Name))
			for _, sp := range e.Plan.Stacks {
				value, ok := o.Values[sp.Name]
				if !ok {
					continue
				}
				text, isText := value.(string)
				if !isText {
					data, _ := json.Marshal(value)
					text = string(data)
				}
				if len(text) > 60 {
					text = text[:57] + "..."
				}
				fmt.Fprintf(&b, "//     %s: %s\n", sp.Name, oneLine(text))
			}
		}
	}
	return b.String()
}
