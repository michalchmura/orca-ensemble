#!/usr/bin/env bash
# Takes the release branch scripts/upstream-sync.sh pushed into the protected nq/main, and publishes it.
#
#   release-pr.sh merge <branch> <version> <sha>
#     Opens a pull request for the branch (or takes the open one), waits for that pull request's own `test` run on
#     exactly <sha>, and squash-merges once it passed. Branch protection applies in full: no --admin, no bypass.
#     GitHub wants a person in this: it holds the CI run of a pull request opened with GITHUB_TOKEN until someone
#     approves it, and a dispatched run of ci.yml doesn't count for a required check. So this stops with a report that
#     names the click it needs, and the next run goes on from there.
#   release-pr.sh publish
#     When the fork branch's tip is a release (`nq-release: v<version>`) without its tag or GitHub release, makes them.
#     So a release that a person merged, or a run that died after the merge, is finished by the next run. It pushes
#     that one fork tag and never another.
#
# Exit codes: 0 done, 4 the check failed, 5 the merge was refused, 7 the token may not open pull requests,
# 8 the check didn't start or finish in time, 9 the check waits for a person's approval. On those it writes a Markdown report to $SYNC_REPORT for the issue.
# Env: GH_TOKEN and GH_REPO (for gh), FORK_REMOTE (origin), FORK_BRANCH (nq/main), VERSION_SUFFIX (nq), SYNC_REPORT,
#      RUN_URL, UPSTREAM (upstream's commit, for the texts), POLL_SECONDS (15), CHECK_TIMEOUT (1500 seconds).
set -euo pipefail

