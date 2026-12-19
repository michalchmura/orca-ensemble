// Workspaces on another host (SSH, a remote Orca server): the plugin runs beside the Orca that serves it, so it refuses
// them clearly instead of failing on the file system (ENOTSUP under macOS's /home autofs), and leaves their launches
// alone. A plugin hosted by the remote Orca server itself (stablyai/orca#54680) sees that server's workspaces as
// `local`, and works there as on a desktop.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OrcaAdapter, type OrcaWorker, type WorkspaceRow } from "../src/worker/adapter";
import { createApi } from "../src/worker/api";
import { onAgentLaunch, onAgentPrompt, type HookDeps } from "../src/worker/hooks";
import { Store } from "../src/worker/store";
import { hostLabel, isOwnHost, OtherHostError } from "../src/shared/hosts";
import { blankTeam } from "../src/shared/team";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ens-remote-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A worker whose Orca lists these workspaces and projects. */
function workerWith(workspaces: WorkspaceRow[], projects: { id: string; name: string; kind: "git" | "folder"; hostId: string; path: string }[], focused?: string): OrcaWorker & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    api: { major: 1, minor: 9 },
    host: {
      call: async <T,>(method: string) => {
        calls.push(method);
        if (method === "workspace.list") return { workspaces } as T;
        if (method === "project.list") return { projects } as T;
        if (method === "workspace.readContext") return (focused ? { workspaceId: focused, branch: "main", displayName: "repo", terminals: [] } : null) as T;
        if (method === "agents.list") return { agents: [] } as T;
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

const row = (path: string, hostId: string | null, projectId = "p1"): WorkspaceRow => ({ id: `${projectId}::${path}`, kind: "worktree", name: "repo", projectId, path, branch: "main", hostId });
const project = (path: string, hostId: string, id = "p1") => ({ id, name: "repo", kind: "git" as const, hostId, path });

function apiFor(worker: OrcaWorker) {
  return createApi({ adapter: new OrcaAdapter(worker), store: new Store(join(root, ".data")), settings: async () => ({ language: "auto", directive: true, defaultTeam: "" }), locale: () => "en", problems: () => [] });
}

describe("host ids", () => {
  it("take local, and no host at all, as the plugin's own machine", () => {
    expect(isOwnHost("local")).toBe(true);
    expect(isOwnHost(null)).toBe(true);
    expect(isOwnHost(undefined)).toBe(true);
    expect(isOwnHost(" ")).toBe(true);
    expect(isOwnHost("ssh:box")).toBe(false);
    expect(isOwnHost("runtime:env-1")).toBe(false);
  });

  it("name SSH hosts and remote Orca servers for people", () => {
    expect(hostLabel("ssh:box")).toBe("the SSH host box");
    expect(hostLabel("runtime:env-1")).toBe("the remote Orca server env-1");
    expect(hostLabel("other")).toBe("the host other");
  });
});

describe("a workspace on an SSH host, seen from the desktop's plugin", () => {
  it("is refused with a clear reason before anything touches its folder", async () => {
    const path = join(root, "remote-repo");
    const api = apiFor(workerWith([row(path, "ssh:box")], [project(path, "ssh:box")]));
    const refused = /machine it runs on.*the SSH host box/s;
    await expect(api.createTeam({ root: path, name: "web" })).rejects.toThrow(refused);
    await expect(api.saveTeam({ root: path, team: blankTeam("web") })).rejects.toThrow(refused);
    await expect(api.start({ workspacePath: path, team: { kind: "preset", presetId: "none" }, request: "go" })).rejects.toThrow(OtherHostError);
    await expect(api.start({ projectPath: path, newWorkspace: { name: "w" }, team: { kind: "preset", presetId: "none" }, request: "go" })).rejects.toThrow(OtherHostError);
    await expect(api.adopt({ terminalId: "t1", workspaceId: `p1::${path}`, path, team: { kind: "preset", presetId: "none" } })).rejects.toThrow(OtherHostError);
    await expect(api.planTeam({ root: path, goal: "a team", name: "team" })).rejects.toThrow(OtherHostError);
    // Nothing was made there (on a Mac this mkdir is what failed with ENOTSUP).
    expect(existsSync(path)).toBe(false);
  });

  it("is found by its project's host when Orca gives the workspace row none", async () => {
    const path = join(root, "remote-repo");
    const api = apiFor(workerWith([row(path, null)], [project(path, "runtime:env-1")]));
    await expect(api.createTeam({ root: path, name: "web" })).rejects.toThrow(/remote Orca server env-1/);
  });

  it("is told apart from a local workspace at the same path (two Linux machines)", async () => {
    const path = join(root, "repo");
    const worker = workerWith([row(path, "local", "p0"), row(path, "ssh:box", "p1")], [project(path, "local", "p0"), project(path, "ssh:box", "p1")]);
    const adapter = new OrcaAdapter(worker);
    expect(await adapter.hostOf({ path })).toBeNull();
    expect(await adapter.hostOf({ workspaceId: `p1::${path}` })).toBe("ssh:box");
    expect(await adapter.hostOf({ workspaceId: `p0::${path}` })).toBeNull();
    // By path alone it may be the local one, so the panel can still write there.
    const made = await apiFor(worker).createTeam({ root: path, name: "web" });
    expect(existsSync(join(path, made.file))).toBe(true);
  });

  it("leaves the project off the panel's list and marks the focused workspace as on another host", async () => {
    const local = join(root, "local-repo");
    const remote = "/home/me/remote-repo";
    const worker = workerWith([row(local, "local", "p0"), row(remote, "ssh:box")], [project(local, "local", "p0"), project(remote, "ssh:box")], `p1::${remote}`);
    const state = await apiFor(worker).state();
    expect(state.projects.map((entry) => entry.id)).toEqual(["p0"]);
    expect(state.focused?.hostId).toBe("ssh:box");
  });

  it("marks a local focused workspace as on no other host", async () => {
    const local = join(root, "local-repo");
    const state = await apiFor(workerWith([row(local, "local")], [project(local, "local")], `p1::${local}`)).state();
    expect(state.focused?.hostId).toBeNull();
  });
});

describe("a workspace on the plugin's own host", () => {
  // On a desktop, its own folders; when a headless Orca server hosts the plugin (stablyai/orca#54680), the server's
  // folders, which it also calls `local`.
  it.each([["local"], [null]] as const)("works as before (host %s)", async (hostId) => {
    const path = join(root, "repo");
    const api = apiFor(workerWith([row(path, hostId)], [project(path, hostId ?? "local")]));
    const made = await api.createTeam({ root: path, name: "web" });
    expect(made.file).toBe(".agents/teams/web.team.json");
    expect(JSON.parse(readFileSync(join(path, made.file), "utf8")).name).toBe("web");
  });

  it("works when Orca lists neither the workspace nor its project, as before", async () => {
    const path = join(root, "repo");
    const made = await apiFor(workerWith([], [])).createTeam({ root: path, name: "web" });
    expect(existsSync(join(path, made.file))).toBe(true);
  });
});

describe("the launch hooks for a workspace on another host", () => {
  let store: Store;
  beforeEach(async () => {
    store = new Store(join(root, ".data"));
    await store.load();
  });
  const deps = (host: string | null): HookDeps => ({
    orca: workerWith([], []),
    store,
    pluginRoot: "/Applications/plugins/ensemble",
    socket: "/tmp/orca-ensemble.sock",
    nodeBin: "/usr/local/bin/node",
    platform: "darwin",
    settings: async () => ({ directive: true, defaultTeam: "", language: "auto" }),
    locale: () => "en",
    hostOf: vi.fn(async () => host),
  });

  it("leave a remote agent's launch as it is: the desktop's bin folder and socket mean nothing there", async () => {
    const event = { agent: "claude", workspaceId: "p1::/home/me/repo", terminalId: "t1", command: "claude", env: { PATH: "/usr/bin" } };
    expect(await onAgentLaunch(deps("ssh:box"), event)).toBe(event);
  });

  it("still give a local agent agent-team", async () => {
    const event = await onAgentLaunch(deps(null), { agent: "claude", workspaceId: "p1::/Users/me/repo", terminalId: "t1", command: "claude", env: { PATH: "/usr/bin" } });
    expect(event.env.AGENT_TEAM_SOCKET).toBe("/tmp/orca-ensemble.sock");
    expect(event.env.PATH?.startsWith("/Applications/plugins/ensemble/bin:")).toBe(true);
  });

  it("treat a failed host lookup as this host, as before", async () => {
    const failing = { ...deps(null), hostOf: async () => { throw new Error("no Orca"); } };
    const event = await onAgentLaunch(failing, { agent: "claude", workspaceId: "p1::/Users/me/repo", terminalId: "t1", command: "claude", env: {} });
    expect(event.env.AGENT_TEAM_SOCKET).toBe("/tmp/orca-ensemble.sock");
  });

  it("don't make a remote agent that opens with @team a lead", async () => {
    const remote = deps("ssh:box");
    const changed = await onAgentPrompt(remote, { agent: "claude", terminalId: "t1", prompt: "@team\nbuild it", inputKind: "prompt" }, async () => ({ workspaceId: "p1::/home/me/repo", path: "/home/me/repo" }));
    expect(changed).toBeNull();
    expect(remote.hostOf).toHaveBeenCalledWith({ workspaceId: "p1::/home/me/repo", path: "/home/me/repo" });
    expect(store.lead("t1")).toBeUndefined();
  });
});
