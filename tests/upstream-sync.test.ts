// scripts/upstream-sync.sh never brings upstream's tags into the fork: an upstream vX.Y.Z outranks the fork's
// vX.Y.Z-nq.n, so an unpinned `orca plugin install` of the fork would pick upstream's code. Runs the real script on
// throwaway repositories: an "upstream" and a bare "fork" seeded with this checkout's files.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repo = resolve(__dirname, "..");
const env = {
  ...process.env,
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
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const sync = (extra: Record<string, string> = {}) =>
  spawnSync("bash", [join(work, "scripts", "upstream-sync.sh")], {
    cwd: work,
    env: { ...env, UPSTREAM_URL: upstream, CHECK_CMD: "true", SYNC_REPORT: join(root, "report.md"), ...extra },
    encoding: "utf8",
  });
const forkTags = () => git(fork, "tag", "--list").split("\n").filter(Boolean).sort();

describe("upstream-sync.sh", () => {
  it("releases v<upstream>-nq.1 and pushes no upstream tag, even from a clone that has them and follows tags", () => {
    // A developer's clone: an upstream remote that fetches tags, upstream's tags already local, push.followTags on.
    git(work, "remote", "add", "upstream", upstream);
    git(work, "fetch", "-q", "--tags", "upstream");
    git(work, "config", "push.followTags", "true");
    const run = sync();
    expect(run.status, run.stdout + run.stderr).toBe(0);
    const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
    const release = `v${pkg.version.split("-")[0]}-nq.1`;
    expect(run.stdout).toContain(`released=${release}`);
    expect(forkTags()).toEqual([release]);
    expect(git(work, "config", "remote.upstream.tagOpt")).toBe("--no-tags");
    // The release sits on upstream's commit: the rebase happened, only the tag didn't come along.
    expect(git(fork, "merge-base", "--is-ancestor", git(upstream, "rev-parse", "main"), "refs/heads/nq/main")).toBe("");
  }, 120_000);

  it("adds the upstream remote with --no-tags and fetches none of upstream's tags", () => {
    const run = sync({ DRY_RUN: "1" });
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(run.stdout).toMatch(/dry run: git push origin refs\/tags\/v[\d.]+-nq\.1/);
    expect(git(work, "tag", "--list", "v0.5.2*", "v0.6*").split("\n").filter((t) => t && !t.includes("-nq."))).toEqual([]);
    expect(forkTags()).toEqual([]);
  }, 120_000);

  it("stops (exit 6) on any non-fork stable tag, whatever its version: Orca's installer prefers it to every prerelease", () => {
    git(fork, "tag", "v0.5.28-nq.1", "refs/heads/nq/main");
    git(upstream, "push", "-q", fork, "refs/tags/v0.5.27", "refs/tags/v0.5.28");
    const before = git(fork, "rev-parse", "refs/heads/nq/main");
    const run = sync();
    expect(run.status, run.stdout + run.stderr).toBe(6);
    expect(run.stdout).toContain("result=tags");
    const report = readFileSync(join(root, "report.md"), "utf8");
    expect(report).toContain("`git push origin :refs/tags/v0.5.28`");
    expect(report).toContain("`git push origin :refs/tags/v0.5.27`");
    expect(git(fork, "rev-parse", "refs/heads/nq/main")).toBe(before);
    expect(git(fork, "rev-parse", "refs/heads/main")).not.toBe(git(upstream, "rev-parse", "main"));
  }, 120_000);

  it("flags a non-fork prerelease only at or above the latest release, and a stable tag even before the first release", () => {
    git(fork, "tag", "v0.5.28-nq.1", "refs/heads/nq/main");
    git(fork, "tag", "v0.5.0-beta.1", "refs/heads/nq/main");
    git(upstream, "push", "-q", fork, "refs/tags/v0.6.0-beta.1");
    let run = sync();
    expect(run.status, run.stdout + run.stderr).toBe(6);
    const report = readFileSync(join(root, "report.md"), "utf8");
    expect(report).toContain("`v0.6.0-beta.1`");
    expect(report).not.toContain("v0.5.0-beta.1");
    // No fork release yet: a stable upstream tag still outranks the first one.
    for (const tag of ["v0.5.28-nq.1", "v0.5.0-beta.1", "v0.6.0-beta.1"]) git(fork, "tag", "-d", tag);
    git(upstream, "push", "-q", fork, "refs/tags/v0.5.27");
    run = sync({ DRY_RUN: "1" });
    expect(run.status, run.stdout + run.stderr).toBe(6);
    expect(readFileSync(join(root, "report.md"), "utf8")).toContain("`v0.5.27`");
  }, 120_000);
});
