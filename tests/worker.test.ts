import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { outdatedTaiwanTerms } from "./taiwan-terms";
import { OrcaAdapter, type OrcaWorker } from "../src/worker/adapter";
import { advance, handleShim, initCollaboration, onAgentStatus, reapGonePlanners, reconcile, reports, trySummarize } from "../src/worker/collab";
import { createApi } from "../src/worker/api";
import { LAUNCH_MARKER, onAgentLaunch, onAgentPrompt, OPENCODE_HOOK_BUDGET_MS, parseDirective, shellQuote, shellTokens, shellWords, takeHookLaunchNote, type HookDeps } from "../src/worker/hooks";
import { detectOrchestration, Orchestra, resetOrchestrationSupport } from "../src/worker/orchestra";
import { MEMBER_LAUNCH_TTL_MS, Store, type LeadSession } from "../src/worker/store";
import { lastReplyFromScreen, typedAfter } from "../src/worker/transcripts";
import { addHandoff, addTasks, claimTask, createRun, finishMember, MAX_REMINDERS, openHandoffs, tabName, undeliveredHandoffs, updateMember, upsertMember, type Run } from "../src/shared/collab";
import { checkTeam, type Team } from "../src/shared/team";

const worker: OrcaWorker = {
  api: { major: 1, minor: 9 },
  host: { call: async <T,>() => ({}) as T, has: () => true },
  commands: { register: () => ({ dispose() {} }) },
  events: { on: () => ({ dispose() {} }) },
  hooks: { on: () => ({ dispose() {} }) },
  panels: { handle: () => ({ dispose() {} }), post() {} },
  storage: { get: async () => null, set: async () => undefined },
  settings: { get: async () => null },
  log() {},
};

/** Orca without Orca: launches become terminal ids, sends are recorded, every agent is alive. */
class FakeOrca extends OrcaAdapter {
  launched: { terminalId: string; agent: string; model?: string; prompt: string; surface: string }[] = [];
  sent: { terminalId: string; text: string }[] = [];
  private next = 1;
  constructor() {
    super(worker);
  }
  override async launch(input: { path: string; agent: string; model?: string; effort?: string; prompt: string; surface?: "chat" | "terminal" }) {
    const terminalId = `term_m${this.next++}`;
    const surface = input.surface ?? "terminal";
    this.launched.push({ terminalId, agent: input.agent, model: input.model, prompt: input.prompt, surface });
    this.agents.set(terminalId, { terminalId, title: null, agent: input.agent, state: "working", stateStartedAt: Date.now(), workspaceId: "w", at: Date.now() });
    return { terminalId, surface, note: null };
  }
  override async send(terminalId: string, text: string) {
    this.sent.push({ terminalId, text });
    this.noteWorking(terminalId);
    return true;
  }
  /** Terminals that were closed: no agent row, not alive. */
  gone = new Set<string>();
  override async listAgents() {
    return [...this.agents.values()].filter((row) => !this.gone.has(row.terminalId ?? ""));
  }
  override async terminalAlive(terminalId?: string) {
    return !this.gone.has(terminalId ?? "");
  }
  /** The agent is busy in a turn of its own (a background command woke it). */
  busy(terminalId: string) {
    const row = this.agents.get(terminalId)!;
    this.agents.set(terminalId, { ...row, state: "working", at: Date.now() });
  }
  override async readTerminal() {
    return [] as string[];
  }
  /** When each terminal last printed, as `orca terminal show` reports it; others show nothing. */
  outputAt = new Map<string, number>();
  override async runCli<T>(args?: string[]): Promise<T> {
    const terminal = args?.[0] === "terminal" && args[1] === "show" ? args[args.indexOf("--terminal") + 1] : undefined;
    if (terminal && this.outputAt.has(terminal)) return { terminal: { connected: true, lastOutputAt: this.outputAt.get(terminal) } } as T;
    return {} as T;
  }
  /** Help and other non-JSON probes answer like any other call (the CLI is "there"). */
  override async rawCli(args: string[]): Promise<string> {
    await this.runCli(args);
    return "";
  }
  override async piModels() {
    return ["fluxcode-国模/deepseek-v4.1-flash", "fluxcode-国模/qwen-max"];
  }
  idle(terminalId: string) {
    const row = this.agents.get(terminalId)!;
    this.agents.set(terminalId, { ...row, state: "done", at: Date.now() });
  }
}

/** Orca from before its orchestration: every verb is unknown to it. */
class PlainOrca extends FakeOrca {
  override async runCli<T>(args: string[]): Promise<T> {
    if (args[0] === "orchestration") throw new Error(`error: unknown command 'orchestration'`);
    return super.runCli<T>(args);
  }
}

/** An orca CLI that can't be run at all (not found, or every call fails): each call rejects. */
class OfflineOrca extends FakeOrca {
  calls: string[][] = [];
  override async runCli<T>(args: string[]): Promise<T> {
    this.calls.push(args);
    throw new Error("The orca CLI was not found next to Orca.");
  }
}

/** The CLI verb of a call, such as "orchestration send". */
const verb = (args: string[]) => args.slice(0, 2).join(" ");

/**
 * Orca with its orchestration: the CLI answers per verb from `responses` (a value, or a function of the call's args,
 * which may throw); a verb without one answers `{}`, so the support probe (`worker-start --help`) succeeds.
 */
class OrchestratingOrca extends FakeOrca {
  responses = new Map<string, unknown>();
  calls: string[][] = [];
  override async runCli<T>(args: string[]): Promise<T> {
    this.calls.push(args);
    const head = verb(args);
    if (this.responses.has(head)) {
      const answer = this.responses.get(head);
      if (typeof answer === "function") return (answer as (args: string[]) => unknown)(args) as T;
      return answer as T;
    }
    return {} as T;
  }
  /** The calls of one verb, without the support probe (`--help`). */
  callsOf(head: string): string[][] {
    return this.calls.filter((args) => verb(args) === head && !args.includes("--help"));
  }
}

const team = (mode: Team["mode"]): Team => {
  const checked = checkTeam({
    version: 1,
    name: "notes",
    mode,
    lead: { agent: "claude", model: "haiku", surface: "terminal" },
    roles: [
      { name: "writer", agent: "claude", model: "haiku", folders: ["notes"], instructions: "Writes notes.", surface: "terminal" },
      { name: "checker", agent: "codex", model: "gpt-5.5", folders: ["checks"], instructions: "Writes checks.", surface: "terminal" },
    ],
  });
  if (!checked.ok) throw new Error(checked.errors.join("\n"));
  return checked.team;
};

let fake: FakeOrca;
let store: Store;
let root: string;

const lead = (mode: Team["mode"], language: "en" | "zh" = "en"): LeadSession => ({
  terminalId: "lead1",
  workspaceId: "w",
  path: root,
  projectId: null,
  projectName: "proj",
  source: { kind: "inline" },
  team: team(mode),
  language,
  mode: null,
  locked: null,
  roles: [],
  brief: null,
  agentSessionId: null,
  createdAt: new Date().toISOString(),
  endedAt: null,
});

const shim = (terminalId: string, command: string, input: unknown = {}) => handleShim({ command, input, terminalId, workspaceId: "w", userDataPath: null, cwd: root });

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "oat-"));
  fake = new FakeOrca();
  store = new Store(join(root, ".data"));
  await store.load();
  initCollaboration(fake, store, async (session) => ({ team: session.team, source: "the test team" }), "/plugins/ensemble/bin/agent-team");
});

describe("the run's title in member tab names (#92)", () => {
  /** Starts with the setting as `on.value`; `names` lists each rename Orca was asked for. */
  const named = (on: { value: boolean }) => {
    const renames: string[][] = [];
    class NamingOrca extends PlainOrca {
      override async runCli<T>(args: string[]): Promise<T> {
        if (verb(args) === "terminal rename") renames.push(args);
        return super.runCli<T>(args);
      }
    }
    const orca = new NamingOrca();
    initCollaboration(orca, store, async (session) => ({ team: session.team, source: "the test team" }), "/plugins/ensemble/bin/agent-team", null, async () => on.value);
    return { orca, names: () => renames.map((args) => [args[args.indexOf("--terminal") + 1], args[args.indexOf("--title") + 1]]) };
  };
  const finish = async (orca: FakeOrca, terminalId: string) => {
    // An idle lead takes the member's result at once.
    orca.agents.set("lead1", { terminalId: "lead1", title: null, agent: "claude", state: "done", stateStartedAt: Date.now(), workspaceId: "w", at: Date.now() });
    await shim(terminalId, "report", { result: "done" });
    orca.idle(terminalId);
  };
  const delegate = (title: string) => shim("lead1", "delegate", { tasks: [{ role: "writer", task: "Write it" }], title });

  it("names a member after its role while the setting is off", async () => {
    const { orca, names } = named({ value: false });
    await store.setLead(lead("delegation"));
    await delegate("Add retry logic");
    await finish(orca, "term_m1");
    expect((await delegate("Fix the login page")).text).toContain("continued");
    expect(names()).toEqual([["term_m1", "writer"]]);
  });

  it("puts the run's title first, renames a reused member for new work, and leaves its title in the run alone", async () => {
    const on = { value: true };
    const { orca, names } = named(on);
    await store.setLead(lead("delegation"));
    await delegate("Add retry logic");
    expect(names()).toEqual([["term_m1", "Add retry logic · writer"]]);
    expect(store.member("term_m1")).toMatchObject({ title: "writer", tabName: "Add retry logic · writer" });
    expect(store.leadRun("lead1", true)!.members.map((member) => member.title)).toEqual(["writer"]);

    await finish(orca, "term_m1");
    expect((await delegate("Fix the login page")).text).toContain("continued");
    expect(names().slice(1)).toEqual([["term_m1", "Fix the login page · writer"]]);

    // The same work again changes nothing; turned off, the next work gives the member its own name back.
    await finish(orca, "term_m1");
    await delegate("Fix the login page");
    expect(names()).toHaveLength(2);
    await finish(orca, "term_m1");
    on.value = false;
    await delegate("Anything");
    expect(names().slice(2)).toEqual([["term_m1", "writer"]]);
    expect(store.member("term_m1")?.tabName).toBeUndefined();
  });

  it("shortens a long title so the role stays visible, and uses the role alone without a title", () => {
    const name = tabName("tester 2", { id: "R1", title: "Rework how the importer\nretries failed uploads" });
    expect(name).toBe("Rework how the importer… · tester 2");
    expect(tabName("tester", { id: "R1", title: "R1" })).toBe("tester");
    expect(tabName("tester")).toBe("tester");
  });
});

describe("agent-team for terminals outside a team", () => {
  it("refuses, and says how to start a team", async () => {
    const reply = await shim("term_x", "status");
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("@team");
  });
});

describe("delegation through agent-team", () => {
  it("starts members on their own agents and models, takes their reports, and gives them to the lead", async () => {
    await store.setLead(lead("delegation"));
    const status = await shim("lead1", "status");
    expect(status.isError).toBe(false);
    expect(status.text).toContain("You are the lead of an agent team in Orca");
    expect((await shim("lead1", "status")).text).not.toContain("You are the lead of an agent team in Orca");

    const delegated = await shim("lead1", "delegate", { tasks: [{ role: "writer", task: "Write notes/a.txt" }, { role: "checker", task: "Write checks/a.check" }], title: "Docs" });
    expect(delegated.isError).toBe(false);
    expect(fake.launched.map((entry) => [entry.agent, entry.model])).toEqual([["claude", "haiku"], ["codex", "gpt-5.5"]]);
    // Each launch carries the marker the launch hook ties to its terminal; codex gets its standing instructions inline.
    expect(fake.launched.every((entry) => LAUNCH_MARKER.test(entry.prompt))).toBe(true);
    expect(fake.launched[1]!.prompt).toContain('You are the "checker" member');
    expect(store.members().map((member) => member.role).sort()).toEqual(["checker", "writer"]);

    const [writer, checker] = fake.launched.map((entry) => entry.terminalId) as [string, string];
    expect((await shim(writer, "report", { result: "Wrote notes/a.txt" })).isError).toBe(false);
    // Plain words, as the CLI sends them.
    expect((await shim(checker, "report", { text: "Wrote checks/a.check", message: "Wrote checks/a.check", result: "Wrote checks/a.check" })).isError).toBe(false);
    const run = store.leadRun("lead1", false)!;
    // Members are named after their roles.
    expect(run.members.map((member) => [member.title, member.state, member.result])).toEqual([["writer", "done", "Wrote notes/a.txt"], ["checker", "done", "Wrote checks/a.check"]]);

    const waited = await shim("lead1", "wait", { timeoutSeconds: 5 });
    expect(waited.text).toContain("Every member has finished");
    expect(waited.text).toContain("Wrote checks/a.check");
    const flow = store.get(run.id)!.events.map((event) => `${event.component}:${event.action}`);
    expect(flow).toEqual(expect.arrayContaining(["split:split", "split:assign", "contexts:start", "reports:report", "reports:collect"]));
  });

  it("starts a new member for a role whose member's terminal was closed, though Orca still lists its agent", async () => {
    await store.setLead(lead("delegation"));
    await shim("lead1", "delegate", { tasks: [{ role: "writer", task: "Write notes/a.txt" }], title: "Docs" });
    const writer = fake.launched[0]!.terminalId;
    await shim(writer, "report", { result: "Wrote notes/a.txt" });
    // The user closed its terminal; Orca's agent row for it is still fresh and idle.
    fake.idle(writer);
    fake.gone.add(writer);
    const again = await shim("lead1", "delegate", { tasks: [{ role: "writer", task: "Write notes/b.txt" }] });
    expect(again.isError).toBe(false);
    expect(fake.launched.map((entry) => entry.terminalId)).toEqual([writer, "term_m2"]);
    expect(fake.sent.filter((entry) => entry.terminalId === writer)).toEqual([]);
  });

  it("fails a member whose terminal closed before it reported, instead of taking its screen as the report", async () => {
    await store.setLead(lead("delegation"));
    await shim("lead1", "delegate", { tasks: [{ role: "checker", task: "Write checks/a.check" }], title: "Checks" });
    const checker = fake.launched[0]!.terminalId;
    const runId = store.leadRun("lead1", false)!.id;
    await onAgentStatus({ terminalId: checker, state: "working" });
    await store.mutate(runId, (current) => updateMember(current, checker, { dispatchedAt: new Date(Date.now() - 60_000).toISOString() }, new Date().toISOString()));
    fake.gone.add(checker);
    fake.idle(checker);
    await onAgentStatus({ terminalId: checker, state: "done" });
    const member = store.get(runId)!.members.find((entry) => entry.agentId === checker)!;
    expect(member.state).toBe("failed");
    expect(member.result).toContain("terminal was closed");
  });

  it("starts a member whose team asks for a chat as a chat, without the launch marker", async () => {
    const chatted = checkTeam({
      version: 1,
      name: "chat",
      mode: "delegation",
      lead: { agent: "claude", model: "haiku", surface: "terminal" },
      roles: [{ name: "writer", agent: "codex", model: "gpt-5.5", surface: "chat", folders: ["notes"], instructions: "Writes notes." }],
    });
    if (!chatted.ok) throw new Error(chatted.errors.join("\n"));
    await store.setLead({ ...lead("delegation"), team: chatted.team });
    const delegated = await shim("lead1", "delegate", { tasks: [{ role: "writer", task: "Write notes/a.txt" }], title: "Docs" });
    expect(delegated.isError).toBe(false);
    const launch = fake.launched[0]!;
    expect(launch.surface).toBe("chat");
    expect(LAUNCH_MARKER.test(launch.prompt)).toBe(false);
    expect(launch.prompt).toContain("'/plugins/ensemble/bin/agent-team' status");
    expect(delegated.text).toContain("- writer (codex/gpt-5.5): started");
    expect(store.member(launch.terminalId)?.surface).toBe("chat");
    expect(launch.prompt).toContain("Write notes/a.txt");
  });

  it("gives work to an idle chat member of an earlier run after the worker restarted, instead of calling it busy (#38)", async () => {
    // A restarted worker has had no status event from a chat that has stayed idle since: only `orca agent list` knows it.
    class RestartedOrca extends FakeOrca {
      listCalls: string[][] = [];
      override async runCli<T>(args: string[]): Promise<T> {
        if (args[0] !== "agent" || args[1] !== "list") return super.runCli<T>(args);
        this.listCalls.push(args);
        return { agents: [{ orcaSessionId: "old1", kind: "chat", agent: "codex", state: "done", paneKey: "structured-agent-session-old1:pane1" }] } as T;
      }
    }
    const restarted = new RestartedOrca();
    initCollaboration(restarted, store, async (session) => ({ team: session.team, source: "the test team" }), "/plugins/ensemble/bin/agent-team");
    const chatted = checkTeam({
      version: 1,
      name: "chat",
      mode: "delegation",
      lead: { agent: "claude", model: "haiku", surface: "terminal" },
      roles: [{ name: "writer", agent: "codex", model: "gpt-5.5", surface: "chat", folders: ["notes"], instructions: "Writes notes." }],
    });
    if (!chatted.ok) throw new Error(chatted.errors.join("\n"));
    await store.setLead({ ...lead("delegation"), team: chatted.team });
    const old = "structured-agent-session-old1";
    await store.setMember({ terminalId: old, leadTerminalId: "lead1", role: "writer", agent: "codex", model: "gpt-5.5", surface: "chat", title: "writer", createdAt: new Date(Date.now() - 86_400_000).toISOString() });
    const delegated = await shim("lead1", "delegate", { tasks: [{ role: "writer", task: "Write notes/b.txt" }], title: "Docs" });
    expect(delegated.isError).toBe(false);
    expect(delegated.text).not.toContain("busy");
    expect(restarted.launched).toEqual([]);
    expect(restarted.sent.filter((entry) => entry.terminalId === old).at(-1)?.text).toContain("Write notes/b.txt");
    expect(restarted.listCalls[0]).toEqual(["agent", "list", "--worktree", "id:w"]);
  });

  it("lists chats by path when the lead has no workspace id (#49)", async () => {
    class RestartedOrca extends FakeOrca {
      listCalls: string[][] = [];
      override async runCli<T>(args: string[]): Promise<T> {
        if (args[0] !== "agent" || args[1] !== "list") return super.runCli<T>(args);
        this.listCalls.push(args);
        return { agents: [] } as T;
      }
    }
    const restarted = new RestartedOrca();
    initCollaboration(restarted, store, async (session) => ({ team: session.team, source: "the test team" }), "/plugins/ensemble/bin/agent-team");
    const chatted = checkTeam({
      version: 1,
      name: "chat",
      mode: "delegation",
      lead: { agent: "claude", model: "haiku", surface: "terminal" },
      roles: [{ name: "writer", agent: "codex", model: "gpt-5.5", surface: "chat", folders: ["notes"], instructions: "Writes notes." }],
    });
    if (!chatted.ok) throw new Error(chatted.errors.join("\n"));
    await store.setLead({ ...lead("delegation"), workspaceId: null, team: chatted.team });
    const old = "structured-agent-session-old2";
    await store.setMember({ terminalId: old, leadTerminalId: "lead1", role: "writer", agent: "codex", model: "gpt-5.5", surface: "chat", title: "writer", createdAt: new Date(Date.now() - 86_400_000).toISOString() });
    await shim("lead1", "delegate", { tasks: [{ role: "writer", task: "Write notes/c.txt" }], title: "Docs" });
    expect(restarted.listCalls[0]).toEqual(["agent", "list", "--worktree", `path:${root}`]);
  });

  it("starts a pi member in a terminal even when its team asks for a chat, with the provider/id model", async () => {
    const piTeam = checkTeam({
      version: 1,
      name: "pi",
      mode: "delegation",
      lead: { agent: "claude", model: "haiku", surface: "terminal" },
      roles: [{ name: "writer", agent: "pi", model: "qwen-max", surface: "chat", folders: ["notes"], instructions: "Writes notes." }],
    });
    if (!piTeam.ok) throw new Error(piTeam.errors.join("\n"));
    await store.setLead({ ...lead("delegation"), team: piTeam.team });
    const delegated = await shim("lead1", "delegate", { tasks: [{ role: "writer", task: "Write notes/a.txt" }], title: "Docs" });
    expect(delegated.isError).toBe(false);
    const launch = fake.launched[0]!;
    // pi's chat starts and does nothing: always a terminal.
    expect(launch.surface).toBe("terminal");
    expect(LAUNCH_MARKER.test(launch.prompt)).toBe(true);
    // Orca gets the provider/id model; the bare team model was completed from the host's list.
    expect(launch.model).toBe("fluxcode-国模/qwen-max");
  });

  it("refuses delegation in a session set to none, and locks an auto session to its first run's mode", async () => {
    await store.setLead({ ...lead("none") });
    expect((await shim("lead1", "delegate", { tasks: [{ role: "writer", task: "x" }] })).isError).toBe(true);
    await store.setLead({ ...lead("auto") });
    expect((await shim("lead1", "delegate", { tasks: [{ role: "writer", task: "x" }] })).isError).toBe(false);
    expect(store.lead("lead1")!.locked).toBe("delegation");
  });

  it("explains a bad input with the command's fields", async () => {
    await store.setLead(lead("delegation"));
    const reply = await shim("lead1", "delegate", { tasks: [] });
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("tasks");
    expect((await shim("lead1", "help", { command: "delegate" })).text).toContain("tasks: object[]");
    expect((await shim("lead1", "nope")).text).toContain("Unknown command");
  });

  it("answers in Chinese for a Chinese team", async () => {
    await store.setLead(lead("delegation", "zh"));
    const reply = await shim("lead1", "delegate", { tasks: [{ role: "nobody", task: "x" }] });
    expect(reply.text).toContain("未知角色");
  });
});

