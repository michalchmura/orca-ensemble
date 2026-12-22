// The hourly sync: scripts/upstream-sync.sh prepares a release on a branch and scripts/release-pr.sh takes it through a
// pull request, the `test` check, the merge and the tag; neither pushes to the protected nq/main.
// Nor do they bring upstream's tags into the fork: an upstream vX.Y.Z outranks the fork's
// vX.Y.Z-nq.n, so an unpinned `orca plugin install` of the fork would pick upstream's code. Runs the real scripts on
// throwaway repositories: an "upstream" and a bare "fork" seeded with this checkout's files, whose nq/main refuses
// pushes as GitHub's does, and a stand-in for gh.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repo = resolve(__dirname, "..");
// The sync runs this suite as its own check, so its settings are in the environment then: drop them, or a dry run
// (DRY_RUN=1) would make the scripts under test push nothing either.
const SETTINGS = ["DRY_RUN", "MERGE_ONLY", "UPSTREAM_URL", "FORK_REMOTE", "FORK_BRANCH", "MIRROR_BRANCH", "VERSION_SUFFIX", "CHECK_CMD", "SYNC_REPORT", "RUN_URL", "GITHUB_SERVER_URL"];
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !SETTINGS.includes(name))),
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GITHUB_OUTPUT: "",
};
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();

let root: string, upstream: string, fork: string, work: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "upstream-sync-"));
  upstream = join(root, "upstream");
  fork = join(root, "fork.git");
  work = join(root, "work");
  // Upstream: this checkout's files (with the sync script under test), released as v0.5.27 and v0.5.28.
  mkdirSync(upstream);
  git(upstream, "init", "-q", "-b", "main");
  for (const file of execFileSync("git", ["ls-files", "-z"], { cwd: repo, encoding: "utf8" }).split("\0").filter(Boolean)) {
    mkdirSync(dirname(join(upstream, file)), { recursive: true });
    cpSync(join(repo, file), join(upstream, file));
  }
  git(upstream, "add", "-A");
  git(upstream, "commit", "-q", "-m", "upstream 0.5.27");
  git(upstream, "tag", "-a", "v0.5.27", "-m", "v0.5.27");
  // The fork: main mirrors upstream, nq/main has a commit of its own.
  git(root, "init", "-q", "--bare", fork);
  git(upstream, "push", "-q", fork, "main:refs/heads/main", "main:refs/heads/nq/main");
  git(root, "clone", "-q", "-b", "nq/main", fork, work);
  writeFileSync(join(work, "FORK.md"), "fork patch\n");
  git(work, "add", "FORK.md");
  git(work, "commit", "-q", "-m", "fork patch");
  git(work, "push", "-q", "origin", "nq/main");
  // Upstream moves on and tags it.
  writeFileSync(join(upstream, "UPSTREAM.md"), "upstream change\n");
  git(upstream, "add", "UPSTREAM.md");
  git(upstream, "commit", "-q", "-m", "upstream 0.5.28");
  git(upstream, "tag", "-a", "v0.5.28", "-m", "v0.5.28");
  git(upstream, "tag", "v0.6.0-beta.1");
  symlinkSync(join(repo, "node_modules"), join(work, "node_modules"));
  // nq/main is protected: only the stand-in gh's merge moves it (update-ref in the bare repository, no hook).
  writeFileSync(join(fork, "hooks", "update"), '#!/bin/sh\n[ "$1" != refs/heads/nq/main ] || { echo "GH006: Protected branch update failed" >&2; exit 1; }\n', { mode: 0o755 });
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "gh"), `#!${process.execPath}\n${FAKE_GH}`, { mode: 0o755 });
  gh({ prs: [], runs: [], releases: [], mayCreate: true });
}, 60_000); // Seeding the repositories passes the default 10 s on a busy machine, and this suite gates releases.
afterEach(() => rmSync(root, { recursive: true, force: true }));

