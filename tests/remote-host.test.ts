// Workspaces on another host (SSH, a remote Orca server): the plugin runs beside the Orca that serves it, so it refuses
// them clearly instead of failing on the file system (ENOTSUP under macOS's /home autofs), and leaves their launches
// alone. A plugin hosted by the remote Orca server itself (stablyai/orca#54680) sees that server's workspaces as
// `local`, and works there as on a desktop.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OrcaAdapter, type OrcaWorker, type WorkspaceRow } from "../src/worker/adapter";
import { createApi } from "../src/worker/api";
import { PairedServers, ServerPanels } from "../src/worker/servers";
import { saveTeamFile } from "../src/worker/teams";
import { atProject } from "../src/ui/panel/server-place";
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

type Cli = (args: string[]) => unknown;
/** An Orca CLI with no paired servers. */
const unpaired: Cli = (args) => {
  if (args[0] === "environment") return { environments: [] };
  throw new Error("not expected");
};

function adapterFor(worker: OrcaWorker, cli: Cli = unpaired): OrcaAdapter {
  const adapter = new OrcaAdapter(worker);
  adapter.runCli = (async (args: string[]) => cli(args)) as typeof adapter.runCli;
  return adapter;
}

function apiFor(worker: OrcaWorker, cli: Cli = unpaired, store = new Store(join(root, ".data"))) {
  return createApi({ adapter: adapterFor(worker, cli), store, settings: async () => ({ language: "auto", directive: true, defaultTeam: "", plannerAgent: "", plannerModel: "", runTitleInTabs: false }), locale: () => "en", problems: () => [] });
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
    mkdirSync(path);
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
    mkdirSync(path);
    const api = apiFor(workerWith([row(path, hostId)], [project(path, hostId ?? "local")]));
    const made = await api.createTeam({ root: path, name: "web" });
    expect(made.file).toBe(".agents/teams/web.team.json");
    expect(JSON.parse(readFileSync(join(path, made.file), "utf8")).name).toBe("web");
  });

  it("works when Orca's lists briefly don't have the workspace: its folder is here and no server has it", async () => {
    const path = join(root, "repo");
    mkdirSync(path);
    const made = await apiFor(workerWith([], [])).createTeam({ root: path, name: "web" });
    expect(existsSync(join(path, made.file))).toBe(true);
  });
});