const pooled = (mode: Team["mode"]): Team => {
  const checked = checkTeam({
    version: 1,
    name: "pool",
    mode,
    lead: { agent: "claude", model: "haiku", surface: "terminal" },
    roles: [],
    candidates: [
      { name: "fast", agent: "claude", model: "haiku", surface: "terminal", notes: "Good at small edits." },
      { name: "gpt-5.5", agent: "codex", model: "gpt-5.5", surface: "terminal", notes: "Good at tests." },
    ],
  });
  if (!checked.ok) throw new Error(checked.errors.join("\n"));
  return checked.team;
};

describe("work for candidates", () => {
  it("goes under a job name: the role is formed on the candidate and its member is named after it", async () => {
    await store.setLead({ ...lead("delegation"), team: pooled("delegation") });
    const delegated = await shim("lead1", "delegate", { tasks: [{ role: "tester", candidate: "gpt-5.5", task: "Write checks/a.check" }], title: "Checks" });
    expect(delegated.isError).toBe(false);
    expect(delegated.text).toContain("- tester (codex/gpt-5.5): started");
    expect(fake.launched.map((entry) => [entry.agent, entry.model])).toEqual([["codex", "gpt-5.5"]]);
    expect(store.sessionRoles("lead1")).toMatchObject([{ name: "tester", candidate: "gpt-5.5", agent: "codex", model: "gpt-5.5", folders: [], instructions: "Good at tests." }]);
    const run = store.leadRun("lead1", false)!;
    expect(run.members.map((member) => [member.role, member.title])).toEqual([["tester", "tester"]]);
    // Later work for the job uses the role alone.
    await shim(fake.launched[0]!.terminalId, "report", { result: "Wrote checks/a.check" });
    expect((await shim("lead1", "delegate", { tasks: [{ role: "tester", task: "Write checks/b.check" }] })).isError).toBe(false);
  });

  it("refuses a candidate's own name as the role, and a formed role on another candidate", async () => {
    await store.setLead({ ...lead("delegation"), team: pooled("delegation") });
    const bare = await shim("lead1", "delegate", { tasks: [{ role: "gpt-5.5", task: "Write checks/a.check" }] });
    expect(bare.isError).toBe(true);
    expect(bare.text).toContain('gpt-5.5 is a candidate, not a job. Name the job in role (such as api, tester or docs) and the candidate in candidate: {"role": "tester", "candidate": "gpt-5.5"}.');
    expect((await shim("lead1", "delegate", { tasks: [{ role: "fast", candidate: "gpt-5.5", task: "x" }] })).text).toContain("fast is a candidate, not a job");
    expect((await shim("lead1", "delegate", { tasks: [{ role: "tester", candidate: "slow", task: "x" }] })).text).toContain('There is no candidate "slow"');
    expect(fake.launched).toEqual([]);
    expect(store.sessionRoles("lead1")).toEqual([]);
    await shim("lead1", "delegate", { tasks: [{ role: "tester", candidate: "gpt-5.5", task: "x" }] });
    expect((await shim("lead1", "delegate", { tasks: [{ role: "tester", candidate: "fast", task: "y" }] })).text).toContain("tester runs on gpt-5.5");
  });

  it("forms the roles a brief names with candidates when it is recorded", async () => {
    await store.setLead({ ...lead("team"), team: pooled("team") });
    const recorded = await shim("lead1", "brief", {
      brief: { title: "Todo", goal: "A todo list", requirements: ["three items"], acceptance: ["three lines"] },
      tasks: [{ title: "Write the list", role: "writer", candidate: "fast" }, { title: "Write the checks", role: "tester", candidate: "gpt-5.5", after: [1] }],
    });
    expect(recorded.isError).toBe(false);
    expect(store.sessionRoles("lead1").map((role) => [role.name, role.candidate])).toEqual([["writer", "fast"], ["tester", "gpt-5.5"]]);
    await store.setPendingBrief("lead1", { ...store.pendingBrief("lead1")!, confirmedBy: "panel" });
    expect((await shim("lead1", "kickoff", { userConfirmation: "confirmed in panel" })).isError).toBe(false);
    expect(store.leadRun("lead1", true)!.members.map((member) => member.title).sort()).toEqual(["tester", "writer"]);
    const refused = await shim("lead1", "brief", { brief: { title: "Again", goal: "g", requirements: ["r"], acceptance: ["a"] }, tasks: [{ title: "t", role: "fast" }] });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("fast is a candidate, not a job");
  });
});

describe("agent-team help", () => {
  it("lists the fields of a command's tasks with what they take", async () => {
    await store.setLead(lead("team"));
    const help = (await shim("lead1", "help", { command: "brief" })).text;
    expect(help).toContain("  tasks?: object[]");
    expect(help).toMatch(/\n      after\?: \(integer \| string\)\[\]  Earlier tasks in this list it waits for: by position \(1 is the first task\) or by id \(the first task becomes T1\)/);
    expect((await shim("lead1", "help", { command: "tasks" })).text).toContain("a bare 2 is T2");
  });
});

describe("team mode through agent-team", () => {
  it("tells the lead why no member works when a role with work can't be started, instead of \"still working\" (#38)", async () => {
    await store.setLead(lead("team"));
    await shim("lead1", "brief", { brief: { title: "Todo", goal: "A todo list", requirements: ["three items"], acceptance: ["three lines"] }, tasks: [{ title: "Write the list", role: "writer" }] });
    await store.setPendingBrief("lead1", { ...store.pendingBrief("lead1")!, confirmedBy: "panel" });
    const launch = vi.spyOn(fake, "launch").mockRejectedValue(new Error("no seat for writer"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await shim("lead1", "kickoff", { userConfirmation: "confirmed in panel" })).isError).toBe(false);
    const waited = await shim("lead1", "wait");
    expect(waited.text).toContain("No member is working: the plugin could not start a member for writer (no seat for writer)");
    expect(waited.text).not.toContain("Members are still working");
    // Once the role is staffed (here when the lead edits the board), the note is gone.
    launch.mockRestore();
    await shim("lead1", "tasks", { update: [{ id: "T1", detail: "Three lines." }] });
    expect(fake.launched).toHaveLength(1);
    expect((await shim("lead1", "wait")).text).not.toContain("could not start");
    vi.restoreAllMocks();
  });
  it("needs a brief and the user's confirmation, then fills the board and starts the roles", async () => {
    await store.setLead(lead("team"));
    expect((await shim("lead1", "kickoff", { userConfirmation: "yes" })).text).toContain("No brief is recorded");
    const recorded = await shim("lead1", "brief", {
      brief: { title: "Todo", goal: "A todo list", requirements: ["three items"], acceptance: ["three lines"] },
      tasks: [{ title: "Write the list", role: "writer", files: ["notes/todo.txt"] }, { title: "Write the checks", role: "checker", after: [1] }],
    });
    expect(recorded.isError).toBe(false);
    // Confirmation that isn't the user's: refused.
    expect((await shim("lead1", "kickoff", { userConfirmation: "go ahead" })).isError).toBe(true);
    // The user pressed Confirm in the panel.
    await store.setPendingBrief("lead1", { ...store.pendingBrief("lead1")!, confirmedBy: "panel" });
    const started = await shim("lead1", "kickoff", { userConfirmation: "confirmed in panel" });
    expect(started.isError).toBe(false);
    const run = store.leadRun("lead1", true)!;
    expect(run.mode).toBe("team");
    expect(run.tasks.map((task) => [task.id, task.role, task.state])).toEqual([["T1", "writer", "todo"], ["T2", "checker", "todo"]]);
    expect(run.posts[0]).toMatchObject({ author: "lead", kind: "brief" });

    const writer = fake.launched.find((entry) => entry.prompt.includes('You are "writer"'))!.terminalId;
    const claimed = await shim(writer, "task", { action: "claim" });
    expect(claimed.text).toContain("T1 is yours");
    expect((await shim(writer, "task", { action: "done", id: "T1", result: "wrote three lines" })).text).toContain("T1 is done");
    const posted = await shim(writer, "post", { kind: "question", text: "Which format?", to: ["lead"] });
    expect(posted.isError).toBe(false);
    // The lead hears it in its next command.
    expect((await shim("lead1", "board")).text).toContain("Which format?");
    expect(store.get(run.id)!.tasks.find((task) => task.id === "T1")!.state).toBe("done");
    // One task in full, for the lead and for members.
    expect((await shim("lead1", "board", { task: "t1" })).text).toMatch(/^T1 \[done\] Write the list\n.*\nResult:\n  wrote three lines/);
    expect((await shim(writer, "read", { task: "T1" })).text).toContain("Result:\n  wrote three lines");
    expect((await shim(writer, "task", { action: "show", id: "T1" })).text).toContain("Result:\n  wrote three lines");
    expect((await shim(writer, "task", { action: "show" })).isError).toBe(true);
    expect((await shim("lead1", "board", { task: "T9" })).text).toContain("There is no task T9. Tasks: T1, T2.");
  });

  it("starts members for roles given work later only up to the team's maxMembers (#35)", async () => {
    await store.setLead({ ...lead("team"), team: { ...team("team"), maxMembers: 1 } });
    await shim("lead1", "brief", { brief: { title: "Todo", goal: "A todo list", requirements: ["three items"], acceptance: ["three lines"] }, tasks: [{ title: "Write the list", role: "writer" }] });
    await store.setPendingBrief("lead1", { ...store.pendingBrief("lead1")!, confirmedBy: "panel" });
    expect((await shim("lead1", "kickoff", { userConfirmation: "confirmed in panel" })).isError).toBe(false);
    expect(fake.launched).toHaveLength(1);
    // Work for a role with no member: the team is full, so no checker is started (the default of 8 would start one).
    await shim("lead1", "tasks", { add: [{ title: "Write the checks", role: "checker" }] });
    expect(fake.launched).toHaveLength(1);
    expect(store.leadRun("lead1", true)!.members.map((member) => member.role)).toEqual(["writer"]);
  });
});

describe("posts to a busy lead (#89)", () => {
  const post = (agent: string, text: string) => shim(agent, "post", { kind: "question", text, to: ["lead"] });
  /** A team run with both members at work and the lead in a turn of its own. */
  const busyRun = async () => {
    await store.setLead(lead("team"));
    await shim("lead1", "brief", { brief: { title: "Todo", goal: "A todo list", requirements: ["three items"], acceptance: ["three lines"] }, tasks: [{ title: "Write the list", role: "writer" }, { title: "Write the checks", role: "checker" }] });
    await store.setPendingBrief("lead1", { ...store.pendingBrief("lead1")!, confirmedBy: "panel" });
    expect((await shim("lead1", "kickoff", { userConfirmation: "confirmed in panel" })).isError).toBe(false);
    const [writer, checker] = fake.launched.map((entry) => entry.terminalId);
    fake.agents.set("lead1", { terminalId: "lead1", title: null, agent: "claude", state: "working", stateStartedAt: Date.now(), workspaceId: "w", at: Date.now() });
    fake.sent = [];
    return { id: store.leadRun("lead1", true)!.id, writer: writer!, checker: checker! };
  };
  const toLead = () => fake.sent.filter((entry) => entry.terminalId === "lead1").map((entry) => entry.text);

  const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
  /** The lead got both questions, each once. */
  const expectBoth = async (id: string) => {
    await vi.waitFor(() => expect(store.get(id)!.leadInboxSeq).toBe(store.get(id)!.posts.at(-1)!.seq), { timeout: 10_000 });
    const texts = toLead().join("\n");
    expect(texts.split("Which format?")).toHaveLength(2);
    expect(texts.split("Which folder?")).toHaveLength(2);
  };

  it("sends every post at the lead's turn end when no notice went in before it", async () => {
    const { id, writer, checker } = await busyRun();
    await Promise.all([post(writer, "Which format?"), pause(300).then(() => post(checker, "Which folder?"))]);
    expect(toLead()).toEqual([]);
    fake.idle("lead1");
    await advance(id);
    await expectBoth(id);
  }, 30_000);

  it("keeps a post whose notice was given up while a newer one was still being tried", async () => {
    const { id, writer, checker } = await busyRun();
    // The first post is tried for 3 s, the second from 2 s on; the lead's turn ends in between the two giving up.
    const posts = [post(writer, "Which format?"), pause(2000).then(() => post(checker, "Which folder?"))];
    await pause(3500);
    fake.idle("lead1");
    await Promise.all(posts);
    await expectBoth(id);
  }, 30_000);
});

describe("a team that auto-approves briefs", () => {
  it("starts the team when the brief is recorded, without the user's confirmation", async () => {
    await store.setLead({ ...lead("team"), team: { ...team("team"), autoApprove: true } });
    const recorded = await shim("lead1", "brief", {
      brief: { title: "Todo", goal: "A todo list", requirements: ["three items"], acceptance: ["three lines"] },
      tasks: [{ title: "Write the list", role: "writer" }, { title: "Write the checks", role: "checker", after: [1] }],
    });
    expect(recorded.isError).toBe(false);
    expect(recorded.text).toContain("auto-approved");
    expect(recorded.text).toContain("# Todo");
    expect(recorded.text).toMatch(/Team run \S+ "Todo" started/);
    expect(store.pendingBrief("lead1")).toBeNull();
    const run = store.leadRun("lead1", true)!;
    expect(run.brief).toMatchObject({ title: "Todo", userConfirmation: "", autoApproved: true });
    expect(run.tasks.map((task) => [task.id, task.role])).toEqual([["T1", "writer"], ["T2", "checker"]]);
    expect(run.members.map((member) => member.role).sort()).toEqual(["checker", "writer"]);
    expect(run.events.some((event) => event.component === "brief" && event.action === "confirm" && event.from === "plugin")).toBe(true);
  });

  it("keeps the brief, approved, when the team can't start yet, so kickoff starts it without a confirmation", async () => {
    await store.setLead({ ...lead("team"), team: { ...team("team"), autoApprove: true } });
    const first = await shim("lead1", "brief", { brief: { title: "One", goal: "g", requirements: ["r"], acceptance: ["a"] }, tasks: [{ title: "t", role: "writer" }] });
    expect(first.isError).toBe(false);
    // The first run still works, so a second brief can't start another one.
    const second = await shim("lead1", "brief", { brief: { title: "Two", goal: "g", requirements: ["r"], acceptance: ["a"] }, tasks: [{ title: "t", role: "checker" }] });
    expect(second.isError).toBe(true);
    expect(second.text).toContain("could not start yet");
    expect(store.pendingBrief("lead1")).toMatchObject({ confirmedBy: "auto" });
    for (const member of store.leadRun("lead1", true)!.members) {
      await shim(member.agentId, "task", { action: "claim" });
      await shim(member.agentId, "task", { action: "done", id: "T1", result: "done" });
    }
    await store.mutate(store.leadRun("lead1", true)!.id, (current) => ({ ...current, members: current.members.map((member) => ({ ...member, state: "done" as const })) }));
    const started = await shim("lead1", "kickoff");
    expect(started.isError, started.text).toBe(false);
    expect(store.leadRun("lead1", true)!.title).toBe("Two");
  });

  it("is off by default: kickoff still needs the user's words", async () => {
    await store.setLead(lead("team"));
    await shim("lead1", "brief", { brief: { title: "Todo", goal: "g", requirements: ["r"], acceptance: ["a"] }, tasks: [{ title: "t", role: "writer" }] });
    expect(store.leadRun("lead1", true)).toBeFalsy();
    const refused = await shim("lead1", "kickoff");
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("userConfirmation must quote");
  });
});

