// The plugin's worker: Orca starts it when the plugin is enabled (it has hooks and a status bar item, so it stays up).
import { chmodSync, realpathSync, unlinkSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { toJson } from "../shared/json";
import { inLanguage, isChinese, isPromptLanguage, languageFromLocale, PLUGIN_MESSAGE_PREFIX, TEAM_BIN } from "../shared/modes";
import { dataDir, otherVersions, socketPath, versionDataDir, workspaceParts } from "../shared/paths";
import type { ShimExec, ShimExecResult, ShimRequest } from "../shared/ipc";
import type { Caller } from "./caller";
import type { AppState, PanelViewer } from "../shared/views";
import { OrcaAdapter, type OrcaWorker } from "./adapter";
import { createApi } from "./api";
import { CLIENT_BIN, handleClient } from "./client";
import { installAgentTeamCommand, installClientCommand, installClientCommandIfFree, reclaimCurrent, removeCurrent, writeCurrent } from "./client-install";
import { endLead, handleShim, initCollaboration, lastMessage, noteAgentWorking, onAgentStatus, reapGonePlanners, startSweep } from "./collab";
import { onAgentLaunch, onAgentPrompt, type HookDeps } from "./hooks";
import { listenRetrying, listenWhenFree, privateSocketFolder } from "./listen";
import { adoptEarlierState } from "./migrate";
import { Store } from "./store";
import { teamOfLead } from "./teams";

const pluginRoot = (() => {
  const here = dirname(fileURLToPath(import.meta.url));
  try {
    return realpathSync(join(here, ".."));
  } catch {
    return join(here, "..");
  }
})();

let locale = "en";
/** Logs every agent status change to `orca plugin logs`; on while the plugin is young. */
const debugStatus = false;

export default async function activate(orca: OrcaWorker): Promise<void> {
  const adapter = new OrcaAdapter(orca);
  // An update installs the plugin in another folder: the versions Orca keeps beside this one are the ones it replaced.
  const earlier = otherVersions(pluginRoot);
  const adopted = await adoptEarlierState(dataDir(pluginRoot), [pluginRoot, ...earlier].map((root) => versionDataDir(root))).catch((error) => {
    orca.log(`taking in earlier versions' state: ${String(error)}`);
    return [] as string[];
  });
  if (adopted.length) orca.log(`took in the teams of earlier versions from ${adopted.join(", ")}`);
  const store = new Store(dataDir(pluginRoot));
  await store.load();
  adapter.consumePendingLaunch = (id) => store.takeLaunch(id);
  // A chat has no PATH from the launch hook: give its first message a stable command to name. Best effort: without the
  // shim (or on Windows), chats get the plugin's full path instead. The shim also carries this plugin's own agent-team,
  // so a chat works for the moment a reload or update keeps current.json away.
  const teamBin = join(pluginRoot, "bin", TEAM_BIN);
  let teamShim: string | null = null;
  if (process.platform !== "win32") {
    try {
      teamShim = installAgentTeamCommand(homedir(), teamBin);
      if (!teamShim) orca.log(`leaving ${join(homedir(), ".local", "bin", TEAM_BIN)} alone: it is not the Ensemble plugin's shim, so chats use the full path`);
      // `orca-ensemble` for bots and other agents (a server has no command palette to install it from).
      if (!installClientCommandIfFree(homedir())) orca.log(`leaving ${join(homedir(), ".local", "bin", CLIENT_BIN)} alone: it is not the Ensemble plugin's shim`);
    } catch (error) {
      orca.log(`installing agent-team in ~/.local/bin: ${String(error)}`);
    }
  }
  initCollaboration(adapter, store, (lead) => teamOfLead(orca, lead), teamBin, teamShim, async () => (await settings()).runTitleInTabs);
  const problems: string[] = [];
  if (!adapter.cliPath) problems.push("The orca CLI was not found (it is neither beside Orca nor named by ORCA_CLI_COMMAND, ORCA_CLI_BIN_DIR or PATH), so members can't be started or messaged in the background.");

  const settings = async (): Promise<AppState["settings"]> => {
    const read: Record<string, unknown> = (await orca.host.call<{ settings: Record<string, unknown> }>("settings.get", {}).catch(() => ({ settings: {} as Record<string, unknown> }))).settings;
    const language = isPromptLanguage(read.language) ? read.language : "auto";
    return {
      language,
      directive: read.nativeDirective !== false,
      defaultTeam: typeof read.defaultTeam === "string" ? read.defaultTeam : "",
      plannerAgent: typeof read.plannerAgent === "string" ? read.plannerAgent : "",
      plannerModel: typeof read.plannerModel === "string" ? read.plannerModel : "",
      runTitleInTabs: read.runTitleInTabs === true,
    };
  };

  // ----- Panels: one request handler per API method; changes are pushed so panels refresh.
  const api = createApi({ adapter, store, settings, locale: () => locale, problems: () => problems });
  for (const [name, handler] of Object.entries(api)) {
    orca.panels.handle(`api.${name}`, async (input: { locale?: string } & Record<string, unknown>, context) => {
      if (input && typeof input.locale === "string") locale = input.locale;
      // The answer must be plain JSON too (see shared/json.ts).
      return toJson(await (handler as (input: unknown, viewer?: PanelViewer) => unknown)(input ?? {}, context?.panel?.viewer));
    });
  }
  let pending: ReturnType<typeof setTimeout> | null = null;
  const changed = new Set<string>();
  store.onChange = (runId) => {
    if (runId) changed.add(runId);
    if (pending) return;
    pending = setTimeout(() => {
      pending = null;
      const runs = [...changed];
      changed.clear();
      try {
        orca.panels.post("changed", { runs });
      } catch {
        // No panel open.
      }
      void updateStatusBar();
    }, 400);
  };

  // ----- Status bar: what the teams are doing.
  async function updateStatusBar(): Promise<void> {
    const active = store.activeRuns();
    const working = active.reduce((sum, run) => sum + run.members.filter((member) => member.state === "working").length, 0);
    const attention = active.some((run) => run.members.some((member) => member.state === "attention"));
    const briefs = store.leads().filter((lead) => lead.brief && !lead.brief.confirmedBy && !lead.endedAt).length;
    const lang = languageFromLocale(locale);
    const text = active.length
      ? inLanguage(lang, `Teams ${active.length} · ${working} working${briefs ? ` · ${briefs} to confirm` : ""}`, `团队 ${active.length} · ${working} 工作中${briefs ? ` · ${briefs} 待确认` : ""}`, `團隊 ${active.length} · ${working} 工作中${briefs ? ` · ${briefs} 待確認` : ""}`)
      : briefs ? (inLanguage(lang, `Teams · ${briefs} to confirm`, `团队 · ${briefs} 待确认`, `團隊 · ${briefs} 待確認`)) : inLanguage(lang, "Teams", "团队", "團隊");
    await orca.host.call("statusBar.update", { id: "teams", text, icon: "bot", tone: attention ? "warning" : briefs ? "accent" : working ? "success" : "neutral", tooltip: inLanguage(lang, "[MC] Ensemble: open the panel", "[MC] 智能体团队：打开面板", "[MC] 代理團隊：開啟面板"), visible: true }).catch(() => undefined);
  }
  void updateStatusBar();

  // ----- Agent status
  orca.events.on("agent.status.changed", (payload) => {
    // A chat's status carries no terminal id: its pane key names the chat.
    const terminalId = OrcaAdapter.handleOf(payload) ?? undefined;
    if (process.env.AGENT_TEAM_DEBUG || debugStatus) {
      const role = store.lead(terminalId) ? "lead" : store.member(terminalId)?.title ?? "-";
      orca.log(`status ${role} ${terminalId?.slice(5, 13)} ${payload.state} main=${payload.mainAgent?.state ?? "-"}/${payload.mainAgent?.outcome ?? "-"}`);
    }
    adapter.noteStatus({ ...payload, terminalId });
    void onAgentStatus({ ...payload, terminalId }).catch((error) => orca.log(`status: ${String(error)}`));
  });
  orca.events.on("workspace.removed", (payload: { workspaceId: string; path: string }) => {
    void (async () => {
      for (const lead of store.leads()) if (lead.path === payload.path && !lead.endedAt) await endLead(lead.terminalId, "gone");
    })();
  });

  // ----- Hooks
  const hookDeps: HookDeps = {
    orca,
    store,
    pluginRoot,
    socket: socketPath(pluginRoot),
    nodeBin: process.execPath,
    settings: async () => {
      const value = await settings();
      return { directive: value.directive, defaultTeam: value.defaultTeam, language: value.language };
    },
    locale: () => locale,
    hostOf: (where) => adapter.hostOf(where),
    isHere: async (where) => (await adapter.placeOf(where, true)).kind === "own",
  };
  orca.hooks.on("agent.launch.before", async (event, next) => next(await onAgentLaunch(hookDeps, event).catch((error) => {
    orca.log(`launch hook: ${String(error)}`);
    return event;
  })));
  orca.hooks.on("agent.prompt.before", async (event, next) => {
    const changedPrompt = await onAgentPrompt(hookDeps, event, async (terminalId) => {
      const row = adapter.agents.get(terminalId);
      const context = await adapter.focusedWorkspace().catch(() => null);
      const workspaceId = row?.workspaceId ?? context?.workspaceId ?? null;
      const path = workspaceParts(workspaceId).path;
      return path ? { workspaceId, path } : null;
    }).catch((error) => {
      orca.log(`prompt hook: ${String(error)}`);
      return null;
    });
    return next(changedPrompt ?? event);
  });

  // ----- Commands
  orca.commands.register("ensemble.openLatestReport", async () => {
    const run = store.allRuns().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    if (!run) return inLanguage(languageFromLocale(locale), "No team run yet.", "还没有团队运行。", "還沒有團隊執行。");
    const result = await api.openReport({ runId: run.id });
    return result.ok ? undefined : result.error;
  });
  orca.commands.register("ensemble.installCommand", async () => {
    const lang = languageFromLocale(locale);
    let path: string;
    try {
      path = installClientCommand(homedir());
    } catch (error) {
      return inLanguage(lang, `Could not install the command: ${String(error)}`, `安装失败：${String(error)}`, `安裝失敗：${String(error)}`);
    }
    // The team shim is a second, best-effort file: its failure must not report the command itself as not installed.
    let team: string | null = null;
    let teamProblem: string | null = null;
    if (process.platform !== "win32") {
      try {
        team = installAgentTeamCommand(homedir(), join(pluginRoot, "bin", TEAM_BIN));
        if (!team) teamProblem = inLanguage(lang, "Left the existing ~/.local/bin/agent-team alone (it is not this plugin's shim).", "没有改动已有的 ~/.local/bin/agent-team（它不是本插件的 shim）。", "沒有改動已有的 ~/.local/bin/agent-team（它不是本外掛的 shim）。");
      } catch (error) {
        teamProblem = inLanguage(lang, `agent-team was not installed: ${String(error)}.`, `agent-team 未安装：${String(error)}。`, `agent-team 未安裝：${String(error)}。`);
      }
    }
    const installed = inLanguage(lang, `Installed ${path}${team ? ` and ${team}` : ""}. Other agents and shells can run \`${CLIENT_BIN} help\` to drive teams (with ~/.local/bin on the PATH, or by its full path).`, `已安装 ${path}${team ? ` 和 ${team}` : ""}。其他 agent 或终端可以运行 \`${CLIENT_BIN} help\` 来驱动团队（需要 ~/.local/bin 在 PATH 上，否则用完整路径）。`, `已安裝 ${path}${team ? ` 和 ${team}` : ""}。其他 agent 或終端可以執行 \`${CLIENT_BIN} help\` 來驅動團隊（需要 ~/.local/bin 在 PATH 上，否則用完整路徑）。`);
    if (!teamProblem) return installed;
    return isChinese(lang) ? `${installed}${teamProblem}` : `${installed} ${teamProblem}`;
  });
  orca.commands.register("ensemble.startHere", async () => {
    await orca.host.call("commands.run", { action: "sidebar.right.toggle" }).catch(() => undefined);
    return inLanguage(languageFromLocale(locale), "Pick a team in the Ensemble panel on the right and start. You can also begin a new agent's first prompt with @team.", "在右侧「智能体团队」面板里选择团队并开始。也可以在新 agent 的第一条消息开头写 @team。", "在右側「代理團隊」面板裡選擇團隊並開始。也可以在新 agent 的第一條訊息開頭寫 @team。");
  });

  // ----- The agents' `agent-team` command
  const serve = (request: ShimRequest, caller: Caller | null) => {
    // `orca-ensemble`, from any shell: the panel's actions, for other agents and people.
    if (request.client) return handleClient(request, { api, lastReply: lastMessage, send: (id, text) => adapter.send(id, text), state: (id) => adapter.stateOf(id), workspaces: () => adapter.listWorkspaces() });
    if (request.terminalId) noteAgentWorking(request.terminalId);
    return handleShim(request, caller);
  };
  const log = (message: string) => orca.log(message);
  const ownSocket = socketPath(pluginRoot);
  const server = serveShim(ownSocket, serve, log);
  // Agents an earlier version started name its socket: served here too once that version's worker lets it go.
  const bridges = [...new Set(earlier.map((root) => socketPath(root)))].filter((path) => path !== ownSocket).map((path) => serveShim(path, serve, log, { takeOver: false }));
  const current = { socket: socketPath(pluginRoot), pluginRoot, node: process.execPath, pid: process.pid };
  try {
    writeCurrent(homedir(), current);
  } catch {
    // `orca-ensemble` still finds this plugin by its own folder.
  }
  // Another copy that started later (a test run from another folder) takes the record and the agent-team shim, and
  // leaves them pointing at a dead socket when it stops: take both back once its process is gone.
  const reclaim = setInterval(() => {
    try {
      if (!reclaimCurrent(homedir(), current)) return;
      orca.log("current.json named a plugin process that is gone: it names this one again");
      if (process.platform !== "win32") installAgentTeamCommand(homedir(), teamBin);
    } catch {
      // Best effort, as at start.
    }
  }, 60_000);
  reclaim.unref?.();
  const stopSweep = startSweep();

  // Leads and planners whose terminal is gone end; checked now and then, not on every view.
  const missingLeads = new Set<string>();
  const missingPlanners = new Set<string>();
  let checkingLiveness = false;
  const liveness = setInterval(() => {
    if (checkingLiveness) return;
    checkingLiveness = true;
    void (async () => {
      for (const id of missingLeads) if (!store.lead(id) || store.lead(id)?.endedAt) missingLeads.delete(id);
      const seenRecently = (id: string) => Date.now() - (adapter.agents.get(id)?.at ?? 0) < 120_000;
      for (const lead of store.leads().filter((entry) => !entry.endedAt)) {
        if (seenRecently(lead.terminalId) || (await adapter.listAgents(lead.workspaceId ?? undefined)).some((row) => row.terminalId === lead.terminalId || (lead.agentSessionId && row.sessionId === lead.agentSessionId)) || await adapter.terminalAlive(lead.terminalId) || seenRecently(lead.terminalId)) {
          missingLeads.delete(lead.terminalId);
          continue;
        }
        if (missingLeads.has(lead.terminalId)) {
          await endLead(lead.terminalId, "gone");
          missingLeads.delete(lead.terminalId);
        } else missingLeads.add(lead.terminalId);
      }
      await reapGonePlanners(store, adapter, missingPlanners).catch(() => undefined);
      await store.prune();
    })().catch(() => undefined).finally(() => { checkingLiveness = false; });
  }, 120_000);
  liveness.unref?.();

  orca.log(`${PLUGIN_MESSAGE_PREFIX} ready: socket ${socketPath(pluginRoot)}, data ${dataDir(pluginRoot)}, cli ${adapter.cliPath ?? "missing"}`);
  deactivateHandlers.push(() => {
    stopSweep();
    clearInterval(liveness);
    clearInterval(reclaim);
    server.close();
    for (const bridge of bridges) bridge.close();
    removeCurrent(homedir(), process.pid);
  });
}

const deactivateHandlers: Array<() => void> = [];

export function deactivate(): void {
  for (const handler of deactivateHandlers.splice(0)) handler();
}

/**
 * Serves `agent-team` on a Unix socket (a named pipe on Windows). Protocol 1: one JSON request line in, one JSON
 * response out. Protocol 2 (the request says `protocol: 2`): while the request is handled, the worker may send `exec`
 * lines, which the command runs as `orca <args> --json` in its own shell and answers with `exec-result` lines; the reply
 * line ends the connection.
 */
function serveShim(path: string, handle: (request: ShimRequest, caller: Caller | null) => Promise<{ text: string; isError: boolean; data?: unknown }>, log: (message: string) => void, options: { takeOver?: boolean } = {}): Server {
  const takeOver = options.takeOver ?? true;
  // Only in a folder of this user's alone: no one else can make the socket first, or reach it.
  const problem = privateSocketFolder(path);
  if (problem) {
    log(`agent-team socket: not served at ${path}: ${problem}`);
    return createServer();
  }
  // A pipe can't be removed (trying connects to whoever holds it), and goes away with its last holder. An earlier
  // version's socket is taken only once it is let go (see listenWhenFree).
  if (takeOver && process.platform !== "win32") {
    try {
      unlinkSync(path);
    } catch {
      // No stale socket.
    }
  }
  const server = createServer((socket) => {
    let buffer = "";
    let request: ShimRequest | null = null;
    let next = 1;
    let closed = false;
    const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
    const settleAll = (error: Error) => {
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      pending.clear();
    };
    socket.setEncoding("utf8");
    socket.on("close", () => {
      closed = true;
      settleAll(new Error("The agent-team command went away."));
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!line.trim()) continue;
        if (request) {
          // An answer to one of our exec lines.
          let answer: ShimExecResult;
          try {
            answer = JSON.parse(line) as ShimExecResult;
          } catch {
            continue;
          }
          const entry = answer?.kind === "exec-result" ? pending.get(answer.id) : undefined;
          if (!entry) continue;
          pending.delete(answer.id);
          clearTimeout(entry.timer);
          if (answer.ok) entry.resolve(answer.result);
          else entry.reject(Object.assign(new Error(answer.error || "orca CLI failed"), { code: answer.code }));
          continue;
        }
        try {
          request = JSON.parse(line) as ShimRequest;
        } catch {
          socket.end(JSON.stringify({ text: "Malformed request.", isError: true }) + "\n");
          return;
        }
        const live = request;
        const twoWay = (live.protocol ?? 1) >= 2 && !!live.terminalId;
        const caller: Caller | null = twoWay
          ? {
              handle: live.terminalId!,
              exec: <T,>(args: string[], timeoutMs = 120_000) =>
                new Promise<T>((resolve, reject) => {
                  if (closed) return reject(new Error("The agent-team command went away."));
                  const id = next++;
                  const timer = setTimeout(() => {
                    pending.delete(id);
                    reject(new Error(`orca ${args.slice(0, 2).join(" ")} timed out in the agent's shell`));
                  }, timeoutMs + 5_000);
                  pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
                  const message: ShimExec = { kind: "exec", id, args, timeoutMs };
                  socket.write(JSON.stringify(message) + "\n");
                }),
            }
          : null;
        const finish = (response: { text: string; isError: boolean; data?: unknown }) => {
          settleAll(new Error("The request finished."));
          if (!closed) socket.end(JSON.stringify(twoWay ? { kind: "reply", ...response } : response) + "\n");
        };
        void handle(live, caller).then(finish, (error) => finish({ text: String(error), isError: true }));
      }
    });
    socket.on("error", () => undefined);
  });
  // Only this user may talk to the plugin: `orca-ensemble` can start agents. (A Windows pipe has no mode to set.)
  if (process.platform !== "win32") {
    server.on("listening", () => {
      try {
        chmodSync(path, 0o600);
      } catch {
        // The folder's own permissions still apply.
      }
    });
  }
  if (takeOver) listenRetrying(server, path, log);
  else listenWhenFree(server, path, log);
  return server;
}
