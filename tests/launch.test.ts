// Launches Orca refuses: a model it can't pass at launch is retried where it works (a chat, for dsh) or without it, so a
// member or lead still starts and the lead learns why its model was ignored; and the agents a host has, for suggestions.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { agentCommand } from "../src/shared/agents";
import { asCaller } from "../src/worker/caller";
import { plannerPrompt } from "../src/shared/planner";
import { OrcaAdapter, launchRefusal, type OrcaWorker } from "../src/worker/adapter";
import { onAgentLaunch, onAgentPrompt, OPENCODE_HOOK_BUDGET_MS, OPENCODE_WARM_CATALOG_MS, OPENCODE_WARM_START_MS, shellWords, warmOpenCode, type HookDeps } from "../src/worker/hooks";
import { launchNoteText } from "../src/worker/collab";
import { Store } from "../src/worker/store";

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

const dshRefusal = "Agent dsh only supports --model and --effort in Chat mode. Switch dsh to Chat mode (or pass --surface chat), or omit --model.";
const zcodeRefusal = "Agent zcode does not support launch-time model selection. Omit --model to run the model from its own config.";
const chatRefusal = "This agent can't open as a chat here.";

/** A launch that answers like Orca: refusals are errors, anything else starts a chat or a terminal. */
function launchOrca(refuse: (args: string[]) => string | null) {
  const adapter = new OrcaAdapter(worker);
  adapter.prepareLaunch = async () => undefined;
  const calls: string[][] = [];
  vi.spyOn(adapter, "runCli").mockImplementation((async (args: string[]) => {
    calls.push(args);
    const message = refuse(args);
    if (message) throw new Error(message);
    const chat = args.includes("chat");
    return { outcome: { kind: chat ? "structured" : "terminal", handle: chat ? "structured-agent-session-1" : "term_1" } };
  }) as never);
  return { adapter, calls };
}

