# Releasing

One version covers agx and agx hub. Every release, nightly, and preview carries both: agx's
archives (`agx` and `agxd` for macOS, Linux, and Windows on amd64 and arm64, with completions,
the man page, and `checksums.txt`) on a GitHub release, and the hub's image,
`ghcr.io/tarik02-org/agx-hub`, for `linux/amd64` and `linux/arm64`, whose tags and digest the
release's notes give.

The release tool, `packages/release` (`node packages/release/src/main.ts --help`), does every
step; the workflows check out, set up the toolchain, and call it. It builds the archives with
GoReleaser (`.goreleaser.yaml`) and the image with Docker Buildx
(`packages/hub-server/Dockerfile`), and publishes them through GitHub's API and skopeo.

| What    | Release tag                                       | Archives                    | Image tags                                  | Made by                                   |
| ------- | ------------------------------------------------- | --------------------------- | ------------------------------------------- | ----------------------------------------- |
| Release | `v<version>`, such as `v0.3.0`                    | `agx_<version>_<os>_<arch>` | `:<version>`, `:<major>.<minor>`, `:latest` | merging the version pull request          |
| Nightly | `nightly-<last release>.<commits since>-<commit>` | `agx_nightly_<os>_<arch>`   | `:<release tag>`, `:nightly`                | every push to `master` that passes CI     |
| Preview | `preview-<pull request>.<run>-<commit>`           | `agx_preview_<os>_<arch>`   | `:<release tag>`, `:pr-<pull request>`      | a pull request labelled `build-artifacts` |

Nightlies and previews are GitHub prereleases, so `releases/latest`, the README badge, and
mise's `github:tarik02-org/agx` only ever find a release, whose archives keep the names and
layout mise installs from. A nightly's version is
`<last release>+nightly.<commits since>.<commit>` (`0.0.0` before the first release), which
the daemon orders nightlies of one release by; a preview's is
`<last release>+pr.<number>.<run>.<commit>`. The hub reports the same version
(`AGX_HUB_VERSION`, in `/api/health`) and carries it, the commit, and the repository as OCI
labels.

## Changesets

A pull request with a change users notice adds a changeset, `.changeset/<name>.md`:

```sh
pnpm changeset --bump minor --summary "Launch Gemini through agx."
```

The bump is `patch` for a fix, `minor` for a feature, and `major` for a breaking change. The
summary becomes the changelog's entry. A pull request with no user-facing change (tests,
refactoring, CI) needs none. The one package a changeset names is `agx`, whatever part of the
project it changes ([.changeset/README.md](../../.changeset/README.md)).

## Cutting a release

1. Merge pull requests into `master` as usual, each with its changesets.
2. `version-pr.yml` keeps one pull request open from `release/next`,
   `chore: release <version>`: the root `package.json`'s version raised by the largest pending
   bump, the release's `CHANGELOG.md` entry, and the changesets deleted. CI runs on it.
3. Merge it when it is green. `release.yml` runs after CI on the merge commit, finds its
   version untagged, and publishes the release: it builds the archives and the image, pushes
   the image as `:<version>`, `:<major>.<minor>`, and `:latest`, makes the GitHub release
   `v<version>` (which tags the commit) with the changelog entry and the image as its notes,
   and attests the archives' provenance
   (`gh attestation verify <archive> --repo tarik02-org/agx`). The image carries its own
   provenance attestation and SBOM.

With no changeset pending there is no version pull request; one left open is closed. The
version pull request's checks are the release's: nothing runs CI again before publishing. If
publishing fails, re-run the failed job; it takes over the draft or release the failed run
left and uploads every asset again.

## Versions before 1.0.0

Releases stay at `0.x`: before 1.0.0 a `major` changeset raises the minor version, `0.2.3` to
`0.3.0`, as a `minor` one does, and a `patch` one raises the patch version. 1.0.0 is cut on
purpose, by setting the root `package.json`'s version in a pull request; the release tool then
publishes it like any other.

The Nix package reports `0.0.0-dev.<commit time>+<commit>` regardless of releases, and a
plain `go build` reports `dev`; an image built by hand reports `dev` unless built with
`--build-arg AGX_HUB_VERSION=<version>`.

## Nightlies

`release.yml` publishes every commit of `master` that passes CI and is not a release as a
nightly prerelease, and moves `:nightly` to its image while that commit is still `master`'s
head. Each nightly deletes all but the newest 15 nightlies (releases, their tags, and their
images); `cleanup.yml` does the same once a day, for whatever a failed run left. The same
workflow then publishes the OpenCode plugin to the `opencode-plugin` branch.

## Previews of a pull request

A pull request of this repository labelled `build-artifacts` is published by `preview.yml` as
a prerelease of its head, again with each push to it. Each new preview deletes the pull
request's older ones. `gh workflow run preview.yml -f pr=<n>` makes one by hand. A fork's pull
request gets none: the label does nothing for it and the manual run refuses it.

The pull request's code runs only in jobs whose token cannot write (`plan`, and `build.yml`'s
`binaries` and `image`). The `publish` job runs the default branch's release tool on the
artifacts they made, without a dependency cache. Previews carry no image attestations.

A preview orders like the release it is based on, so a running daemon from a nightly is not
replaced by it; run `agx daemon restart` after installing one.

When the pull request is closed, merged or not, `cleanup.yml` deletes its previews: releases,
tags, and images. Once a day it also deletes the previews of any pull request that is no longer
open.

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

| Name              | Kind             | For                                                                                                                                            |
| ----------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_ID`          | Actions variable | The GitHub App the version pull request is made as. A pull request opened with `GITHUB_TOKEN` starts no workflows, so it would have no checks. |
| `APP_PRIVATE_KEY` | Actions secret   | That App's private key. The App is installed on this repository with read and write access to **Contents** and **Pull requests**.              |

Everything else uses `GITHUB_TOKEN`. On ghcr.io, the package `agx-hub` under the organization:

- **Actions access.** Pushing needs this repository's Write role on the package, and deleting
  nightlies and previews needs Admin: under the package's **Package settings → Manage Actions
  access**, give `tarik02-org/agx` the Admin role.
- **Visibility.** Pulling a private image needs `docker login ghcr.io` with a token that has
  `read:packages`; to let anyone pull it, make the package public under **Change
  visibility**.

The preview label:

```sh
gh label create build-artifacts --repo tarik02-org/agx --color d73a4a \
  --description "Publish this pull request as a preview prerelease until it is closed"
```

## Building locally

```sh
pnpm install
node packages/release/src/main.ts plan branch          # what master's checkout would publish
node packages/release/src/main.ts build binaries --plan "$(node packages/release/src/main.ts plan branch)"   # into dist/
docker build -f packages/hub-server/Dockerfile -t agx-hub .   # or podman build
GH_TOKEN=$(gh auth token) GITHUB_REPOSITORY=tarik02-org/agx \
  node packages/release/src/main.ts cleanup nightlies --dry-run
```

`nix develop` provides GoReleaser. `goreleaser check` validates `.goreleaser.yaml`.
