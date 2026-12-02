# Releasing

[release-please](https://github.com/googleapis/release-please) keeps the version and
`CHANGELOG.md` from the titles of squash-merged pull requests, which `pr-title.yml` holds
to [Conventional Commits](https://www.conventionalcommits.org). GoReleaser
(`.goreleaser.yaml`) builds the archives of releases, nightlies, and previews alike.

| What    | Tag                                               | Made by                                   |
| ------- | ------------------------------------------------- | ----------------------------------------- |
| Release | `v<version>`, such as `v0.1.0`                    | merging the release pull request          |
| Nightly | `nightly-<last release>.<commits since>-<commit>` | every push to `master` that passes CI     |
| Preview | `preview-<pull request>.<run>-<commit>`           | a pull request labelled `build-artifacts` |

Nightlies and previews are GitHub prereleases, so `releases/latest`, the README badge, and
mise's `github:tarik02-org/agx` never pick them.

## Cutting a release

1. Merge pull requests into `master` as usual. Their titles become the changelog: `feat:`
   under Features, `fix:` under Bug Fixes, and `perf:` and `revert:` too. Other types are
   left out of it.
2. `release-please.yml` keeps one pull request open, `chore(master): release <version>`,
   with the changelog and `.github/.release-please-manifest.json` updated. CI runs on it.
3. Merge it when it is green. release-please tags the merge commit `v<version>` and makes
   the GitHub release with that version's changelog as its notes.
4. The same run of `release-please.yml` then builds the archives with GoReleaser, adds
   them and `checksums.txt` to that release, and attests their provenance
   (`gh attestation verify <archive> --repo tarik02-org/agx`).

The release pull request's checks are the release's: nothing runs CI again before the
archives are published. If the publish job fails after the tag exists, fix the cause and
re-run the failed job; GoReleaser leaves the release's notes alone and uploads the
archives again, replacing any the failed run left.

Until `master` has a `feat:`, `fix:`, `perf:` or `revert:` since the last release (or
`bootstrap-sha`), there is no release pull request. To force one, or a version of your choice, put
`Release-As: <version>` in the body of a commit on `master`, for example the squash
commit's message.

## Versions before 1.0.0

Releases stay at `0.x` until a release is cut as `1.0.0` with `Release-As: 1.0.0`.
`.github/release-please-config.json` sets:

- `initial-version: 0.1.0`: the first release.
- `bump-minor-pre-major: true`: a breaking change (`feat!:`, or a `BREAKING CHANGE:`
  footer) raises the minor version, `0.1.0` to `0.2.0`, rather than making `1.0.0`.
- `bump-patch-for-minor-pre-major: false`: a `feat:` raises the minor version too; a
  `fix:` or `perf:` raises the patch version.

`bootstrap-sha` is the last commit of `master` before release-please, so the first release's
entry lists what came after it; the changelog's section before it describes the rest. It is
read only until the first release exists.

The Nix package reports `0.0.0-dev.<commit time>+<commit>` regardless of releases, and a
plain `go build` reports `dev`.

## Nightlies

`nightly.yml` runs after CI passes on a push to `master`, except for a release's own
commit, which is published as the release. It builds the snapshot archives,
`agx_nightly_<os>_<arch>`, and publishes them as a prerelease with the version
`<last release>+nightly.<commits since>.<commit>` (`0.0.0` before the first release). The
daemon orders nightlies of one release by that commit count. The same workflow then
publishes the OpenCode plugin to the `opencode-plugin` branch.

`prune-nightlies.yml` deletes all but the newest ten nightlies and their tags, once a day
(`gh workflow run prune-nightlies.yml -f keep=<n>` keeps another number).

## Previews of a pull request

A pull request of this repository labelled `build-artifacts` is published by `preview.yml`
as a prerelease of its head, again with each push to it: archives
`agx_preview_<os>_<arch>`, version `<last release>+pr.<number>.<run>.<commit>`. Each new
preview deletes the pull request's older ones. `gh workflow run preview.yml -f pr=<n>`
makes one by hand. A fork's pull request gets none: the label does nothing for it and the
manual run refuses it.

A preview orders like the release it is based on, so a running daemon from a nightly is not
replaced by it; run `agx daemon restart` after installing one.

When the pull request is closed, merged or not, `preview-cleanup.yml` deletes its previews
and their tags. Once a day it also deletes the previews of any closed pull request that a
failed run left behind.

## Pull request titles

`pr-title.yml` checks every pull request's title, which squash merging makes the commit on
`master`:

- a type of `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`,
  `style`, or `test`, with an optional scope and `!` for a breaking change;
- a subject that does not start with an uppercase letter.

For example `feat: launch gemini`, `fix(daemon): keep launches across restarts`, or
`feat!: rename the scope keys`. Dependabot's titles start with `ci:`.

## One-time setup

In the repository's settings:

| Name              | Kind             | For                                                                                                                                                     |
| ----------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_ID`          | Actions variable | The GitHub App release-please acts as. A pull request opened with `GITHUB_TOKEN` starts no workflows, so the release pull request would have no checks. |
| `APP_PRIVATE_KEY` | Actions secret   | That App's private key.                                                                                                                                 |

The App is installed on this repository with read and write access to **Contents** and
**Pull requests**. The workflows need nothing else: the archives are uploaded with
`GITHUB_TOKEN`.

Create the preview label once:

```sh
gh label create build-artifacts --repo tarik02-org/agx --color d73a4a \
  --description "Publish this pull request as a preview prerelease until it is closed"
```

## Building locally

```sh
goreleaser check
goreleaser build --snapshot --clean                       # every target
goreleaser release --snapshot --clean --skip=publish      # the archives, as in dist/
```