// Just enough of gh: pull requests, their CI runs and releases, kept in gh.json next to the repositories. --jq programs
// are not run; it prints what they would. As on GitHub, the CI run of a pull request opened with GITHUB_TOKEN waits for
// a person's approval, and merge refuses a commit without a passing one.
const FAKE_GH = String.raw`
const fs = require("fs"), path = require("path"), { execFileSync } = require("child_process");
const root = path.dirname(__dirname), file = path.join(root, "gh.json"), fork = path.join(root, "fork.git");
const s = JSON.parse(fs.readFileSync(file, "utf8")), a = process.argv.slice(2);
const opt = (name) => a[a.indexOf(name) + 1];
const git = (...args) => execFileSync("git", args, { cwd: fork, encoding: "utf8" }).trim();
const die = (text) => { fs.writeFileSync(file, JSON.stringify(s)); console.error(text); process.exit(1); };
(s.log ??= []).push(a.join(" "));
const passed = (sha) => s.runs.filter((run) => run.sha === sha).at(-1)?.conclusion === "success";
switch (a.slice(0, 2).join(" ")) {
  case "pr list": for (const p of s.prs) if (p.open) console.log(p.number + " " + p.branch); break;
  case "pr create":
    if (!s.mayCreate) die("pull request create failed: GraphQL: GitHub Actions is not permitted to create or approve pull requests (createPullRequest)");
    s.prs.push({ number: 40 + s.prs.length, branch: opt("--head"), title: opt("--title"), open: true });
    s.runs.push({ sha: git("rev-parse", opt("--head")), conclusion: "action_required" });
    console.log("https://github.com/o/r/pull/" + s.prs.at(-1).number);
    break;
  case "pr close": s.prs.find((p) => p.number == a[2]).open = false; break;
  case "pr merge": {
    const pr = s.prs.find((p) => p.number == a[2]), sha = git("rev-parse", pr.branch), tip = git("rev-parse", "nq/main");
    if (a.includes("--admin") || opt("--match-head-commit") !== sha || !passed(sha)) die("the base branch policy prohibits the merge");
    if (git("rev-parse", sha + "^") !== tip) die("the head branch is not up to date with the base branch");
    git("update-ref", "refs/heads/nq/main", git("-c", "user.name=gh", "-c", "user.email=gh@example.com", "commit-tree", sha + "^{tree}", "-p", tip, "-m", opt("--subject")));
    git("update-ref", "-d", "refs/heads/" + pr.branch);
    pr.open = false;
    break;
  }
  case "release view": if (!s.releases.includes(a[2])) die("release not found"); break;
  case "release create": s.releases.push(a[2]); break;
  default: {
    const sha = a[0] === "api" && /ci\.yml\/runs\?event=pull_request&head_sha=(\w+)/.exec(a[1])?.[1];
    if (!sha) die("unexpected: gh " + a.join(" "));
    const run = s.runs.filter((run) => run.sha === sha).at(-1);
    if (run) console.log("completed " + run.conclusion + " https://github.com/o/r/actions/runs/1");
  }
}
fs.writeFileSync(file, JSON.stringify(s));
`;
type Gh = { prs: { number: number; branch: string; title: string; open: boolean }[]; runs: { sha: string; conclusion: string }[]; releases: string[]; mayCreate: boolean; log?: string[] };
const gh = (change: Partial<Gh> = {}): Gh => {
  const file = join(root, "gh.json");
  const state = { ...(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}), ...change };
  writeFileSync(file, JSON.stringify(state));
  return state;
};

const script = (name: string, args: string[], extra: Record<string, string>) =>
  spawnSync("bash", [join(work, "scripts", name), ...args], {
    cwd: work,
    env: { ...env, PATH: `${join(root, "bin")}:${process.env.PATH}`, GH_REPO: "o/r", POLL_SECONDS: "0", CHECK_TIMEOUT: "20", UPSTREAM_URL: upstream, CHECK_CMD: "true", SYNC_REPORT: join(root, "report.md"), ...extra },
    encoding: "utf8",
  });
const sync = (extra: Record<string, string> = {}) => script("upstream-sync.sh", [], extra);
const publish = () => script("release-pr.sh", ["publish"], {});
const out = (run: { stdout: string }, name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(run.stdout)?.[1] ?? "";
const merge = (prepared: { stdout: string }) => script("release-pr.sh", ["merge", out(prepared, "branch"), out(prepared, "version"), out(prepared, "head")], {});
/** A person's click: approves the CI run (or re-runs it), which then ends as `conclusion`. */
const ci = (prepared: { stdout: string }, conclusion: string) => gh({ runs: [{ sha: out(prepared, "head"), conclusion }] });
/** Merges a prepared release: opened by the sync, approved by a person, merged by the next run. */
const release = (prepared: ReturnType<typeof script>) => {
  expect(merge(prepared).status).toBe(9);
  ci(prepared, "success");
  return ok(merge(prepared));
};
const ok = (run: ReturnType<typeof script>) => {
  expect(run.status, run.stdout + run.stderr).toBe(0);
  return run;
};
const forkTags = () => git(fork, "tag", "--list").split("\n").filter(Boolean).sort();
const forkFile = (file: string) => git(fork, "show", `nq/main:${file}`);
const report = () => readFileSync(join(root, "report.md"), "utf8");
const commit = (dir: string, file: string, text: string) => {
  writeFileSync(join(dir, file), text);
  git(dir, "add", file);
  git(dir, "commit", "-q", "-m", `change ${file}`);
};
const base = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).version.split("-")[0];

