// #50: the plugin worker runs on the desktop, so an SSH/remote workspace's files and agents can't be reached. The
// focused workspace's hostId is exposed to the panel, and team-file and start actions refuse a remote workspace.
// In this fork hostId is null for the plugin's own host, and the refusal names the host (src/shared/hosts.ts).
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OrcaAdapter, type OrcaWorker, type WorkspaceRow } from "../src/worker/adapter";
import { createApi } from "../src/worker/api";
import { Store } from "../src/worker/store";
import { checkTeam } from "../src/shared/team";

interface ProjectRow {
  id: string;
  name: string;
  kind: "git" | "folder";
  hostId: string;
  path: string;
  hidden?: boolean;
}

function workerWith(rows: WorkspaceRow[], projects: ProjectRow[] = [], context: { workspaceId?: string; branch: string; displayName: string; terminals: { id: string }[] } | null = null): OrcaWorker {
  return {
    api: { major: 1, minor: 14 },
    host: {
      call: async <T,>(method: string) => {
        if (method === "workspace.list") return { workspaces: rows } as T;
        if (method === "project.list") return { projects } as T;
        if (method === "workspace.readContext") return context as T;
        if (method === "agents.list") return { agents: [] } as T;
        if (method === "settings.get") return { settings: {} } as T;
        return {} as T;
      },
      has: () => true,
    },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    hooks: { on: () => ({ dispose() {} }) },
    panels: { handle: () => ({ dispose() {} }), post() {} },
    storage: { get: async () => null, set: async () => undefined },
    settings: { get: async () => null },
    log() {},
  };
}

const checked = checkTeam({ version: 1, name: "web", mode: "auto", lead: { agent: "claude" }, roles: [{ name: "writer", agent: "claude", folders: ["notes"], instructions: "Writes notes." }] });
if (!checked.ok) throw new Error(checked.errors.join("\n"));
const team = checked.team;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "oat-remote-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function apiFor(rows: WorkspaceRow[], projects: ProjectRow[] = [], context: Parameters<typeof workerWith>[2] = null) {
  const adapter = new OrcaAdapter(workerWith(rows, projects, context));
  const store = new Store(join(root, ".data"));
  await store.load();
  return createApi({ adapter, store, settings: async () => ({ language: "auto", directive: true, defaultTeam: "", plannerAgent: "", plannerModel: "", runTitleInTabs: false }), locale: () => "en", problems: () => [] });
}

const row = (id: string, path: string, hostId: string | null, kind: WorkspaceRow["kind"] = "worktree"): WorkspaceRow => ({ id, kind, name: "main", path, branch: "main", hostId });

describe("the focused workspace's host", () => {
  it("is exposed to the panel from workspace.list", async () => {
    const id = `repo::${root}`;
    const remote = await apiFor([row(id, root, "ssh:devbox")], [], { workspaceId: id, branch: "main", displayName: "main", terminals: [] });
    expect((await remote.state()).focused?.hostId).toBe("ssh:devbox");
    const local = await apiFor([row(id, root, "local")], [], { workspaceId: id, branch: "main", displayName: "main", terminals: [] });
    expect((await local.state()).focused?.hostId).toBeNull();
  });
});

describe("a folder workspace's instance suffix (#49)", () => {
  it("is not taken for part of its path when looking up where the workspace is", async () => {
    const adapter = new OrcaAdapter(workerWith([row("other", root, "local", "folder")]));
    expect(await adapter.placeOf({ workspaceId: `p::${root}::workspace:${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}` }, true)).toEqual({ kind: "own" });
  });
});

describe("a remote workspace", () => {
  const rows = () => [row(`repo::${root}`, root, "ssh:devbox")];

  it("refuses team-file actions and starting a team, before writing anything", async () => {
    const api = await apiFor(rows());
    await expect(api.createTeam({ root, name: "web" })).rejects.toThrow(/on this machine|SSH host devbox/);
    await expect(api.saveTeam({ root, team, file: ".agents/teams/web.team.json" })).rejects.toThrow(/on this machine|SSH host devbox/);
    await expect(api.teamFiles({ root })).rejects.toThrow(/on this machine|SSH host devbox/);
    await expect(api.planTeam({ root, goal: "a team", name: "team" })).rejects.toThrow(/on this machine|SSH host devbox/);
    await expect(api.start({ workspacePath: root, team: { kind: "inline", team }, request: "go" })).rejects.toThrow(/on this machine|SSH host devbox/);
    await expect(api.adopt({ terminalId: "t", workspaceId: `repo::${root}`, path: root, team: { kind: "inline", team } })).rejects.toThrow(/on this machine|SSH host devbox/);
    expect(existsSync(join(root, ".agents"))).toBe(false);
  });

  it("refuses a new worktree of a remote project", async () => {
    const projects: ProjectRow[] = [{ id: "github:me/app", name: "app", kind: "git", hostId: "ssh:devbox", path: root }];
    const api = await apiFor(rows(), projects);
    await expect(api.start({ projectPath: root, newWorkspace: { name: "feature" }, team: { kind: "inline", team }, request: "go" })).rejects.toThrow(/on this machine|SSH host devbox/);
  });

  it("still lets a local workspace list, create and save team files", async () => {
    const api = await apiFor([row(`repo::${root}`, root, "local")]);
    const created = await api.createTeam({ root, name: "web" });
    expect(created.file).toBe(".agents/teams/web.team.json");
    expect((await api.teamFiles({ root })).map((entry) => entry.title)).toEqual(["web"]);
    const saved = await api.saveTeam({ root, team: { ...team, name: "renamed" }, file: created.file });
    expect(saved.file).toBe(created.file);
  });
});
