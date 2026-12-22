# This fork (michalchmura/orca-ensemble)

A fork of [DueGin/orca-ensemble](https://github.com/DueGin/orca-ensemble) that carries a few patches on top of
upstream, chiefly for remote hosts ([docs/remote-hosts.md](remote-hosts.md), upstream issue
[DueGin/orca-ensemble#50](https://github.com/DueGin/orca-ensemble/issues/50)).

## Branches

| Branch | What it is |
| --- | --- |
| `main` | An exact mirror of upstream's `main`. Only the sync moves it, and only by fast-forward. Never commit to it. |
| `nq/main` | The fork: upstream's code plus this fork's patches. The default branch, protected: a pull request and the `test` check. |
| `nq-release/v…` | The next release, one commit on `nq/main`, made by the sync. |
| feature branches | Work; each lands in `nq/main` through a pull request in this fork. |

The sync never rewrites `nq/main`: each upstream change arrives as part of a squashed release commit. So git's own
merge base with upstream stays old, and `.github/upstream-base` names the last upstream commit merged. Don't merge
upstream with a plain `git merge`; see [Resolving a conflict](#resolving-a-conflict).

## Install

```sh
orca plugin install https://github.com/michalchmura/orca-ensemble#nq/main
```

or a release tag, such as `#v0.5.28-nq.1`. The manifest id stays `ensemble`; Orca keys an install by publisher and id,
so the fork installs as `michalchmura.ensemble`, next to upstream's (publisher `DueGin`; `orca plugin list` shows its key), not over it. Uninstall the
upstream one first, or both run.

**The ref.** Without one, `orca plugin install` takes the newest release tag; only fork releases are tagged here (see
Tags below). To follow the branch instead, use `#nq/main`.

## The name: "[MC] Ensemble"

Everything Orca shows of the plugin says `[MC] Ensemble`: the manifest name, the panel title and header, the command
palette entries, the status bar tooltip, notification titles, the mail terminal's tab and the README title (in Chinese,
`[MC] 智能体团队` / `[MC] 代理團隊`). `scripts/fork-brand.mjs` applies it, idempotently; `--check` only reports.

The sync brands upstream's side before it merges, so the brand can't conflict with upstream's edits next to it, and
brands the result again; `nq/main` and every release tag are branded. If upstream renames or moves a
place it brands, the script exits 2, the sync opens an `upstream-sync` issue and releases nothing; update `RULES` in the
script. `tests/fork-brand.test.ts` runs it on this checkout's files, so a pull request that breaks it fails CI.

## Hourly sync (`.github/workflows/upstream-sync.yml`)

`scripts/upstream-sync.sh` prepares a release; `scripts/release-pr.sh` gets it into the protected `nq/main` and
publishes it. Both work with the default `GITHUB_TOKEN`, without a bypass.

1. Publishes `nq/main`'s tip if it is a release that has no tag or GitHub release yet.
2. Fast-forwards `main` to upstream `main`. If `main` has commits upstream does not, it stops and opens an issue.
3. When upstream moved, merges what changed since `.github/upstream-base` into `nq/main`'s code. The brand, the version
   and `dist/` are made equal on both sides first, so they never conflict.
4. Brands the tree (`scripts/fork-brand.mjs`, above), then runs `npm ci`, `npm run typecheck`, `npm test` and
   `npm run build`.
5. When upstream moved or `nq/main`'s tip is not a release (a pull request was merged), commits
   `nq-release: v<upstream version>-nq.<n>` with the version in `package.json`, `package-lock.json` and
   `orca-plugin.json`, the brand and a fresh `dist/`, and pushes it to `nq-release/v<version>`. `-nq.<n>` is a semver
   prerelease, so it never collides with an upstream version.
6. Opens a pull request for that branch, or takes the one that is open, and waits for its `test` run. It squash-merges
   only that commit, and only once `test` passed.
7. Tags the merged commit and publishes the GitHub release.

**Each release needs one click.** GitHub wants a person between `GITHUB_TOKEN` and a required check, and the sync doesn't
work around that. It stops, and its issue links to the click; the next run does the rest:

- Actions may not open pull requests here (Settings → Actions → General → Workflow permissions), so open the prepared
  one yourself. Its `test` run starts at once.
- If you allow that setting, the sync opens the pull request, but GitHub holds its `test` run until someone clicks
  **Approve workflows to run**.

Dispatching `ci.yml` on the branch is no way out: GitHub
[doesn't count](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks)
a dispatched run for a required check. Releases without a click need a token of the owner's or a GitHub App to open the
pull request.

**Tags.** Upstream's tags never reach the fork. Without a ref, Orca's installer takes the newest *stable* tag whenever
the repository has one, and looks at prereleases such as `v0.5.28-nq.1` only when it has none. So any upstream tag on
the fork, `v0.1.0` as much as `v0.5.28`, makes an unpinned `orca plugin install michalchmura/orca-ensemble` (or
`orca plugin update`) install upstream's code. The fork therefore carries no upstream tags at all; the 34 it inherited
(`v0.1.0` to `v0.5.27`, same SHAs as upstream's) were deleted, and are listed in the pull request that removed them.
The scripts add the upstream remote with `--no-tags` (and set it on an existing one), fetch named refspecs only,
push only the tag of the release they merged (with `push.followTags` off), and stop before step 2 (exit 6, an issue
listing them) when the fork carries a non-fork stable tag, or a non-fork prerelease at or above its latest release; delete
those with `git push origin :refs/tags/<tag>`. `tests/upstream-sync.test.ts` runs the scripts on throwaway repositories
to check this. In a local clone, keep upstream's tags out with `git config remote.upstream.tagOpt --no-tags`, and never
`git push --tags` to `origin`.

A conflict, a failed check, a refusal or an outranking tag opens an issue labelled `upstream-sync` (or updates the open
one for the same upstream commit) and leaves `nq/main` alone. The next successful run closes those issues.

Run it by hand from Actions → Upstream sync → Run workflow (with **dry run** to only check), or locally:

```sh
DRY_RUN=1 scripts/upstream-sync.sh
```

### Resolving a conflict

```sh
MERGE_ONLY=1 scripts/upstream-sync.sh
```

leaves the merge, with its conflict markers, on a local branch `upstream-merge`, with `.github/upstream-base` already
updated. Fix the files, run `npm ci`, `npm run typecheck`, `npm test` and `npm run build`, commit, and merge it into
`nq/main` through a pull request. The next hourly run releases it.