// The official Orca 1.4.315 on a Mac with a paired server, as its sources answer: `workspace.readContext` describes the
// server's workspace from the server rows the desktop holds (its id and path on the server, no host), `workspace.list`
// and `project.list` read the desktop's own catalog only, and `worktree ps` names no omitted host. The CLI answers are
// those of two paired servers on one Linux box.
describe("a workspace on a paired Orca server, seen from the Mac's plugin", () => {
  const env = { id: "bcfcda69-b275-4dec-936b-81c5d140f7ca", name: "spark" };
  let serverPath: string;
  let serverId: string;
  let localPath: string;
  beforeEach(() => {
    serverPath = join(root, "home", "nq-agent-mch", "repo");
    serverId = `f6cb3105-821b-452f-95e2-cc42f11ffe4c::${serverPath}`;
    localPath = join(root, "mac-repo");
    mkdirSync(localPath);
  });
  const botRow = { worktreeId: "folder:38eed05d-22ab-4971-ac53-9e27cac34a99", workspaceKind: "folder-workspace", hostId: "local", path: "/home/nq-agent-mch/.orca/bots/dev", displayName: "Dev", bot: "Dev", botHome: true };
  const cli = (calls: string[][] = [], down = false): Cli => (args) => {
    calls.push(args);
    if (args[0] === "environment") return { environments: [env] };
    if (args[0] === "worktree" && args.includes(env.id)) {
      if (down) throw new Error("timed out");
      return { worktrees: [{ worktreeId: serverId, workspaceKind: "git", hostId: "local", path: serverPath, displayName: "repo", identity: { key: "wt2:local:9d55", executionHostId: "local", instanceId: "9d55" } }, botRow], hostScope: { hostIds: ["local"], omittedHostIds: [] } };
    }
    if (args[0] === "bot") return { bots: [] };
    throw new Error(`unexpected: ${args.join(" ")}`);
  };
  const mac = (focused?: string) => workerWith([row(localPath, "local", "mac")], [project(localPath, "local", "mac")], focused);

  it("is in neither list, and every write path refuses it without making a folder", async () => {
    const store = new Store(join(root, ".data"));
    await store.load();
    const api = apiFor(mac(serverId), cli(), store);
    const team = { kind: "inline" as const, team: blankTeam("x") };
    const refused = /the paired Orca server spark.*orca plugin open michalchmura\.ensemble/s;
    await expect(api.createTeam({ root: serverPath, name: "web" })).rejects.toThrow(refused);
    await expect(api.saveTeam({ root: serverPath, team: blankTeam("web") })).rejects.toThrow(refused);
    await expect(api.planTeam({ root: serverPath, goal: "", name: "web" })).rejects.toThrow(refused);
    await expect(api.start({ workspacePath: serverPath, team, request: "go" })).rejects.toThrow(refused);
    await expect(api.start({ projectPath: serverPath, newWorkspace: { name: "w" }, team, request: "go" })).rejects.toThrow(refused);
    await expect(api.adopt({ terminalId: "t1", workspaceId: serverId, path: serverPath, team })).rejects.toThrow(refused);
    // A run whose lead an earlier version recorded there: its report link is not written either.
    await store.setLead({ terminalId: "t2", workspaceId: serverId, path: serverPath, projectId: null, projectName: "repo", source: { kind: "inline" }, team: blankTeam("x"), language: "en", mode: null, locked: null, roles: [], brief: null, agentSessionId: null, createdAt: "", endedAt: null });
    vi.spyOn(store, "get").mockReturnValue({ id: "r1", leadAgentId: "t2" } as never);
    expect(await api.openReport({ runId: "r1" })).toMatchObject({ ok: false, error: expect.stringMatching(refused) });
    expect(existsSync(join(root, "home"))).toBe(false);
    expect(store.lead("t1")).toBeUndefined();
  });

  it("is named in the panel's state with its server, and so is a bot's chat there", async () => {
    const focused = (await apiFor(mac(serverId), cli()).state()).focused;
    expect(focused).toMatchObject({ path: serverPath, hostId: `runtime:${env.id}`, place: "workspace", bot: null, server: { ...env, worktreeId: serverId, command: "orca plugin open michalchmura.ensemble" } });
    const bot = (await apiFor(mac(botRow.worktreeId), cli()).state()).focused;
    expect(bot).toMatchObject({ hostId: `runtime:${env.id}`, place: "bot", bot: { name: "Dev", on: "spark" }, server: { worktreeId: botRow.worktreeId } });
  });

  it("is told from a folder at the same path on the Mac by its id", async () => {
    mkdirSync(serverPath, { recursive: true });
    const worker = workerWith([row(serverPath, "local", "mac")], [project(serverPath, "local", "mac")], serverId);
    const adapter = adapterFor(worker, cli());
    expect((await adapter.placeOf({ workspaceId: serverId, path: serverPath })).kind).toBe("other");
    expect(await adapter.placeOf({ workspaceId: `mac::${serverPath}` })).toEqual({ kind: "own" });
    await expect(apiFor(worker, cli()).adopt({ terminalId: "t1", workspaceId: serverId, path: serverPath, team: { kind: "inline", team: blankTeam("x") } })).rejects.toThrow(OtherHostError);
  });

  it("is not written to while the server doesn't answer, whether or not the path exists here", async () => {
    const api = apiFor(mac(serverId), cli([], true));
    await expect(api.createTeam({ root: serverPath, name: "web" })).rejects.toThrow(/wrote nothing.*spark didn't answer/s);
    expect((await api.state()).focused).toMatchObject({ place: "unknown", hostId: null, silent: ["spark"] });
    mkdirSync(serverPath, { recursive: true });
    await expect(apiFor(mac(), cli([], true)).createTeam({ root: serverPath, name: "web" })).rejects.toThrow(/wrote nothing/);
    expect(readdirSync(serverPath)).toEqual([]);
  });

  it("doesn't get in the way of the Mac's own workspaces: listed ones never ask the server, unlisted ones still work", async () => {
    const calls: string[][] = [];
    expect((await apiFor(mac(), cli(calls, true)).createTeam({ root: localPath, name: "web" })).file).toBe(".agents/teams/web.team.json");
    expect(calls).toEqual([]);
    const fresh = join(root, "fresh");
    mkdirSync(fresh);
    expect((await apiFor(mac(), cli()).createTeam({ root: fresh, name: "web" })).file).toBe(".agents/teams/web.team.json");
  });

  it("can't be made by the writer itself, nor can a file outside the teams folder", async () => {
    await expect(saveTeamFile(serverPath, blankTeam("web"))).rejects.toThrow(/wrote nothing/);
    expect(existsSync(join(root, "home"))).toBe(false);
    for (const file of ["../x.team.json", ".agents/teams/../../x.team.json", "x.team.json", ".agents/teams/x.json"]) await expect(saveTeamFile(localPath, blankTeam("web"), file)).rejects.toThrow(/Not a team file/);
  });

  it("the prompt hook's quick check asks no server and takes only a folder that is here", async () => {
    const calls: string[][] = [];
    const adapter = adapterFor(mac(), cli(calls));
    expect((await adapter.placeOf({ workspaceId: serverId }, true)).kind).toBe("unknown");
    expect((await adapter.placeOf({ path: localPath }, true)).kind).toBe("own");
    expect(calls).toEqual([]);
  });
});

describe("Ensemble's panel on a paired server", () => {
  const environment = "env-1";
  function panels(answer: Cli) {
    const calls: string[] = [];
    const run = (async (args: string[]) => {
      calls.push(args.join(" "));
      return args[0] === "environment" ? { environments: [{ id: environment, name: "my box" }] } : answer(args);
    }) as never;
    return { calls, open: (worktreeId = "p::/home/me/repo") => new ServerPanels(run, new PairedServers(run)).open({ environment, worktreeId }), both: new ServerPanels(run, new PairedServers(run)) };
  }
  const working: Cli = (args) => {
    if (args[1] === "list") return { plugins: [{ pluginKey: "michalchmura.ensemble" }] };
    if (args[1] === "open") return { kind: "link", url: "http://127.0.0.1:1/open?t=x" };
    if (args[1] === "create") return { terminal: { handle: "term_1" } };
    return {};
  };

  it("shows the link in a terminal of that workspace on the server, and closes the one it opened before", async () => {
    const { calls, both } = panels(working);
    expect(await both.open({ environment, worktreeId: "p::/home/me/repo" })).toEqual({ ok: true, shown: "link", server: "my box", command: "orca plugin open michalchmura.ensemble" });
    expect(calls.at(-1)).toBe("terminal create --environment env-1 --worktree id:p::/home/me/repo --title [MC] Ensemble --command orca plugin open michalchmura.ensemble --focus");
    await both.open({ environment, worktreeId: "folder:f1" });
    expect(calls).toContain("terminal close --terminal term_1 --environment env-1");
    expect(calls.at(-1)).toContain("--worktree folder:f1 ");
  });

  it("says what is missing on the server, with the command that helps", async () => {
    const broken = (step: string, message: string): Cli => (args) => {
      if (args[1] === step) throw new Error(message);
      return working(args);
    };
    expect(await panels(broken("list", "Plugin service is not available on this runtime")).open()).toMatchObject({ ok: false, reason: "no-plugins" });
    expect(await panels(broken("list", "timed out")).open()).toMatchObject({ ok: false, reason: "unreachable", detail: "timed out" });
    expect(await panels((args) => (args[1] === "list" ? { plugins: [] } : working(args))).open()).toMatchObject({ ok: false, reason: "not-installed", command: "orca plugin install michalchmura/orca-ensemble --environment 'my box'" });
    const noLink = panels(broken("open", "only the Orca desktop app can do this"));
    expect(await noLink.open()).toMatchObject({ ok: false, reason: "no-link" });
    expect(noLink.calls.some((call) => call.startsWith("terminal"))).toBe(false);
    expect(await panels(broken("create", "no such worktree")).open()).toMatchObject({ ok: false, reason: "no-terminal" });
  });

  it("works on a picked project there, as nothing has the focus on a server", () => {
    const projects = [{ id: "p1", name: "app", path: "/home/me/app", kind: "git", hostId: "local", teams: [] }, { id: "p2", name: "api", path: "/home/me/api", kind: "git", hostId: "local", teams: [] }];
    const state = { server: "box", focused: null, projects } as never;
    expect(atProject(state, null).focused).toBeNull();
    expect(atProject(state, "/home/me/api").focused).toMatchObject({ path: "/home/me/api", projectPath: "/home/me/api", projectKind: "git", place: "workspace", hostId: null });
    expect(atProject({ ...(state as object), projects: [projects[0]] } as never, null).focused?.path).toBe("/home/me/app");
    const desktop = { server: null, focused: null, projects } as never;
    expect(atProject(desktop, "/home/me/api")).toBe(desktop);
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
    settings: async () => ({ directive: true, defaultTeam: "", plannerAgent: "", plannerModel: "", runTitleInTabs: false, language: "auto" }),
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

  it("don't make an agent a lead where nothing shows the workspace to be here", async () => {
    const place = { workspaceId: "p1::/home/me/repo", path: "/home/me/repo" };
    const event = { agent: "claude", terminalId: "t1", prompt: "@team\nbuild it", inputKind: "prompt" };
    expect(await onAgentPrompt({ ...deps(null), isHere: async () => false }, event, async () => place)).toBeNull();
    expect(store.lead("t1")).toBeUndefined();
  });

  it("don't make a remote agent that opens with @team a lead", async () => {
    const remote = deps("ssh:box");
    const changed = await onAgentPrompt(remote, { agent: "claude", terminalId: "t1", prompt: "@team\nbuild it", inputKind: "prompt" }, async () => ({ workspaceId: "p1::/home/me/repo", path: "/home/me/repo" }));
    expect(changed).toBeNull();
    expect(remote.hostOf).toHaveBeenCalledWith({ workspaceId: "p1::/home/me/repo", path: "/home/me/repo" });
    expect(store.lead("t1")).toBeUndefined();
  });
});

describe("the server's panel in a paired desktop's window", () => {
  const server = () => {
    const path = join(root, "repo");
    const other = join(root, "other");
    for (const dir of [path, other]) mkdirSync(dir);
    // Orca lists a bot's home beside the workspaces.
    const bot = join(root, ".orca", "bots", "helper");
    mkdirSync(bot, { recursive: true });
    const worker = workerWith([row(path, "local"), row(other, "local", "p2"), row(bot, "local", "p3")], [project(path, "local"), project(other, "local", "p2")]);
    return { api: apiFor(worker), path, other, bot, viewer: { workspaceId: `p1::${path}` } };
  };

  it("works on the workspace that window shows, and on a picked project when it shows none of the server's", async () => {
    const { api, path, bot, viewer } = server();
    const shown = await api.state({}, viewer);
    expect(shown.focused).toMatchObject({ path, place: "workspace", projectPath: path, hostId: null });
    expect(shown).toMatchObject({ viewer: true, server: expect.any(String) });
    for (const workspaceId of ["folder:bot-home", `p3::${bot}`]) {
      expect(await api.state({}, { workspaceId })).toMatchObject({ focused: null, viewer: false, server: expect.any(String) });
    }
  });

  it("hands a file to that window, only for the workspace it shows", async () => {
    const { api, path, other, viewer } = server();
    const made = await api.createTeam({ root: path, name: "web" }, viewer);
    expect(made).toMatchObject({ opened: true, show: { method: "editor.open", params: { workspaceId: `p1::${path}`, path: made.file } } });
    expect(existsSync(join(path, made.file))).toBe(true);
    const elsewhere = await api.openTeamFile({ root: other, file: ".agents/teams/web.team.json" }, viewer);
    expect(elsewhere).toMatchObject({ ok: false, error: expect.stringMatching(/Open the workspace/) });
    expect(elsewhere.show).toBeUndefined();
    expect(await api.focus({ terminalId: "t1" }, viewer)).toEqual({ ok: true, shown: "agent", show: { method: "terminal.focus", params: { terminalId: "t1" } } });
  });
});