describe("swarm mode through agent-team", () => {
  it("records the brief, starts the entry member with the goal, hands off between members, and collects the results", async () => {
    await store.setLead(lead("swarm"));
    const status = await shim("lead1", "status");
    expect(status.isError).toBe(false);
    expect(status.text).toContain("Swarm mode");

    const recorded = await shim("lead1", "brief", {
      brief: { title: "Docs", goal: "Write the docs", requirements: ["notes"], acceptance: ["a.txt exists"] },
      tasks: [{ title: "Write notes", role: "writer" }],
    });
    expect(recorded.isError).toBe(false);
    // Kickoff without the user's confirmation: refused.
    expect((await shim("lead1", "kickoff", { userConfirmation: "go ahead", entryRole: "writer" })).isError).toBe(true);
    await store.setPendingBrief("lead1", { ...store.pendingBrief("lead1")!, confirmedBy: "panel" });
    const started = await shim("lead1", "kickoff", { userConfirmation: "confirmed in panel", entryRole: "writer", entryContext: "Focus on notes/a.txt" });
    expect(started.isError).toBe(false);
    expect(started.text).toContain("Swarm run");
    const run = store.leadRun("lead1", true)!;
    expect(run.mode).toBe("swarm");
    expect(run.rounds).toBe(1);
    expect(run.planApproval).toBe(false);
    expect(run.members.map((member) => [member.role, member.state])).toEqual([["writer", "working"]]);
    expect(run.handoffs).toHaveLength(1);
    expect(run.handoffs[0]).toMatchObject({ kind: "goal", from: "lead1", to: run.members[0]!.agentId });
    expect(run.posts[0]).toMatchObject({ author: "lead", kind: "brief" });

    // The entry member's launch prompt carries the swarm protocol and the goal.
    const entry = run.members[0]!;
    const launch = fake.launched.find((item) => item.terminalId === entry.agentId)!;
    expect(launch.prompt).toContain("Write the docs");
    expect(launch.prompt).toContain("agent-team handoff");

    // The entry member hands the work to the checker role: a new member is started with the note.
    const passed = await shim(entry.agentId, "handoff", { to: "checker", context: "notes/a.txt is written; please check it." });
    expect(passed.isError).toBe(false);
    expect(fake.launched).toHaveLength(2);
    const checkerLaunch = fake.launched[1]!;
    expect(checkerLaunch.prompt).toContain("notes/a.txt is written; please check it.");
    const checker = store.leadRun("lead1", true)!.members.find((member) => member.role === "checker")!;
    const afterPass = store.get(run.id)!;
    expect(afterPass.handoffs.map((handoff) => [handoff.kind, handoff.from, handoff.to])).toEqual([
      ["goal", "lead1", entry.agentId],
      ["pass", entry.agentId, checker.agentId],
    ]);
    // Both handoffs are delivered as they reach their members.
    expect(afterPass.handoffs.every((handoff) => handoff.deliveredAt)).toBe(true);

    // Each member returns its result to the lead.
    // Before members finish, tell FakeOrca that lead1 is idle so the plugin can notify it without retrying.
    fake.agents.set("lead1", { terminalId: "lead1", title: null, agent: "claude", state: "done", stateStartedAt: Date.now(), workspaceId: "w", at: Date.now() });
    expect((await shim(checker.agentId, "report", { result: "Checked: all green." })).isError).toBe(false);
    expect((await shim(entry.agentId, "report", { result: "Wrote notes/a.txt" })).isError).toBe(false);
    const returned = store.get(run.id)!;
    expect(returned.handoffs.filter((handoff) => handoff.kind === "return")).toHaveLength(2);
    expect(returned.members.map((member) => [member.role, member.state])).toEqual([["writer", "done"], ["checker", "done"]]);
    expect(runFinishedState(returned)).toBe(true);

    // The lead collects with wait, and closes the run.
    // (The summary handoff is recorded when the lead's turn ends; summarizeSwarm itself is covered in swarm-state.test.ts.)
    const waited = await shim("lead1", "wait", { timeoutSeconds: 5 });
    expect(waited.text).toContain("Every member has reported back");
    expect(waited.text).toContain("Checked: all green.");
    expect(waited.text).toContain("Wrote notes/a.txt");
    const closed = await shim("lead1", "close", {});
    expect(closed.isError).toBe(false);
    expect(store.get(run.id)!.status).toBe("closed");
    const flow = store.get(run.id)!.events.map((event) => `${event.component}:${event.action}`);
    expect(flow).toEqual(expect.arrayContaining(["handoffs:assign", "handoffs:handoff", "handoffs:report"]));
  });

  it("auto-approves briefs and starts the swarm at once when the team says so", async () => {
    await store.setLead({ ...lead("swarm"), team: { ...team("swarm"), autoApprove: true } });
    const recorded = await shim("lead1", "brief", {
      brief: { title: "Docs", goal: "Write the docs", requirements: ["notes"], acceptance: ["a.txt"] },
      tasks: [{ title: "Write notes", role: "writer" }],
    });
    expect(recorded.isError).toBe(false);
    expect(recorded.text).toContain("auto-approved");
    expect(recorded.text).toMatch(/Swarm run \S+ "Docs" started/);
    const run = store.leadRun("lead1", true)!;
    expect(run.mode).toBe("swarm");
    expect(run.handoffs[0]).toMatchObject({ kind: "goal" });
    expect(store.pendingBrief("lead1")).toBeNull();
  });

  it("starts a swarm from an auto-approved brief when the entry role is given", async () => {
    await store.setLead({ ...lead("auto"), team: { ...team("auto"), autoApprove: true } });
    const recorded = await shim("lead1", "brief", {
      brief: { title: "Docs", goal: "Write the docs", requirements: ["notes"], acceptance: ["a.txt"] },
      tasks: [{ title: "Write notes", role: "writer" }, { title: "Check notes", role: "checker" }],
      entryRole: "writer",
      entryContext: "Focus on notes/a.txt",
    });
    expect(recorded.isError).toBe(false);
    expect(recorded.text).toMatch(/Swarm run \S+ "Docs" started/);
    const run = store.leadRun("lead1", true)!;
    expect(run.mode).toBe("swarm");
    expect(store.lead("lead1")!.locked).toBe("swarm");
    // The entry member gets the opening context and every role of the brief, so it knows whom it can hand off to.
    const entry = run.members[0]!;
    const launch = fake.launched.find((item) => item.terminalId === entry.agentId)!;
    expect(launch.prompt).toContain("Focus on notes/a.txt");
    const roster = launch.prompt.split("## Members in this swarm")[1]!.split("You are")[0]!;
    expect(roster).toContain("writer");
    expect(roster).toContain("checker");
  });

  it("refuses a handoff to yourself", async () => {
    await store.setLead(lead("swarm"));
    await shim("lead1", "brief", { brief: { title: "Docs", goal: "Write the docs", requirements: ["notes"], acceptance: ["a.txt"] }, tasks: [{ title: "Write notes", role: "writer" }] });
    await store.setPendingBrief("lead1", { ...store.pendingBrief("lead1")!, confirmedBy: "panel" });
    expect((await shim("lead1", "kickoff", { userConfirmation: "confirmed in panel", entryRole: "writer" })).isError).toBe(false);
    const run = store.leadRun("lead1", true)!;
    const entry = run.members[0]!;
    const refused = await shim(entry.agentId, "handoff", { to: "writer", context: "over to me" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("yourself");
    expect(store.get(run.id)!.handoffs.map((handoff) => handoff.kind)).toEqual(["goal"]);
  });

  it("hands a task the sender is doing, and its file claims, to the receiver", async () => {
    await store.setLead(lead("swarm"));
    await shim("lead1", "brief", { brief: { title: "Docs", goal: "Write the docs", requirements: ["notes"], acceptance: ["a.txt"] }, tasks: [{ title: "Write notes", role: "writer" }] });
    await store.setPendingBrief("lead1", { ...store.pendingBrief("lead1")!, confirmedBy: "panel" });
    expect((await shim("lead1", "kickoff", { userConfirmation: "confirmed in panel", entryRole: "writer" })).isError).toBe(false);
    const runId = store.leadRun("lead1", true)!.id;
    const entry = store.leadRun("lead1", true)!.members[0]!;
    const at = new Date().toISOString();
    await store.mutate(runId, (current) => {
      const added = addTasks(current, [{ title: "Write notes", detail: "", role: "writer", after: [], files: ["notes/a.txt"] }], "lead", at).run;
      return { ...claimTask(added, entry.agentId, "T1", at).run, claims: [{ role: "writer", agentId: entry.agentId, path: "notes/a.txt", at }] };
    });
    const passed = await shim(entry.agentId, "handoff", { to: "checker", context: "notes are written", taskId: "T1" });
    expect(passed.isError).toBe(false);
    const after = store.get(runId)!;
    const checker = after.members.find((member) => member.role === "checker")!;
    expect(after.tasks.find((task) => task.id === "T1")).toMatchObject({ owner: checker.agentId, ownerTitle: checker.title, state: "doing" });
    expect(after.claims.map((claim) => [claim.role, claim.agentId, claim.path])).toEqual([["checker", checker.agentId, "notes/a.txt"]]);
  });

  it("refuses swarm tools in a session set to none, and locks an auto session to swarm on its first run", async () => {
    await store.setLead(lead("none"));
    await shim("lead1", "brief", { brief: { title: "Docs", goal: "g", requirements: ["r"], acceptance: ["a"] }, tasks: [{ title: "t", role: "writer" }] });
    await store.setPendingBrief("lead1", { ...store.pendingBrief("lead1")!, confirmedBy: "panel" });
    const refused = await shim("lead1", "kickoff", { userConfirmation: "confirmed in panel", entryRole: "writer" });
    expect(refused.isError).toBe(true);
    expect(store.leadRun("lead1", true)).toBeFalsy();

    await store.setLead(lead("auto"));
    await shim("lead1", "brief", { brief: { title: "Docs", goal: "g", requirements: ["r"], acceptance: ["a"] }, tasks: [{ title: "t", role: "writer" }] });
    await store.setPendingBrief("lead1", { ...store.pendingBrief("lead1")!, confirmedBy: "panel" });
    const started = await shim("lead1", "kickoff", { userConfirmation: "confirmed in panel", entryRole: "writer" });
    expect(started.isError).toBe(false);
    const locked = store.lead("lead1")!;
    expect(locked.locked).toBe("swarm");
    expect(locked.team.mode).toBe("auto");
  });

  it("refuses handoff outside a swarm run", async () => {
    await store.setLead(lead("delegation"));
    await shim("lead1", "delegate", { tasks: [{ role: "writer", task: "Write notes/a.txt" }], title: "Docs" });
    const writer = fake.launched[0]!.terminalId;
    const refused = await shim(writer, "handoff", { to: "checker", context: "over to you" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("swarm");
  });

  it("answers in Chinese for a Chinese swarm", async () => {
    await store.setLead(lead("swarm", "zh"));
    await shim("lead1", "brief", {
      brief: { title: "文档", goal: "写文档", requirements: ["notes"], acceptance: ["a.txt"] },
      tasks: [{ title: "写笔记", role: "writer" }],
    });
    await store.setPendingBrief("lead1", { ...store.pendingBrief("lead1")!, confirmedBy: "panel" });
    const started = await shim("lead1", "kickoff", { userConfirmation: "confirmed in panel", entryRole: "writer" });
    expect(started.isError).toBe(false);
    expect(started.text).toMatch(/蜂群运行 \S+「文档」已启动/);
    const entry = store.leadRun("lead1", true)!.members[0]!;
    const launch = fake.launched.find((item) => item.terminalId === entry.agentId)!;
    expect(launch.prompt).toContain("agent-team handoff");
  });

  it("records the lead's reply as the swarm summary once all members have returned and been collected", async () => {
    await store.setLead(lead("swarm"));
    await shim("lead1", "brief", {
      brief: { title: "Docs", goal: "Write the docs", requirements: ["notes"], acceptance: ["a.txt"] },
      tasks: [{ title: "Write notes", role: "writer" }],
    });
    await store.setPendingBrief("lead1", { ...store.pendingBrief("lead1")!, confirmedBy: "panel" });
    await shim("lead1", "kickoff", { userConfirmation: "confirmed in panel", entryRole: "writer" });
    const run = store.leadRun("lead1", true)!;
    const entry = run.members[0]!;
    fake.agents.set("lead1", { terminalId: "lead1", title: null, agent: "claude", state: "done", stateStartedAt: Date.now(), workspaceId: "w", at: Date.now() });
    await shim(entry.agentId, "handoff", { to: "checker", context: "done writing" });
    const run2 = store.leadRun("lead1", true)!;
    const checker = run2.members.find((m) => m.role === "checker")!;
    await shim(checker.agentId, "report", { result: "Checked: all green." });
    await shim(entry.agentId, "report", { result: "Wrote notes/a.txt" });
    // The lead collects the results with wait, then ends its turn with the summary.
    const waited = await shim("lead1", "wait", {});
    expect(waited.text).toContain("Every member has reported back");
    fake.idle("lead1");
    reports.set("lead1", "Great work: docs written and verified.");
    const done = await trySummarize("lead1");
    expect(done).toBe(true);
    const after = store.leadRun("lead1", false)!;
    expect(after.handoffs.some((h) => h.kind === "summary" && h.context === "Great work: docs written and verified.")).toBe(true);
  });

  it("does not capture a swarm summary from an earlier lead reply before the results are collected", async () => {
    await store.setLead(lead("swarm"));
    await shim("lead1", "brief", {
      brief: { title: "Docs", goal: "Write the docs", requirements: ["notes"], acceptance: ["a.txt"] },
      tasks: [{ title: "Write notes", role: "writer" }],
    });
    await store.setPendingBrief("lead1", { ...store.pendingBrief("lead1")!, confirmedBy: "panel" });
    await shim("lead1", "kickoff", { userConfirmation: "confirmed in panel", entryRole: "writer" });
    const entry = store.leadRun("lead1", true)!.members[0]!;
    fake.agents.set("lead1", { terminalId: "lead1", title: null, agent: "claude", state: "done", stateStartedAt: Date.now(), workspaceId: "w", at: Date.now() });
    await shim(entry.agentId, "handoff", { to: "checker", context: "done writing" });
    const checker = store.leadRun("lead1", true)!.members.find((m) => m.role === "checker")!;
    await shim(checker.agentId, "report", { result: "Checked: all green." });
    await shim(entry.agentId, "report", { result: "Wrote notes/a.txt" });
    // Every member returned, but the lead hasn't collected the results: an earlier idle reply is not the summary.
    fake.idle("lead1");
    reports.set("lead1", "Kickoff reply, not the summary.");
    expect(await trySummarize("lead1")).toBe(false);
    expect(store.leadRun("lead1", false)!.handoffs.some((h) => h.kind === "summary")).toBe(false);
    // Once the lead collects and replies, the reply is recorded.
    await shim("lead1", "wait", {});
    fake.idle("lead1");
    reports.set("lead1", "Final summary.");
    expect(await trySummarize("lead1")).toBe(true);
    const after = store.leadRun("lead1", false)!;
    expect(after.handoffs.find((h) => h.kind === "summary")!.context).toBe("Final summary.");
  });

  it("does not capture a swarm summary while another member still works", async () => {
    await store.setLead(lead("swarm"));
    await shim("lead1", "brief", {
      brief: { title: "Docs", goal: "Write the docs", requirements: ["notes"], acceptance: ["a.txt"] },
      tasks: [{ title: "Write notes", role: "writer" }],
    });
    await store.setPendingBrief("lead1", { ...store.pendingBrief("lead1")!, confirmedBy: "panel" });
    await shim("lead1", "kickoff", { userConfirmation: "confirmed in panel", entryRole: "writer" });
    const entry = store.leadRun("lead1", true)!.members[0]!;
    fake.agents.set("lead1", { terminalId: "lead1", title: null, agent: "claude", state: "done", stateStartedAt: Date.now(), workspaceId: "w", at: Date.now() });
    await shim(entry.agentId, "handoff", { to: "checker", context: "done writing" });
    const checker = store.leadRun("lead1", true)!.members.find((m) => m.role === "checker")!;
    // The checker returns while the entry member still works.
    await shim(checker.agentId, "report", { result: "Checked: all green." });
    fake.idle("lead1");
    reports.set("lead1", "Stale reply while the writer is still working.");
    expect(await trySummarize("lead1")).toBe(false);
    expect(store.leadRun("lead1", false)!.handoffs.some((h) => h.kind === "summary")).toBe(false);
  });

  it("marks an idle receiver working again when a handoff is delivered to it", async () => {
    await store.setLead(lead("swarm"));
    await shim("lead1", "brief", {
      brief: { title: "Docs", goal: "Write the docs", requirements: ["notes"], acceptance: ["a.txt"] },
      tasks: [{ title: "Write notes", role: "writer" }],
    });
    await store.setPendingBrief("lead1", { ...store.pendingBrief("lead1")!, confirmedBy: "panel" });
    await shim("lead1", "kickoff", { userConfirmation: "confirmed in panel", entryRole: "writer" });
    const runId = store.leadRun("lead1", true)!.id;
    const entry = store.leadRun("lead1", true)!.members[0]!;
    await shim(entry.agentId, "handoff", { to: "checker", context: "first pass" });
    const checker = store.get(runId)!.members.find((m) => m.role === "checker")!;
    await shim(checker.agentId, "report", { result: "Checked: all green." });
    fake.idle(checker.agentId);
    expect(store.get(runId)!.members.find((m) => m.agentId === checker.agentId)!.state).toBe("done");
    // The entry member hands more work to the idle checker: it goes back to work, not done.
    const again = await shim(entry.agentId, "handoff", { to: "checker", context: "second pass" });
    expect(again.isError).toBe(false);
    const woken = store.get(runId)!.members.find((m) => m.agentId === checker.agentId)!;
    expect(woken.state).toBe("working");
    expect(woken.collected).toBe(false);
    // Its report is still to come: the run is not finished while it works.
    await shim(entry.agentId, "report", { result: "all handed over" });
    expect(runFinishedState(store.get(runId)!)).toBe(false);
    expect(openHandoffs(store.get(runId)!)).toHaveLength(1);
  });

  it("keeps a handoff queued for a busy receiver instead of starting a duplicate member", async () => {
    await store.setLead(lead("swarm"));
    await shim("lead1", "brief", {
      brief: { title: "Docs", goal: "Write the docs", requirements: ["notes"], acceptance: ["a.txt"] },
      tasks: [{ title: "Write notes", role: "writer" }],
    });
    await store.setPendingBrief("lead1", { ...store.pendingBrief("lead1")!, confirmedBy: "panel" });
    await shim("lead1", "kickoff", { userConfirmation: "confirmed in panel", entryRole: "writer" });
    const runId = store.leadRun("lead1", true)!.id;
    const entry = store.leadRun("lead1", true)!.members[0]!;
    await shim(entry.agentId, "handoff", { to: "checker", context: "first pass" });
    const checker = store.get(runId)!.members.find((m) => m.role === "checker")!;
    expect(checker.state).toBe("working");
    const launched = fake.launched.length;
    const stamp = new Date().toISOString();
    await store.mutate(runId, (current) => addHandoff(current, { at: stamp, from: entry.agentId, to: checker.agentId, taskId: null, kind: "pass", context: "queued while busy" }, stamp).run);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const moving = advance(runId);
      await vi.advanceTimersByTimeAsync(10_000);
      await moving;
    } finally {
      vi.useRealTimers();
    }
    const after = store.get(runId)!;
    // The checker is busy: no second member is started, and the handoff waits for it.
    expect(fake.launched).toHaveLength(launched);
    expect(after.members.filter((m) => m.role === "checker")).toHaveLength(1);
    expect(undeliveredHandoffs(after).map((h) => h.context)).toEqual(["queued while busy"]);
  });

  it("keeps the numbered title when a handoff starts a new member for a role", async () => {
    await store.setLead(lead("swarm"));
    await shim("lead1", "brief", {
      brief: { title: "Docs", goal: "Write the docs", requirements: ["notes"], acceptance: ["a.txt"] },
      tasks: [{ title: "Write notes", role: "writer" }],
    });
    await store.setPendingBrief("lead1", { ...store.pendingBrief("lead1")!, confirmedBy: "panel" });
    await shim("lead1", "kickoff", { userConfirmation: "confirmed in panel", entryRole: "writer" });
    const runId = store.leadRun("lead1", true)!.id;
    const entry = store.leadRun("lead1", true)!.members[0]!;
    await shim(entry.agentId, "handoff", { to: "checker", context: "first pass" });
    const checker = store.get(runId)!.members.find((m) => m.role === "checker")!;
    // The first checker is gone and failed; a handoff to the role starts a second checker.
    fake.gone.add(checker.agentId);
    const stamp = new Date().toISOString();
    await store.mutate(runId, (current) => {
      const failed = updateMember(current, checker.agentId, { state: "failed" }, stamp);
      return addHandoff(failed, { at: stamp, from: entry.agentId, to: "checker", taskId: null, kind: "pass", context: "retry with a fresh checker" }, stamp).run;
    });
    await advance(runId);
    const after = store.get(runId)!;
    const fresh = after.members.find((m) => m.role === "checker" && m.agentId !== checker.agentId)!;
    expect(fresh).toBeTruthy();
    expect(fresh.title).toBe("checker 2");
    expect(fresh.state).toBe("working");
    expect(undeliveredHandoffs(after)).toHaveLength(0);
  });

  it("reminds a swarm member whose turn ended while it still holds a handoff, and keeps the handoff open", async () => {
    await store.setLead(lead("swarm"));
    await shim("lead1", "brief", {
      brief: { title: "Docs", goal: "Write the docs", requirements: ["notes"], acceptance: ["a.txt"] },
      tasks: [{ title: "Write notes", role: "writer" }],
    });
    await store.setPendingBrief("lead1", { ...store.pendingBrief("lead1")!, confirmedBy: "panel" });
    await shim("lead1", "kickoff", { userConfirmation: "confirmed in panel", entryRole: "writer" });
    const runId = store.leadRun("lead1", true)!.id;
    const entry = store.leadRun("lead1", true)!.members[0]!;
    await shim(entry.agentId, "handoff", { to: "checker", context: "first pass" });
    const checker = store.get(runId)!.members.find((m) => m.role === "checker")!;
    // The checker worked for a minute, then its turn ended without reporting or handing the work on.
    await store.mutate(runId, (current) => updateMember(current, checker.agentId, { dispatchedAt: new Date(Date.now() - 60_000).toISOString() }, new Date().toISOString()));
    await onAgentStatus({ terminalId: checker.agentId, state: "working" });
    fake.idle(checker.agentId);
    await onAgentStatus({ terminalId: checker.agentId, state: "done" });
    expect(fake.sent.at(-1)).toMatchObject({ terminalId: checker.agentId });
    expect(fake.sent.at(-1)!.text).toContain("your turn ended while you still hold the work");
    expect(store.get(runId)!.members.find((m) => m.agentId === checker.agentId)).toMatchObject({ state: "working", reminders: 1 });
    // The handoff stays open: the work is not done until the checker passes it on or reports.
    expect(openHandoffs(store.get(runId)!).map((h) => h.to)).toEqual([checker.agentId]);
    expect(store.get(runId)!.handoffs.some((h) => h.kind === "summary")).toBe(false);
  });

  it("tells the lead a swarm is not finished once a member stopped holding a handoff, and records no summary", async () => {
    await store.setLead(lead("swarm"));
    await shim("lead1", "brief", {
      brief: { title: "Docs", goal: "Write the docs", requirements: ["notes"], acceptance: ["a.txt"] },
      tasks: [{ title: "Write notes", role: "writer" }],
    });
    await store.setPendingBrief("lead1", { ...store.pendingBrief("lead1")!, confirmedBy: "panel" });
    await shim("lead1", "kickoff", { userConfirmation: "confirmed in panel", entryRole: "writer" });
    const runId = store.leadRun("lead1", true)!.id;
    const entry = store.leadRun("lead1", true)!.members[0]!;
    fake.agents.set("lead1", { terminalId: "lead1", title: null, agent: "claude", state: "done", stateStartedAt: Date.now(), workspaceId: "w", at: Date.now() });
    await shim(entry.agentId, "handoff", { to: "checker", context: "first pass" });
    await shim(entry.agentId, "report", { result: "Wrote notes/a.txt" });
    const checker = store.get(runId)!.members.find((m) => m.role === "checker")!;
    const checkerTurnEnds = async () => {
      await store.mutate(runId, (current) => updateMember(current, checker.agentId, { dispatchedAt: new Date(Date.now() - 60_000).toISOString() }, new Date().toISOString()));
      await onAgentStatus({ terminalId: checker.agentId, state: "working" });
      fake.idle(checker.agentId);
      await onAgentStatus({ terminalId: checker.agentId, state: "done" });
    };
    for (let i = 0; i < MAX_REMINDERS; i += 1) await checkerTurnEnds();
    expect(store.get(runId)!.members.find((m) => m.agentId === checker.agentId)!.reminders).toBe(MAX_REMINDERS);
    expect(fake.sent.filter((sent) => sent.terminalId === "lead1")).toEqual([]);
    // Reminders are used up: the lead hears the run is not finished, not that every result is back.
    await checkerTurnEnds();
    const notice = fake.sent.filter((sent) => sent.terminalId === "lead1").at(-1)!;
    expect(notice.text).toContain("is not finished");
    expect(notice.text).toContain(`H2 (checker)`);
    expect(notice.text).not.toContain("all members have reported back");
    const after = store.get(runId)!;
    expect(after.events.at(-1)).toMatchObject({ component: "handoffs", action: "notify", subject: "not finished" });
    // Collecting and replying doesn't turn the open handoff into a finished run: no summary is recorded.
    const waited = await shim("lead1", "wait", {});
    expect(waited.text).toContain("The swarm run is not finished.");
    fake.idle("lead1");
    reports.set("lead1", "Partial summary.");
    expect(await trySummarize("lead1")).toBe(false);
    expect(store.get(runId)!.handoffs.some((h) => h.kind === "summary")).toBe(false);
  });
});

function runFinishedState(run: Run): boolean {
  return !openHandoffs(run).length && run.members.every((m) => m.state === "done" || m.state === "failed");
}

describe("Orca status", () => {
  it("doesn't end a member's turn on the idle status it reports while starting", async () => {
    await store.setLead(lead("delegation"));
    await shim("lead1", "delegate", { tasks: [{ role: "checker", task: "Write checks/a.check" }] });
    const checker = fake.launched[0]!.terminalId;
    fake.idle(checker);
    await onAgentStatus({ terminalId: checker, state: "done" });
    expect(store.leadRun("lead1", true)!.members[0]!.state).toBe("working");
  });
});

describe("members that ride Orca's orchestration", () => {
  let on: OrchestratingOrca;
  let runs = 0;
  /**
   * A team run with one terminal member, dispatched a minute ago: its last round and no work left, so finishing the
   * member needs no next round.
   */
  const memberRun = async (terminalId: string, dispatchId?: string, surface: "chat" | "terminal" = "terminal"): Promise<Run> => {
    await store.setLead(lead("team"));
    const at = new Date(Date.now() - 60_000).toISOString();
    runs += 1;
    const run = await store.create({ ...createRun({ id: `run_probe${runs}`, leadAgentId: "lead1", workspaceId: "w", mode: "team", title: "t", rounds: 1, language: "en", now: at }), members: [] });
    await store.setMember({ terminalId, leadTerminalId: "lead1", role: "writer", agent: "claude", surface, title: "writer#1", createdAt: at, ...(dispatchId ? { dispatchId } : {}) });
    return store.mutate(run.id, (current) => upsertMember(current, { role: "writer", agentId: terminalId, title: "writer#1", task: "" }, at));
  };

  beforeEach(async () => {
    on = new OrchestratingOrca();
    resetOrchestrationSupport();
    root = mkdtempSync(join(tmpdir(), "oat-"));
    store = new Store(join(root, ".data"));
    await store.load();
    initCollaboration(on, store, async (session) => ({ team: session.team, source: "the test team" }), "/plugins/ensemble/bin/agent-team");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetOrchestrationSupport();
  });

  it("judges a member's end of turn by its dispatch, not by the agent's screen", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-19T12:00:00Z"));
    const run = await memberRun("term_d1", "ctx_live");
    on.responses.set("orchestration worker-show", { dispatchId: "ctx_live", taskId: "task_1", runId: "run_1", state: "running", activity: "working" });
    on.idle("term_d1");
    // The plugin's own reading would end the turn here: the agent went idle after work.
    await onAgentStatus({ terminalId: "term_d1", state: "done" });
    expect(store.get(run.id)!.members[0]!.state).toBe("working");
    expect(on.calls.some((args) => args.slice(0, 2).join(" ") === "orchestration worker-show" && args.join(" ").includes("ctx_live"))).toBe(true);

    // The dispatch's outcome is the member's, not the plugin's guess from the screen.
    on.responses.set("orchestration worker-show", { dispatchId: "ctx_live", taskId: "task_1", runId: "run_1", state: "failed", activity: "idle" });
    await onAgentStatus({ terminalId: "term_d1", state: "done" });
    expect(store.get(run.id)!.members[0]!.state).toBe("failed");
  });

  it("finishes a member as completed when the dispatch says it settled", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-19T12:00:00Z"));
    const run = await memberRun("term_d2", "ctx_done");
    on.responses.set("orchestration worker-show", { dispatchId: "ctx_done", taskId: "task_2", runId: "run_1", state: "succeeded", activity: "idle" });
    on.idle("term_d2");
    await onAgentStatus({ terminalId: "term_d2", state: "done" });
    expect(store.get(run.id)!.members[0]!.state).toBe("done");
  });

  it("falls through to the plugin's own reading when the dispatch can't be read", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-19T12:00:00Z"));
    const run = await memberRun("term_d3", "ctx_gone");
    on.responses.set("orchestration worker-show", null);
    on.idle("term_d3");
    await onAgentStatus({ terminalId: "term_d3", state: "done" });
    // The same reading as without orchestration: idle while starting is not the end of a turn.
    expect(store.get(run.id)!.members[0]!.state).toBe("working");
  });

  it("stops each member's worker before the plugin closes its terminal", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-19T12:00:00Z"));
    const run = await memberRun("term_d4", "ctx_stop");
    const closed = vi.spyOn(on, "closeTerminal");
    on.idle("term_d4");
    // Both members finished: a run with one still working can't be closed.
    await store.mutate(run.id, (current) => finishMember(current, "term_d4", "completed", "done", new Date().toISOString()));
    const reply = await shim("lead1", "close", { closeMembers: true });
    expect(reply.isError).toBe(false);
    expect(reply.text).toContain("Stopped 1 member worker");
    expect(on.calls.some((args) => args.slice(0, 2).join(" ") === "orchestration worker-stop" && args.join(" ").includes("ctx_stop"))).toBe(true);
    expect(closed).toHaveBeenCalledWith("term_d4");
    expect(store.get(run.id)!.status).toBe("closed");
  });

  it("types into a terminal member rather than sending to its dispatch", async () => {
    const run = await memberRun("term_d6", "ctx_typed");
    on.idle("term_d6");
    await shim("lead1", "send", { agentId: "term_d6", message: "Check the header again." });
    // Verified: a dispatch send reaches a terminal worker only as a new follow-up task, never as a message.
    expect(on.calls.some((args) => args.slice(0, 2).join(" ") === "orchestration send")).toBe(false);
    expect(on.sent.map((entry) => entry.terminalId)).toContain("term_d6");
    // The dispatch the plugin sent work past no longer tells the member's turn: its state can't end it.
    on.responses.set("orchestration worker-show", { dispatchId: "ctx_typed", taskId: "task_6", runId: "run_1", state: "succeeded", activity: "idle" });
    on.idle("term_d6");
    await onAgentStatus({ terminalId: "term_d6", state: "done" });
    expect(store.get(run.id)!.members[0]!.state).toBe("working");
  });

  it("closes the run as before when Orca has no orchestration", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-19T12:00:00Z"));
    const run = await memberRun("term_d7", "ctx_none");
    const older = new PlainOrca();
    // Detection is one probe per plugin run: settle it before anything asks whether orchestration is on.
    initCollaboration(older, store, async (session) => ({ team: session.team, source: "the test team" }), "/plugins/ensemble/bin/agent-team");
    expect(await detectOrchestration(older)).toBe(false);
    const closed = vi.spyOn(older, "closeTerminal");
    await store.mutate(run.id, (current) => finishMember(current, "term_d7", "completed", "done", new Date().toISOString()));
    older.idle("term_d7");
    const reply = await shim("lead1", "close", { closeMembers: true });
    expect(reply.isError).toBe(false);
    expect(reply.text).not.toContain("Stopped");
    expect(closed).toHaveBeenCalledWith("term_d7");
    expect(store.get(run.id)!.status).toBe("closed");
  });

  /** Orca makes one Run when asked, records every task, and dispatches each: tasks `task_w1`…, dispatches `ctx_w1`…. */
  const takeWorkers = () => {
    let tasks = 0;
    let dispatches = 0;
    on.responses.set("orchestration run-create", { runId: "run_orca1" });
    on.responses.set("orchestration task-create", () => ({ taskId: `task_w${++tasks}` }));
    on.responses.set("orchestration dispatch", () => ({ dispatch: { id: `ctx_w${++dispatches}` } }));
  };

  it("attaches every member to the team run's one Orca Run as a worker, and keeps its dispatch", async () => {
    takeWorkers();
    expect(await detectOrchestration(on)).toBe(true);
    await store.setLead(lead("delegation"));
    const delegated = await shim("lead1", "delegate", { tasks: [{ role: "writer", task: "Write notes/a.txt" }, { role: "checker", task: "Write checks/a.check" }], title: "Docs" });
    expect(delegated.isError).toBe(false);
    expect(delegated.text).not.toContain("did not take this member");
    const [writer, checker] = on.launched.map((entry) => entry.terminalId) as [string, string];
    const run = store.leadRun("lead1", true)!;

    // One Run for the team run, made on the lead's behalf; the team run and each member remember it.
    expect(on.callsOf("orchestration run-create")).toEqual([["orchestration", "run-create", "--objective", `${run.id} Docs`, "--from", "lead1"]]);
    expect(run.orcaRunId).toBe("run_orca1");
    expect(store.member(writer)).toMatchObject({ dispatchId: "ctx_w1", orcaTaskId: "task_w1", orcaRunId: "run_orca1" });
    expect(store.member(checker)).toMatchObject({ dispatchId: "ctx_w2", orcaTaskId: "task_w2", orcaRunId: "run_orca1" });

    // Each member's task is recorded in the Run and dispatched to the member's own terminal (its surface and model stay
    // the plugin's launch) without --inject: the task is already in the launch prompt, and Orca types nothing more.
    const created = on.callsOf("orchestration task-create");
    expect(created).toHaveLength(2);
    expect(created[0]).toEqual(["orchestration", "task-create", "--spec", expect.any(String), "--task-title", store.member(writer)!.title, "--run", "run_orca1", "--from", "lead1"]);
    const spec = created[0]![created[0]!.indexOf("--spec") + 1]!;
    expect(spec).toContain("Writes notes.");
    expect(spec).not.toContain("Write notes/a.txt");
    const dispatched = on.callsOf("orchestration dispatch");
    expect(dispatched[0]).toEqual(["orchestration", "dispatch", "--task", "task_w1", "--to", writer, "--run", "run_orca1", "--from", "lead1"]);
    expect(dispatched[1]).toEqual(expect.arrayContaining(["--to", checker]));
    expect(dispatched.flat()).not.toContain("--inject");
  });

  it("sends a reporting member's worker_done from its own shell, so Orca settles its dispatch", async () => {
    takeWorkers();
    expect(await detectOrchestration(on)).toBe(true);
    await store.setLead(lead("delegation"));
    await shim("lead1", "delegate", { tasks: [{ role: "writer", task: "Write notes/a.txt" }], title: "Docs" });
    const writer = on.launched[0]!.terminalId;
    expect(store.member(writer)).toMatchObject({ dispatchId: "ctx_w1", orcaTaskId: "task_w1" });
    const execs: string[][] = [];
    const caller = { handle: writer, exec: async (args: string[]) => (execs.push(args), {}) };
    const reply = await handleShim({ command: "report", input: { result: "Wrote notes/a.txt" }, terminalId: writer, workspaceId: "w", userDataPath: null, cwd: root, protocol: 2 }, caller as never);
    expect(reply.isError).toBe(false);
    expect(execs).toEqual([["orchestration", "send", "--type", "worker_done", "--task-id", "task_w1", "--dispatch-id", "ctx_w1", "--outcome", "succeeded", "--subject", store.member(writer)!.title, "--body", "Wrote notes/a.txt"]]);
    // Settled by Orca: nothing left for the plugin to abandon.
    expect(store.member(writer)?.dispatchId).toBeUndefined();
    expect(store.leadRun("lead1", false)!.members[0]!.state).toBe("done");
  });

  it("keeps the plugin's own dispatch for a member Orca won't take, and says so", async () => {
    on.responses.set("orchestration run-create", { runId: "run_orca2" });
    on.responses.set("orchestration worker-start", (args: string[]) => {
      if (args.includes("--help")) return {};
      throw new Error("worker-start: terminal is not an agent");
    });
    expect(await detectOrchestration(on)).toBe(true);
    await store.setLead(lead("delegation"));
    const delegated = await shim("lead1", "delegate", { tasks: [{ role: "writer", task: "Write notes/a.txt" }], title: "Docs" });
    expect(delegated.isError).toBe(false);
    expect(delegated.text).toContain("writer: Orca's orchestration did not take this member; the plugin dispatches it itself.");
    const writer = on.launched[0]!.terminalId;
    expect(store.member(writer)?.dispatchId).toBeUndefined();
    expect(store.leadRun("lead1", true)!.members[0]!.state).toBe("working");
  });

  it.each([
    { state: "succeeded", member: "done", task: "done", result: "" },
    { state: "failed", member: "failed", task: "dropped", result: "failed:" },
    { state: "stopped", member: "done", task: "dropped", result: "canceled:" },
  ])("finishes a delegated member whose dispatch $state as $member, its task $task", async ({ state, member, task, result }) => {
    takeWorkers();
    expect(await detectOrchestration(on)).toBe(true);
    await store.setLead(lead("delegation"));
    await shim("lead1", "delegate", { tasks: [{ role: "writer", task: "Write notes/a.txt" }], title: "Docs" });
    const writer = on.launched[0]!.terminalId;
    expect(store.member(writer)?.dispatchId).toBe("ctx_w1");
    // A minute on, so the end of turn is well past the task's dispatch.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    on.responses.set("orchestration worker-show", { dispatchId: "ctx_w1", taskId: "task_w1", runId: "run_orca1", state, activity: "idle" });
    on.idle(writer);
    // An idle lead takes the plugin's notice at once, rather than after its retries.
    on.idle("lead1");
    await onAgentStatus({ terminalId: writer, state: "done" });
    expect(on.callsOf("orchestration worker-show").at(-1)).toEqual(["orchestration", "worker-show", "--dispatch", "ctx_w1"]);
    const run = store.leadRun("lead1", false)!;
    expect(run.members[0]!.state).toBe(member);
    const board = run.tasks.find((entry) => entry.owner === writer)!;
    expect(board.state).toBe(task);
    if (result) expect(board.result?.startsWith(result)).toBe(true);
  });

  it("sends a chat member's message through its dispatch, and follows the follow-up dispatch Orca makes", async () => {
    expect(await detectOrchestration(on)).toBe(true);
    const run = await memberRun("term_c1", "ctx_chat", "chat");
    on.responses.set("orchestration send", { delivery: "follow_up", followUpOf: "ctx_chat", dispatchId: "ctx_chat2", taskId: "task_c2", state: "ready" });
    on.idle("term_c1");
    const reply = await shim("lead1", "send", { agentId: "term_c1", message: "Check the header again." });
    expect(reply.isError).toBe(false);
    expect(on.callsOf("orchestration send")).toEqual([
      ["orchestration", "send", "--from", "lead1", "--to", "dispatch:ctx_chat", "--subject", "Ensemble", "--body", expect.stringContaining("Check the header again.")],
    ]);
    // Nothing typed into the chat: the message went through Orca.
    expect(on.sent.filter((entry) => entry.terminalId === "term_c1")).toEqual([]);
    expect(store.member("term_c1")?.dispatchId).toBe("ctx_chat2");

    // The follow-up is the dispatch that now tells the member's turn; the settled parent no longer does.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    on.responses.set("orchestration worker-show", (args: string[]) => ({ dispatchId: args[3], taskId: "task_c", runId: "run_1", state: args[3] === "ctx_chat2" ? "succeeded" : "running", activity: "idle" }));
    on.idle("term_c1");
    on.idle("lead1");
    await onAgentStatus({ terminalId: "term_c1", state: "done" });
    expect(on.callsOf("orchestration worker-show").at(-1)).toEqual(["orchestration", "worker-show", "--dispatch", "ctx_chat2"]);
    expect(store.get(run.id)!.members[0]!.state).toBe("done");
  });

  it("runs a delegation end to end when every orca CLI call rejects", async () => {
    const offline = new OfflineOrca();
    initCollaboration(offline, store, async (session) => ({ team: session.team, source: "the test team" }), "/plugins/ensemble/bin/agent-team");
    expect(await detectOrchestration(offline)).toBe(false);
    await store.setLead(lead("delegation"));
    const delegated = await shim("lead1", "delegate", { tasks: [{ role: "writer", task: "Write notes/a.txt" }], title: "Docs" });
    expect(delegated.isError).toBe(false);
    expect(delegated.text).not.toContain("orchestration");
    const writer = offline.launched[0]!.terminalId;
    expect(store.member(writer)?.dispatchId).toBeUndefined();
    expect(store.member(writer)?.orcaRunId).toBeUndefined();
    expect(store.leadRun("lead1", true)!.orcaRunId ?? null).toBeNull();
    // The support probe is the only orchestration call: no Run, no worker, no send was tried.
    expect(offline.calls.filter((args) => args[0] === "orchestration" && !args.includes("--help"))).toEqual([]);

    offline.idle("lead1");
    expect((await shim(writer, "report", { result: "Wrote notes/a.txt" })).isError).toBe(false);
    // A follow-up is typed into the idle member by the plugin.
    offline.idle(writer);
    expect((await shim("lead1", "send", { agentId: writer, message: "Add a title line." })).isError).toBe(false);
    expect(offline.sent.filter((entry) => entry.terminalId === writer).at(-1)?.text).toContain("Add a title line.");
    offline.idle("lead1");
    expect((await shim(writer, "report", { result: "Added the title line" })).isError).toBe(false);
    const waited = await shim("lead1", "wait", { timeoutSeconds: 5 });
    expect(waited.text).toContain("Every member has finished");
    expect(waited.text).toContain("Added the title line");

    offline.idle(writer);
    const closed = vi.spyOn(offline, "closeTerminal");
    const reply = await shim("lead1", "close", { closeMembers: true });
    expect(reply.isError).toBe(false);
    expect(reply.text).not.toContain("Stopped");
    expect(closed).toHaveBeenCalledWith(writer);
    expect(store.leadRun("lead1", false)!.status).toBe("closed");
  });
});

