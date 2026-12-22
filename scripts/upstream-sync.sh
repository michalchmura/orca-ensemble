#!/usr/bin/env bash
# Keeps this fork in step with upstream (DueGin/orca-ensemble). nq/main is protected (a pull request plus the `test`
# check), so this never pushes to it: it prepares the next release as one commit on a release branch, and
# scripts/release-pr.sh takes that through a pull request, the check, the merge, the tag and the GitHub release.
#   1. fast-forwards the mirror branch (main) to upstream's main;
#   2. merges upstream's changes since the last merged upstream commit (.github/upstream-base) into the fork branch
#      (nq/main). The brand, the version and dist/ are made equal on both sides first, so they can't conflict;
#   3. marks the fork as "[MC] Ensemble" (scripts/fork-brand.mjs), then type-checks, tests and builds;
#   4. when upstream moved or the fork's tip is not a release yet, commits a release `v<upstream version>-nq.<n>` (a
#      semver prerelease, so it never collides with an upstream version) and pushes it to `nq-release/v<version>`.
#   Upstream's tags never reach the fork: an upstream tag vX.Y.Z outranks the fork's vX.Y.Z-nq.n, so an unpinned
#   `orca plugin install` would pick upstream's code. The upstream remote is set to --no-tags, every fetch names its
#   refspecs, this script pushes no tag, and the run stops (exit 6) if the fork already carries a non-fork stable tag
#   (Orca's installer prefers any stable tag to a prerelease), or a non-fork prerelease at or above its latest release.
# Exit codes: 0 done (or nothing to do), 2 the mirror branch has diverged, 3 merge conflict, 4 checks failed,
# 5 push refused, 6 the fork carries an upstream tag that outranks its releases. On 2-6 it writes a Markdown report to
# $SYNC_REPORT (default: sync-report.md) for the issue.
#
# Env: UPSTREAM_URL, FORK_REMOTE (origin), FORK_BRANCH (nq/main), MIRROR_BRANCH (main), VERSION_SUFFIX (nq),
#      DRY_RUN=1 (no pushes), CHECK_CMD (default: npm ci && npm run typecheck && npm test), SYNC_REPORT,
#      MERGE_ONLY=1 (to resolve a conflict by hand: pushes nothing and leaves step 2's merge in the working tree).
set -euo pipefail