REMOTE=${FORK_REMOTE:-origin}
BRANCH=${FORK_BRANCH:-nq/main}
SUFFIX=${VERSION_SUFFIX:-nq}
REPORT=${SYNC_REPORT:-sync-report.md}
POLL=${POLL_SECONDS:-15}
TIMEOUT=${CHECK_TIMEOUT:-1500}
PREFIX="${SUFFIX}-release:"
: "${GH_REPO:?set GH_REPO to the fork, owner/name}"
SERVER=${GITHUB_SERVER_URL:-https://github.com}

output() {
  echo "$1=$2"
  if [[ -n ${GITHUB_OUTPUT:-} ]]; then echo "$1=$2" >>"$GITHUB_OUTPUT"; fi
}
fail() { # code kind message
  output result "$2"
  { echo "$3"; echo; echo "- upstream main: \`${UPSTREAM:-?}\`"; echo "- run: ${RUN_URL:-local}"; } >"$REPORT"
  echo "::error::$3" >&2
  exit "$1"
}
is_version() { [[ $1 =~ ^[0-9]+\.[0-9]+\.[0-9]+-${SUFFIX}\.[0-9]+$ ]]; }

# The newest CI run (its one job is `test`) that counts for a pull request on a commit, as "<status> <conclusion> <url>";
# empty when there is none. Dispatched runs are left out, as GitHub leaves them out of required checks.
latest_run() {
  gh api "repos/$GH_REPO/actions/workflows/ci.yml/runs?event=pull_request&head_sha=$1&per_page=1" \
    --jq '.workflow_runs[] | "\(.status) \(.conclusion // "none") \(.html_url)"'
}

merge() { # branch version sha
  local branch=$1 version=$2 sha=$3 title="$PREFIX v$2" body prs pr created
  is_version "$version" || { echo "Not a fork release version: $version" >&2; exit 1; }
  body="Release \`v$version\`: upstream DueGin/orca-ensemble at \`${UPSTREAM:-?}\` with this fork's patches.

Opened by the hourly sync, which merges it once \`test\` has passed on \`$sha\`, then tags and releases it."

  # A pull request from someone else's fork can use the same branch name; only this repository's own count.
  prs=$(gh pr list --base "$BRANCH" --state open --limit 200 --json number,headRefName,isCrossRepository \
    --jq ".[] | select(.isCrossRepository | not) | select(.headRefName | startswith(\"${SUFFIX}-release/v\")) | \"\(.number) \(.headRefName)\"")
  pr=$(awk -v b="$branch" '$2 == b { print $1; exit }' <<<"$prs")
  if [[ -z $pr ]]; then
    if ! created=$(gh pr create --base "$BRANCH" --head "$branch" --title "$title" --body "$body" 2>&1); then
      echo "$created" >&2
      if [[ $created == *"not permitted to create"* ]]; then
        fail 7 pr-not-permitted "\`v$version\` is ready on \`$branch\`, but this repository doesn't let GitHub Actions open pull requests.

To release it, [open the pull request]($SERVER/$GH_REPO/compare/$BRANCH...$branch?expand=1), titled \`$title\`. Its \`test\` check starts by itself, and the next hourly run merges, tags and releases it."
      fi
      fail 5 pr "Opening the pull request for \`$branch\` failed: $created"
    fi
    pr=${created##*/}
  fi
  output pr "$pr"

  # A newer release holds everything an older open one did.
  while read -r number head; do
    [[ -z $number || $head == "$branch" ]] && continue
    gh pr close "$number" --comment "Superseded by #$pr (\`v$version\`)."
  done <<<"$prs"

  local status conclusion url deadline=$((SECONDS + TIMEOUT))
  while :; do
    read -r status conclusion url <<<"$(latest_run "$sha")" || true
    [[ ${status:-} == completed ]] && break
    if [[ -z ${status:-} ]] && (( SECONDS >= deadline - TIMEOUT + TIMEOUT / 10 )); then
      fail 8 check-missing "No \`test\` run started for #$pr. Close and reopen $SERVER/$GH_REPO/pull/$pr to start one; the next run goes on from there."
    fi
    if (( SECONDS >= deadline )); then
      fail 8 check-timeout "\`test\` didn't finish on \`$sha\` (#$pr) within $((TIMEOUT / 60)) minutes. Nothing was merged; the next run tries again."
    fi
    sleep "$POLL"
  done
  if [[ $conclusion == action_required ]]; then
    fail 9 check-approval "\`v$version\` is ready in #$pr, but GitHub holds the checks of a pull request that Actions opened until a person approves them.

To release it, open $SERVER/$GH_REPO/pull/$pr and click **Approve workflows to run**. The next hourly run merges, tags and releases it."
  fi
  if [[ $conclusion != success ]]; then
    fail 4 checks "\`test\` ended as \`$conclusion\` on \`$sha\` (#$pr, $url). Nothing was merged. If it was a flake, re-run it there; the next run goes on from its result."
  fi
  echo "test passed on $sha ($url)"

  # GitHub works out whether a pull request can merge in the background, so the first tries may come too early.
  local try log
  for try in 1 2 3 4 5 6; do
    if log=$(gh pr merge "$pr" --squash --match-head-commit "$sha" --subject "$title (#$pr)" \
      --body "Upstream ${UPSTREAM:-?}." 2>&1); then
      echo "Merged #$pr"
      return 0
    fi
    echo "Merge try $try: $log" >&2
    sleep "$POLL"
  done
  fail 5 merge "\`test\` passed, but GitHub refused to merge #$pr: $log

If \`$BRANCH\` moved during the run, the next one builds the release again on top of it."
}

publish() {
  git fetch --quiet --no-tags "$REMOTE" "+refs/heads/$BRANCH:refs/remotes/$REMOTE/$BRANCH"
  local tip subject version tag remote_tag upstream
  tip=$(git rev-parse "refs/remotes/$REMOTE/$BRANCH")
  subject=$(git log -1 --format=%s "$tip")
  if [[ $subject != "$PREFIX v"* ]]; then
    echo "$BRANCH's tip is not a release: $subject"
    return 0
  fi
  version=${subject#"$PREFIX v"}
  version=${version%% *}
  if ! is_version "$version" || [[ $(git show "$tip:package.json" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version') != "$version" ]]; then
    fail 5 version "\`$BRANCH\`'s tip is titled \`$subject\`, but its package.json has another version. Nothing was tagged."
  fi
  tag="v$version"
  remote_tag=$(git ls-remote "$REMOTE" "refs/tags/$tag" "refs/tags/$tag^{}" | tail -1 | cut -f1)
  if [[ -z $remote_tag ]]; then
    # By commit, so no local tag is involved; followTags off so a local setting can't carry others along.
    git -c push.followTags=false push "$REMOTE" "$tip:refs/tags/$tag"
  elif [[ $remote_tag != "$tip" ]]; then
    fail 5 tag "Tag \`$tag\` is on \`$remote_tag\`, not on \`$BRANCH\`'s release \`$tip\`. Nothing was changed."
  fi
  if ! gh release view "$tag" >/dev/null 2>&1; then
    upstream=$(git show "$tip:.github/upstream-base" 2>/dev/null || echo "see the commit")
    gh release create "$tag" --verify-tag --title "$tag" --notes "Fork build of DueGin/orca-ensemble at upstream \`$upstream\`, with this fork's patches.

Install: \`orca plugin install $SERVER/$GH_REPO#$tag\`"
    output released "$tag"
  else
    echo "$tag is released."
  fi
}

case ${1:-} in
  merge) merge "${2:?branch}" "${3:?version}" "${4:?sha}" ;;
  publish) publish ;;
  *) echo "usage: release-pr.sh merge <branch> <version> <sha> | publish" >&2; exit 1 ;;
esac