describe("swarm members that ride Orca's orchestration", () => {
  let on: OrchestratingOrca;
  let caseNo = 0;
  beforeEach(async () => {
    on = new OrchestratingOrca();
    resetOrchestrationSupport();
    root = mkdtempSync(join(tmpdir(), "oat-"));
    store = new Store(join(root, ".data"));
    await store.load();
    initCollaboration(on, store, async (session) => ({ team: session.team, source: "the test team" }), "/plugins/ensemble/bin/agent-team");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetOrchestrationSupport();
  });

  /** Orca makes one Run when asked, records every task, and dispatches each; ids are per test so `sent` marks never leak. */
  const takeWorkers = () => {
    const tag = `s${++caseNo}_`;
    let tasks = 0;
    let dispatches = 0;
    on.responses.set("orchestration run-create", { runId: `run_${tag}orca` });
    on.responses.set("orchestration task-create", () => ({ taskId: `task_${tag}${++tasks}` }));
    on.responses.set("orchestration dispatch", () => ({ dispatch: { id: `ctx_${tag}${++dispatches}` } }));
    return { runId: `run_${tag}orca`, task: (n: number) => `task_${tag}${n}`, dispatch: (n: number) => `ctx_${tag}${n}` };
  };

  /** Records the brief and starts a swarm run whose entry member is the writer. */
  const startSwarmRun = async () => {
    await store.setLead(lead("swarm"));
    await shim("lead1", "brief", {
      brief: { title: "Docs", goal: "Write the docs", requirements: ["notes"], acceptance: ["a.txt exists"] },
      tasks: [{ title: "Write notes", role: "writer" }],
    });
    await store.setPendingBrief("lead1", { ...store.pendingBrief("lead1")!, confirmedBy: "panel" });
    const started = await shim("lead1", "kickoff", { userConfirmation: "confirmed in panel", entryRole: "writer" });
    expect(started.isError).toBe(false);
    const run = store.leadRun("lead1", true)!;
    return { run, entry: run.members[0]! };
  };

  /** An idle checker member already in the run, with no dispatch of its own yet. */
  const idleChecker = async (run: Run, terminalId = "term_checker") => {
    const at = new Date(Date.now() - 60_000).toISOString();
    await store.setMember({ terminalId, leadTerminalId: "lead1", role: "checker", agent: "codex", surface: "terminal", title: "checker", createdAt: at });
    await store.mutate(run.id, (current) => updateMember(upsertMember(current, { role: "checker", agentId: terminalId, title: "checker", task: "" }, at), terminalId, { state: "done" }, at));
    on.agents.set(terminalId, { terminalId, title: null, agent: "codex", state: "done", stateStartedAt: Date.now(), workspaceId: "w", at: Date.now() });
    return terminalId;
  };

  /** The lead is idle, so the plugin's notice to it goes in at once rather than after its retries. */
  const idleLead = () => {
    on.agents.set("lead1", { terminalId: "lead1", title: null, agent: "claude", state: "done", stateStartedAt: Date.now(), workspaceId: "w", at: Date.now() });
  };

  it("puts a swarm run on one Orca Run and its goal handoff on one task and one dispatch", async () => {
    const ids = takeWorkers();
    expect(await detectOrchestration(on)).toBe(true);
    const { run, entry } = await startSwarmRun();

    expect(on.callsOf("orchestration run-create")).toEqual([["orchestration", "run-create", "--objective", `${run.id} Docs`, "--from", "lead1"]]);
    expect(store.leadRun("lead1", false)!.orcaRunId).toBe(ids.runId);
    expect(store.member(entry.agentId)).toMatchObject({ dispatchId: ids.dispatch(1), orcaTaskId: ids.task(1), orcaRunId: ids.runId });

    const created = on.callsOf("orchestration task-create");
    expect(created).toHaveLength(1);
    expect(created[0]).toEqual(["orchestration", "task-create", "--spec", expect.any(String), "--task-title", "Docs", "--run", ids.runId, "--from", "lead1"]);
    const spec = created[0]![created[0]!.indexOf("--spec") + 1]!;
    expect(spec).toContain("Writes notes.");
    expect(spec).toContain("Write the docs");
    expect(on.callsOf("orchestration dispatch")).toEqual([["orchestration", "dispatch", "--task", ids.task(1), "--to", entry.agentId, "--run", ids.runId, "--from", "lead1"]]);
    expect(on.callsOf("orchestration dispatch").flat()).not.toContain("--inject");
  });

  it("gives a handoff to a new role its own task and dispatch, and settles the sender's dispatch", async () => {
    const ids = takeWorkers();
    expect(await detectOrchestration(on)).toBe(true);
    const { run, entry } = await startSwarmRun();

    // The entry member hands the work to the checker: a new member is started with the handoff in its launch prompt.
    const passed = await shim(entry.agentId, "handoff", { to: "checker", context: "notes/a.txt is written; please check it." });
    expect(passed.isError).toBe(false);
    const checker = store.get(run.id)!.members.find((member) => member.role === "checker")!;
    expect(store.member(checker.agentId)).toMatchObject({ dispatchId: ids.dispatch(2), orcaTaskId: ids.task(2), orcaRunId: ids.runId });

    // One task and one dispatch per handoff: the goal's, then the checker's.
    const created = on.callsOf("orchestration task-create");
    expect(created).toHaveLength(2);
    expect(created[1]![created[1]!.indexOf("--task-title") + 1]).toBe(`${entry.title} → ${checker.title}`);
    expect(created[1]![created[1]!.indexOf("--spec") + 1]).toContain("notes/a.txt is written; please check it.");
    expect(on.callsOf("orchestration dispatch")).toEqual([
      ["orchestration", "dispatch", "--task", ids.task(1), "--to", entry.agentId, "--run", ids.runId, "--from", "lead1"],
      ["orchestration", "dispatch", "--task", ids.task(2), "--to", checker.agentId, "--run", ids.runId, "--from", "lead1"],
    ]);

    // The sender's turn is over: its dispatch is abandoned (no worker_done, so the lead is told nothing).
    expect(on.callsOf("orchestration worker-abandon").map((args) => args[args.indexOf("--dispatch") + 1])).toEqual([ids.dispatch(1)]);
    expect(store.member(entry.agentId)?.dispatchId).toBeUndefined();
    expect(on.callsOf("orchestration send")).toEqual([]);
    // The receiver got the handoff in its launch prompt: nothing typed into it, no Orca mail needed.
    expect(on.sent.filter((sent) => sent.terminalId === checker.agentId)).toEqual([]);
  });

  it("hands work to an existing member through Orca's handoff mail from the sender's own shell", async () => {
    const ids = takeWorkers();
    expect(await detectOrchestration(on)).toBe(true);
    const { run, entry } = await startSwarmRun();
    const checker = await idleChecker(run);

    const execs: string[][] = [];
    const caller = { handle: entry.agentId, exec: async (args: string[]) => (execs.push(args), { messageId: "msg_h1" }) };
    const reply = await handleShim({ command: "handoff", input: { to: "checker", context: "notes/a.txt is written; please check it." }, terminalId: entry.agentId, workspaceId: "w", userDataPath: null, cwd: root, protocol: 2 }, caller as never);
    expect(reply.isError).toBe(false);

    // One task and one dispatch for the receiver...
    expect(store.member(checker)).toMatchObject({ dispatchId: ids.dispatch(2), orcaTaskId: ids.task(2), orcaRunId: ids.runId });
    expect(on.callsOf("orchestration dispatch").at(-1)).toEqual(["orchestration", "dispatch", "--task", ids.task(2), "--to", checker, "--run", ids.runId, "--from", "lead1"]);
    // ...and the sender hands it over with Orca's handoff mail, from its own shell, to the receiver's dispatch.
    expect(execs).toEqual([["orchestration", "send", "--type", "handoff", "--to", `dispatch:${ids.dispatch(2)}`, "--subject", "Ensemble", "--body", expect.stringContaining("notes/a.txt is written; please check it.")]]);
    // Nothing typed into the receiver: Orca wakes it.
    expect(on.sent.filter((sent) => sent.terminalId === checker)).toEqual([]);

    const after = store.get(run.id)!;
    expect(after.members.find((member) => member.agentId === checker)).toMatchObject({ state: "working" });
    const pass = after.handoffs.find((handoff) => handoff.kind === "pass")!;
    expect(pass).toMatchObject({ from: entry.agentId, to: checker });
    expect(pass.deliveredAt).toBeTruthy();
    // The sender's dispatch is abandoned without worker_done: only a final result goes to the lead.
    expect(on.callsOf("orchestration worker-abandon").map((args) => args[args.indexOf("--dispatch") + 1])).toEqual([ids.dispatch(1)]);
    expect(on.callsOf("orchestration send").filter((args) => args.includes("worker_done"))).toEqual([]);
  });

  it("queues the handoff through Orca for a busy receiver instead of waiting for it to go idle", async () => {
    const ids = takeWorkers();
    expect(await detectOrchestration(on)).toBe(true);
    const { run, entry } = await startSwarmRun();
    const checker = await idleChecker(run);
    // The checker is busy in a turn of its own.
    on.agents.set(checker, { terminalId: checker, title: null, agent: "codex", state: "working", stateStartedAt: Date.now(), workspaceId: "w", at: Date.now() });
    await store.mutate(run.id, (current) => updateMember(current, checker, { state: "working" }, new Date().toISOString()));
    const execs: string[][] = [];
    const caller = { handle: entry.agentId, exec: async (args: string[]) => (execs.push(args), {}) };
    const reply = await handleShim({ command: "handoff", input: { to: "checker", context: "take over when you can" }, terminalId: entry.agentId, workspaceId: "w", userDataPath: null, cwd: root, protocol: 2 }, caller as never);
    expect(reply.isError).toBe(false);
    expect(execs).toEqual([["orchestration", "send", "--type", "handoff", "--to", `dispatch:${ids.dispatch(2)}`, "--subject", "Ensemble", "--body", expect.stringContaining("take over when you can")]]);
    // Nothing typed into the busy receiver: Orca queues the mail and wakes it when its turn ends.
    expect(on.sent.filter((sent) => sent.terminalId === checker)).toEqual([]);
    const after = store.get(run.id)!;
    expect(after.handoffs.find((handoff) => handoff.kind === "pass")!.deliveredAt).toBeTruthy();
    expect(after.members.find((member) => member.agentId === checker)!.state).toBe("working");
  });

  it("abandons the receiver's earlier dispatch before giving it the handoff's new one", async () => {
    const ids = takeWorkers();
    expect(await detectOrchestration(on)).toBe(true);
    const { run, entry } = await startSwarmRun();
    const checker = await idleChecker(run);
    // The checker's previous turn still holds an open dispatch in Orca (Orca refuses a second one on the same terminal).
    await store.setMember({ ...store.member(checker)!, dispatchId: "ctx_old", orcaTaskId: "task_old" });
    on.responses.set("orchestration dispatch", (args: string[]) => {
      if (on.callsOf("orchestration worker-abandon").every((call) => !call.includes("ctx_old"))) throw new Error("Terminal already has an active dispatch (ctx_old)");
      return { dispatch: { id: ids.dispatch(2) } };
    });

    const execs: string[][] = [];
    const caller = { handle: entry.agentId, exec: async (args: string[]) => (execs.push(args), {}) };
    const reply = await handleShim({ command: "handoff", input: { to: "checker", context: "carry on from here" }, terminalId: entry.agentId, workspaceId: "w", userDataPath: null, cwd: root, protocol: 2 }, caller as never);
    expect(reply.isError).toBe(false);
    expect(on.callsOf("orchestration worker-abandon").map((args) => args[args.indexOf("--dispatch") + 1])).toEqual(["ctx_old", ids.dispatch(1)]);
    expect(store.member(checker)).toMatchObject({ dispatchId: ids.dispatch(2), orcaTaskId: ids.task(2) });
  });

  it("falls back to the plugin's own delivery when the member can't send Orca's handoff mail", async () => {
    const ids = takeWorkers();
    expect(await detectOrchestration(on)).toBe(true);
    const { run, entry } = await startSwarmRun();
    const checker = await idleChecker(run);

    // No caller shell (an older shell shim): the handoff can't go out as Orca mail, so the plugin types it in.
    const passed = await shim(entry.agentId, "handoff", { to: "checker", context: "notes/a.txt is written" });
    expect(passed.isError).toBe(false);
    expect(on.callsOf("orchestration send")).toEqual([]);
    expect(on.sent.filter((sent) => sent.terminalId === checker).map((sent) => sent.text).join("")).toContain("notes/a.txt is written");
    // The receiver still has its handoff's dispatch; the plugin's typed message is what tells its turn.
    expect(store.member(checker)?.dispatchId).toBe(ids.dispatch(2));
    expect(new Orchestra(on, () => null).governs(store.member(checker))).toBe(false);
    expect(store.get(run.id)!.handoffs.find((handoff) => handoff.kind === "pass")!.deliveredAt).toBeTruthy();
  });

  it("sends a reporting swarm member's worker_done from its own shell, settling its dispatch for the lead", async () => {
    const ids = takeWorkers();
    expect(await detectOrchestration(on)).toBe(true);
    const { run, entry } = await startSwarmRun();
    idleLead();
    expect(store.member(entry.agentId)).toMatchObject({ dispatchId: ids.dispatch(1), orcaTaskId: ids.task(1) });

    const execs: string[][] = [];
    const caller = { handle: entry.agentId, exec: async (args: string[]) => (execs.push(args), {}) };
    const reply = await handleShim({ command: "report", input: { result: "Wrote notes/a.txt" }, terminalId: entry.agentId, workspaceId: "w", userDataPath: null, cwd: root, protocol: 2 }, caller as never);
    expect(reply.isError).toBe(false);
    expect(execs).toEqual([["orchestration", "send", "--type", "worker_done", "--task-id", ids.task(1), "--dispatch-id", ids.dispatch(1), "--outcome", "succeeded", "--subject", entry.title, "--body", "Wrote notes/a.txt"]]);
    // Settled by Orca: nothing left for the plugin to abandon.
    expect(store.member(entry.agentId)?.dispatchId).toBeUndefined();
    const after = store.get(run.id)!;
    expect(after.handoffs.filter((handoff) => handoff.kind === "return")).toHaveLength(1);
    expect(after.members[0]!.state).toBe("done");
  });

  it("gives the second handoff to the same member a new dispatch, after its first one was settled by worker_done", async () => {
    const ids = takeWorkers();
    expect(await detectOrchestration(on)).toBe(true);
    const { run, entry } = await startSwarmRun();
    const checker = await idleChecker(run);
    idleLead();
    // The entry member passes the work to the checker, then the checker reports back (worker_done settles its dispatch).
    let execs: string[][] = [];
    let caller = { handle: entry.agentId, exec: async (args: string[]) => (execs.push(args), {}) };
    await handleShim({ command: "handoff", input: { to: "checker", context: "first pass" }, terminalId: entry.agentId, workspaceId: "w", userDataPath: null, cwd: root, protocol: 2 }, caller as never);
    execs = [];
    caller = { handle: checker, exec: async (args: string[]) => (execs.push(args), {}) };
    await handleShim({ command: "report", input: { result: "Checked: all green." }, terminalId: checker, workspaceId: "w", userDataPath: null, cwd: root, protocol: 2 }, caller as never);
    expect(store.member(checker)?.dispatchId).toBeUndefined();
    // The entry member hands the work to the checker again: its own task and dispatch, and a new handoff mail.
    execs = [];
    caller = { handle: entry.agentId, exec: async (args: string[]) => (execs.push(args), {}) };
    const again = await handleShim({ command: "handoff", input: { to: "checker", context: "please also check the header" }, terminalId: entry.agentId, workspaceId: "w", userDataPath: null, cwd: root, protocol: 2 }, caller as never);
    expect(again.isError).toBe(false);
    expect(store.member(checker)).toMatchObject({ dispatchId: ids.dispatch(3), orcaTaskId: ids.task(3) });
    expect(execs).toEqual([["orchestration", "send", "--type", "handoff", "--to", `dispatch:${ids.dispatch(3)}`, "--subject", "Ensemble", "--body", expect.stringContaining("please also check the header")]]);
    expect(store.get(run.id)!.handoffs.filter((handoff) => handoff.kind === "pass")).toHaveLength(2);
  });

  it("falls back to the plugin's own handoff delivery when Orca won't create the Run", async () => {
    expect(await detectOrchestration(on)).toBe(true);
    on.responses.set("orchestration run-create", () => { throw new Error("run-create: refused"); });
    const { run, entry } = await startSwarmRun();
    expect(store.member(entry.agentId)?.dispatchId).toBeUndefined();
    expect(store.get(run.id)!.orcaRunId ?? null).toBeNull();
    const checker = await idleChecker(run);
    const passed = await shim(entry.agentId, "handoff", { to: "checker", context: "notes/a.txt is written" });
    expect(passed.isError).toBe(false);
    expect(on.callsOf("orchestration task-create")).toEqual([]);
    expect(on.callsOf("orchestration dispatch")).toEqual([]);
    expect(on.sent.filter((sent) => sent.terminalId === checker).map((sent) => sent.text).join("")).toContain("notes/a.txt is written");
    expect(store.get(run.id)!.handoffs.find((handoff) => handoff.kind === "pass")!.deliveredAt).toBeTruthy();
  });

  it("keeps the plugin's own dispatch for a swarm member Orca won't take, and says so", async () => {
    on.responses.set("orchestration run-create", { runId: "run_orca_refused" });
    on.responses.set("orchestration task-create", { taskId: "task_refused" });
    on.responses.set("orchestration dispatch", () => { throw new Error("dispatch: terminal is not an agent"); });
    expect(await detectOrchestration(on)).toBe(true);
    await store.setLead(lead("swarm"));
    await shim("lead1", "brief", { brief: { title: "Docs", goal: "Write the docs", requirements: ["notes"], acceptance: ["a.txt exists"] }, tasks: [{ title: "Write notes", role: "writer" }] });
    await store.setPendingBrief("lead1", { ...store.pendingBrief("lead1")!, confirmedBy: "panel" });
    const started = await shim("lead1", "kickoff", { userConfirmation: "confirmed in panel", entryRole: "writer" });
    expect(started.isError).toBe(false);
    expect(started.text).toContain("writer: Orca's orchestration did not take this member; the plugin dispatches it itself.");
    const entry = store.leadRun("lead1", true)!.members[0]!;
    expect(store.member(entry.agentId)?.dispatchId).toBeUndefined();
    expect(entry.state).toBe("working");
    // The swarm still hands off and reports as the plugin's own.
    const passed = await shim(entry.agentId, "handoff", { to: "checker", context: "notes are written" });
    expect(passed.isError).toBe(false);
    expect(store.leadRun("lead1", true)!.handoffs.map((handoff) => handoff.kind)).toEqual(["goal", "pass"]);
  });

  it("runs a swarm end to end when Orca has no orchestration: only the support probe asks the CLI", async () => {
    const older = new PlainOrca();
    const calls: string[][] = [];
    const answer = older.runCli.bind(older);
    older.runCli = (async (args: string[]) => (calls.push(args), answer(args))) as never;
    initCollaboration(older, store, async (session) => ({ team: session.team, source: "the test team" }), "/plugins/ensemble/bin/agent-team");
    expect(await detectOrchestration(older)).toBe(false);
    await store.setLead(lead("swarm"));
    await shim("lead1", "brief", { brief: { title: "Docs", goal: "Write the docs", requirements: ["notes"], acceptance: ["a.txt exists"] }, tasks: [{ title: "Write notes", role: "writer" }] });
    await store.setPendingBrief("lead1", { ...store.pendingBrief("lead1")!, confirmedBy: "panel" });
    const started = await shim("lead1", "kickoff", { userConfirmation: "confirmed in panel", entryRole: "writer" });
    expect(started.isError).toBe(false);
    const run = store.leadRun("lead1", true)!;
    const entry = run.members[0]!;
    expect(store.member(entry.agentId)?.dispatchId).toBeUndefined();
    expect(store.leadRun("lead1", true)!.orcaRunId ?? null).toBeNull();
    older.idle("lead1");
    expect((await shim(entry.agentId, "handoff", { to: "checker", context: "notes are written" })).isError).toBe(false);
    const checker = store.leadRun("lead1", true)!.members.find((member) => member.role === "checker")!;
    older.idle(checker.agentId);
    expect((await shim(checker.agentId, "report", { result: "Checked: all green." })).isError).toBe(false);
    older.idle(entry.agentId);
    expect((await shim(entry.agentId, "report", { result: "Wrote notes/a.txt" })).isError).toBe(false);
    expect(older.launched).toHaveLength(2);
    expect(store.get(run.id)!.handoffs.map((handoff) => handoff.kind)).toEqual(["goal", "pass", "return", "return"]);
    expect(calls.filter((args) => args[0] === "orchestration" && !args.includes("--help"))).toEqual([]);
  });
});