UPSTREAM_URL=${UPSTREAM_URL:-https://github.com/DueGin/orca-ensemble.git}
REMOTE=${FORK_REMOTE:-origin}
BRANCH=${FORK_BRANCH:-nq/main}
MIRROR=${MIRROR_BRANCH:-main}
SUFFIX=${VERSION_SUFFIX:-nq}
DRY=${DRY_RUN:-0}
CHECK_CMD=${CHECK_CMD:-"npm ci --no-audit --no-fund && npm run typecheck && npm test"}
REPORT=${SYNC_REPORT:-sync-report.md}
RELEASE_PREFIX="${SUFFIX}-release:"
BASE_FILE=.github/upstream-base
if [[ ${MERGE_ONLY:-0} == 1 ]]; then
  DRY=1
  [[ -z $(git status --porcelain --untracked-files=no) ]] || { echo "Commit or drop your changes first." >&2; exit 1; }
fi

output() {
  echo "$1=$2"
  if [[ -n ${GITHUB_OUTPUT:-} ]]; then echo "$1=$2" >>"$GITHUB_OUTPUT"; fi
}
push() {
  # Every push names its refs; followTags off so a local setting can't carry other tags along.
  if [[ $DRY == 1 ]]; then echo "dry run: git push $*"; else git -c push.followTags=false push "$@"; fi
}
fail() { # code kind message
  output result "$2"
  { echo "$3"; echo; echo "- upstream main: \`${up:-?}\`"; echo "- ${BRANCH}: \`${fork_tip:-?}\`"; echo "- run: ${RUN_URL:-local}"; } >"$REPORT"
  echo "::error::$3" >&2
  exit "$1"
}

# Sets the version in the three files that carry it, and their formatting, in the tree at $1.
set_version() { # root version
  ROOT="$1" VERSION="$2" node -e '
    const fs = require("fs"), path = require("path");
    const version = process.env.VERSION;
    const edit = (name, change) => {
      const file = path.join(process.env.ROOT, name);
      const json = JSON.parse(fs.readFileSync(file, "utf8"));
      change(json);
      fs.writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
    };
    for (const name of ["package.json", "orca-plugin.json"]) edit(name, (json) => { json.version = version; });
    edit("package-lock.json", (json) => {
      json.version = version;
      if (json.packages && json.packages[""]) json.packages[""].version = version;
    });
  '
}
version_at() { git show "$1:package.json" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version'; }

git remote get-url upstream >/dev/null 2>&1 || git remote add --no-tags upstream "$UPSTREAM_URL"
git config remote.upstream.tagOpt --no-tags
git fetch --quiet --no-tags upstream "+refs/heads/main:refs/remotes/upstream/main"
# No tags at all: step 4 numbers the next release from the remote's list.
git fetch --quiet --no-tags "$REMOTE" "+refs/heads/$BRANCH:refs/remotes/$REMOTE/$BRANCH" \
  "+refs/heads/$MIRROR:refs/remotes/$REMOTE/$MIRROR"
up=$(git rev-parse upstream/main)
fork_tip=$(git rev-parse "$REMOTE/$BRANCH")
output upstream "$up"

# 0. No upstream tag on the fork may outrank its releases. Orca's installer takes the newest stable tag whenever there
#    is one, and looks at prereleases (the fork's vX.Y.Z-nq.n) only when there is none: so any stable vX.Y.Z on the fork
#    wins, whatever its version. A non-fork prerelease wins once its version is at or above the latest release's.
remote_tags=$(git ls-remote --tags --refs "$REMOTE" | sed 's#.*refs/tags/##')
latest=$(grep -E -- "-${SUFFIX}\.[0-9]+$" <<<"$remote_tags" | sed -E "s/^v//; s/-${SUFFIX}\..*//" | sort -V | tail -1 || true)
outranking=$(grep -v -E -- "-${SUFFIX}\.[0-9]+$" <<<"$remote_tags" | grep -E '^v?[0-9]+\.[0-9]+\.[0-9]+' | while read -r tag; do
  core=${tag#v}; core=${core%%+*}
  if [[ $core != *-* ]]; then echo "$tag"; continue; fi
  core=${core%%-*}
  [[ -n $latest && $(printf '%s\n%s\n' "$latest" "$core" | sort -V | head -1) == "$latest" ]] && echo "$tag"
done || true)
if [[ -n $outranking ]]; then
  fail 6 tags "The fork carries tags that aren't fork releases and that Orca's installer would pick over the fork's \`-${SUFFIX}.n\` releases (it takes the newest stable tag whenever one exists), so an unpinned \`orca plugin install\` would install them:

$(sed 's/^/- `/; s/$/`/' <<<"$outranking")

Delete them: $(sed 's#^#`git push '"$REMOTE"' :refs/tags/#; s/$/`/' <<<"$outranking" | paste -sd' ' -). Nothing was pushed."
fi

# 1. The mirror only ever fast-forwards.
mirror=$(git rev-parse "$REMOTE/$MIRROR")
if [[ $mirror != "$up" ]]; then
  if git merge-base --is-ancestor "$mirror" "$up"; then
    push "$REMOTE" "$up:refs/heads/$MIRROR"
  else
    fail 2 mirror "\`$MIRROR\` has commits upstream's main does not, so it can't be fast-forwarded. Move them to a branch and reset \`$MIRROR\` to upstream/main."
  fi
fi

# 2. Merge what upstream changed since the last merged commit. A release lands as a squash, which leaves no merge for
#    git to find that commit by, so $BASE_FILE records it (the first time, the fork point is right).
work_branch=sync-work
[[ ${MERGE_ONLY:-0} == 1 ]] && work_branch=upstream-merge
git checkout --quiet -B "$work_branch" "$fork_tip"
base=$(git show "$fork_tip:$BASE_FILE" 2>/dev/null || true)
if [[ ! $base =~ ^[0-9a-f]{40}$ ]] || ! git merge-base --is-ancestor "$base" "$up" 2>/dev/null; then
  base=$(git merge-base "$fork_tip" "$up")
fi
if git merge-base --is-ancestor "$fork_tip" "$up"; then
  output released none
  echo "No fork commits on top of upstream; nothing to release."
  exit 0
fi

sides=$(mktemp -d)
cleanup() {
  for side in base theirs; do git worktree remove --force "$sides/$side" >/dev/null 2>&1 || true; done
  rm -rf "$sides"
}
trap cleanup EXIT
merged=0
if [[ $base != "$up" ]]; then
  # The fork's tip is branded, carries a release version and has its own dist/. Give the old upstream commit the same
  # three, and brand the new one, so that only real changes are left to merge.
  git worktree add --quiet --detach "$sides/base" "$base"
  git worktree add --quiet --detach "$sides/theirs" "$up"
  if ! brand_log=$(node "$PWD/scripts/fork-brand.mjs" --root "$sides/theirs" 2>&1) && [[ ${MERGE_ONLY:-0} != 1 ]]; then
    fail 4 brand "\`scripts/fork-brand.mjs\` can't mark upstream main as \"[MC] Ensemble\": upstream renamed or moved a place it brands. Update \`RULES\` there. Nothing was pushed.

\`\`\`
$brand_log
\`\`\`"
  fi
  # RULES may already describe newer upstream sources than these; the places it still finds are branded all the same.
  node "$PWD/scripts/fork-brand.mjs" --root "$sides/base" >/dev/null 2>&1 || true
  set_version "$sides/base" "$(version_at "$fork_tip")"
  set_version "$sides/theirs" "$(version_at "$up")"
  git -C "$sides/base" rm -r --quiet --ignore-unmatch dist
  git -C "$sides/base" checkout --quiet "$fork_tip" -- dist
  for side in base theirs; do
    git -C "$sides/$side" add -u
    git -C "$sides/$side" commit --quiet --allow-empty --no-verify -m "sync: $side"
  done
  conflict=0
  git merge-recursive "$(git -C "$sides/base" rev-parse HEAD)" -- HEAD "$(git -C "$sides/theirs" rev-parse HEAD)" || conflict=1
  files=$(git diff --name-only --diff-filter=U | sed 's/^/- `/; s/$/`/')
  if [[ ${MERGE_ONLY:-0} == 1 ]]; then
    mkdir -p "$(dirname "$BASE_FILE")"
    echo "$up" >"$BASE_FILE"
    git add "$BASE_FILE"
    echo "Merged upstream $up into branch $work_branch, not committed. Conflicts:"
    echo "${files:-(none)}"
    echo "Fix them, run npm ci && npm run typecheck && npm test && npm run build, commit (with $BASE_FILE and dist/) and open a pull request into $BRANCH."
    exit 0
  fi
  if [[ $conflict == 1 ]]; then
    git reset --quiet --hard "$fork_tip"
    fail 3 conflict "Merging upstream main into \`$BRANCH\` stopped on conflicts.

Conflicted files:
${files:-"(none listed; see the run log)"}

To resolve: in a clean clone run \`MERGE_ONLY=1 scripts/upstream-sync.sh\`. It leaves the merge, with its conflicts, on a branch \`upstream-merge\`. Fix them, run the checks and \`npm run build\`, and merge the result into \`$BRANCH\` through a pull request. The next hourly run releases it."
  fi
  merged=1
elif [[ ${MERGE_ONLY:-0} == 1 ]]; then
  echo "$BRANCH already has upstream $up; nothing to merge."
  exit 0
fi
output merged "$merged"

# 3. Brand (new files or RULES may need it), then checks.
if ! brand_log=$(node scripts/fork-brand.mjs 2>&1); then
  fail 4 brand "Upstream main merged cleanly into \`$BRANCH\`, but \`scripts/fork-brand.mjs\` can't mark it as \"[MC] Ensemble\": upstream renamed or moved a place it brands. Update \`RULES\` there. Nothing was pushed.

\`\`\`
$brand_log
\`\`\`"
fi
echo "$brand_log"
if ! bash -c "$CHECK_CMD"; then
  fail 4 checks "Upstream main merged cleanly into \`$BRANCH\`, but type-check or tests failed. Nothing was pushed; see the run log."
fi
npm run build >/dev/null

# 4. Release when upstream moved or the tip isn't a release.
tip_subject=$(git log -1 --format=%s "$fork_tip")
if [[ $merged == 0 && $tip_subject == "$RELEASE_PREFIX"* ]]; then
  output released none
  echo "Up to date: $tip_subject"
  exit 0
fi

base_version=$(node -p 'require("./package.json").version')
base_version=${base_version%%-*}
last=$(sed -n -E "s/^v${base_version//./\\.}-${SUFFIX}\.([0-9]+)$/\1/p" <<<"$remote_tags" | sort -n | tail -1)
version="${base_version}-${SUFFIX}.$(( ${last:-0} + 1 ))"
set_version . "$version"
npm run build >/dev/null
mkdir -p "$(dirname "$BASE_FILE")"
echo "$up" >"$BASE_FILE"
git add -u
git add dist "$BASE_FILE"
git commit --quiet -m "${RELEASE_PREFIX} v${version}" -m "Upstream ${up}, merged: ${merged}."
release_branch="${SUFFIX}-release/v${version}"
head=$(git rev-parse HEAD)
pushed=$(git ls-remote "$REMOTE" "refs/heads/$release_branch" | cut -f1)
if [[ -n $pushed ]]; then git fetch --quiet --no-tags "$REMOTE" "$pushed"; fi
# An earlier run may have pushed this very release and be waiting for its check or for a person: keep that commit.
if [[ -n $pushed && $(git rev-parse "$pushed^{tree}" "$pushed^") == "$(git rev-parse "HEAD^{tree}" "HEAD^")" ]]; then
  head=$pushed
  echo "$release_branch already holds this release."
elif ! push --force-with-lease="refs/heads/$release_branch:$pushed" "$REMOTE" "HEAD:refs/heads/$release_branch"; then
  fail 5 push "Pushing \`$release_branch\` was refused: see the run log. (GitHub refuses GITHUB_TOKEN any push that changes \`.github/workflows/\`; if upstream did that, merge it by hand with \`MERGE_ONLY=1 scripts/upstream-sync.sh\`.)"
fi
output version "$version"
output branch "$release_branch"
output head "$head"
