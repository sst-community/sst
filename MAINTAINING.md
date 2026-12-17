# Maintaining sst-community

This is for maintainers and the agents working with them: how SST's releases are merged, how the fork is versioned and released, how the docs site is published, and who can merge. [CONTRIBUTING.md](CONTRIBUTING.md) is the guide for sending a change.

## Branches

- **`main`** is the 4.x line: an SST release plus the fork's commits. It is shared history. Merge SST into it. Never rebase it or force-push it.
- **`v5`** is the fork's own major version, a rewrite of the components. It releases as 5.x and doesn't follow SST's numbering. Its plans and progress are in `docs/plans/` on that branch. For now it's released only as pre-releases, such as `v5.0.0-beta.1`; see [Pre-releases of v5](#pre-releases-of-v5).

**Both lines run one engine**: `cmd`, `pkg`, `internal` and `go.mod`, and a few platform files, listed in `platform/test/components/shared.test.ts`. Change them on `main`, and `v5` gets them when `main` is merged into it. What only SST 4's components need is in `pkg/sst4`. Each platform says which it is in `sst` in `platform/package.json`: `main`'s speaks contract 0 and `v5`'s contract 1. A merge of `main` into `v5` keeps `v5`'s `sst`, and a CLI refuses a platform whose `sst` has no `contract`.

`git log upstream/v<the SST release main is on>..main --first-parent` lists every commit the fork adds.

## Your clone

SST's repo is the `upstream` remote. Its tags are fetched under `upstream/`, because plain `v*` tags are the fork's own releases:

```bash
git remote add upstream https://github.com/anomalyco/sst.git
git remote set-url --push upstream DISABLED-do-not-push-to-upstream
git config remote.upstream.tagOpt --no-tags
git config --add remote.upstream.fetch '+refs/tags/*:refs/tags/upstream/*'
git fetch upstream
```

Never run `git push --tags` or `git push --mirror`. A pushed `vX.Y.Z` tag is a release.

## Merging an SST release

`.github/workflows/upstream.yml` runs every Monday. When SST's newest release isn't merged into `main`, it opens an issue titled "Upstream release vX.Y.Z" with the releases and commits involved, the files that conflict, the next fork version, and the commands. Closing the issue skips that release. To run it by hand:

```bash
gh workflow run upstream.yml --repo sst-community/sst
```

It opens an issue and not a pull request because the workflow's token can't push SST's workflow changes.

To merge:

```bash
git fetch upstream
git switch main
git merge upstream/v<new>
```

- Merge release tags, not `upstream/dev`, unless you're cherry-picking one fix.
- Use a merge commit. A rebase or a squash breaks the shared history.
- `.github/scripts/upstream-release.sh` is what the workflow runs. `BASE=upstream/v4.17.0 .github/scripts/upstream-release.sh` tries it locally against an older release.

### Conflicts in `www/`

SST edits `www/astro.config.mjs` often, mostly the sidebar. The fork's edits there are:

- `site` and `base`
- no `astro-sst` adapter
- the title and favicon, and the `head` tags for the Apple touch icon and the link preview image
- `social` and `editLink`
- the Kapa script removed from `head`
- the redirects
- the `forkLinks` rehype plugin

The fork also edits `www/config.ts` (`fork`, `forkDiscord`), the Head, Header, HeaderLinks, Footer, Hero and TestimonialWall components, `index.mdx`, the install commands in `docs/index.mdx` and `docs/reference/sdk.mdx`, and the adapter steps in the Astro and SvelteKit guides, `docs/start/aws/astro.mdx` and `svelte.mdx`.

## Versions

The fork numbers its own releases, with semver, because it moves faster than SST. Up to 4.17.2 the numbers followed SST's. From here they're the fork's own, so the fork's 4.18.0 won't be SST's 4.18.0. Each release says which SST release it's built on.

| What's in the release | Version |
|---|---|
| Only fixes and changes users can't call, from the fork or a merged SST patch release | The next patch |
| Something new users can use (a component, arg, output, `nodes` member, CLI command or flag, or SDK function), or a merged SST minor release | The next minor |
| A new minimum requirement: a newer Node.js, Bun, Go or Python, a newer Pulumi or provider, a newer framework version, or a permission the deploy role didn't need before | The next minor, listed first in the release notes, under Breaking changes |
| Any other breaking change: an arg, output, component or CLI flag removed or renamed, a default changed, or existing resources replaced | `main` doesn't take them for now |

- Count up from the fork's newest release on `main`. Never reuse a number or go back.
- **`.github/scripts/next-version.sh` works it out.** Run it on an up-to-date `main`. It takes the highest `semver:` label of the pull requests merged since the last release, and the SST release merged since then, if any. It lists what it didn't count: pull requests without the label, and commits pushed straight to `main`. Check those by hand.
- **The automatic review sets the `semver:` label** on each pull request (see [Who can merge and release](#who-can-merge-and-release)). Correct it before merging when it's wrong.
- **`sst version` names the SST release**, as `sst 4.18.0 (sst-community, built on SST 4.17.1)`. `release.yml` finds the newest SST tag in the release's history and `.goreleaser.yml` passes it in as `ui.Upstream`. Release notes name it too.
- Use plain `X.Y.Z`. A version with a suffix, such as `5.0.0-alpha.1`, is a pre-release (see [Pre-releases of v5](#pre-releases-of-v5)), and npm ignores `+build` metadata. Nothing compares the CLI's version with SST's, so the fork's numbers don't have to match SST's.

## Releasing

1. Run `.github/scripts/next-version.sh` on an up-to-date `main` for the version (see [Versions](#versions)).
2. Write `.github/release-notes/vX.Y.Z.md`, starting from the lines `next-version.sh` prints from the automatic review's drafts. Name the SST release it includes, and link each pull request users would notice. **If anything changes what users need** (a pull request labelled `breaking`, or a new minimum requirement in a merged SST release), the notes open with a `### ⚠️ Breaking changes` section, before Fixes, and each item says what users have to do. It's first so it's what the GitHub release, the Discord post and anyone skimming see first. Keep `### Install` as the last section: the Discord post leaves out everything from that heading on.
3. Run `next-version.sh` again. It lists the pull requests in the release that the notes don't link.
4. Push the `vX.Y.Z` tag on a commit that's on `main`. Only an admin or a member of the `releasers` team can.

`release.yml` then:

- stops if an adapter in `packages/` has never been published to npm, before anything is released
- builds the CLI with goreleaser and creates the GitHub release, using your notes in place of a generated changelog. On `v5` the release also has `pulumi-resource-sst-v<version>-<os>-<arch>.tar.gz` for each platform: the same binary as the provider SST's own resources run on, which Pulumi downloads for a program that uses SST's components without SST's CLI
- pushes the `bridge-task` image, which `sst.aws.Task` runs in `sst dev`, to `ghcr.io/sst-community/sst/bridge-task`
- publishes `@sst-community/sst` and a `@sst-community/sst-<os>-<cpu>` package for each platform to npm
- publishes each adapter in `packages/`, `@sst-community/svelte-kit-sst` and `@sst-community/astro-sst`, when the version in its `package.json` isn't on npm yet
- posts the notes to the Discord announcements channel
- then, in a job of its own, starts the docs workflow on `main`, so the docs site's changelog lists the release

Things to know:

- **A release that fails partway is finished with "Re-run failed jobs".** The job checks what's already out and skips it: the GitHub release once it's published, `@sst-community/sst` and each platform package already on npm, and each adapter already on npm. If the GitHub release is out but npm doesn't have the CLI, it builds the binaries again for npm without publishing. The Discord post goes out at the end, as usual. A re-run uses the `release.yml` of the tagged commit, so this works for tags from v4.18.2 on. The adapters publish with `--loglevel verbose`, so a refused publish shows npm's trusted-publishing steps; v4.18.1's `svelte-kit-sst` 3.0.1 was refused with a 404 although its trusted publisher was set up, and was published by hand.
- **The release job runs in the `release` environment.** Only `v*` tags can use it, and only admins and the `releasers` team can push those. Keep what a release needs in that environment and not on the repo: anyone with Write access can push a branch, and a workflow on a branch can read repo secrets and ask for an npm token.
- **npm publishing has no token.** It uses trusted publishing. Each package has to exist on npm with a trusted publisher for this repo's `release.yml` in the `release` environment. For a new package: `npm trust github <package> --repo sst-community/sst --file release.yml --env release --allow-publish` (npm 11.15 or later).
- **Releases are immutable**, every one after 4.17.2. Once a release is published, its files and its tag can't be changed, so `install` and `sst upgrade` download what the release built. goreleaser uploads to a draft and publishes it last. A release can still be deleted, and its tag name can't be used again.
- **The package is renamed at publish time.** `sdk/js/package.json` stays named `sst`, and `sdk/js/scripts/release.ts` publishes it as `@sst-community/sst`. Renaming it in the repo changes `bun.lockb` and breaks `bun install --frozen-lockfile`.
- **Users install it under the name `sst`**, as `sst@npm:@sst-community/sst`, so `import ... from "sst"` keeps working. `sst upgrade` and `sst init` write that alias. `pkg/global/distribution.go` holds the release repo and the package name.
- **The adapters have their own versions.** To release one, bump the version in its `packages/<adapter>/package.json` (`npm version <x.y.z> --no-git-tag-version` there, which updates the lockfile too) and add a `CHANGELOG.md` entry; the next release tag publishes it. A version with a suffix, such as `3.1.0-alpha.0`, goes out under the `next` tag instead of `latest`. Users install them under SST's names, as `svelte-kit-sst@npm:@sst-community/svelte-kit-sst` and `astro-sst@npm:@sst-community/astro-sst`, and `sst init` writes those aliases (`CommunityPackages` in `pkg/global/distribution.go`).
- **A new adapter is published by hand first.** Trusted publishing can't create a package, so publish its first version from your machine (`npm publish --access public` in its folder) and add the trusted publisher. Do it before the release whose CLI maps the name in `CommunityPackages`: `sst init` looks up the package's latest version and fails if it isn't on npm.
- **The container image has to be public.** GitHub may create the `sst/bridge-task` package as private on its first push. Until it's public, `sst dev` can't start a Task.
- **The environment doesn't cover the image.** A workflow on any branch can push `bridge-task:latest` with its own `GITHUB_TOKEN`, and `sst dev` runs whatever that tag points at. Every committer is a releaser today, so this gives nobody more than a release tag already does. Before adding a committer who isn't a releaser, have the release build the CLI with the digest of the image it pushed, so that a later push to the tag can't change what a released CLI runs.
- **The Discord webhook** is the `DISCORD_WEBHOOK_URL` secret of the `release` environment. Without it the step is skipped. `.github/scripts/announce-release.sh` is the script.
- **The provider's archives are named as Pulumi looks for them** (v5). A stack deployed by plain Pulumi keeps the version and this repo's releases in its state, and `pulumi destroy` downloads the plugin from there, so don't rename them or leave them out of a release. `release.ts` leaves the plugin's binaries out of the npm packages.
- **Fork builds are labelled.** `.goreleaser.yml` sets `ui.Distribution=sst-community`, which `sst version` and the `sst dev` banner show, and `ui.Upstream` to the SST release the build is on, which `sst version` shows. Keep both out of `main.version`.

### Pre-releases of v5

v5 goes out as pre-releases from the `v5` branch, to npm and GitHub, without changing what 4.x users get. Only `v5`'s `release.yml` runs for a tag with a suffix; `main`'s doesn't.

1. Write `.github/release-notes/v5.0.0-beta.N.md`. Without it, the GitHub release lists every commit since the newest tag in `v5`'s history.
2. Check it against [the 5.0 goals](docs/plans/v5-rewrite/goals.md), and name any goal the release doesn't meet under Known issues in the notes.
3. Push the tag on a commit that's on `v5`: `v5.0.0-beta.1`, then `v5.0.0-beta.2`, and so on. Count up, and never reuse a number. The alphas, `v5.0.0-alpha.1` and `v5.0.0-alpha.2`, were the proof of concept; the 5.0 rewrite's pre-releases are betas.

For a tag with a suffix, `release.yml`:

- publishes `@sst-community/sst` and its platform packages to npm under the `next-experimental` tag, leaving `latest` on 4.x
- creates the GitHub release marked as a pre-release, which GitHub never makes the latest release, so the `install` script and `sst upgrade` on 4.x don't see it
- builds the `bridge-task` image without pushing it, as every release's `sst dev` runs `bridge-task:latest`
- doesn't publish the adapters or post to Discord

Things to know:

- **A 5.x tag without a suffix stops.** Before it builds anything, `release.yml` on `v5` fails a version whose major is newer than npm's `latest`, such as `v5.0.0` while 4.x is out. To release 5.0.0, remove the "Check the version" step in the commit you tag.
- **Users install a pre-release** with `npm install sst@npm:@sst-community/sst@next-experimental`, or install the CLI alone with `curl -fsSL https://raw.githubusercontent.com/sst-community/sst/main/install | VERSION=5.0.0-beta.1 bash`, which replaces their global CLI. A pre-release's `sst upgrade` moves to the newest 5.x version, pre-releases included, and its `sst init` writes that version.
- **A pre-release meets an app's `version` rule when its release would**, from `5.0.0-alpha.2` on: `">= 4"` and `"5.x"` allow it, and `"4.x"` doesn't. `5.0.0-alpha.1` only meets a rule that names a pre-release, such as `">= 5.0.0-0"`.
- **`release.yml`, `.goreleaser.yml` and `sdk/js/scripts/release.ts` differ between `main` and `v5`.** When merging `main` into `v5` conflicts in one of them, keep `v5`'s pre-release changes.

## Building it yourself

```bash
bun install --frozen-lockfile
cd platform && bun run build && cd ..
go build -ldflags "-X main.version=<version> -X github.com/sst/sst/v3/cmd/sst/mosaic/ui.Distribution=sst-community" -o dist/sst ./cmd/sst
```

- Bun 1.1.x can't read the lockfile. Use a current one.
- `platform/scripts/build` ends with a Docker build of the `bridge-task` image. The steps before it are enough for a local CLI.
- Run `./dist/sst version` from outside the repo. Inside it, the binary hands off to the `sst` in `node_modules`.
- `.gitignore` matches `cmd/sst`. Stage changes there with `git add -u`, not by path.

### A component package's repo on a dev build (v5)

In v5 the `sst` package carries SST's components, which a component package's repo builds and tests against. A dev build has no published package, so pack one from the repo:

```bash
cd platform && bun run build && cd ..   # the steps before its Docker build are enough
cd sdk/js && bun run build && bun ./scripts/platform.ts <folder> && cd ../..
# in the package's repo
npm install -D <folder>/sst-0.0.0.tgz
```

- After a change to the platform, build it, pack again and install the tarball again. Install a tarball, not a link to `sdk/js`: through a link, SST's components would load Pulumi and the providers from this repo's `node_modules` instead of the package repo's.
- The pack stops if one of the package's exports doesn't load in plain Node.
- An app doesn't use these: its deploy bundles the copy of the platform in `.sst/platform`.

### A plain Pulumi program on a dev build (v5)

SST's components also run in a Pulumi program that Pulumi runs on its own, with no SST command (`docs/plans/thin-layer/`). On a dev build, pack and install the package as above, then give Pulumi the binary twice: to build functions, and as the provider SST's own resources run on, which a release would download.

```bash
export SST_BIN_PATH=<this repo>/dist/sst5
pulumi plugin install resource sst 0.0.0 --file "$SST_BIN_PATH"
```

- `0.0.0` is the packed package's version, which SST's resources ask for. Install the binary again after rebuilding it.
- Pulumi warns that the plugin "is expected to have version >=0.0.0, but has" none: a dev build's version isn't semver, so it reports none. A release's reports its own.

## The public API (v5)

What a component package builds on holds still for all of 5.x: `sst/components`, its groups (`sst/components/aws`, `sst/components/cloudflare` and `sst/components/vercel`), and `sst/testing`. Adding to it is fine in a minor. Removing an export, or changing what one takes or gives, waits for a major version. Until 5.0.0, a pre-release can still break it, and its notes say so. The program contract between the CLI and the platform has a version of its own (`ContractVersion` in `pkg/project/report.go`).

- **`platform/api/` has a report of each entry point,** made by [API Extractor](https://api-extractor.com/) from the platform's types (`platform/scripts/api.ts`). `check.yml` fails when the API changes and its report doesn't. After a change that's meant, run `bun run api:update` in `platform/` and commit the reports with it.
- **The report's diff is what to review.** A line removed, or a type that takes less or gives more than it did, breaks a package. A line added doesn't.
- **A type a package can't import is in the report too,** like a component's parts (`parts_5`), so a change to it shows. API Extractor numbers a name used twice (`Queue_2` is Pulumi's), so adding one can renumber others: that's a rename in the report, not a change to the API. Export a type only when a package has to name it, since each export is more to hold still.
- **`@internal` keeps something off the docs site,** not out of the API: it's in the report, as apps use some of it.
- **A Pulumi or provider update can change the reports,** which import the providers' types by file. Update them with it.

## Updating Pulumi and the providers

The versions are pinned in two places: the `@pulumi/*` packages in `platform/package.json`, and `pulumi/pkg/v3` and `pulumi/sdk/v3` in `go.mod`.

```bash
go get github.com/pulumi/pulumi/pkg/v3@v<new> github.com/pulumi/pulumi/sdk/v3@v<new>
go mod tidy
# edit the versions in platform/package.json, then
bun install
```

- **`@pulumi/pulumi` and the two Go modules are one version.** The CLI downloads the Pulumi binary of its Go SDK's version (`pkg/global/pulumi.go`) and writes that same version into an app's `.sst/platform/package.json` (`pkg/project/install.go`).
- **A newer Pulumi can raise the `go` line in `go.mod`.** CI installs the newest Go, so the workflows don't change.
- **Leave `platform/bun.lockb` alone.** Only the root `bun.lockb` changes, as in SST's own bumps.
- **Typecheck first.** A provider can change its types within a major version, and `cd platform && bun tsc --noEmit` is where that shows.
- **Check the Node version `@pulumi/pulumi` needs** (`npm view @pulumi/pulumi@<new> engines`). The user's own `node` runs their config. Since 3.249 it has to be Node 22 or later. A change there goes in the release notes.
- **An app that doesn't pin a provider's version gets the one in `platform/package.json`.** An existing app moves to it on the first deploy after the CLI is upgraded. `sst diff` shows that as the provider entries being replaced, and it should show nothing else.
- **A docker-build update can rebuild every image once.** docker-build is built on pulumi-go-provider, which replaces its provider on any config change except `version` ([pulumi-go-provider#409](https://github.com/pulumi/pulumi-go-provider/issues/409)) and stores its own version in that config. When that version changes, every image SST builds is rebuilt on the next deploy, and each Service, Task or container Function using one is redeployed. Say so in the release notes.

### Testing a bump

The tests run without a real provider, so deploy an app with a site, a database, and a Service whose image is built from a Dockerfile:

1. Deploy it with the current release.
2. Switch to the new build and run `sst diff`. Only the provider entries should change.
3. Deploy, call what it deployed, and run `sst diff` again. It should say no changes.
4. Run `sst dev --mode=basic` and invoke a function. This is what exercises the bridge, which is built with the new Go modules.
5. Roll back: run `sst diff` and deploy with the current release. It should read the state the new build wrote and change only the provider entries.
6. Remove it, then deploy it from scratch with the new build and remove it again.

**A build replaces the installed Pulumi.** Every command, `sst version` included, checks the Pulumi binary in the `sst/bin` folder of your user config directory and downloads its own version when that differs. So a test build swaps the binary your installed CLI uses, and so does the docs build, which runs `go run ../cmd/sst`. Run the test build with `HOME` set to an empty folder, and `XDG_CONFIG_HOME` and `XDG_CACHE_HOME` unset on Linux, and it installs Pulumi, Bun and the provider plugins there instead. It then can't read `~/.aws`, so give it credentials as environment variables. To put the binary back, run your installed CLI once.

**Run the journaling backend's tests with the new Pulumi CLI installed.** The end-to-end tests in `pkg/journal` run the Pulumi binary in the `sst/bin` folder against the backend, and skip unless it's the version the Go modules pin. CI has no Pulumi CLI, so it skips them: run them on your machine, after any command of the new build has installed its Pulumi. They also need the `random` provider that `randomPlugin` in `pkg/journal/journal_test.go` names, in the `sst/plugins` folder of your user cache directory, which is SST's `PULUMI_HOME` (`$XDG_CACHE_HOME` or `~/.cache` on Linux, `~/Library/Caches` on macOS, `%LocalAppData%` on Windows): `PULUMI_HOME=<your user cache directory>/sst <your user config directory>/sst/bin/pulumi plugin install resource random <its version>`. Then run `go test -count=1 -v ./pkg/journal/` and check that no test was skipped.

## The docs site

`www/` is published to GitHub Pages at https://sst-community.github.io/sst/ by `.github/workflows/docs.yml`. It runs on a push to `main` or `v5` that touches `www/`, `platform/src/`, `cmd/sst/` or `examples/`, and after each release.

- **Each major version of SST has its docs, built from its own branch:** SST 4 from `main` at `/sst/`, and SST 5 from `v5` at `/sst/v5/`. `www/src/versions.mjs` lists them, and its `current` line says which one a branch is: it's the one line that differs between them, so when merging `main` into `v5`, keep `v5`'s. The header's switcher opens the same page in the other version, or its docs home when it has no such page. A pre-release's pages have a banner and ask search engines to leave them out.
- **Pages deploys only from `main`, and each deploy replaces the whole site.** So `docs.yml` on `main` builds every version `versions.mjs` lists, each from its branch, checks the branch says it's that version, and deploys them together. A push to `v5` starts that run on `main`.

- **The changelog is made when the site is built**, by `www/generate.ts`, from the fork's GitHub releases of that version's major and, after them, SST's own from before the fork's first. A pre-release version's changelog lists its pre-releases; the others don't. Each release's notes are shown up to their `### Install` heading. A release made by `release.yml` doesn't start other workflows, so its `docs` job starts this one once the release is out.
- **Each version lives under its path**, `/sst` or `/sst/v5`. `www/src/fork-links.mjs` adds it to root-relative links in Markdown and MDX, leaves a link already under another version's path alone, and points links to the repo's files on `main` at the version's branch. Components, redirects, favicons and hero actions add the base themselves.
- **SST's own pages aren't published.** The workflow deletes SST's blog, about and legal pages before it builds. The repo keeps them, and links to them go to sst.dev.
- **The home page is `www/src/components/ForkLanding.astro`**, which `Hero.astro` renders for the site root. It names no versions and no fixes, so a release doesn't need an edit there. What a release changes goes in its notes.
- **The logo is in `www/public/brand/`**, so the site also publishes it, under `/sst/brand/`. `mark.svg` is the source. Made from it: `github-avatar.png` (the org's profile picture), `discord-icon.png` (the Discord server's icon), `social-preview.png` (the repo's social preview, and the image a shared docs link shows, as `og:image`) and `apple-touch-icon.png`. The mark is the site's favicon. Its colors are the site's: navy `#1a1a2e`, blue `#63a0ba` for SST and marigold `#e8b949` for the fork.
- **Two Discord links.** `forkDiscord` in `www/config.ts` is this project's server. `discord` stays SST's, because the migration guides send readers to channels there.

## Who can merge and release

Four rulesets on the repo set this. Admins bypass all but `v5`. The `releasers` team bypasses `Release tags`, and `main` and `v5 changes` when they merge a pull request.

- **`Release tags`:** only an admin or a member of `releasers` can create, move or delete a `v*` tag.
- **`main`:** a change needs a pull request, an approval from someone other than its author, and a passing `check` run. The approval has to cover the latest push. Force-pushes and deletion are blocked. An admin pushes a merge of an SST release directly.
- **`v5`:** the branch can't be deleted, by anyone. Merged branches are deleted automatically, and this keeps `v5` when it's merged into `main`. To delete it on purpose, remove the ruleset first.
- **`v5 changes`:** `main`'s rules for `v5`: a pull request, an approval from someone other than its author that covers the latest push, a passing `check` run, and no force-pushes. It's a ruleset of its own so that no one can bypass `v5`'s deletion rule. An admin pushes to `v5` directly, as to `main`.

Also:

- **`.github/CODEOWNERS`** makes the `committers` team the owner of every file, so every pull request needs a committer's approval, unless an admin or a releaser merges it. Below that, it lists the files that decide what's built, released and run when the package is installed; a pull request that touches one needs its owner's review instead. When you add such a file, add it there.
- **An automatic review runs first** on every pull request to `main` or `v5` that isn't a draft, and again on each push or edit to its title or description. `.github/workflows/review.yml` posts one comment, kept up to date, with:
  - a `risk: low`, `risk: medium` or `risk: high` label, from the paths changed (`.github/scripts/review-prepare.sh` has the rules)
  - checks that don't need a model: the title, no edits to generated docs, no version changes, a `Closes` line (or `Refs`, for an issue the change doesn't fix) for each SST issue the description links, and a description that says how a change to code was tested
  - a review by opencode, following `.github/review/prompt.md`. `.github/scripts/review-run.sh` picks the model: DeepSeek V4.1 Flash Free and then GLM-5.3-Flash Free for a diff under 15 KB, GLM-5.3-Flash Free for a larger one, and GLM-5.3-Flash on the OpenCode Go plan of `OPENCODE_API_KEY`, a paid model, when no free model wrote a review
  - a `semver: patch`, `semver: minor` or `semver: major` label, from the review's Version section. A run whose review has no version leaves the label as it was.
  - a drafted line for the release notes, which `next-version.sh` prints at release time. A change that alters what users need, such as a new minimum requirement, starts with "Breaking:" and gets a `breaking` label. Add or remove the label by hand when the review gets it wrong: `next-version.sh` goes by the label.
  - for a pull request that carries a fix from SST, whether SST's pull request is still open or merged. Once SST merges it, the fix comes with SST's next release, so the fork's copy may not be needed.

  The comment opens with a table (result, risk, version, checks, and upstream when there is one) and puts blocking findings above suggestions, each linked to its line. `.github/scripts/review-comment.py` builds it from the model's output; `review-post.sh` posts it, sets the labels and the status.

  It sets a `review` status: failure when a check fails, the review tags a finding `[blocking]`, or the version is `major` on a pull request to `main`, which doesn't take breaking changes for now. `v5` does until 5.0.0, so there a `major` only gets the release note's warning. The prompt lists what counts as blocking (bugs, security, docs made wrong, a doc comment not updated, replaced resources); everything else is a `[suggestion]`, and the script, not the model, turns the tags into the status, so the verdict holds steady between runs. A finding that depends on what AWS or another outside service accepts is a `[suggestion]` too, since the model can't read their docs. The model runs at temperature 0, as the `review` agent in `opencode.json`, with 60 tool calls (`steps`). A review that runs out of them before it writes its findings says so, with what it did write folded away, and nothing in it counts. Pick up the pull requests where it passes, or where the author has answered it. The status isn't required, so you can merge over it when the review is wrong. If no model writes a review, the comment says so and the checks still run. When a free model is down or its free period ends, change the list in `review-run.sh`. `opencode models opencode --refresh` lists them: without `--refresh`, it lists what its cache had, which can be models since retired. The workflow refreshes the list before the review, so a model newer than the pinned `opencode` (`OPENCODE`) is found. Free models differ a lot at finding a bug without raising false ones, so before switching, try the new one on a pull request with a known bug in it and on one without. `.github/scripts/review-prepare.sh` makes the review's input (it needs `GH_TOKEN`, `GH_REPO`, `PR` and `OUT`), and the workflow's `opencode run` line, run from a checkout of the branch the pull request targets with `OPENCODE_CONFIG=.github/review/opencode.json`, reviews it.
- **An Actions policy lets the automatic review run.** GitHub blocks `pull_request_target` by default in public repositories from 2026-12-02, unless a policy allows it. The repo's policy "Automatic review on pull_request_target" (Settings → Actions → Policies) allows it for `.github/workflows/review.yml` only. A new workflow on `pull_request_target` needs a policy too.
- **The automatic review is safe for forks because nothing from the pull request runs.** It uses `pull_request_target`, which runs the workflow from `main` with a token that can comment. It checks out only the branch the pull request targets, `main` or `v5`, fetches the diff as text, and gives opencode no token and no tools but reading files (`.github/review/opencode.json`). Never make it check out or run the pull request's code.
- **Merge methods:** squash for a contributor's pull request, a merge commit for an SST release. Rebase-merge is off.
- **Committers** are the members of the `committers` team, which has Write access and owns every file in CODEOWNERS. Two committers can land a change between them: one opens the pull request, the other approves it. They can't release unless they're also in `releasers`, and a change to a file in CODEOWNERS still needs its owner. They can push branches other than `main` and `v5` and run workflows on them, which is why releasing goes through the `release` environment.
- **Releasers** are the members of the `releasers` team, who are committers as well. They can push a release tag. A tag can point at any commit, and the release builds whatever it points at, with the `release.yml` of that commit, so the person who pushes the tag decides what's published. Tag only a commit that's on `main`, or on `v5` for a pre-release of v5.
- **Moderators** have the Triage role on the repo, given under Settings → Collaborators and teams. They label, close and reopen issues and pull requests, mark duplicates, hide comments, lock conversations and moderate Discussions. They can't push or merge, and their approval doesn't count. Blocking a user from the org takes an admin.
- **Admins and releasers bypass the `main` rule.** A releaser can merge a pull request without an approval, their own included, but can't push to `main` directly. An admin can do both, which is how an SST release merge lands.
- **Pull requests from forks** run `check.yml` with a read-only token and no secrets. A first-time contributor's run waits for a maintainer's approval.

## Issues, ideas and votes

- **Issues** are for bugs, and for fixes to carry from SST's repo. `.github/ISSUE_TEMPLATE/` has a form for each: a bug report (label `bug`), one for SST 5's pre-release (labels `bug` and `v5`), and a request for an upstream fix (label `upstream fix`).
- **A pull request that fixes an issue in SST's repo links it with `Closes`.** Put `Closes https://github.com/anomalyco/sst/issues/N` in the pull request's description, one line for each issue, with the full URL. GitHub then lists the pull request under Development on that issue, so people there can see the fix is in the fork. It doesn't close SST's issue. Only the description counts: not a comment, not a commit message. The check looks at issue URLs only (`/issues/`). Link an SST pull request by its URL in the description. The automatic review asks for the line. When a release has the fix, also comment on the SST issue or pull request to thank its author.
- **People vote with a 👍 on the issue.** [Open issues, most-wanted first](https://github.com/sst-community/sst/issues?q=is%3Aissue+is%3Aopen+sort%3Areactions-%2B1-desc).
- **Ideas and direction** go in [Discussions](https://github.com/sst-community/sst/discussions), in the Ideas category, which has its own upvotes. Polls are there too.
- **Questions** go to Discord.
- Votes show what's wanted. Maintainers decide what's done, and in what order.

## Still SST's

These are used as SST publishes them. They read the `SST_RESOURCE_*` environment variables, which the fork hasn't changed.

- the Rust crate `sst_sdk`
- the Go SDK, imported as `github.com/sst/sst/v3/sdk/golang/resource`
- `sst-sdk` on PyPI. The docs and examples install the Python SDK from this repo's `main` instead.

The CLI's messages and the components' errors link to this docs site. Docs pages still link to SST's repo, mostly for the examples, and to the SST Console, SST's guide and its blog, which have no counterpart here.