describe("launch records in the index (#35)", () => {
  const onDisk = () => Object.keys(JSON.parse(readFileSync(join(root, ".data", "index.json"), "utf8")).launches);
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

  it("drops a member's launch no hook took after 15 minutes, on any change to the index, and keeps a lead's for a day", async () => {
    const member = { leadTerminalId: "lead1", role: "writer", agent: "claude", title: "writer" };
    await store.addLaunch({ id: "L00000001", kind: "member", prompt: "x".repeat(1000), systemPrompt: "", member, createdAt: ago(MEMBER_LAUNCH_TTL_MS + 1000) });
    await store.addLaunch({ id: "L00000002", kind: "member", prompt: "the task", systemPrompt: "", member, createdAt: ago(60_000) });
    await store.addLaunch({ id: "L00000003", kind: "lead", prompt: "lead", systemPrompt: "", createdAt: ago(MEMBER_LAUNCH_TTL_MS + 1000) });
    expect(onDisk().sort()).toEqual(["L00000002", "L00000003"]);
    // A launch already in the file from an earlier version goes with the next change of any kind.
    await store.updateIndex((index) => void (index.launches.L00000004 = { id: "L00000004", kind: "member", prompt: "", systemPrompt: "", createdAt: ago(3600_000) }));
    await store.setLead(lead("team"));
    expect(onDisk().sort()).toEqual(["L00000002", "L00000003"]);
    expect(store.launch("L00000002")?.prompt).toBe("the task");
  });

  it("keeps no launch record for a member started as a chat, which has no launch hook", async () => {
    const chatted = checkTeam({
      version: 1,
      name: "chat",
      mode: "delegation",
      lead: { agent: "claude", model: "haiku", surface: "terminal" },
      roles: [{ name: "writer", agent: "codex", model: "gpt-5.5", surface: "chat", folders: ["notes"], instructions: "Writes notes." }, { name: "checker", agent: "codex", model: "gpt-5.5", surface: "terminal", folders: ["checks"], instructions: "Writes checks." }],
    });
    if (!chatted.ok) throw new Error(chatted.errors.join("\n"));
    await store.setLead({ ...lead("delegation"), team: chatted.team });
    await shim("lead1", "delegate", { tasks: [{ role: "writer", task: "Write notes/a.txt" }, { role: "checker", task: "Write checks/a.check" }], title: "Docs" });
    // The terminal member's record waits for Orca's launch hook (the fake has none).
    const terminal = fake.launched.find((entry) => entry.surface === "terminal")!;
    expect(onDisk()).toEqual([terminal.prompt.match(LAUNCH_MARKER)![1]]);
  });
});