describe("hourly sync", () => {
  it("releases v<upstream>-nq.1 through a checked pull request and pushes no upstream tag, even from a clone that has them and follows tags", () => {
    // A developer's clone: an upstream remote that fetches tags, upstream's tags already local, push.followTags on.
    git(work, "remote", "add", "upstream", upstream);
    git(work, "fetch", "-q", "--tags", "upstream");
    git(work, "config", "push.followTags", "true");
    const before = git(fork, "rev-parse", "nq/main");
    const prepared = ok(sync());
    expect(out(prepared, "branch")).toBe(`nq-release/v${base}-nq.1`);
    expect(git(fork, "rev-parse", "nq/main")).toBe(before);
    expect(git(fork, "rev-parse", "main")).toBe(git(upstream, "rev-parse", "main"));
    expect(forkTags()).toEqual([]);
    expect(git(work, "config", "remote.upstream.tagOpt")).toBe("--no-tags");
    release(prepared);
    expect(gh().log?.filter((line) => line.startsWith("pr create"))).toHaveLength(1);
    ok(publish());
    expect(forkTags()).toEqual([`v${base}-nq.1`]);
    expect(git(fork, "rev-parse", `v${base}-nq.1`)).toBe(git(fork, "rev-parse", "nq/main"));
    expect(gh().releases).toEqual([`v${base}-nq.1`]);
    expect(forkFile("UPSTREAM.md")).toBe("upstream change");
    expect(forkFile("FORK.md")).toBe("fork patch");
    expect(forkFile(".github/upstream-base")).toBe(git(upstream, "rev-parse", "main"));
    // Done: the next hour finds nothing to do.
    ok(publish());
    expect(out(ok(sync()), "released")).toBe("none");
  }, 120_000);

  it("merges only upstream's later changes next time, across its version bump, though a squash leaves no merge commit", () => {
    // Both sides change the same line in the first round; a person settles it. The second round must not see it again.
    commit(upstream, "SHARED.md", "one\n");
    release(ok(sync()));
    ok(publish());
    git(work, "checkout", "-q", "-B", "patch", "origin/nq/main");
    commit(work, "SHARED.md", "fork's one\n");
    git(fork, "fetch", "-q", work, "patch");
    git(fork, "update-ref", "refs/heads/nq/main", git(work, "rev-parse", "patch"));
    commit(upstream, "OTHER.md", "two\n");
    for (const file of ["package.json", "orca-plugin.json", "package-lock.json"]) {
      const json = JSON.parse(readFileSync(join(upstream, file), "utf8"));
      json.version = "9.0.0";
      if (json.packages) json.packages[""].version = "9.0.0";
      commit(upstream, file, JSON.stringify(json, null, 2) + "\n");
    }
    commit(upstream, "dist/worker.mjs", "// upstream's build\n");
    const prepared = ok(sync());
    expect(out(prepared, "version")).toBe("9.0.0-nq.1");
    release(prepared);
    expect(forkFile("SHARED.md")).toBe("fork's one");
    expect(forkFile("OTHER.md")).toBe("two");
    expect(forkFile("dist/worker.mjs")).not.toContain("upstream's build");
  }, 120_000);

  it("reports a conflict (exit 3) and pushes nothing; MERGE_ONLY=1 leaves it to be resolved", () => {
    commit(upstream, "FORK.md", "upstream's\n");
    const run = sync();
    expect(run.status, run.stdout + run.stderr).toBe(3);
    expect(report()).toContain("- `FORK.md`");
    expect(git(fork, "branch", "--list", "nq-release/*")).toBe("");
    ok(sync({ MERGE_ONLY: "1" }));
    expect(git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("upstream-merge");
    expect(readFileSync(join(work, "FORK.md"), "utf8")).toContain("<<<<<<<");
    expect(readFileSync(join(work, ".github/upstream-base"), "utf8").trim()).toBe(git(upstream, "rev-parse", "main"));
  }, 120_000);

  it("merges nothing while the check waits for a person or has failed, and keeps the same commit next hour", () => {
    const before = git(fork, "rev-parse", "nq/main");
    const prepared = ok(sync());
    expect(merge(prepared).status).toBe(9);
    expect(report()).toContain("https://github.com/o/r/pull/40 and click **Approve workflows to run**");
    ci(prepared, "failure");
    expect(merge(prepared).status).toBe(4);
    expect(report()).toContain("`test` ended as `failure`");
    expect(git(fork, "rev-parse", "nq/main")).toBe(before);
    ok(publish());
    expect(forkTags()).toEqual([]);
    ci(prepared, "success");
    const again = ok(sync());
    expect(out(again, "head")).toBe(out(prepared, "head"));
    ok(merge(again));
    expect(gh().prs).toHaveLength(1);
    expect(git(fork, "rev-parse", "nq/main")).not.toBe(before);
  }, 120_000);

  it("links to the prepared pull request when Actions may not open it (exit 7), and takes the one a person opened", () => {
    gh({ mayCreate: false });
    const prepared = ok(sync());
    expect(merge(prepared).status).toBe(7);
    expect(report()).toContain(`https://github.com/o/r/compare/nq/main...nq-release/v${base}-nq.1?expand=1`);
    gh({ prs: [{ number: 7, branch: "nq-release/v0.0.1-nq.1", title: "old", open: true }, { number: 8, branch: out(prepared, "branch"), title: "by hand", open: true }] });
    ci(prepared, "success");
    ok(merge(ok(sync())));
    expect(gh().prs.map((pr) => pr.open)).toEqual([false, false]);
    expect(gh().log).toContain(`pr close 7 --comment Superseded by #8 (\`v${base}-nq.1\`).`);
    ok(publish());
    expect(forkTags()).toEqual([`v${base}-nq.1`]);
  }, 120_000);

  it("adds the upstream remote with --no-tags, fetches none of upstream's tags, and a dry run pushes nothing", () => {
    const run = ok(sync({ DRY_RUN: "1" }));
    expect(run.stdout).toMatch(/dry run: git push .*HEAD:refs\/heads\/nq-release\/v[\d.]+-nq\.1/);
    expect(git(work, "tag", "--list")).toBe("");
    expect(forkTags()).toEqual([]);
    expect(git(fork, "branch", "--list", "nq-release/*")).toBe("");
  }, 120_000);

  it("stops (exit 6) on any non-fork stable tag, whatever its version: Orca's installer prefers it to every prerelease", () => {
    git(fork, "tag", "v0.5.28-nq.1", "refs/heads/nq/main");
    git(upstream, "push", "-q", fork, "refs/tags/v0.5.27", "refs/tags/v0.5.28");
    const before = git(fork, "rev-parse", "refs/heads/nq/main");
    const run = sync();
    expect(run.status, run.stdout + run.stderr).toBe(6);
    expect(run.stdout).toContain("result=tags");
    expect(report()).toContain("`git push origin :refs/tags/v0.5.28`");
    expect(report()).toContain("`git push origin :refs/tags/v0.5.27`");
    expect(git(fork, "rev-parse", "refs/heads/nq/main")).toBe(before);
    expect(git(fork, "rev-parse", "refs/heads/main")).not.toBe(git(upstream, "rev-parse", "main"));
  }, 120_000);

  it("flags a non-fork prerelease only at or above the latest release, and a stable tag even before the first release", () => {
    git(fork, "tag", "v0.5.28-nq.1", "refs/heads/nq/main");
    git(fork, "tag", "v0.5.0-beta.1", "refs/heads/nq/main");
    git(upstream, "push", "-q", fork, "refs/tags/v0.6.0-beta.1");
    let run = sync();
    expect(run.status, run.stdout + run.stderr).toBe(6);
    expect(report()).toContain("`v0.6.0-beta.1`");
    expect(report()).not.toContain("v0.5.0-beta.1");
    // No fork release yet: a stable upstream tag still outranks the first one.
    for (const tag of ["v0.5.28-nq.1", "v0.5.0-beta.1", "v0.6.0-beta.1"]) git(fork, "tag", "-d", tag);
    git(upstream, "push", "-q", fork, "refs/tags/v0.5.27");
    run = sync({ DRY_RUN: "1" });
    expect(run.status, run.stdout + run.stderr).toBe(6);
    expect(report()).toContain("`v0.5.27`");
  }, 120_000);
});
