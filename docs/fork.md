# This fork (michalchmura/orca-ensemble)

A fork of [DueGin/orca-ensemble](https://github.com/DueGin/orca-ensemble) that carries a few patches on top of
upstream, chiefly for remote hosts ([docs/remote-hosts.md](remote-hosts.md), upstream issue
[DueGin/orca-ensemble#50](https://github.com/DueGin/orca-ensemble/issues/50)).

## Branches

| Branch | What it is |
| --- | --- |
| `main` | An exact mirror of upstream's `main`. Only the sync moves it, and only by fast-forward. Never commit to it. |
| `nq/main` | The fork: upstream `main` plus this fork's patches, rebased on every upstream change. The default branch. |
| feature branches | Work; each lands in `nq/main` through a pull request in this fork. |

`nq/main` is rewritten by every rebase. Base new work on the current `nq/main`, and rebase open branches onto it after
a sync (`git fetch && git rebase origin/nq/main`).

## Install

```sh
orca plugin install https://github.com/michalchmura/orca-ensemble#nq/main
```

or a release tag, such as `#v0.5.28-nq.1`. The manifest id stays `ensemble`; Orca keys an install by publisher and id,
so the fork installs as `michalchmura.ensemble`, next to upstream's (publisher `DueGin`; `orca plugin list` shows its key), not over it. Uninstall the
upstream one first, or both run.

**Pin the ref.** Without one, `orca plugin install` takes the newest `vX.Y.Z` tag, and this repository also carries
upstream's tags. A fork release is a semver prerelease (`v0.5.28-nq.1`), which sorts *below* `v0.5.28`, so an unpinned
install (or an update of a tag install) can land on upstream's `v0.5.28` code. Install with `@v<version>-nq.<n>` or
`#nq/main`.

## The name: "[MC] Ensemble"

Everything Orca shows of the plugin says `[MC] Ensemble`: the manifest name, the panel title and header, the command
palette entries, the status bar tooltip, notification titles, the mail terminal's tab and the README title (in Chinese,
`[MC] 智能体团队` / `[MC] 代理團隊`). `scripts/fork-brand.mjs` applies it, idempotently; `--check` only reports.

It is not a commit on top of upstream: a rebase would conflict whenever upstream touched a neighbouring line (each
upstream release bumps `"version"`, right under `"name"`). The sync runs the script after the rebase instead, and the
release commit carries the result, so `nq/main` and every release tag are branded. If upstream renames or moves a
place it brands, the script exits 2, the sync opens an `upstream-sync` issue and releases nothing; update `RULES` in the
script. `tests/fork-brand.test.ts` runs it on this checkout's files, so a pull request that breaks it fails CI.

## Hourly sync (`.github/workflows/upstream-sync.yml`, `scripts/upstream-sync.sh`)

1. Fast-forwards `main` to upstream `main`. If `main` has commits upstream does not, it stops and opens an issue.
2. When upstream moved, rebases `nq/main` onto it. Merge commits are flattened, commits upstream already has are
   skipped, and earlier fork release commits (`nq-release: …`) are dropped. `dist/` is build output: conflicts in it
   take the base's side, and the release step rebuilds it.
3. Brands the tree (`scripts/fork-brand.mjs`, above), then runs `npm ci`, `npm run typecheck`, `npm test` and
   `npm run build`.
4. When `nq/main` has its own commits and its tip is not a release yet (upstream moved, or a pull request was merged),
   commits `nq-release: v<upstream version>-nq.<n>` with the version in `package.json`, `package-lock.json` and
   `orca-plugin.json`, the brand and a fresh `dist/`, tags it, pushes `nq/main` with `--force-with-lease` and the tag, and
   publishes a GitHub release. `-nq.<n>` is a semver prerelease, so it never collides with an upstream version.

**Tags.** Upstream's tags never reach the fork. Without a ref, Orca's installer takes the newest *stable* tag whenever
the repository has one, and looks at prereleases such as `v0.5.28-nq.1` only when it has none. So any upstream tag on
the fork, `v0.1.0` as much as `v0.5.28`, makes an unpinned `orca plugin install michalchmura/orca-ensemble` (or
`orca plugin update`) install upstream's code. The fork therefore carries no upstream tags at all; the 34 it inherited
(`v0.1.0` to `v0.5.27`, same SHAs as upstream's) were deleted, and are listed in the pull request that removed them.
The script adds the upstream remote with `--no-tags` (and sets it on an existing one), fetches named refspecs only,
pushes only the release tag it made (with `push.followTags` off), and stops before step 1 (exit 6, an issue listing
them) when the fork carries a non-fork stable tag, or a non-fork prerelease at or above its latest release; delete
those with `git push origin :refs/tags/<tag>`. `tests/upstream-sync.test.ts` runs the script on throwaway repositories
to check this. In a local clone, keep upstream's tags out with `git config remote.upstream.tagOpt --no-tags`, and never
`git push --tags` to `origin`.

A conflict, a failed check, a refused push or an outranking tag opens an issue labelled `upstream-sync` (or comments on the open one for
the same upstream commit) and pushes nothing. The next successful run closes those issues.

Run it by hand from Actions → Upstream sync → Run workflow (with **dry run** to only check), or locally:

```sh
DRY_RUN=1 scripts/upstream-sync.sh
```

**Token.** A rebase rewrites commits that touch `.github/workflows/`, and GitHub refuses those pushes from the default
`GITHUB_TOKEN` unless it has the workflows permission. Add a repository secret `SYNC_TOKEN` (a fine-grained token for
this repository with Contents and Workflows read/write) so the sync can push; without it, a rebase that has to push is
reported as a refused push.