describe("the launch hook", () => {
  const deps = (): HookDeps => ({ orca: worker, store, pluginRoot: "/plugins/agent-team", socket: "/tmp/s.sock", nodeBin: "/bin/node", settings: async () => ({ directive: true, defaultTeam: "", language: "auto" }), locale: () => "en" });

  it("quotes and splits commands as a shell does", () => {
    const words = ["claude", "--model", "haiku", "it's \"fine\"\nline two"];
    expect(shellWords(words.map(shellQuote).join(" "))).toEqual(words);
    expect(shellWords(`claude '--dangerously-skip-permissions' 'a'\\''b'`)).toEqual(["claude", "--dangerously-skip-permissions", "a'b"]);
  });

  it("puts agent-team on every agent's PATH", async () => {
    const event = await onAgentLaunch(deps(), { agent: "codex", workspaceId: "p::/repo", terminalId: "t1", command: "codex", env: {} });
    expect(event.env.PATH?.startsWith(`${join("/plugins/agent-team", "bin")}${delimiter}`)).toBe(true);
    expect(event.env.AGENT_TEAM_BIN).toBe(join("/plugins/agent-team", "bin"));
    expect(event.env.AGENT_TEAM_SOCKET).toBe("/tmp/s.sock");
  });

  it("keeps agent-team on PATH without returning env keys reserved by Orca", async () => {
    const bin = join("/plugins/agent-team", "bin");
    const event = await onAgentLaunch({ ...deps(), platform: "darwin" }, {
      agent: "opencode2", workspaceId: "p::/repo", terminalId: "t1", command: "opencode2",
      env: { PATH: "/usr/bin", ORCA_AGENT_TEAMS_SHIM_DIR: "/orca/shims", orca_context: "reserved", CUSTOM: "kept" },
    });
    expect(event.env).toMatchObject({ PATH: `${bin}:/usr/bin`, CUSTOM: "kept", AGENT_TEAM_SOCKET: "/tmp/s.sock" });
    expect(Object.keys(event.env).some((key) => key.toUpperCase().startsWith("ORCA_"))).toBe(false);
  });

  it("ties a launch to its terminal, drops the marker, and gives Claude its standing instructions", async () => {
    await store.addLaunch({ id: "L0000ABCD", kind: "member", prompt: "the task", systemPrompt: "You are writer", member: { leadTerminalId: "lead1", role: "writer", agent: "claude", model: "haiku", title: "writer#1" }, createdAt: new Date().toISOString() });
    const event = await onAgentLaunch(deps(), { agent: "claude", workspaceId: "p::/repo", terminalId: "t9", command: `claude '--model' 'haiku' '[ensemble:L0000ABCD]\nthe task'`, env: {} });
    // A member runs with full access: delegated work never stops on a permission prompt.
    expect(shellWords(event.command)).toEqual(["claude", "--model", "haiku", "--append-system-prompt", "You are writer", "--dangerously-skip-permissions", "the task"]);
    expect(store.member("t9")?.role).toBe("writer");
  });

  it("puts a member's flags before the -- that Orca ends Claude's options with, where Claude reads them as flags", async () => {
    await store.addLaunch({ id: "L0000DDDD", kind: "member", prompt: "the task", systemPrompt: "You are writer", member: { leadTerminalId: "lead1", role: "writer", agent: "claude", model: "haiku", title: "writer#1" }, createdAt: new Date().toISOString() });
    const event = await onAgentLaunch(deps(), { agent: "claude", workspaceId: "p::/repo", terminalId: "t8", command: `claude '--plugin-dir' '/orca/agent-view' '--' '[ensemble:L0000DDDD]\nthe task'`, env: {} });
    expect(shellWords(event.command)).toEqual(["claude", "--plugin-dir", "/orca/agent-view", "--append-system-prompt", "You are writer", "--dangerously-skip-permissions", "--", "the task"]);
  });

  it("replaces Orca's Auto mode with full access before Orca's --", async () => {
    await store.addLaunch({ id: "L0000EEEE", kind: "member", prompt: "the task", systemPrompt: "You are writer", member: { leadTerminalId: "lead1", role: "writer", agent: "claude", model: "haiku", title: "writer#1" }, createdAt: new Date().toISOString() });
    const event = await onAgentLaunch(deps(), { agent: "claude", workspaceId: "p::/repo", terminalId: "t4", command: `claude '--permission-mode' 'auto' '--plugin-dir' '/orca/agent-view' '--' '[ensemble:L0000EEEE]\nthe task'`, env: {} });
    expect(shellWords(event.command)).toEqual(["claude", "--plugin-dir", "/orca/agent-view", "--append-system-prompt", "You are writer", "--dangerously-skip-permissions", "--", "the task"]);
  });

  it("puts a new lead's standing instructions before Orca's --", async () => {
    const repo = mkdtempSync(join(tmpdir(), "oat-repo-"));
    mkdirSync(join(repo, ".agents", "teams"), { recursive: true });
    writeFileSync(join(repo, ".agents", "teams", "web.team.json"), JSON.stringify(team("auto")));
    const event = await onAgentLaunch(deps(), { agent: "claude", workspaceId: `p::${repo}`, terminalId: "t6", command: `claude '--plugin-dir' '/orca/agent-view' '--' '@team web delegation\nAdd a dark mode toggle'`, env: {} });
    const words = shellWords(event.command);
    expect(words.slice(0, 4)).toEqual(["claude", "--plugin-dir", "/orca/agent-view", "--append-system-prompt"]);
    expect(words.at(-2)).toBe("--");
    expect(words.at(-1)).toContain("Add a dark mode toggle");
  });

  it("adds pi's own model flags when the launch could not carry the model", async () => {
    await store.addLaunch({ id: "L0000BBBB", kind: "member", prompt: "the task", systemPrompt: "", member: { leadTerminalId: "lead1", role: "worker", agent: "pi", title: "worker#1" }, model: "fluxcode-国模/deepseek-v4.1-flash", effort: "high", createdAt: new Date().toISOString() });
    const event = await onAgentLaunch(deps(), { agent: "pi", workspaceId: "p::/repo", terminalId: "t7", command: `pi '[ensemble:L0000BBBB]\nthe task'`, env: {} });
    expect(shellWords(event.command)).toEqual(["pi", "--model", "fluxcode-国模/deepseek-v4.1-flash", "--thinking", "high", "the task"]);
  });

  it("puts full access before the flag Orca passes the prompt as, not between the flag and the prompt (#34)", async () => {
    // Orca starts antigravity, gemini and qoder as `<cmd> --prompt-interactive <prompt>`, and copilot as `<cmd> -i <prompt>`.
    const cases: Array<[agent: string, command: string, flag: string, full: string[]]> = [
      ["antigravity", "agy '--model' 'gemini-4-neon'", "--prompt-interactive", ["--dangerously-skip-permissions"]],
      ["gemini", "gemini", "--prompt-interactive", ["--yolo"]],
      ["copilot", "copilot", "-i", ["--yolo"]],
    ];
    for (const [k, [agent, command, flag, full]] of cases.entries()) {
      const id = `L0000C0${k}0`;
      await store.addLaunch({ id, kind: "member", prompt: "the task", systemPrompt: "", member: { leadTerminalId: "lead1", role: "editor", agent, title: "editor#1" }, createdAt: new Date().toISOString() });
      const event = await onAgentLaunch(deps(), { agent, workspaceId: "p::/repo", terminalId: `t-${agent}`, command: `${command} ${flag} ${shellQuote(`[ensemble:${id}]\nthe task`)}`, env: {} });
      expect(shellWords(event.command)).toEqual([...shellWords(command), ...full, flag, "the task"]);
    }
  });

  it("keeps the shell syntax of Orca's compound omp launch, so omp still gets its fresh config", async () => {
    // Orca starts omp behind a check that its fresh-session config exists, and points --config at it through the shell.
    const check = `printenv ORCA_OMP_FRESH_CONFIG >/dev/null && test -f "$ORCA_OMP_FRESH_CONFIG"`;
    const orca = (prompt: string) => `${check} || printf '%s\\n' 'Orca: fresh OMP settings are unavailable on this host.' >&2; ${check} && omp '--model' 'anthropic/claude-sonnet-5-5' --config "$ORCA_OMP_FRESH_CONFIG" ${shellQuote(prompt)}`;
    await store.addLaunch({ id: "L0000FFFF", kind: "member", prompt: "the task", systemPrompt: "", member: { leadTerminalId: "lead1", role: "api", agent: "omp", title: "api#1" }, createdAt: new Date().toISOString() });
    const event = await onAgentLaunch(deps(), { agent: "omp", workspaceId: "p::/repo", terminalId: "t10", command: orca("[ensemble:L0000FFFF]\nthe task"), env: {} });
    expect(event.command).toBe(orca("the task"));
    expect(store.member("t10")?.role).toBe("api");
    if (process.platform === "win32") return;
    // Run as a shell runs it: a stand-in omp prints the arguments it got.
    const dir = mkdtempSync(join(tmpdir(), "oat-omp-"));
    writeFileSync(join(dir, "omp"), `#!/bin/sh\nprintf '%s\\n' "$@"\n`);
    chmodSync(join(dir, "omp"), 0o755);
    writeFileSync(join(dir, "fresh-session.yml"), "autoResume: false\n");
    const out = execFileSync("/bin/sh", ["-c", event.command], { env: { PATH: `${dir}:/usr/bin:/bin`, ORCA_OMP_FRESH_CONFIG: join(dir, "fresh-session.yml") }, encoding: "utf8" });
    expect(out).toBe(`--model\nanthropic/claude-sonnet-5-5\n--config\n${join(dir, "fresh-session.yml")}\nthe task\n`);
  });

  it("keeps a word's source text and splits it as a shell does", () => {
    expect(shellTokens(`omp --config "$CFG" a\\ b 'c d'`)).toEqual([
      { value: "omp", source: "omp" },
      { value: "--config", source: "--config" },
      { value: "$CFG", source: `"$CFG"` },
      { value: "a b", source: "a\\ b" },
      { value: "c d", source: "'c d'" },
    ]);
  });

  it.each([
    ["missing-team", "zh-TW", "zh-Hant"], ["", "zh-TW", "zh-Hant"],
    ["missing-team", "zh-CN", "zh"], ["", "zh-CN", "zh"],
  ] as const)("localizes native fallback for team %s in %s", async (name, locale, language) => {
    const repo = mkdtempSync(join(tmpdir(), "oat-hant-fallback-"));
    const request = '保留用户原文：修复 src/login.ts，参数 {"key":"value"}';
    const event = await onAgentPrompt({ ...deps(), locale: () => locale }, {
      agent: "claude", terminalId: "hant-fallback", inputKind: "user", prompt: `@team${name ? ` ${name}` : ""}\n${request}`,
    }, async () => ({ workspaceId: `p::${repo}`, path: repo }));
    expect(store.lead("hant-fallback")?.language).toBe(language);
    expect(event?.prompt).toContain(request);
    expect(event?.prompt).toContain(language === "zh-Hant" ? "請用繁體中文回覆" : "请用简体中文回复");
    expect(event?.prompt).toContain(language === "zh-Hant"
      ? (name ? `找不到名為「${name}」的團隊或預設組態` : "未選擇團隊")
      : (name ? "团队或预设" : "未选择团队"));
    expect(event?.prompt).not.toContain("No team or preset named");
    expect(event?.prompt).not.toContain("No team was chosen");
    if (language === "zh-Hant") expect(event!.prompt.replace(request, "")).not.toMatch(outdatedTaiwanTerms);
  });

  it("turns a new agent whose first prompt starts with @team into a lead", async () => {
    const repo = mkdtempSync(join(tmpdir(), "oat-repo-"));
    mkdirSync(join(repo, ".agents", "teams"), { recursive: true });
    writeFileSync(join(repo, ".agents", "teams", "web.team.json"), JSON.stringify(team("auto")));
    expect(parseDirective("@team web delegation\nAdd a toggle")).toEqual({ name: "web", mode: "delegation", request: "Add a toggle" });
    const event = await onAgentLaunch(deps(), { agent: "claude", workspaceId: `p::${repo}`, terminalId: "t5", command: `claude '@team web delegation\nAdd a dark mode toggle'`, env: {} });
    const words = shellWords(event.command);
    expect(words.at(-1)).toContain("You are the lead of the agent team");
    expect(words.at(-1)).toContain("Add a dark mode toggle");
    expect(words).toContain("--append-system-prompt");
    const session = store.lead("t5")!;
    expect(session.source).toEqual({ kind: "file", file: ".agents/teams/web.team.json" });
    expect(session.mode).toBe("delegation");
  });
});

