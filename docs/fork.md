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

or a release tag, such as `#v0.5.28-nq.1`. The plugin id stays `ensemble`, so this replaces an upstream install.

## Hourly sync (`.github/workflows/upstream-sync.yml`, `scripts/upstream-sync.sh`)

1. Fast-forwards `main` to upstream `main`. If `main` has commits upstream does not, it stops and opens an issue.
2. When upstream moved, rebases `nq/main` onto it. Merge commits are flattened, commits upstream already has are
   skipped, and earlier fork release commits (`nq-release: …`) are dropped. `dist/` is build output: conflicts in it
   take the base's side, and the release step rebuilds it.
3. Runs `npm ci`, `npm run typecheck`, `npm test` and `npm run build`.
4. When `nq/main` has its own commits and its tip is not a release yet (upstream moved, or a pull request was merged),
   commits `nq-release: v<upstream version>-nq.<n>` with the version in `package.json`, `package-lock.json` and
   `orca-plugin.json` and a fresh `dist/`, tags it, pushes `nq/main` with `--force-with-lease` and the tag, and
   publishes a GitHub release. `-nq.<n>` is a semver prerelease, so it never collides with an upstream version.

A conflict, a failed check or a refused push opens an issue labelled `upstream-sync` (or comments on the open one for
the same upstream commit) and pushes nothing. The next successful run closes those issues.

Run it by hand from Actions → Upstream sync → Run workflow (with **dry run** to only check), or locally:

```sh
DRY_RUN=1 scripts/upstream-sync.sh
```

**Token.** A rebase rewrites commits that touch `.github/workflows/`, and GitHub refuses those pushes from the default
`GITHUB_TOKEN` unless it has the workflows permission. Add a repository secret `SYNC_TOKEN` (a fine-grained token for
this repository with Contents and Workflows read/write) so the sync can push; without it, a rebase that has to push is
reported as a refused push.
