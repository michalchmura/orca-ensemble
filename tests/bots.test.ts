// Orca bots: a focused bot chat gives the panel an explicit state (not an empty Teams tab), a bot's home never gets
// team files or a lead, and a bot drives teams through `orca-ensemble` (built-in default team, the bot skill).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OrcaAdapter, type OrcaWorker, type WorkspaceRow } from "../src/worker/adapter";
import { createApi, type Api } from "../src/worker/api";
import { handleClient, DEFAULT_TEAM_NAME } from "../src/worker/client";
import { installClientCommandIfFree, reclaimCurrent, currentFile, writeCurrent } from "../src/worker/client-install";
import { Store } from "../src/worker/store";
import { BOT_SKILL } from "../src/shared/bot-skill";
import { botListings, isBotHomePath } from "../src/shared/bots";
import { blankTeam } from "../src/shared/team";
import type { ProjectView, StartInput } from "../src/shared/views";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ens-bots-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

type Project = { id: string; name: string; kind: "git" | "folder"; hostId: string; path: string };

function workerWith(workspaces: WorkspaceRow[], projects: Project[], context: { workspaceId?: string; displayName: string } | null): OrcaWorker {
  return {
    api: { major: 1, minor: 9 },
    host: {
      call: async <T,>(method: string) => {
        if (method === "workspace.list") return { workspaces } as T;
        if (method === "project.list") return { projects } as T;
        if (method === "workspace.readContext") return (context ? { ...context, branch: "", terminals: [] } : null) as T;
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

/** The API over a worker; `bots` is what `orca bot list --json` answers (an error when undefined: no CLI). */
function apiFor(worker: OrcaWorker, bots?: unknown) {
  const adapter = new OrcaAdapter(worker);
  const cliCalls: string[][] = [];
  adapter.runCli = (async (args: string[]) => {
    cliCalls.push(args);
    if (args[0] === "bot" && bots !== undefined) return bots;
    throw new Error("no orca CLI");
  }) as typeof adapter.runCli;
  return { api: createApi({ adapter, store: new Store(join(root, ".data")), settings: async () => ({ language: "auto", directive: true, defaultTeam: "", plannerAgent: "", plannerModel: "", runTitleInTabs: false }), locale: () => "en", problems: () => [] }), cliCalls };
}

const repoPath = () => join(root, "repo");
const repoRow = (): WorkspaceRow => ({ id: `p1::${repoPath()}`, kind: "worktree", name: "repo", projectId: "p1", path: repoPath(), branch: "main", hostId: "local" });
const repoProject = (): Project => ({ id: "p1", name: "repo", kind: "git", hostId: "local", path: repoPath() });
const botList = { bots: [{ id: "b1", name: "Dev setup & random" }], clients: [{ name: "Michał’s MacBook Air", onClient: "c1", bots: [{ id: "b2", name: "Homelab Assistant" }] }] };

describe("bot homes", () => {
  it("are paths under an Orca bots root", () => {
    expect(isBotHomePath("/home/me/.orca/bots/dev-setup-random")).toBe(true);
    expect(isBotHomePath("/home/me/.orca/bots")).toBe(true);
    expect(isBotHomePath("C:\\Users\\me\\.orca\\bots\\x")).toBe(true);
    expect(isBotHomePath("/home/me/.orca/botsy")).toBe(false);
    expect(isBotHomePath("/home/me/code/bots")).toBe(false);
    expect(isBotHomePath(null)).toBe(false);
  });

  it("are listed from `orca bot list`, with the paired computer a bot runs on", () => {
    expect(botListings(botList)).toEqual([
      { id: "b1", name: "Dev setup & random", on: null },
      { id: "b2", name: "Homelab Assistant", on: "Michał’s MacBook Air" },
    ]);
    expect(botListings(null)).toEqual([]);
    expect(botListings({ bots: [{ id: 3 }] })).toEqual([]);
  });
});

describe("the panel's state for a focused bot chat", () => {
  it("names the bot instead of showing an empty Teams tab: its home is a folder: workspace Orca doesn't list", async () => {
    const { api } = apiFor(workerWith([repoRow()], [repoProject()], { workspaceId: "folder:f-bot", displayName: "Dev setup & random" }), botList);
    const { focused } = await api.state();
    expect(focused).toMatchObject({ workspaceId: "folder:f-bot", name: "Dev setup & random", path: null, hostId: null, place: "bot", bot: { name: "Dev setup & random", on: null } });
  });

  it("says which paired computer a bot runs on", async () => {
    const { api } = apiFor(workerWith([], [], { workspaceId: "folder:f-2", displayName: "Homelab Assistant" }), botList);
    expect((await api.state()).focused).toMatchObject({ place: "bot", bot: { name: "Homelab Assistant", on: "Michał’s MacBook Air" } });
  });

  it("takes a listed folder under a bots root as a bot home without asking the CLI", async () => {
    const home = join(root, ".orca", "bots", "dev-setup-random");
    const row: WorkspaceRow = { id: "folder:f-bot", kind: "folder", name: "Dev setup & random", projectId: null, path: home, branch: null, hostId: "local" };
    const { api } = apiFor(workerWith([row], [], { workspaceId: "folder:f-bot", displayName: "Dev setup & random" }));
    expect((await api.state()).focused).toMatchObject({ place: "bot", path: home, bot: { name: "Dev setup & random", on: null } });
  });

  it("is unknown, not an empty Teams tab, when Orca lists no folder and no bot has that name", async () => {
    // A bot on a paired server the desktop's `orca bot list` doesn't name, or a hidden folder.
    const { api } = apiFor(workerWith([repoRow()], [repoProject()], { workspaceId: "folder:f-x", displayName: "Somewhere" }));
    expect((await api.state()).focused).toMatchObject({ place: "unknown", path: null, bot: null });
  });

  it("stays a workspace for a project's checkout, and doesn't ask for bots then", async () => {
    mkdirSync(repoPath());
    const { api, cliCalls } = apiFor(workerWith([repoRow()], [repoProject()], { workspaceId: `p1::${repoPath()}`, displayName: "repo" }), botList);
    expect((await api.state()).focused).toMatchObject({ place: "workspace", path: repoPath(), projectId: "p1", bot: null });
    expect(cliCalls.filter((args) => args[0] === "bot")).toEqual([]);
  });
});

describe("a bot's home", () => {
  it("never gets team files, a planner or a lead", async () => {
    const home = join(root, ".orca", "bots", "dev-setup-random");
    mkdirSync(home, { recursive: true });
    const { api } = apiFor(workerWith([], [], null));
    const refused = /bot's home.*notes only/s;
    await expect(api.createTeam({ root: home, name: "web" })).rejects.toThrow(refused);
    await expect(api.saveTeam({ root: home, team: blankTeam("web") })).rejects.toThrow(refused);
    await expect(api.planTeam({ root: home, goal: "x", name: "web" } as never)).rejects.toThrow(refused);
    await expect(api.start({ workspacePath: home, team: { kind: "inline", team: blankTeam("x") }, request: "hi" })).rejects.toThrow(refused);
    await expect(api.adopt({ terminalId: "t1", workspaceId: "folder:f-bot", path: home, team: { kind: "inline", team: blankTeam("x") } } as never)).rejects.toThrow(refused);
    expect(existsSync(join(home, ".agents"))).toBe(false);
  });
});

describe("orca-ensemble for bots", () => {
  const project: ProjectView = { id: "p1", name: "app", path: "/code/app", kind: "git", hostId: "local", teams: [] };
  function client(projects: ProjectView[], presets: unknown[] = []) {
    const started: StartInput[] = [];
    const api = {
      state: async () => ({ leads: [], projects, presets, settings: { language: "auto", directive: true, defaultTeam: "", plannerAgent: "", plannerModel: "", runTitleInTabs: false } }),
      start: async (input: StartInput) => (started.push(input), { terminalId: "term_new", workspaceId: "w1", path: "/wt/fix" }),
    } as unknown as Api;
    const run = (command: string, ...args: string[]) =>
      handleClient({ command, input: { args }, terminalId: null, workspaceId: null, userDataPath: null, cwd: "/", client: true }, { api, lastReply: async () => null, send: async () => true, state: () => null, workspaces: async () => [{ path: "/code/app", projectId: "p1" }] });
    return { run, started };
  }

  it("starts on the built-in default team when the project has no team file and there are no presets", async () => {
    const { run, started } = client([project]);
    const answer = await run("start", "/code/app", "--worktree", "fix", "Fix the login test");
    expect(answer.isError).toBe(false);
    expect(started[0]).toMatchObject({ projectPath: "/code/app", newWorkspace: { name: "fix" }, request: "Fix the login test", team: { kind: "inline", team: { name: DEFAULT_TEAM_NAME, mode: "auto", lead: { agent: "claude" } } } });
    expect(answer.text).toContain("built-in default team");
  });

  it("still asks for a team when the project has several, or presets exist", async () => {
    const two = { ...project, teams: [{ file: ".agents/teams/a.team.json", title: "a", errors: [], mode: "auto" as const }, { file: ".agents/teams/b.team.json", title: "b", errors: [], mode: "auto" as const }] };
    expect((await client([two]).run("start", "/code/app", "x")).isError).toBe(true);
    const preset = { id: "p-1", team: { ...blankTeam("Fast pair") }, updatedAt: "" };
    expect((await client([project], [preset]).run("start", "/code/app", "x")).isError).toBe(true);
  });

  it("prints the bot skill, which the repo also ships as skills/ensemble/SKILL.md", async () => {
    const answer = await client([project]).run("skill");
    expect(answer.text).toBe(BOT_SKILL);
    expect(BOT_SKILL).toMatch(/^---\nname: ensemble\n/);
    expect(BOT_SKILL).toContain("--worktree");
    expect(readFileSync(join(__dirname, "..", "skills", "ensemble", "SKILL.md"), "utf8")).toBe(BOT_SKILL);
    expect((await client([project]).run("help")).text).toContain("skill");
  });
});

describe("the commands' record and shim on a shared box", () => {
  const info = (pid: number) => ({ socket: `/s/${pid}.sock`, pluginRoot: "/plugin", node: "/node", pid });

  it("takes current.json back when the process it names is gone, and leaves a live one's", () => {
    writeCurrent(root, info(111));
    expect(reclaimCurrent(root, info(222), () => true)).toBe(false);
    expect(JSON.parse(readFileSync(currentFile(root), "utf8")).pid).toBe(111);
    expect(reclaimCurrent(root, info(222), () => false)).toBe(true);
    expect(JSON.parse(readFileSync(currentFile(root), "utf8")).pid).toBe(222);
    expect(reclaimCurrent(root, info(222), () => false)).toBe(false);
    rmSync(currentFile(root));
    expect(reclaimCurrent(root, info(333), () => true)).toBe(true);
  });

  it("installs orca-ensemble unless another program is there", () => {
    const path = installClientCommandIfFree(root);
    expect(path).toBe(join(root, ".local", "bin", "orca-ensemble"));
    expect(installClientCommandIfFree(root)).toBe(path);
    writeFileSync(path!, "#!/bin/sh\necho mine\n");
    expect(installClientCommandIfFree(root)).toBeNull();
    expect(readFileSync(path!, "utf8")).toBe("#!/bin/sh\necho mine\n");
  });
});