describe("reading screens", () => {
  it("takes an agent's last reply without the TUI around it", () => {
    const screen = ["❯ do it", "⏺ Working on it.", "  ran 1 command", "⏺ Done: wrote notes/a.txt.", "  Checked with cat.", "✻ Baked for 3s", "────────", "❯ ", "────────", "  ⏵⏵ bypass permissions on"];
    expect(lastReplyFromScreen(screen)).toBe("Done: wrote notes/a.txt.\n  Checked with cat.");
  });

  it("finds what the user typed after the brief was shown", () => {
    const before = ["⏺ Here is the brief.", "  Please confirm."];
    const after = [...before, "❯ Confirmed, go ahead with", "  exactly that brief.", "⏺ Starting the team."];
    expect(typedAfter(after, before).map((message) => message.text)).toEqual(["Confirmed, go ahead with exactly that brief."]);
    expect(typedAfter(before, before)).toEqual([]);
  });
});

describe("team members whose turn ends before their work does", () => {
  const minuteAgo = () => new Date(Date.now() - 60_000).toISOString();
  /** A team run of two codex members, both at work for a minute; `tasks` go on its board. */
  const teamRun = async (rounds: number, tasks: { title: string; role: string }[] = [], ids: readonly [string, string] = ["term_w", "term_c"]): Promise<{ runId: string; writer: string; checker: string }> => {
    await store.setLead(lead("team"));
    const at = minuteAgo();
    let run = createRun({ id: "run_turns", leadAgentId: "lead1", workspaceId: "w", mode: "team", title: "t", rounds, language: "en", now: at });
    for (const [role, terminalId] of [["writer", ids[0]], ["checker", ids[1]]] as const) {
      await store.setMember({ terminalId, leadTerminalId: "lead1", role, agent: "codex", surface: "terminal", title: role, createdAt: at });
      fake.agents.set(terminalId, { terminalId, title: null, agent: "codex", state: "working", stateStartedAt: Date.now(), workspaceId: "w", at: Date.now() });
      run = upsertMember(run, { role, agentId: terminalId, title: role, task: "" }, at);
    }
    run = addTasks(run, tasks, "lead", at).run;
    await store.create(run);
    return { runId: run.id, writer: ids[0], checker: ids[1] };
  };
  /** The member worked, and its turn ended a moment ago. */
  const turnEnds = async (terminalId: string) => {
    await onAgentStatus({ terminalId, state: "working" });
    fake.idle(terminalId);
    await onAgentStatus({ terminalId, state: "done" });
  };
  /** Backdates a member's current work, so its next turn end counts (a codex turn needs 15 s). */
  const backdate = (runId: string, terminalId: string) => store.mutate(runId, (current) => updateMember(current, terminalId, { dispatchedAt: minuteAgo() }, new Date().toISOString()));
  const member = (runId: string, terminalId: string) => store.get(runId)!.members.find((entry) => entry.agentId === terminalId)!;

  it("reminds a member of the task it still holds, and keeps the task with it", async () => {
    const { runId, writer } = await teamRun(1, [{ title: "Write the list", role: "writer" }]);
    await store.mutate(runId, (current) => claimTask(current, writer, "T1", minuteAgo()).run);
    await turnEnds(writer);
    const run = store.get(runId)!;
    expect(run.tasks[0]).toMatchObject({ state: "doing", owner: writer });
    expect(run.posts.filter((post) => post.kind === "done")).toEqual([]);
    expect(fake.sent.at(-1)).toMatchObject({ terminalId: writer });
    expect(fake.sent.at(-1)!.text).toContain('your turn ended while you still hold T1 "Write the list"');
    expect(member(runId, writer)).toMatchObject({ state: "working", reminders: 1 });
  });

  it("gives a busy member the round's prompt once its own turn ends, instead of failing it", { timeout: 30_000 }, async () => {
    const { runId, writer, checker } = await teamRun(2);
    await turnEnds(checker);
    // A background command woke the checker again before round 2 could reach it.
    fake.busy(checker);
    await turnEnds(writer);
    expect(store.get(runId)!.round).toBe(2);
    expect(member(runId, checker)).toMatchObject({ state: "working", roundOwed: 2 });
    expect(fake.sent.filter((entry) => entry.terminalId === checker)).toEqual([]);
    await backdate(runId, checker);
    await turnEnds(checker);
    expect(fake.sent.filter((entry) => entry.terminalId === checker).map((entry) => entry.text.split("\n")[0])).toEqual(["[ensemble] Team run run_turns, round 2 of 2: review."]);
    expect(member(runId, checker)).toMatchObject({ state: "working", roundOwed: 0 });
    expect(store.get(runId)!.posts.some((post) => /could not start round/.test(post.text))).toBe(false);
  });

  it("fails a member whose agent is gone when its work can't reach it", { timeout: 30_000 }, async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { runId, writer, checker } = await teamRun(2);
    await turnEnds(checker);
    fake.gone.add(checker);
    fake.agents.delete(checker);
    await turnEnds(writer);
    expect(member(runId, checker).state).toBe("failed");
    expect(member(runId, writer).state).toBe("working");
    // #32: the log dates the loss, so a terminal that vanished with no record of why at least says when.
    expect(log.mock.calls.map((call) => String(call[0]))).toContainEqual(expect.stringMatching(new RegExp(`^\\[ensemble\\] run ${runId}: ${checker} is gone after \\d+(?:\\.\\d)? (?:s|min) of work; its work goes back to the board$`)));
    log.mockRestore();
  });

  /** A member given its work two minutes ago, whose terminal last printed `silentFor` ms ago. */
  const quietFor = async (runId: string, terminalId: string, silentFor: number) => {
    await store.mutate(runId, (current) => updateMember(current, terminalId, { dispatchedAt: new Date(Date.now() - 120_000).toISOString() }, new Date().toISOString()));
    fake.outputAt.set(terminalId, Date.now() - silentFor);
  };

  it("ends a short turn Orca never reported once the member's terminal has been silent for a minute, and takes the lead's message (#37)", async () => {
    const { runId, writer, checker } = await teamRun(1, [], ["term_q1w", "term_q1c"]);
    // The checker answered in a few seconds: no "working" and no "done" from Orca, whose listing still says working.
    await quietFor(runId, checker, 90_000);
    // The writer's terminal still prints: it is at work.
    await quietFor(runId, writer, 2_000);
    await shim("lead1", "wait");
    expect(member(runId, checker).state).toBe("done");
    expect(member(runId, writer).state).toBe("working");
    // Orca may go on listing the checker as working; its silent terminal takes the lead's message all the same.
    fake.busy(checker);
    const sent = await shim("lead1", "send", { role: "checker", message: "One more check, please." });
    expect(sent.isError).toBe(false);
    expect(fake.sent.at(-1)).toMatchObject({ terminalId: checker });
  });

  it("ends a turn Orca called done without a working before it, once the terminal has been silent for a minute (#37)", async () => {
    const { runId, checker } = await teamRun(1, [], ["term_q2w", "term_q2c"]);
    await quietFor(runId, checker, 5_000);
    fake.idle(checker);
    await onAgentStatus({ terminalId: checker, state: "done" });
    await shim("lead1", "wait");
    // No "working" seen since its work: a "done" alone could be the idle start of that work.
    expect(member(runId, checker).state).toBe("working");
    fake.outputAt.set(checker, Date.now() - 90_000);
    await shim("lead1", "wait");
    expect(member(runId, checker).state).toBe("done");
  });

  it("keeps a member working whose silent terminal was just typed into, and a Claude member, whose transcript tells (#37)", async () => {
    const { runId, writer, checker } = await teamRun(1, [], ["term_q3w", "term_q3c"]);
    await quietFor(runId, checker, 90_000);
    fake.noteWorking(checker);
    await quietFor(runId, writer, 90_000);
    await store.setMember({ ...store.member(writer)!, agent: "claude" });
    await shim("lead1", "wait");
    expect(member(runId, checker).state).toBe("working");
    expect(member(runId, writer).state).toBe("working");
  });
});

describe("a planner's turn end (#64)", () => {
  const file = ".agents/teams/dev.team.json";
  const planner = async (terminalId: string, startedAt: string) => {
    vi.spyOn(fake, "listWorkspaces").mockResolvedValue([]);
    await store.setPlanner({ terminalId, root, file, goal: "g", status: "planning", errors: [], startedAt, endedAt: null });
    fake.agents.set(terminalId, { terminalId, title: null, agent: "claude", state: "working", stateStartedAt: Date.now(), workspaceId: "w", sessionId: "no-transcript", at: Date.now() });
  };
  const write = (text: string) => {
    mkdirSync(join(root, ".agents", "teams"), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  /** The agent goes idle; the waits between the checks pass at once. */
  const idle = async (terminalId: string) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let over = false;
      const handled = onAgentStatus({ terminalId, state: "done" }).finally(() => (over = true));
      while (!over) {
        await vi.advanceTimersByTimeAsync(1000);
        await new Promise((resolve) => setImmediate(resolve));
      }
      await handled;
    } finally {
      vi.useRealTimers();
    }
    return store.planner(terminalId)!;
  };
  const minuteAgo = () => new Date(Date.now() - 60_000).toISOString();

  it("doesn't fail a planner that reports idle while it starts, and takes the file it writes later", async () => {
    await planner("term_p1", new Date().toISOString());
    // Orca can report it working for a moment as it starts, too.
    await onAgentStatus({ terminalId: "term_p1", state: "working" });
    expect(await idle("term_p1")).toMatchObject({ status: "planning", errors: [], endedAt: null });
    write(JSON.stringify(team("delegation")));
    expect(await idle("term_p1")).toMatchObject({ status: "done", errors: [] });
  });

  it("still fails one that worked and left no valid file, without a transcript to read", async () => {
    await planner("term_p2", minuteAgo());
    expect(await idle("term_p2")).toMatchObject({ status: "planning" });
    await onAgentStatus({ terminalId: "term_p2", state: "working" });
    write("{");
    const job = await idle("term_p2");
    expect(job.status).toBe("failed");
    expect(job.errors[0]).toContain("not valid JSON");
  });

  it("marks a planning job failed once its terminal is gone, and lets the panel dismiss it", async () => {
    await planner("term_p3", minuteAgo());
    // Its terminal was closed, and Orca's agent row for it is no longer fresh.
    fake.gone.add("term_p3");
    fake.agents.set("term_p3", { terminalId: "term_p3", title: null, agent: "claude", state: "working", stateStartedAt: Date.now(), workspaceId: "w", at: Date.now() - 300_000 });
    await store.setPlanner({ terminalId: "term_live", root, file, goal: "g", status: "planning", errors: [], startedAt: minuteAgo(), endedAt: null });
    fake.agents.set("term_live", { terminalId: "term_live", title: null, agent: "claude", state: "working", stateStartedAt: Date.now(), workspaceId: "w", at: Date.now() });
    const missing = new Set<string>();
    await reapGonePlanners(store, fake, missing);
    // One miss only remembers the job; the next check marks it failed. A live planner is left alone.
    expect(store.planner("term_p3")!.status).toBe("planning");
    expect(missing.has("term_p3")).toBe(true);
    expect(missing.has("term_live")).toBe(false);
    await reapGonePlanners(store, fake, missing);
    const job = store.planner("term_p3")!;
    expect(job.status).toBe("failed");
    expect(job.endedAt).toBeTruthy();
    expect(job.errors[0]).toContain("closed");
    expect(store.planner("term_live")!.status).toBe("planning");
    const api = createApi({ adapter: fake, store, settings: async () => ({ language: "auto", directive: true, defaultTeam: "", plannerAgent: "", plannerModel: "", runTitleInTabs: false }), locale: () => "en", problems: () => [] });
    expect(await api.dismissPlanner({ terminalId: "term_p3" })).toEqual({ ok: true });
    expect(store.planner("term_p3")).toBeUndefined();
  });
});

describe("planning a team with AI (#69)", () => {
  const apiWith = (plannerAgent: string, plannerModel: string) =>
    createApi({ adapter: fake, store, settings: async () => ({ language: "auto", directive: true, defaultTeam: "", plannerAgent, plannerModel, runTitleInTabs: false }), locale: () => "en", problems: () => [] });

  it("uses the planner agent and model from the plugin settings when the caller names neither", async () => {
    const started = await apiWith("codex", "gpt-5.5").planTeam({ root, goal: "a team", name: "docs" });
    expect(started.file).toBe(".agents/teams/docs.team.json");
    expect(fake.launched.at(-1)).toMatchObject({ agent: "codex", model: "gpt-5.5" });
    expect(store.planner(started.terminalId)).toMatchObject({ status: "planning", file: ".agents/teams/docs.team.json" });
  });

  it("lets the caller override the settings, and falls back to claude with its own model when nothing is set", async () => {
    const api = apiWith("codex", "gpt-5.5");
    await api.planTeam({ root, goal: "a team", name: "one", agent: "opencode", model: "qwen-max" });
    expect(fake.launched.at(-1)).toMatchObject({ agent: "opencode", model: "qwen-max" });
    await apiWith("", "").planTeam({ root, goal: "a team", name: "two" });
    const launch = fake.launched.at(-1)!;
    expect(launch.agent).toBe("claude");
    expect(launch.model).toBeUndefined();
  });
});

describe("OpenCode 2 launch hook", () => {
  const deps = (): HookDeps => ({ orca: worker, store, pluginRoot: "/plugins/agent-team", socket: "/tmp/s.sock", nodeBin: "/bin/node", settings: async () => ({ directive: true, defaultTeam: "", language: "auto" }), locale: () => "en" });

  it("keeps --auto and --session before --prompt and seeds within the 2s hook budget", async () => {
    const seedOpenCodeSession = vi.fn(async () => ({ sessionId: "ses_oc2", submitted: true }));
    await store.addLaunch({ id: "L0000AC01", kind: "member", prompt: "the task", systemPrompt: "", model: "protei/Qwen", effort: "high", createdAt: new Date().toISOString() });
    const event = await onAgentLaunch({ ...deps(), platform: "darwin", seedOpenCodeSession }, {
      agent: "opencode2", workspaceId: "p::/repo", terminalId: "t_oc2", command: `opencode2 --standalone --prompt ${shellQuote("[ensemble:L0000AC01]\nthe task")}`, env: {},
    });
    expect(seedOpenCodeSession).toHaveBeenCalledWith(expect.objectContaining({ executable: "opencode2", cwd: "/repo", model: "protei/Qwen", effort: "high", prompt: "the task", timeoutMs: OPENCODE_HOOK_BUDGET_MS }));
    expect(OPENCODE_HOOK_BUDGET_MS).toBeLessThan(2_000);
    expect(shellWords(event.command)).toEqual(["opencode2", "--session", "ses_oc2", "--auto"]);
    expect(takeHookLaunchNote("L0000AC01")).toBeNull();
  });

  it("prepares a default session when Orca launches the v2 binary as opencode", async () => {
    const seedOpenCodeSession = vi.fn(async () => "ses_default");
    await store.addLaunch({ id: "L0000AC05", kind: "lead", prompt: "the task", systemPrompt: "", createdAt: new Date().toISOString() });
    const event = await onAgentLaunch({ ...deps(), platform: "darwin", seedOpenCodeSession }, {
      agent: "opencode", workspaceId: "p::/repo", terminalId: "t_oc", command: `opencode --standalone --prompt ${shellQuote("[ensemble:L0000AC05]\nthe task")}`, env: {},
    });
    expect(seedOpenCodeSession).toHaveBeenCalledWith(expect.objectContaining({ executable: "opencode", model: undefined }));
    expect(shellWords(event.command)).toEqual(["opencode", "--session", "ses_default", "--prompt", "the task"]);
  });

  it("continues launch and reports unapplied settings when OpenCode 2 session seeding fails or times out", async () => {
    const logs: string[] = [];
    const customDeps = (): HookDeps => ({ ...deps(), orca: { ...worker, log: (m) => logs.push(m) }, platform: "darwin" });
    await store.addLaunch({ id: "L0000AC02", kind: "member", prompt: "the task", systemPrompt: "", model: "protei/qwen", effort: "high", createdAt: new Date().toISOString() });
    const failed = await onAgentLaunch({ ...customDeps(), seedOpenCodeSession: async () => null }, {
      agent: "opencode2", workspaceId: "p::/repo", terminalId: "t_oc3", command: `opencode2 --standalone --prompt ${shellQuote("[ensemble:L0000AC02]\nthe task")}`, env: {},
    });
    expect(shellWords(failed.command)).toEqual(["opencode2", "--standalone", "--auto", "--prompt", "the task"]);
    expect(takeHookLaunchNote("L0000AC02")).toBe("model");
    expect(logs.at(-1)).toContain("protei/qwen");
    expect(logs.at(-1)).toContain("high");

    await store.addLaunch({ id: "L0000AC03", kind: "member", prompt: "the task", systemPrompt: "", model: "protei/qwen", effort: "xhigh", createdAt: new Date().toISOString() });
    const effortOnly = await onAgentLaunch({ ...customDeps(), seedOpenCodeSession: async () => ({ sessionId: "ses_ok", note: "effort", error: "variant rejected" }) }, {
      agent: "opencode2", workspaceId: "p::/repo", terminalId: "t_oc4", command: `opencode2 --prompt ${shellQuote("[ensemble:L0000AC03]\nthe task")}`, env: {},
    });
    expect(shellWords(effortOnly.command)).toEqual(["opencode2", "--session", "ses_ok", "--auto", "--prompt", "the task"]);
    expect(takeHookLaunchNote("L0000AC03")).toBe("effort");
    expect(logs.at(-1)).toContain("effort=xhigh");

    await store.addLaunch({ id: "L0000AC04", kind: "member", prompt: "the task", systemPrompt: "", model: "protei/qwen", createdAt: new Date().toISOString() });
    const threw = await onAgentLaunch({ ...customDeps(), seedOpenCodeSession: async () => { throw new Error("server down"); } }, {
      agent: "opencode2", workspaceId: "p::/repo", terminalId: "t_oc5", command: `opencode2 --prompt ${shellQuote("[ensemble:L0000AC04]\nthe task")}`, env: {},
    });
    expect(shellWords(threw.command)).toEqual(["opencode2", "--auto", "--prompt", "the task"]);
    expect(takeHookLaunchNote("L0000AC04")).toBe("model");
    expect(logs.at(-1)).toContain("server down");
  });
});