describe("launch refusals", () => {
  it.each(["opencode", "opencode2"])("focuses the %s terminal only after Orca returns its handle", async (agent) => {
    const { adapter, calls } = launchOrca((args) => args.includes("--focus") ? "agent_launch_pane_already_live" : null);
    const focus = vi.spyOn(adapter, "focusTerminal").mockImplementation(async () => {
      expect(calls).toHaveLength(1);
      return { shown: "agent" };
    });
    await adapter.launch({ path: "/repo", agent, prompt: "the task", focus: true });
    expect(calls[0]).not.toContain("--focus");
    expect(focus).toHaveBeenCalledExactlyOnceWith("term_1");
  });

  it("reveals a new OpenCode workspace after its terminal starts", async () => {
    const adapter = new OrcaAdapter(worker);
    const launch = vi.spyOn(adapter, "runCli").mockResolvedValue({
      worktree: { id: "workspace_1", path: "/worktree" },
      launch: { outcome: { kind: "terminal", handle: "term_1" } },
    } as never);
    const focus = vi.spyOn(adapter, "focusTerminal").mockResolvedValue({ shown: "agent" });
    await adapter.createWorkspace({ projectPath: "/repo", name: "new", agent: "opencode", prompt: "the task" });
    expect(launch.mock.calls[0]![0]).not.toContain("--activate");
    expect(focus).toHaveBeenCalledExactlyOnceWith("term_1");
  });

  it("knows the three refusals: as a chat, a model it can't pass, and dsh's model only in chat", () => {
    expect(launchRefusal(chatRefusal)).toBe("chat");
    expect(launchRefusal(zcodeRefusal)).toBe("model");
    expect(launchRefusal(dshRefusal)).toBe("model-chat");
    expect(launchRefusal("something else")).toBeNull();
  });

  it("starts dsh as a chat when that is the only surface that takes its model", async () => {
    const { adapter, calls } = launchOrca((args) => (args.includes("--model") && args.includes("terminal") ? dshRefusal : null));
    const started = await adapter.launch({ path: "/repo", agent: "dsh", model: "deepseek-v4-flash", prompt: "[ensemble:L00000001]\nthe task", chatPrompt: "the chat task", surface: "terminal" });
    expect(calls[0]).toContain("terminal");
    expect(calls[1]).toContain("chat");
    expect(calls[1]).toContain("--model");
    // The chat gets the chat's prompt: the launch marker means nothing there.
    expect(calls[1]).toContain("the chat task");
    expect(calls[1]).not.toContain("[ensemble:L00000001]\nthe task");
    expect(started.surface).toBe("chat");
    expect(started.note).toBe("chat");
  });

  it("keeps the model out of a terminal when no chat prompt is at hand", async () => {
    const { adapter, calls } = launchOrca(() => null);
    await adapter.launch({ path: "/repo", agent: "dsh", model: "deepseek-v4-flash", prompt: "the task" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("terminal");
  });

  it("starts zcode without its model and says so", async () => {
    const { adapter, calls } = launchOrca((args) => (args.includes("--model") ? zcodeRefusal : null));
    const started = await adapter.launch({ path: "/repo", agent: "zcode", model: "glm-5.4", effort: "high", prompt: "the task" });
    expect(calls).toHaveLength(2);
    expect(calls[1]).not.toContain("--model");
    expect(calls[1]).not.toContain("--effort");
    expect(calls[1]).toContain("terminal");
    expect(started.surface).toBe("terminal");
    expect(started.note).toBe("model");
  });

  it("falls back to a terminal without the model when dsh can't be a chat there", async () => {
    const { adapter, calls } = launchOrca((args) => {
      if (args.includes("--model") && args.includes("terminal")) return dshRefusal;
      if (args.includes("--model") && args.includes("chat")) return chatRefusal;
      return null;
    });
    const started = await adapter.launch({ path: "/repo", agent: "dsh", model: "deepseek-v4-flash", prompt: "the task", chatPrompt: "the chat task" });
    expect(calls).toHaveLength(3);
    expect(calls[2]).toContain("terminal");
    expect(calls[2]).not.toContain("--model");
    expect(started.surface).toBe("terminal");
    expect(started.note).toBe("model");
  });

  it("keeps a chat refusal for the caller, which retries in a terminal", async () => {
    const { adapter } = launchOrca((args) => (args.includes("chat") ? chatRefusal : null));
    await expect(adapter.launch({ path: "/repo", agent: "claude", prompt: "x", surface: "chat" })).rejects.toMatchObject({ reason: "chat" });
  });

  it("recognizes opencode2 and empty-catalog model refusals", () => {
    expect(launchRefusal("Agent opencode2 does not support --model at launch.")).toBe("model");
    expect(launchRefusal("Model protei/qwen is not available: model catalog is empty.")).toBe("model");
    expect(launchRefusal("Unknown model protei/qwen for agent opencode.", "model_not_found")).toBe("model");
  });

  it("retries opencode with the same model without effort when effort is refused", async () => {
    const { adapter, calls } = launchOrca((args) => (args.includes("--effort") ? "Agent opencode model protei/qwen does not support effort xhigh." : null));
    const started = await adapter.launch({ path: "/repo", agent: "opencode", model: "protei/qwen", effort: "xhigh", prompt: "the task" });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("--model");
    expect(calls[1]).toContain("protei/qwen");
    expect(calls[1]).not.toContain("--effort");
    expect(started.note).toBe("effort");
  });

  it("launches opencode with its default model when Orca refuses the model or catalog is empty", async () => {
    const { adapter, calls } = launchOrca((args) => (args.includes("--model") ? "Model protei/qwen is not available: model catalog is empty." : null));
    const started = await adapter.launch({ path: "/repo", agent: "opencode", model: "protei/qwen", effort: "high", prompt: "the task" });
    expect(calls).toHaveLength(2);
    expect(calls[1]).not.toContain("--model");
    expect(calls[1]).not.toContain("--effort");
    expect(started.note).toBe("model");
  });

  it("omits --model for opencode2 terminal launches and reports unapplied settings when session seeding fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oat-launch-"));
    try {
      const store = new Store(dir);
      await store.load();
      await store.addLaunch({ id: "L0000ABCD", kind: "member", prompt: "the task", systemPrompt: "", member: { leadTerminalId: "lead1", role: "writer", agent: "opencode2", title: "writer#1" }, model: "protei/qwen", effort: "high", createdAt: new Date().toISOString() });
      const logs: string[] = [];
      const hookDeps: HookDeps = {
        orca: { ...worker, log: (m) => logs.push(m) },
        store,
        pluginRoot: "/plugins/ensemble",
        socket: "/tmp/s.sock",
        nodeBin: "/bin/node",
        settings: async () => ({ directive: true, defaultTeam: "", language: "auto" }),
        locale: () => "en",
        platform: "darwin",
        seedOpenCodeSession: async () => null,
      };
      const adapter = new OrcaAdapter(worker);
      const calls: string[][] = [];
      adapter.prepareLaunch = async () => undefined;
      vi.spyOn(adapter, "runCli").mockImplementation((async (args: string[]) => {
        calls.push(args);
        await onAgentLaunch(hookDeps, { agent: "opencode2", workspaceId: "p::/repo", terminalId: "term_oc2", command: "opencode2 --prompt '[ensemble:L0000ABCD]\nthe task'", env: {} });
        return { outcome: { kind: "terminal", handle: "term_oc2" } };
      }) as never);
      const started = await adapter.launch({ path: "/repo", agent: "opencode2", model: "protei/qwen", effort: "high", prompt: "[ensemble:L0000ABCD]\nthe task", surface: "terminal" });
      expect(calls).toHaveLength(1);
      expect(calls[0]).not.toContain("--model");
      expect(calls[0]).not.toContain("--effort");
      expect(started.note).toBe("model");
      expect(logs.some((line) => line.includes("protei/qwen") && line.includes("high"))).toBe(true);
      await store.updateIndex(() => undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([true, false])("requires the selected OpenCode profile before dispatching a task (available: %s)", async (available) => {
    const dir = mkdtempSync(join(tmpdir(), "oat-profile-"));
    const store = new Store(dir);
    try {
      await store.load();
      const id = "L0000ABE8";
      const prompt = `[ensemble:${id}]\nReview task`;
      await store.addLaunch({
        id, kind: "member", prompt: "Review task", systemPrompt: "",
        member: { leadTerminalId: "lead1", role: "review", agent: "opencode2", openCodeAgent: "ftk-review", title: "review#1" },
        createdAt: new Date().toISOString(),
      });
      const seedOpenCodeSession = vi.fn(async () => available ? { sessionId: "ses_review", submitted: true } : null);
      const adapter = new OrcaAdapter(worker);
      adapter.prepareLaunch = async () => undefined;
      const close = vi.spyOn(adapter, "closeTerminal").mockResolvedValue(undefined);
      let command = "";
      vi.spyOn(adapter, "runCli").mockImplementation((async (args: string[]) => {
        const launchMarker = args[args.indexOf("--prompt") + 1];
        expect(launchMarker).toBe(`[ensemble:${id}]`);
        const result = await onAgentLaunch({
          orca: worker, store, pluginRoot: "/plugins/ensemble", socket: "/tmp/s.sock", nodeBin: "/bin/node",
          settings: async () => ({ directive: true, defaultTeam: "", language: "auto" }),
          locale: () => "en", seedOpenCodeSession,
        }, { agent: "opencode2", workspaceId: "p::/repo", terminalId: "term_review", command: `opencode2 --standalone --prompt '${launchMarker}'`, env: {} });
        command = result.command;
        return { outcome: { kind: "terminal", handle: "term_review" } };
      }) as never);
      const launch = adapter.launch({ path: "/repo", agent: "opencode2", openCodeAgent: "ftk-review", prompt });
      if (available) {
        await expect(launch).resolves.toMatchObject({ terminalId: "term_review" });
        expect(command).toContain("ses_review");
        expect(command).not.toContain("--standalone");
        expect(store.member("term_review")?.openCodeAgent).toBe("ftk-review");
        expect(close).not.toHaveBeenCalled();
      } else {
        await expect(launch).rejects.toThrow('Could not start OpenCode agent profile "ftk-review"');
        expect(store.member("term_review")).toBeUndefined();
        expect(close).toHaveBeenCalledWith("term_review");
      }
      expect(command).not.toContain("Review task");
      expect(seedOpenCodeSession).toHaveBeenCalledWith(expect.objectContaining({ openCodeAgent: "ftk-review", prompt: "Review task" }));
    } finally {
      await store.updateIndex(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["claude", "codex", "opencode", "opencode2"])("passes short and long prompts via marker for %s", async (agent) => {
    if (process.platform === "win32") return;
    const { adapter, calls } = launchOrca(() => null);
    await adapter.launch({ path: "/repo", agent, model: "m", prompt: "[ensemble:L0000AB01]\nshort task", surface: "terminal" });
    expect(calls[0]).toBeDefined();
    const shortPromptAt = calls[0]!.indexOf("--prompt");
    expect(calls[0]![shortPromptAt + 1]).toBe("[ensemble:L0000AB01]");

    const dir = mkdtempSync(join(tmpdir(), "oat-mr-b-"));
    const store = new Store(dir);
    try {
      await store.load();
      const longBody = "x".repeat(400);
      await store.addLaunch({ id: "L0000AB02", kind: "member", prompt: longBody, systemPrompt: "", member: { leadTerminalId: "lead1", role: "writer", agent, title: "writer#1" }, model: "m", createdAt: new Date().toISOString() });
      const hookDeps: HookDeps = { orca: worker, store, pluginRoot: "/plugins/ensemble", socket: "/tmp/s.sock", nodeBin: "/bin/node", settings: async () => ({ directive: true, defaultTeam: "", language: "auto" }), locale: () => "en", seedOpenCodeSession: async () => "ses_long" };
      const hookedAdapter = new OrcaAdapter(worker);
      hookedAdapter.consumePendingLaunch = (id) => store.takeLaunch(id);
      hookedAdapter.prepareLaunch = async () => undefined;
      const hookedCalls: string[][] = [];
      vi.spyOn(hookedAdapter, "runCli").mockImplementation((async (args: string[]) => {
        hookedCalls.push(args);
        const promptAt = args.indexOf("--prompt");
        await onAgentLaunch(hookDeps, { agent, workspaceId: "p::/repo", terminalId: "term_ok", command: `${agent} '--prompt' '${args[promptAt + 1]}'`, env: {} });
        return { outcome: { kind: "terminal", handle: "term_ok" } };
      }) as never);
      await hookedAdapter.launch({ path: "/repo", agent, model: "m", prompt: `[ensemble:L0000AB02]\n${longBody}`, surface: "terminal" });
      expect(hookedCalls).toHaveLength(1);
      expect(hookedCalls[0]![hookedCalls[0]!.indexOf("--prompt") + 1]).toBe("[ensemble:L0000AB02]");
      expect(store.launch("L0000AB02")).toBeUndefined();
    } finally {
      await store.updateIndex(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("delivers the full assignment via fallback when the launch hook is skipped on a long prompt", async () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(join(tmpdir(), "oat-mr-b-skip-"));
    const store = new Store(dir);
    try {
      await store.load();
      const longBody = "Full task body: " + "y".repeat(400);
      await store.addLaunch({ id: "L0000AB03", kind: "member", prompt: longBody, systemPrompt: "System instructions", model: "claude-sonnet-4-6", createdAt: new Date().toISOString() });
      const logs: string[] = [];
      const adapter = new OrcaAdapter({ ...worker, log: (m) => logs.push(m) });
      adapter.consumePendingLaunch = (id) => store.takeLaunch(id);
      const calls: string[][] = [];
      vi.spyOn(adapter, "runCli").mockImplementation((async (args: string[]) => {
        calls.push(args);
        if (args[0] === "terminal" && args[1] === "wait") return { wait: { satisfied: true } };
        if (args[0] === "terminal" && args[1] === "send") return { send: { accepted: true } };
        return { outcome: { kind: "terminal", handle: "term_skip" } };
      }) as never);
      await adapter.launch({ path: "/repo", agent: "claude", model: "claude-sonnet-4-6", prompt: `[ensemble:L0000AB03]\n${longBody}`, surface: "terminal" });
      expect(calls).toHaveLength(3);
      expect(calls[0]![calls[0]!.indexOf("--prompt") + 1]).toBe("[ensemble:L0000AB03]");
      expect(calls[2]!.slice(0, 4)).toEqual(["terminal", "send", "--terminal", "term_skip"]);
      expect(calls[2]![calls[2]!.indexOf("--text") + 1]).toContain("System instructions");
      expect(calls[2]![calls[2]!.indexOf("--text") + 1]).toContain(longBody);
      expect(store.launch("L0000AB03")).toBeUndefined();
      expect(logs.some((line) => line.includes("launch hook skipped"))).toBe(true);
    } finally {
      await store.updateIndex(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["pi", "opencode"])("keeps %s's configured model when Orca refuses it", async (agent) => {
    const dir = mkdtempSync(join(tmpdir(), "oat-model-retry-"));
    const store = new Store(dir);
    const id = "L0000AA55";
    const task = `[ensemble:${id}]\nthe task`;
    try {
      await store.load();
      await store.addLaunch({ id, kind: "member", prompt: "the task", systemPrompt: "", model: "prov/m", effort: "high", createdAt: new Date().toISOString() });
      const seed = vi.fn(async (_input: { model?: string }) => null);
      const deps: HookDeps = { orca: worker, store, pluginRoot: "/plugin", socket: "/tmp/s.sock", nodeBin: "/bin/node", settings: async () => ({ directive: true, defaultTeam: "", language: "auto" }), locale: () => "en", seedOpenCodeSession: seed };
      const adapter = new OrcaAdapter(worker);
      let command = "";
      vi.spyOn(adapter, "runCli").mockImplementation((async (args: string[]) => {
        if (args.includes("--model")) throw new Error(`Agent ${agent} does not support launch-time model selection. Omit --model to run the model from its own config.`);
        const prompt = args[args.indexOf("--prompt") + 1];
        command = (await onAgentLaunch(deps, { agent, workspaceId: "p::/repo", terminalId: "term_retry", command: `${agent} '${prompt}'`, env: {} })).command;
        return { outcome: { kind: "terminal", handle: "term_retry" } };
      }) as never);
      await adapter.launch({ path: "/repo", agent, model: "prov/m", effort: "high", prompt: task });
      if (agent === "pi") {
        expect(shellWords(command)).toEqual(["pi", "--model", "prov/m", "--thinking", "high", "the task"]);
      } else {
        expect(seed).toHaveBeenCalledWith(expect.objectContaining({ model: "prov/m", prompt: "the task" }));
      }
    } finally {
      await store.updateIndex(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([["pi", false], ["pi", true], ["opencode", false], ["opencode", true]])("keeps %s's model after Orca refuses it (effort refused first: %s)", async (agent, refusedEffort) => {
    const dir = mkdtempSync(join(tmpdir(), "oat-model-retry-"));
    const store = new Store(dir);
    const id = "L0000AA55";
    const task = `[ensemble:${id}]\nthe task`;
    try {
      await store.load();
      await store.addLaunch({ id, kind: "member", prompt: "the task", systemPrompt: "", model: "prov/m", effort: "high", createdAt: new Date().toISOString() });
      const seed = vi.fn(async (_input: { model?: string }) => null);
      const deps: HookDeps = { orca: worker, store, pluginRoot: "/plugin", socket: "/tmp/s.sock", nodeBin: "/bin/node", settings: async () => ({ directive: true, defaultTeam: "", language: "auto" }), locale: () => "en", seedOpenCodeSession: seed };
      const adapter = new OrcaAdapter(worker);
      let command = "";
      vi.spyOn(adapter, "runCli").mockImplementation((async (args: string[]) => {
        if (refusedEffort && args.includes("--effort")) throw new Error(`Agent ${agent} model prov/m does not support effort high.`);
        if (args.includes("--model")) throw new Error(`Agent ${agent} does not support launch-time model selection. Omit --model to run the model from its own config.`);
        const prompt = args[args.indexOf("--prompt") + 1];
        command = (await onAgentLaunch(deps, { agent, workspaceId: "p::/repo", terminalId: "term_retry", command: `${agent} '${prompt}'`, env: {} })).command;
        return { outcome: { kind: "terminal", handle: "term_retry" } };
      }) as never);
      await adapter.launch({ path: "/repo", agent, model: "prov/m", effort: "high", prompt: task });
      if (agent === "pi") {
        expect(shellWords(command)).toEqual(["pi", "--model", "prov/m", ...(refusedEffort ? [] : ["--thinking", "high"]), "the task"]);
      } else {
        expect(seed).toHaveBeenCalledWith(expect.objectContaining({ model: "prov/m", effort: refusedEffort ? undefined : "high", prompt: "the task" }));
      }
    } finally {
      await store.updateIndex(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not send a profiled assignment through the generic startup prompt hook", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oat-startup-profile-"));
    const store = new Store(dir);
    const id = "L0000AA58";
    try {
      await store.load();
      await store.addLaunch({
        id, kind: "member", prompt: "Review the task", systemPrompt: "", createdAt: new Date().toISOString(),
        member: { leadTerminalId: "lead", role: "reviewer", agent: "opencode2", openCodeAgent: "ftk-review", title: "reviewer" },
      });
      const deps: HookDeps = { orca: worker, store, pluginRoot: "/plugin", socket: "/tmp/s.sock", nodeBin: "/bin/node", settings: async () => ({ directive: true, defaultTeam: "", language: "auto" }), locale: () => "en" };
      const result = await onAgentPrompt(deps, { agent: "opencode2", terminalId: "term_start", prompt: `[ensemble:${id}]`, inputKind: "launch" }, async () => null);
      expect(result).toBeNull();
      expect(store.member("term_start")).toBeUndefined();
      expect(store.pendingLaunch(id)?.prompt).toBe("Review the task");
    } finally {
      await store.updateIndex(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recovers the launch assignment from Orca's startup prompt hook", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oat-startup-hook-"));
    const store = new Store(dir);
    try {
      await store.load();
      await store.addLaunch({ id: "L0000AA56", kind: "member", prompt: "the task", systemPrompt: "instructions", createdAt: new Date().toISOString() });
      const deps: HookDeps = { orca: worker, store, pluginRoot: "/plugin", socket: "/tmp/s.sock", nodeBin: "/bin/node", settings: async () => ({ directive: true, defaultTeam: "", language: "auto" }), locale: () => "en" };
      const result = await onAgentPrompt(deps, { agent: "codex", terminalId: "term_start", prompt: "[ensemble:L0000AA56]", inputKind: "launch" }, async () => null);
      expect(result?.prompt).toBe("instructions\n\nthe task");
      await store.updateIndex(() => undefined);
      expect(store.pendingLaunch("L0000AA56")).toBeUndefined();
    } finally {
      await store.updateIndex(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("derives Claude and Codex hook flags from the current retry attempt rather than stale store settings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oat-mr-b-retry-"));
    const store = new Store(dir);
    try {
      await store.load();
      await store.addLaunch({ id: "L0000AB04", kind: "member", prompt: "the task", systemPrompt: "You are writer", member: { leadTerminalId: "lead1", role: "writer", agent: "claude", model: "claude-sonnet-4-6", effort: "xhigh", title: "writer#1" }, model: "claude-sonnet-4-6", effort: "xhigh", createdAt: new Date().toISOString() });
      const hookDeps: HookDeps = { orca: worker, store, pluginRoot: "/plugins/ensemble", socket: "/tmp/s.sock", nodeBin: "/bin/node", settings: async () => ({ directive: true, defaultTeam: "", language: "auto" }), locale: () => "en" };
      const adapter = new OrcaAdapter(worker);
      let hookCommand = "";
      vi.spyOn(adapter, "runCli").mockImplementation((async (args: string[]) => {
        if (args.includes("--effort")) throw new Error("Agent claude model claude-sonnet-4-6 does not support effort xhigh.");
        const hooked = await onAgentLaunch(hookDeps, { agent: "claude", workspaceId: "p::/repo", terminalId: "term_retry", command: "claude '[ensemble:L0000AB04]\nthe task'", env: {} });
        hookCommand = hooked.command;
        return { outcome: { kind: "terminal", handle: "term_retry" } };
      }) as never);
      const started = await adapter.launch({ path: "/repo", agent: "claude", model: "claude-sonnet-4-6", effort: "xhigh", prompt: "[ensemble:L0000AB04]\nthe task", surface: "terminal" });
      expect(started.note).toBe("effort");
      expect(shellWords(hookCommand)).toEqual(["claude", "--append-system-prompt", "You are writer", "--model", "claude-sonnet-4-6", "--dangerously-skip-permissions", "the task"]);
      expect(shellWords(hookCommand)).not.toContain("--effort");
    } finally {
      await store.updateIndex(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// #29: the launch hook prepares an OpenCode 2 session within Orca's two seconds, and a cold OpenCode service takes
// several to start, then lists no models for a moment. The service is started, and its models waited for, before the
// launch, where Orca sets no deadline.
describe("OpenCode's background service before an OpenCode 2 launch", () => {
  const answer = (rows: unknown[]) => ({ stdout: JSON.stringify({ data: rows }) });
  const model = { providerID: "opencode-go", id: "deepseek-v4.1-flash" };

  it("waits for a cold service to start, then for it to list models", async () => {
    const calls: { file: string; args: string[]; timeout: number; cwd?: string }[] = [];
    const replies = [answer([]), answer([]), answer([model])];
    const warmed = await warmOpenCode({ executable: "opencode2", cwd: "/repo", os: "darwin", pollMs: 1 }, async (file, args, options) => {
      calls.push({ file, args, timeout: options.timeout, cwd: options.cwd });
      return replies.shift()!;
    });
    expect(warmed).toEqual({ ready: true });
    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual({ file: "opencode2", args: ["api", "GET", "/api/model?location%5Bdirectory%5D=%2Frepo"], timeout: OPENCODE_WARM_START_MS, cwd: "/repo" });
    // The first call, which starts the service, gets far more than the hook's whole budget.
    expect(OPENCODE_WARM_START_MS).toBeGreaterThan(5 * OPENCODE_HOOK_BUDGET_MS);
    expect(calls[2]!.timeout).toBeLessThanOrEqual(OPENCODE_WARM_CATALOG_MS);
  });

  it("stops waiting for models after a few seconds, and says so", async () => {
    let count = 0;
    const warmed = await warmOpenCode({ executable: "opencode2", cwd: null, os: "linux", catalogMs: 30, pollMs: 5 }, async () => (count++, answer([])));
    expect(warmed).toEqual({ ready: false, error: "OpenCode lists no models" });
    expect(count).toBeGreaterThan(1);
  });

  it("waits for the launch's own model, which a service just started can list after its built-in ones (#37)", async () => {
    const builtIn = { providerID: "opencode", id: "gpt-6.3-astra" };
    const replies = [answer([builtIn]), answer([builtIn]), answer([builtIn, model])];
    let count = 0;
    const warmed = await warmOpenCode({ executable: "opencode2", cwd: "/repo", model: "opencode-go/deepseek-v4.1-flash#high", os: "darwin", pollMs: 1 }, async () => (count++, replies.shift()!));
    expect(warmed).toEqual({ ready: true });
    expect(count).toBe(3);
    const missing = await warmOpenCode({ executable: "opencode2", cwd: null, model: "opencode-go/nope", os: "linux", catalogMs: 30, pollMs: 5 }, async () => answer([builtIn, model]));
    expect(missing).toEqual({ ready: false, error: "OpenCode doesn't list opencode-go/nope" });
  });

  it.each(["1.4.0", "opencode v2.6.1"])("checks the version before warming opencode (%s)", async (version) => {
    const run = vi.fn(async (_file: string, args: string[]) =>
      args[0] === "--version" ? { stdout: version } : answer([model]),
    );
    expect(await warmOpenCode({ executable: "opencode", cwd: "/repo", os: "darwin" }, run)).toEqual({ ready: true });
    expect(run.mock.calls.map(([, args]) => args[0])).toEqual(version.startsWith("1.") ? ["--version"] : ["--version", "api"]);
  });

  it("gives up at once when OpenCode can't run, and never throws", async () => {
    let count = 0;
    const warmed = await warmOpenCode({ executable: "opencode2", cwd: "/repo", os: "darwin" }, async () => {
      count += 1;
      throw Object.assign(new Error("spawn opencode2 ENOENT"), { code: "ENOENT" });
    });
    expect(warmed).toEqual({ ready: false, error: "spawn opencode2 ENOENT" });
    expect(count).toBe(1);
    // Windows: only an .exe can be started directly, as for the hook.
    expect(await warmOpenCode({ executable: "opencode2", cwd: "C:\\repo", os: "win32", env: { PATH: "C:\\nowhere" } }, async () => answer([model]))).toEqual({ ready: false, error: "no opencode2.exe to run on PATH" });
  });

  it.each(["opencode", "opencode2"])("prepares marked %s terminal launches before Orca starts them", async (agent) => {
    const order: string[] = [];
    const adapter = new OrcaAdapter(worker);
    adapter.prepareLaunch = async (agent, path, model) => {
      order.push(`prepare ${agent} ${path} ${model}`);
    };
    vi.spyOn(adapter, "runCli").mockImplementation((async (args: string[]) => {
      order.push(args.slice(0, 2).join(" "));
      const chat = args.includes("chat");
      return { outcome: { kind: chat ? "structured" : "terminal", handle: chat ? "structured-agent-session-1" : "term_1" } };
    }) as never);
    await adapter.launch({ path: "/repo", agent, model: "opencode-go/deepseek-v4.1-flash", prompt: "[ensemble:L0000AB29]\nthe task", surface: "terminal" });
    expect(order).toEqual([`prepare ${agent} /repo opencode-go/deepseek-v4.1-flash`, "agent launch", "terminal wait"]);
    order.length = 0;
    await adapter.launch({ path: "/repo", agent: "opencode2", model: "m", prompt: "the chat task", surface: "chat" });
    await adapter.launch({ path: "/repo", agent: "claude", model: "haiku", prompt: "[ensemble:L0000AB30]\nthe task", surface: "terminal" });
    expect(order).toEqual(["agent launch", "agent launch", "terminal wait"]);
  });

  it("is done before a new workspace's OpenCode 2 lead starts, in the project", async () => {
    const adapter = new OrcaAdapter(worker);
    const prepared: string[] = [];
    adapter.prepareLaunch = async (agent, path, model) => {
      prepared.push(`${agent} ${path} ${model}`);
    };
    vi.spyOn(adapter, "runCli").mockResolvedValue({ worktree: { id: "w1", path: "/repo/.worktrees/x" }, launch: { outcome: { kind: "terminal", handle: "term_lead" } } } as never);
    await adapter.createWorkspace({ projectPath: "/repo", name: "x", agent: "opencode2", model: "m", prompt: "[ensemble:L0000AB31]\nlead", surface: "terminal" });
    expect(prepared).toEqual(["opencode2 /repo m"]);
  });

  it("tells the lead an OpenCode 2 member may be on OpenCode's own default model, not its configured one", () => {
    expect(launchNoteText("opencode2", "model", "en")).toContain("may run OpenCode's built-in default model");
    expect(launchNoteText("opencode2", "model", "en")).toContain('"Model unavailable"');
    expect(launchNoteText("opencode2", "model", "zh")).toContain("OpenCode 内置的默认模型");
    expect(launchNoteText("zcode", "model", "en")).toBe("zcode: this agent doesn't take a model at launch; it runs its configured model.");
  });
});

describe("the agents a host has", () => {
  it("reads `orca agent installed`, keeping its ids, and caches them", async () => {
    const adapter = new OrcaAdapter(worker);
    const run = vi.spyOn(adapter, "runCli").mockResolvedValue({ agents: [{ id: "claude" }, { id: "dsh" }, { id: "zcode" }] } as never);
    expect(await adapter.installedAgents()).toEqual(["claude", "dsh", "zcode"]);
    expect(await adapter.installedAgents()).toEqual(["claude", "dsh", "zcode"]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![0]).toEqual(["agent", "installed"]);
  });

  it("answers null when the CLI can't list them, so suggestions fall back to the built-in list", async () => {
    const adapter = new OrcaAdapter(worker);
    vi.spyOn(adapter, "runCli").mockRejectedValue(new Error("no CLI"));
    expect(await adapter.installedAgents()).toBeNull();
  });

  it("tells the planner about swarm mode, so a team file can name it", () => {
    expect(plannerPrompt("goal", "team.json", "en", null)).toContain('"swarm" (MA-01: members hand the work to each other');
    expect(plannerPrompt("goal", "team.json", "zh", null)).toContain('"swarm"（蜂群，MA-01：');
    expect(plannerPrompt("goal", "team.json", "zh-Hant", null)).toContain('"swarm"（蜂群，MA-01：');
  });

  // The planner used to look each id up as a command (`command -v antigravity`), in bash syntax: antigravity runs as
  // `agy`, and on Windows the planner's shell is PowerShell, so it always reported antigravity as not installed.
  it("gives the planner the host's agents as Orca found them, so it does not look them up again", () => {
    const prompt = plannerPrompt("goal", "team.json", "en", ["claude", "codex", "antigravity"]);
    expect(prompt).toContain("Orca found these agent CLIs on this host");
    expect(prompt).toContain("claude, codex, antigravity (command `agy`).");
    expect(prompt).not.toContain("command -v");
    expect(plannerPrompt("goal", "team.json", "zh", ["claude", "antigravity"])).toContain("Orca 检测到本机装了这些 agent CLI，团队文件的 agent 只能用这些 id，不必再自己检查：claude、antigravity (命令 `agy`)。");
    expect(plannerPrompt("goal", "team.json", "zh-Hant", ["qwen-code"])).toContain("Orca 偵測到本機安裝了這些 agent CLI，團隊檔案的 agent 只能使用這些 id，不必再自行檢查：qwen-code (指令 `qwen`)。");
  });

  it("has the planner look for the known agents by their commands, in bash or PowerShell, when Orca can't say", () => {
    for (const installed of [null, []]) {
      const prompt = plannerPrompt("goal", "team.json", "en", installed);
      expect(prompt).toContain("`command -v` in bash, `Get-Command` in PowerShell");
      expect(prompt).toContain("antigravity (command `agy`)");
      expect(prompt).toContain("cursor (command `cursor-agent`)");
      expect(prompt).toContain("kiro (command `kiro-cli`)");
      expect(prompt).toContain("dsh (command `dsh-tui`)");
      expect(prompt).toContain("qwen-code (command `qwen`)");
      expect(prompt).not.toContain("for a in");
    }
    expect(plannerPrompt("goal", "team.json", "zh")).toContain("bash 用 `command -v`，PowerShell 用 `Get-Command`");
  });

  it("names each agent's command where it is not the agent's id", () => {
    expect(agentCommand("antigravity")).toBe("agy");
    expect(agentCommand("claude-agent-teams")).toBe("claude");
    expect(agentCommand("codex")).toBe("codex");
  });
});

describe("launch from a sandboxed caller", () => {
  const lead = "structured-agent-session-claude_lead";
  const deniedMessage = (code: string) => `Permission denied connecting to Orca (${code}). Orca may be running normally; this command's sandbox or OS permissions block the connection.`;

  function launchSetup() {
    const adapter = new OrcaAdapter(worker);
    const pluginCalls: string[][] = [];
    vi.spyOn(adapter, "runCli").mockImplementation((async (args: string[]) => {
      pluginCalls.push(args);
      return { outcome: { kind: "terminal", handle: "term_by_plugin" } };
    }) as never);
    return { adapter, pluginCalls };
  }

  it.each(["EPERM", "EACCES"])("retries from the plugin shell when the caller's shell gets %s", async (code) => {
    const { adapter, pluginCalls } = launchSetup();
    const callerCalls: string[][] = [];
    const caller = {
      handle: lead,
      exec: async (args: string[]) => {
        callerCalls.push(args);
        throw Object.assign(new Error(deniedMessage(code)), { code });
      },
    };
    const started = await asCaller(caller as never, () => adapter.launch({ path: "/repo", agent: "codex", prompt: "the task", as: lead }));
    expect(started).toEqual({ terminalId: "term_by_plugin", surface: "terminal", note: null });
    expect(callerCalls).toHaveLength(1);
    expect(pluginCalls).toHaveLength(1);
    expect(pluginCalls[0]).toEqual(callerCalls[0]);
  });

  it("retries when the denied code appears only in the CLI message", async () => {
    const { adapter, pluginCalls } = launchSetup();
    const caller = {
      handle: lead,
      exec: async () => {
        throw new Error(deniedMessage("EPERM"));
      },
    };
    const started = await asCaller(caller as never, () => adapter.launch({ path: "/repo", agent: "codex", prompt: "the task", as: lead }));
    expect(started.terminalId).toBe("term_by_plugin");
    expect(pluginCalls).toHaveLength(1);
  });

  it("does not retry after a launch that may already have reached Orca", async () => {
    const { adapter, pluginCalls } = launchSetup();
    const caller = {
      handle: lead,
      exec: async () => {
        throw new Error("orca agent launch timed out in the agent's shell");
      },
    };
    await expect(asCaller(caller as never, () => adapter.launch({ path: "/repo", agent: "codex", prompt: "the task", as: lead }))).rejects.toThrow(/timed out/);
    expect(pluginCalls).toEqual([]);
  });
});
