#!/usr/bin/env bash
# Keeps this fork in step with upstream (DueGin/orca-ensemble):
#   1. fast-forwards the mirror branch (main) to upstream's main;
#   2. rebases the fork branch (nq/main) onto it, dropping earlier fork release commits and taking upstream's dist/
#      (it is rebuilt below);
#   3. marks the fork as "[MC] Ensemble" (scripts/fork-brand.mjs; the release commit carries it, so no fork commit
#      patches upstream's lines and the brand can't conflict), then type-checks, tests and builds;
#   4. when the fork branch has its own commits and its tip is not a fork release yet, commits a release
#      `v<upstream version>-nq.<n>` (a semver prerelease, so it never collides with an upstream version), tags it and
#      pushes the branch (with a lease) and the tag.
#   Upstream's tags never reach the fork: an upstream tag vX.Y.Z outranks the fork's vX.Y.Z-nq.n, so an unpinned
#   `orca plugin install` would pick upstream's code. The upstream remote is set to --no-tags, every fetch names its
#   refspecs, only the one release tag is ever pushed, and the run stops (exit 6) if the fork already carries a
#   non-fork stable tag (Orca's installer prefers any stable tag to a prerelease), or a non-fork prerelease at or above
#   its latest release.
# Exit codes: 0 done (or nothing to do), 2 the mirror branch has diverged, 3 rebase conflict, 4 checks failed,
# 5 push refused, 6 the fork carries an upstream tag that outranks its releases. On 2-5 it writes a Markdown report to $SYNC_REPORT (default: sync-report.md) for the issue.
#
# Env: UPSTREAM_URL, FORK_REMOTE (origin), FORK_BRANCH (nq/main), MIRROR_BRANCH (main), VERSION_SUFFIX (nq),
#      DRY_RUN=1 (no pushes), CHECK_CMD (default: npm ci && npm run typecheck && npm test), SYNC_REPORT.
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

git remote get-url upstream >/dev/null 2>&1 || git remote add --no-tags upstream "$UPSTREAM_URL"
git config remote.upstream.tagOpt --no-tags
git fetch --quiet --no-tags upstream "+refs/heads/main:refs/remotes/upstream/main"
# The fork's own tags (they number the next release in step 4); upstream's are never fetched.
git fetch --quiet --no-tags "$REMOTE" "+refs/heads/$BRANCH:refs/remotes/$REMOTE/$BRANCH" \
  "+refs/heads/$MIRROR:refs/remotes/$REMOTE/$MIRROR" "+refs/tags/*:refs/tags/*"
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

# 2. Rebase the fork branch onto upstream when upstream moved.
git checkout --quiet -B sync-work "$fork_tip"
base=$(git merge-base sync-work "$up")
rebased=0
if [[ $base != "$up" ]]; then
  # dist/ is build output: keep the side being rebased onto (upstream, then each replayed commit); rebuilt in step 4.
  git config merge.sync-dist.name "keep the base's build output"
  git config merge.sync-dist.driver true
  attributes="$(git rev-parse --git-path info/attributes)"
  mkdir -p "$(dirname "$attributes")"
  grep -qx 'dist/** merge=sync-dist' "$attributes" 2>/dev/null || echo 'dist/** merge=sync-dist' >>"$attributes"
  # Merge commits are flattened and commits upstream already has are skipped (git rebase does both); earlier fork
  # releases are dropped, since step 4 makes a new one.
  if ! GIT_SEQUENCE_EDITOR="sed -i -E 's/^pick ([0-9a-f]+) ${RELEASE_PREFIX} /drop \\1 ${RELEASE_PREFIX} /'" \
    git rebase --quiet --interactive --onto "$up" "$base" sync-work >/dev/null 2>"$(git rev-parse --git-dir)/sync-rebase.log"; then
    files=$(git diff --name-only --diff-filter=U | sed 's/^/- `/; s/$/`/')
    stopped=$(git log -1 --format='%h %s' REBASE_HEAD 2>/dev/null || echo unknown)
    git rebase --abort || true
    fail 3 conflict "Rebasing \`$BRANCH\` onto upstream main stopped on a conflict at \`$stopped\`.

Conflicted files:
${files:-"(none listed; see the run log)"}

To resolve: \`git fetch upstream && git checkout $BRANCH && git rebase -i upstream/main\` (drop the \`${RELEASE_PREFIX}\` commits), fix the conflicts, run the tests, then \`git push --force-with-lease\`. The next hourly run releases it."
  fi
  rebased=1
fi
output rebased "$rebased"

# 3. Brand, then checks. A rebase drops the last release commit, which carried the brand; this puts it back.
if ! brand_log=$(node scripts/fork-brand.mjs 2>&1); then
  fail 4 brand "Upstream main rebased cleanly onto \`$BRANCH\`, but \`scripts/fork-brand.mjs\` can't mark it as \"[MC] Ensemble\": upstream renamed or moved a place it brands. Update \`RULES\` there. Nothing was pushed.

\`\`\`
$brand_log
\`\`\`"
fi
echo "$brand_log"
if ! bash -c "$CHECK_CMD"; then
  fail 4 checks "Upstream main rebased cleanly onto \`$BRANCH\`, but type-check or tests failed. Nothing was pushed; see the run log."
fi
npm run build >/dev/null

# 4. Release when the branch has its own commits and the tip isn't a release.
own=$(git rev-list --count "$up..sync-work")
tip_subject=$(git log -1 --format=%s sync-work)
if [[ $own == 0 ]]; then
  output released none
  echo "No fork commits on top of upstream; nothing to release."
  exit 0
fi
if [[ $rebased == 0 && $tip_subject == "$RELEASE_PREFIX"* ]]; then
  output released none
  echo "Up to date: $tip_subject"
  exit 0
fi

base_version=$(node -p 'require("./package.json").version')
base_version=${base_version%%-*}
last=$(git tag --list "v${base_version}-${SUFFIX}.*" | sed -E "s/^v${base_version//./\\.}-${SUFFIX}\.//" | grep -E '^[0-9]+$' | sort -n | tail -1 || true)
version="${base_version}-${SUFFIX}.$(( ${last:-0} + 1 ))"
VERSION="$version" node -e '
  const fs = require("fs");
  const version = process.env.VERSION;
  for (const file of ["package.json", "orca-plugin.json"]) {
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    json.version = version;
    fs.writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
  }
  const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
  lock.version = version;
  if (lock.packages && lock.packages[""]) lock.packages[""].version = version;
  fs.writeFileSync("package-lock.json", JSON.stringify(lock, null, 2) + "\n");
'
npm run build >/dev/null
git add -u
git add dist
git commit --quiet -m "${RELEASE_PREFIX} v${version}" -m "Upstream ${up}, rebased: ${rebased}."
git tag "v${version}"
output version "$version"
if ! push --force-with-lease="refs/heads/$BRANCH:$fork_tip" "$REMOTE" "sync-work:refs/heads/$BRANCH"; then
  fail 5 push "Pushing the rebased \`$BRANCH\` was refused: it moved during the run (the next run retries), or the token can't push workflow files (set the SYNC_TOKEN secret)."
fi
push "$REMOTE" "refs/tags/v${version}"
output released "v${version}"