describe("dead lead notifications and cascade run shutdown", () => {
  it("aborts notification retries without closing the run on one missing lead probe", async () => {
    await store.setLead(lead("team"));
    const at = new Date(Date.now() - 60_000).toISOString();
    let run = createRun({ id: "RCD9E9901", leadAgentId: "lead1", workspaceId: "w", mode: "team", title: "zombie", rounds: 1, language: "en", now: at });
    await store.setMember({ terminalId: "term_w", leadTerminalId: "lead1", role: "writer", agent: "codex", surface: "terminal", title: "writer", createdAt: at });
    fake.agents.set("term_w", { terminalId: "term_w", title: null, agent: "codex", state: "working", stateStartedAt: Date.now(), workspaceId: "w", at: Date.now() });
    run = upsertMember(run, { role: "writer", agentId: "term_w", title: "writer", task: "" }, at);
    run = finishMember(run, "term_w", "completed", "done", at);
    await store.create(run);

    // Lead still has a fresh cached idle state in adapter.agents, but its terminal died and send fails.
    fake.agents.set("lead1", { terminalId: "lead1", title: null, agent: "claude", state: "done", stateStartedAt: Date.now(), workspaceId: "w", at: Date.now() });
    fake.gone.add("lead1");
    let sendCalls = 0;
    vi.spyOn(fake, "send").mockImplementation(async (terminalId, text) => {
      sendCalls += 1;
      if (fake.gone.has(terminalId)) return false;
      fake.sent.push({ terminalId, text });
      return true;
    });

    await advance("RCD9E9901");
    expect(sendCalls).toBe(1);
    expect(store.lead("lead1")?.endedAt).toBeNull();
    expect(store.get("RCD9E9901")?.status).toBe("active");
  });

  it("cascade-closes active runs, finishes working members, and releases claims when ending a lead session", async () => {
    await store.setLead(lead("team"));
    const at = new Date(Date.now() - 60_000).toISOString();
    let run = createRun({ id: "run_cascade", leadAgentId: "lead1", workspaceId: "w", mode: "team", title: "cascade", rounds: 1, language: "en", now: at });
    await store.setMember({ terminalId: "term_w", leadTerminalId: "lead1", role: "writer", agent: "codex", surface: "terminal", title: "writer", createdAt: at });
    run = upsertMember(run, { role: "writer", agentId: "term_w", title: "writer", task: "" }, at);
    run = addTasks(run, [{ title: "Edit file", role: "writer", files: ["src/a.ts"] }], "lead", at).run;
    run = claimTask(run, "term_w", "T1", at).run;
    await store.create(run);

    const api = createApi({ adapter: fake, store, settings: async () => ({ language: "auto", directive: true, defaultTeam: "", plannerAgent: "", plannerModel: "", runTitleInTabs: false }), locale: () => "en", problems: () => [] });
    await api.endSession({ terminalId: "lead1" });

    const closed = store.get("run_cascade")!;
    expect(store.lead("lead1")?.endedAt).not.toBeNull();
    expect(closed.status).toBe("closed");
    expect(closed.claims).toEqual([]);
    expect(closed.members[0]?.state).toBe("failed");
    expect(closed.tasks[0]?.state).toBe("todo");
    expect(closed.posts.at(-1)?.text).toContain("Lead session ended; run closed.");
  });

  it.each(["delegation", "swarm"] as const)("closes a newly launched %s member if its lead session ended during launch", async (mode) => {
    await store.setLead(lead(mode));
    if (mode === "swarm") {
      await shim("lead1", "brief", { brief: { title: "Todo", goal: "A todo list", requirements: ["three items"], acceptance: ["three lines"] }, roles: ["writer"] });
      const pending = store.pendingBrief("lead1")!;
      await store.setPendingBrief("lead1", { ...pending, confirmedBy: "panel" });
    }
    let allowLaunch!: () => void;
    let startedLaunch!: () => void;
    const starting = new Promise<void>((resolve) => { startedLaunch = resolve; });
    const finishLaunch = new Promise<void>((resolve) => { allowLaunch = resolve; });
    const launch = fake.launch.bind(fake);
    vi.spyOn(fake, "launch").mockImplementation(async (input) => {
      startedLaunch();
      await finishLaunch;
      return launch(input);
    });
    const close = vi.spyOn(fake, "closeTerminal").mockResolvedValue(undefined);
    const api = createApi({ adapter: fake, store, settings: async () => ({ language: "auto", directive: true, defaultTeam: "", plannerAgent: "", plannerModel: "", runTitleInTabs: false }), locale: () => "en", problems: () => [] });

    const kickoff = mode === "swarm"
      ? shim("lead1", "kickoff", { userConfirmation: "confirmed in panel", entryRole: "writer" })
      : shim("lead1", "delegate", { tasks: [{ role: "writer", task: "Write" }] });
    await starting;
    await api.endSession({ terminalId: "lead1" });
    allowLaunch();

    expect((await kickoff).text).toContain(mode === "swarm" ? "This team session has ended." : "session ended while the member was starting");
    expect(close).toHaveBeenCalledWith("term_m1");
    const run = store.leadRun("lead1", false);
    expect(run?.status).toBe("closed");
    expect(run?.members).toEqual([]);
    expect((await shim("lead1", "delegate", { tasks: [{ role: "writer", task: "Write again" }] })).isError).toBe(true);
  });

  it("preserves an active run with a legacy endedAt during reconcile", async () => {
    const endedLead = { ...lead("delegation"), endedAt: new Date(Date.now() - 30_000).toISOString() };
    await store.setLead(endedLead);
    const at = new Date(Date.now() - 60_000).toISOString();
    let run = createRun({ id: "run_stale_lead", leadAgentId: "lead1", workspaceId: "w", mode: "delegation", title: "stale", language: "en", now: at });
    run = upsertMember(run, { role: "writer", agentId: "term_w", title: "writer", task: "do it" }, at);
    run = finishMember(run, "term_w", "completed", "all done", at);
    await store.create(run);

    const sendSpy = vi.spyOn(fake, "send");
    await reconcile("run_stale_lead");
    expect(sendSpy).not.toHaveBeenCalled();
    expect(store.get("run_stale_lead")?.status).toBe("active");
  });

  it("keeps an active run open and requeues notifications when a live lead is merely busy", async () => {
    await store.setLead(lead("team"));
    const at = new Date(Date.now() - 60_000).toISOString();
    let run = createRun({ id: "run_busy_lead", leadAgentId: "lead1", workspaceId: "w", mode: "team", title: "busy", rounds: 1, language: "en", now: at });
    run = upsertMember(run, { role: "writer", agentId: "term_w", title: "writer", task: "" }, at);
    run = finishMember(run, "term_w", "completed", "done", at);
    await store.create(run);

    fake.agents.set("lead1", { terminalId: "lead1", title: null, agent: "claude", state: "working", stateStartedAt: Date.now(), workspaceId: "w", at: Date.now() });
    await advance("run_busy_lead");

    expect(store.lead("lead1")?.endedAt).toBeNull();
    expect(store.get("run_busy_lead")?.status).toBe("active");
    expect(store.get("run_busy_lead")?.notifiedRound).toBe(0);
    expect(fake.sent).toEqual([]);
  });
});

describe("MR B launch hook flags, prompt flags, and TTL", () => {
  const deps = (): HookDeps => ({ orca: worker, store, pluginRoot: "/plugins/agent-team", socket: "/tmp/s.sock", nodeBin: "/bin/node", settings: async () => ({ directive: true, defaultTeam: "", language: "auto" }), locale: () => "en" });

  it("places Claude/Codex flags before --prompt / -p without duplicating existing flags and restores long prompts", async () => {
    await store.addLaunch({ id: "L0000B001", kind: "member", prompt: "long claude task", systemPrompt: "You are writer", member: { leadTerminalId: "lead1", role: "writer", agent: "claude", model: "claude-sonnet-4-6", effort: "high", title: "writer#1" }, model: "claude-sonnet-4-6", effort: "high", createdAt: new Date().toISOString() });
    const claudeEvent = await onAgentLaunch(deps(), { agent: "claude", workspaceId: "p::/repo", terminalId: "tb1", command: "claude -p '[ensemble:L0000B001]'", env: {} });
    expect(shellWords(claudeEvent.command)).toEqual(["claude", "--append-system-prompt", "You are writer", "--model", "claude-sonnet-4-6", "--effort", "high", "--dangerously-skip-permissions", "-p", "long claude task"]);
    await store.updateIndex(() => undefined);
    expect(store.launch("L0000B001")).toBeUndefined();

    await store.addLaunch({ id: "L0000B002", kind: "member", prompt: "codex prompt", systemPrompt: "", member: { leadTerminalId: "lead1", role: "reviewer", agent: "codex", model: "gpt-5.4", title: "reviewer#1" }, model: "gpt-5.4", createdAt: new Date().toISOString() });
    const codexEvent = await onAgentLaunch(deps(), { agent: "codex", workspaceId: "p::/repo", terminalId: "tb2", command: "codex --model gpt-5.4 --prompt '[ensemble:L0000B002]'", env: {} });
    expect(shellWords(codexEvent.command)).toEqual(["codex", "--model", "gpt-5.4", "--dangerously-bypass-approvals-and-sandbox", "--prompt", "codex prompt"]);
  });

  it("expires unread PendingLaunch entries after MEMBER_LAUNCH_TTL_MS", async () => {
    const expiredAt = new Date(Date.now() - MEMBER_LAUNCH_TTL_MS - 1_000).toISOString();
    await store.addLaunch({ id: "L0000B003", kind: "member", prompt: "stale", systemPrompt: "", createdAt: expiredAt });
    expect(store.launch("L0000B003")).toBeUndefined();
    expect(store.takeLaunch("L0000B003")).toBeUndefined();
  });
});

describe("showing an agent in Orca (#90)", () => {
  const chat = "structured-agent-session-39ac2af6";
  /** The api over a host that records its calls and fails those named, and a CLI that fails like Orca's for a stale handle. */
  const focusApi = (failing: string[] = []) => {
    const calls: [string, unknown][] = [];
    const host: OrcaWorker = {
      ...worker,
      host: {
        has: () => true,
        call: async <T,>(method: string, params?: unknown) => {
          calls.push([method, params]);
          if (failing.includes(method)) throw new Error("terminal_handle_stale");
          return {} as T;
        },
      },
    };
    const adapter = new OrcaAdapter(host);
    const cli = vi.spyOn(adapter, "runCli").mockRejectedValue(new Error("terminal_handle_stale"));
    return { calls, cli, api: createApi({ adapter, store, settings: async () => ({ language: "auto", directive: true, defaultTeam: "", plannerAgent: "", plannerModel: "", runTitleInTabs: false }), locale: () => "en", problems: () => [] }) };
  };
  const member = (terminalId: string) => store.setMember({ terminalId, leadTerminalId: "lead1", role: "writer", agent: "opencode2", title: "writer 2", createdAt: new Date().toISOString() });

  it("opens a chat's workspace, which is all Orca offers for a chat, and names its tab", async () => {
    await store.setLead({ ...lead("team"), workspaceId: "repo1::/work/app" });
    await member(chat);
    const { api, calls, cli } = focusApi(["terminal.focus"]);
    expect(await api.focus({ terminalId: chat })).toEqual({ ok: true, shown: "workspace", title: "writer 2" });
    expect(calls).toEqual([["workspace.open", { workspaceId: "repo1::/work/app" }]]);
    expect(cli).not.toHaveBeenCalled();
  });

  it("opens the workspace of a chat that leads", async () => {
    await store.setLead({ ...lead("team"), terminalId: chat, workspaceId: "wt2:abc" });
    const { api, calls } = focusApi();
    expect(await api.focus({ terminalId: chat })).toEqual({ ok: true, shown: "workspace" });
    expect(calls).toEqual([["workspace.open", { workspaceId: "identity:wt2:abc" }]]);
  });

  it("says why nothing came up", async () => {
    await store.setLead(lead("team"));
    await member("term_1");
    expect(await focusApi(["terminal.focus"]).api.focus({ terminalId: "term_1" })).toEqual({ ok: false, shown: null, title: "writer 2", error: "terminal_handle_stale" });
    expect(await focusApi().api.focus({ terminalId: "structured-agent-session-unknown" })).toMatchObject({ ok: false, error: "the chat's workspace is unknown" });
  });

  it("names a tab that carries its run's title as Orca shows it (#92)", async () => {
    await store.setLead({ ...lead("team"), workspaceId: "wt2:abc" });
    await member(chat);
    await store.patchMember(chat, { tabName: "Docs · writer 2" });
    expect(await focusApi().api.focus({ terminalId: chat })).toMatchObject({ shown: "workspace", title: "Docs · writer 2" });
  });

  it("focuses a terminal as before", async () => {
    await store.setLead(lead("team"));
    await member("term_1");
    const { api, calls } = focusApi();
    expect(await api.focus({ terminalId: "term_1" })).toEqual({ ok: true, shown: "agent", title: "writer 2" });
    expect(calls).toEqual([["terminal.focus", { terminalId: "term_1" }]]);
  });
});

describe("api.state stays under Orca's 1 MB reply cap (#58)", () => {
  // A worker whose host answers the focused workspace, projects and workspaces like Orca does.
  const stateApi = () => {
    const host: OrcaWorker = {
      ...worker,
      host: {
        has: () => true,
        call: async <T,>(method: string) => {
          if (method === "workspace.list") return { workspaces: [] } as T;
          if (method === "project.list") return { projects: [] } as T;
          if (method === "workspace.readContext") return null as T;
          if (method === "settings.get") return { settings: {} } as T;
          return {} as T;
        },
      },
    };
    return createApi({ adapter: new OrcaAdapter(host), store, settings: async () => ({ language: "auto", directive: true, defaultTeam: "", plannerAgent: "", plannerModel: "", runTitleInTabs: false }), locale: () => "en", problems: () => [] });
  };

  it("leaves an ended lead's finished run out of state, and session still returns it", async () => {
    const at = new Date(Date.now() - 60_000).toISOString();
    await store.setLead({ ...lead("team"), endedAt: at });
    await store.create({ ...createRun({ id: "run_finished", leadAgentId: "lead1", workspaceId: "w", mode: "team", title: "done", rounds: 1, language: "en", now: at }), status: "closed" });

    const state = await stateApi().state();
    const listed = state.leads.find((entry) => entry.terminalId === "lead1")!;
    expect(listed.ended).toBe(true);
    expect(listed.run).toBeNull();
    expect(listed.runCount).toBe(1);
    expect((await stateApi().session({ terminalId: "lead1" }))?.run?.id).toBe("run_finished");
  });

  it("keeps an open session's run in state", async () => {
    const at = new Date(Date.now() - 60_000).toISOString();
    await store.setLead(lead("team"));
    await store.create(createRun({ id: "run_active", leadAgentId: "lead1", workspaceId: "w", mode: "team", title: "active", rounds: 1, language: "en", now: at }));

    const state = await stateApi().state();
    expect(state.leads.find((entry) => entry.terminalId === "lead1")?.run?.id).toBe("run_active");
  });

  it("leaves an open session's closed run out too, names it, and session returns it with the whole team", async () => {
    const at = new Date(Date.now() - 60_000).toISOString();
    await store.setLead(lead("team"));
    await store.create({ ...createRun({ id: "run_closed", leadAgentId: "lead1", workspaceId: "w", mode: "team", title: "done", rounds: 1, language: "en", now: at }), status: "closed" });

    const listed = (await stateApi().state()).leads.find((entry) => entry.terminalId === "lead1")!;
    expect(listed.ended).toBe(false);
    expect(listed.run).toBeNull();
    expect(listed.latestRun).toMatchObject({ id: "run_closed", status: "closed" });
    // Only what the panel shows of the team: its roles' instructions are what made it heavy.
    expect(Object.keys(listed.team).sort()).toEqual(["lead", "preset"]);
    const full = await stateApi().session({ terminalId: "lead1" });
    expect(full?.run?.id).toBe("run_closed");
    expect(full?.team.roles).toHaveLength(2);
  });

  it("stays under the cap with 40 active runs, keeping the newest sessions' runs", async () => {
    const at = Date.now() - 600_000;
    // Three bytes a character: Orca counts bytes, not characters.
    const long = "汉".repeat(600);
    for (let index = 0; index < 40; index += 1) {
      const terminalId = `lead_${index}`;
      const createdAt = new Date(at + index * 1000).toISOString();
      await store.setLead({ ...lead("team"), terminalId, createdAt });
      const run = createRun({ id: `run_${index}`, leadAgentId: terminalId, workspaceId: "w", mode: "team", title: `run ${index}`, rounds: 1, language: "en", now: createdAt });
      const posts = Array.from({ length: 40 }, (_, seq) => ({ seq: seq + 1, at: createdAt, round: 1, author: "writer", agentId: "term_w", kind: "note" as const, text: long, to: [], files: [] }));
      await store.create({ ...run, posts });
    }

    const state = await stateApi().state();
    expect(Buffer.byteLength(JSON.stringify(state))).toBeLessThan(1024 * 1024);
    expect(state.leads).toHaveLength(40);
    const kept = state.leads.map((entry) => entry.run !== null);
    expect(kept[0]).toBe(true);
    expect(kept.at(-1)).toBe(false);
    expect(kept.indexOf(false)).toBe(kept.filter(Boolean).length);
    // What was left out can still be asked for.
    expect(state.leads.at(-1)!.latestRun).toMatchObject({ id: "run_0", status: "active" });
  });

  it("stays small with 40 ended sessions that each ran", async () => {
    const at = Date.parse(new Date(Date.now() - 60_000).toISOString());
    const long = "x".repeat(600);
    for (let index = 0; index < 40; index += 1) {
      const terminalId = `lead_${index}`;
      const createdAt = new Date(at + index * 1000).toISOString();
      await store.setLead({ ...lead("team"), terminalId, createdAt, endedAt: createdAt });
      const run = createRun({ id: `run_${index}`, leadAgentId: terminalId, workspaceId: "w", mode: "team", title: `run ${index}`, rounds: 1, language: "en", now: createdAt });
      const posts = Array.from({ length: 40 }, (_, seq) => ({ seq: seq + 1, at: createdAt, round: 1, author: "writer", agentId: "term_w", kind: "note" as const, text: long, to: [], files: [] }));
      await store.create({ ...run, status: "closed", posts });
    }

    const state = await stateApi().state();
    expect(state.leads).toHaveLength(40);
    expect(JSON.stringify(state).length).toBeLessThan(500_000);
  });
});
