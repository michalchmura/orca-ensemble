// What the panel, the team editor and the run report ask the worker for (`plugin.request`).
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { excerpt, taskOf, type Run } from "../shared/collab";
import { effectiveMode, inLanguage, isPromptLanguage, isTeamMode, languageFromLocale, PLUGIN_MESSAGE_PREFIX, type PromptLanguage, type TeamMode } from "../shared/modes";
import { promptsFor } from "../shared/prompts";
import { plannerPrompt } from "../shared/planner";
import { teamFileName, TEAMS_DIR } from "../shared/team";
import { blankTeam, checkTeam, newPresetId, teamTitle, type Preset, type Team } from "../shared/team";
import type { AppState, LeadRow, LeadView, ShownInViewer, PanelViewer, PendingBriefView, ProjectView, RunDetail, RunView, StartInput } from "../shared/views";
import type { OrcaAdapter } from "./adapter";
import { surfaceOf, type Surface } from "../shared/agents";
import { LaunchRefused, type LaunchNote, type WorkspaceRow } from "./adapter";
import { advance, endLead, resolveModel } from "./collab";
import { newLaunchId, type LeadSession, type Store, type TeamSource } from "./store";
import { ensureIgnored, makeInside, readPresets, saveTeamFile, teamFiles, teamOfLead, writePresets } from "./teams";
import { modelChoices } from "./model-choices";
import { baseName, isWslPath, workspaceParts } from "../shared/paths";
import { OrcaModels } from "./orca-models";
import { BotHomeError, isBotHomePath } from "../shared/bots";
import { isOwnHost, OtherHostError, UnknownHostError } from "../shared/hosts";
import { openCommand, ServerPanels } from "./servers";

export interface ApiDeps {
  /** An agent's state, events first, then a probe of its terminal. */
  live?: (terminalId: string) => string | null;
  adapter: OrcaAdapter;
  /** Orca's own model lists (tests pass their own). */
  models?: OrcaModels;
  store: Store;
  settings(): Promise<AppState["settings"]>;
  locale(): string;
  problems(): string[];
  /** The platform the worker and its agents run on; the worker's own unless a test sets it. */
  platform?: NodeJS.Platform;
}

export function runView(run: Run, memberOf: (agentId: string) => { agent: string; model?: string } | undefined = () => undefined): RunView {
  return {
    id: run.id,
    mode: run.mode,
    title: run.title,
    status: run.status,
    round: run.round,
    rounds: run.rounds,
    planApproval: run.planApproval,
    language: run.language,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    brief: run.brief ? { title: run.brief.title, goal: run.brief.goal, acceptance: run.brief.acceptance } : null,
    members: run.members.map((member) => {
      const record = memberOf(member.agentId);
      return { role: member.role, agentId: member.agentId, title: member.title, state: member.state, task: excerpt(member.task, 280), retired: member.retired, agent: record?.agent ?? null, model: record?.model ?? null };
    }),
    tasks: run.tasks.map((task) => ({ id: task.id, title: excerpt(task.title, 160), role: task.role, state: task.state, owner: task.owner, ownerTitle: task.ownerTitle, waitingOn: task.state === "todo" ? task.deps.filter((dep) => taskOf(run, dep)?.state !== "done") : [], plan: task.plan?.status ?? null, sentBack: task.feedback !== "" && task.state !== "done" })),
    posts: run.posts.slice(-40).map((post) => ({ seq: post.seq, round: post.round, author: post.author, kind: post.kind, text: excerpt(post.text, 600), to: post.to, at: post.at })),
    postCount: run.posts.length,
    claims: run.claims.map((claim) => ({ role: claim.role, path: claim.path || "." })),
    events: run.events.slice(-60),
    batches: run.batches.map((batch) => ({ round: batch.round, title: excerpt(batch.title, 120), packets: batch.taskIds.length, taskIds: batch.taskIds, warnings: batch.warnings.length, followUp: batch.followUp, summarized: batch.summaryAt !== null })),
    handoffs: run.handoffs.map((handoff) => ({ seq: handoff.seq, at: handoff.at, from: handoff.from, to: handoff.to, taskId: handoff.taskId, kind: handoff.kind, context: excerpt(handoff.context, 300) })),
  };
}

function detailView(run: Run, deps: ApiDeps): RunDetail {
  return {
    id: run.id,
    leadAgentId: run.leadAgentId,
    mode: run.mode,
    title: run.title,
    reason: run.reason,
    status: run.status,
    round: run.round,
    rounds: run.rounds,
    planApproval: run.planApproval,
    language: run.language,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    brief: run.brief,
    leadReadSeq: run.leadReadSeq,
    members: run.members.map((member) => {
      const record = deps.store.member(member.agentId);
      return { role: member.role, agentId: member.agentId, title: member.title, state: member.state, task: excerpt(member.task, 6000), result: member.result, collected: member.collected, readSeq: member.readSeq, inboxSeq: member.inboxSeq, retired: member.retired, dispatchedAt: member.dispatchedAt, agent: record?.agent ?? null, model: record?.model ?? null, live: deps.adapter.stateOf(member.agentId) };
    }),
    tasks: run.tasks.map((task) => ({ id: task.id, title: task.title, detail: task.detail, role: task.role, deps: task.deps, waitingOn: task.state === "todo" ? task.deps.filter((dep) => taskOf(run, dep)?.state !== "done") : [], files: task.files, state: task.state, owner: task.owner, ownerTitle: task.ownerTitle, result: task.result, plan: task.plan ? { text: task.plan.text, status: task.plan.status, feedback: task.plan.feedback, delivered: task.plan.delivered } : null, feedback: task.feedback, createdBy: task.createdBy, updatedAt: task.updatedAt })),
    posts: run.posts.slice(-300).map((post) => ({ ...post, text: excerpt(post.text, 6000) })),
    claims: run.claims.map((claim) => ({ ...claim, path: claim.path || "." })),
    events: run.events,
    batches: run.batches.map((batch) => ({ ...batch })),
    handoffs: run.handoffs.map((handoff) => ({ ...handoff })),
  };
}

function pendingView(lead: LeadSession): PendingBriefView | null {
  const pending = lead.brief;
  if (!pending) return null;
  return {
    brief: pending.brief,
    roles: pending.roles,
    rounds: pending.rounds,
    planApproval: pending.planApproval,
    tasks: (pending.tasks ?? []).map((task) => ({ title: task.title, detail: task.detail ?? "", role: task.role ?? null, after: (task.after ?? []).map(String), files: task.files ?? [] })),
    at: pending.at,
    confirmed: !!pending.confirmedBy,
  };
}

const sourceText = (lead: LeadSession) => (lead.source.kind === "file" ? lead.source.file : lead.source.kind === "preset" ? "preset" : "inline");

/** A lead session in full: its team, and its latest run whatever its state. */
async function leadView(deps: ApiDeps & { live: (terminalId: string) => string | null }, lead: LeadSession): Promise<LeadView> {
  const { team, source } = await teamOfLead(deps.adapter.orca, lead);
  const run = deps.store.leadRun(lead.terminalId, false);
  const state = (lead.endedAt ? "ended" : deps.live(lead.terminalId) ?? "unknown") as LeadView["state"];
  const name = baseName(lead.path);
  return {
    terminalId: lead.terminalId,
    workspaceId: lead.workspaceId,
    workspaceName: name,
    path: lead.path,
    teamTitle: teamTitle(team, source),
    source: sourceText(lead),
    team,
    language: lead.language,
    configured: team.mode,
    override: lead.mode,
    locked: lead.locked,
    effective: effectiveMode(team.mode, lead.mode, lead.locked),
    state,
    createdAt: lead.createdAt,
    ended: lead.endedAt !== null,
    roles: lead.roles.map((role) => ({ name: role.name, candidate: role.candidate, agent: role.agent, model: role.model })),
    members: deps.store.members().filter((member) => member.leadTerminalId === lead.terminalId).map((member) => ({ terminalId: member.terminalId, role: member.role, title: member.title, agent: member.agent, model: member.model, state: deps.live(member.terminalId) ?? "unknown" })),
    pendingBrief: pendingView(lead),
    run: run ? runView(run, (agentId) => deps.store.member(agentId)) : null,
    latestRun: run ? { id: run.id, status: run.status, updatedAt: run.updatedAt } : null,
    runCount: deps.store.allRuns().filter((entry) => entry.leadAgentId === lead.terminalId).length,
  };
}

/** What `state()` may weigh as JSON: Orca refuses a reply over 1 MiB, so this leaves room for what changes around it. */
const STATE_BYTES = 768 * 1024;

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");

/** A lead as `state()` lists it: without its finished run, and without the team's roles and instructions. */
function leadRow(view: LeadView): LeadRow {
  const { lead, preset } = view.team;
  return { ...view, team: { lead, preset }, run: view.run?.status === "active" ? view.run : null };
}

/**
 * Keeps the reply under STATE_BYTES (#58): a run is tens of KB, and nothing bounds how many are active. Runs stay in the
 * order the leads are listed (the focused workspace's first, then the newest) while they fit; the panel reads the
 * others with `session` when their session is opened.
 */
function fitState(state: AppState): AppState {
  let room = STATE_BYTES - jsonBytes({ ...state, leads: state.leads.map((lead) => ({ ...lead, run: null })) });
  return {
    ...state,
    leads: state.leads.map((lead) => {
      if (!lead.run) return lead;
      const size = jsonBytes(lead.run);
      if (size > room) return { ...lead, run: null };
      room -= size;
      return lead;
    }),
  };
}

/** Writes the small file the run report opens on, in the lead's checkout, and returns its path there. */
async function runReportFile(lead: LeadSession, runId: string): Promise<string> {
  const relative = `.agents/runs/${runId}.team-run.json`;
  await makeInside(lead.path, ".agents/runs");
  await ensureIgnored(lead.path);
  await writeFile(join(lead.path, relative), JSON.stringify({ agentTeamRun: runId, note: "Opens the Ensemble run report. The run itself is kept by the plugin." }, null, 2) + "\n");
  return relative;
}

const toLanguage = (value: unknown, fallback: PromptLanguage): PromptLanguage => (isPromptLanguage(value) ? value : fallback);

export function createApi(deps: ApiDeps) {
  const { adapter, store } = deps;
  const orca = adapter.orca;
  const orcaModels = deps.models ?? new OrcaModels((args, timeoutMs) => adapter.runCli(args, timeoutMs));

  async function projects(): Promise<ProjectView[]> {
    const [list, workspaces] = await Promise.all([
      orca.host.call<{ projects: { id: string; name: string; kind: "git" | "folder"; hostId: string; path: string; hidden?: boolean }[] }>("project.list", {}).then((result) => result.projects).catch(() => []),
      adapter.listWorkspaces().catch(() => []),
    ]);
    const views: ProjectView[] = [];
    for (const project of list.filter((entry) => !entry.hidden && isOwnHost(entry.hostId))) {
      // Team files come from the project's main checkout.
      const root = workspaces.find((workspace) => workspace.projectId === project.id && workspace.path === project.path)?.path ?? project.path;
      const files = await teamFiles(root);
      views.push({ id: project.id, name: project.name, path: project.path, kind: project.kind, hostId: project.hostId, teams: files.map((file) => ({ file: file.file, title: file.title, errors: file.errors, mode: file.team?.mode ?? null })) });
    }
    return views;
  }

  /** Agent states by workspace from Orca, at most every 10 s per workspace; a restarted worker has none yet. */
  const refreshedAt = new Map<string, number>();
  async function refreshStates(workspaces: { id: string; path: string }[]): Promise<void> {
    const wanted = new Set<string>();
    for (const lead of store.leads().filter((entry) => !entry.endedAt)) {
      const row = (lead.workspaceId ? workspaces.find((entry) => entry.id === lead.workspaceId) : undefined) ?? workspaces.find((entry) => entry.path === lead.path);
      if (row) wanted.add(row.id);
      if (!lead.workspaceId && row) await store.patchLead(lead.terminalId, { workspaceId: row.id });
    }
    await Promise.all([...wanted].filter((id) => Date.now() - (refreshedAt.get(id) ?? 0) > 10_000).map(async (id) => {
      refreshedAt.set(id, Date.now());
      for (const row of await adapter.listAgents(id)) {
        if (!row.terminalId) continue;
        const was = adapter.agents.get(row.terminalId);
        if (!was || Date.now() - was.at > 10_000) adapter.agents.set(row.terminalId, { ...(was ?? {}), ...row, terminalId: row.terminalId, workspaceId: was?.workspaceId ?? id, at: Date.now() });
      }
    }));
  }

  /** Fills in states no event reported yet, for the sessions the panel shows. */
  async function probeStates(): Promise<void> {
    const places = new Map<string, { path: string; workspaceId: string | null }>();
    for (const lead of store.leads().filter((entry) => !entry.endedAt)) places.set(lead.terminalId, { path: lead.path, workspaceId: lead.workspaceId });
    for (const member of store.members().filter((entry) => !store.lead(entry.leadTerminalId)?.endedAt)) {
      const lead = store.lead(member.leadTerminalId);
      if (lead) places.set(member.terminalId, { path: lead.path, workspaceId: lead.workspaceId });
    }
    const probed = await Promise.all([...places.keys()].filter((id) => !adapter.stateOf(id)).slice(0, 12).map(async (id) => [id, await adapter.probeState(id, places.get(id)?.path, places.get(id)?.workspaceId)] as const));
    probeCache = new Map(probed);
  }
  let probeCache = new Map<string, string | null>();
  const liveState = (terminalId: string) => adapter.stateOf(terminalId) ?? probeCache.get(terminalId) ?? null;

  /** Whether a paired desktop that shows the panel has this workspace open. */
  const isViewed = (viewer: PanelViewer, row: WorkspaceRow) => row.id === viewer.workspaceId || !!viewer.workspaceId?.endsWith(`::${row.path}`);

  async function state(_input?: unknown, viewer?: PanelViewer): Promise<AppState> {
    await store.load();
    const settings = await deps.settings();
    const workspaces = await adapter.listWorkspaces().catch(() => []);
    // Beside a bot's chat nothing is focused: its home holds notes only, so the panel has the user pick a project.
    const viewed = viewer ? workspaces.find((row) => isViewed(viewer, row) && !isBotHomePath(row.path)) : undefined;
    const context = viewer
      ? viewed ? { workspaceId: viewed.id, displayName: viewed.name, branch: viewed.branch ?? "" } : null
      : await adapter.focusedWorkspace().catch(() => null);
    const focusedId = context?.workspaceId ?? null;
    await refreshStates(workspaces).catch(() => undefined);
    await probeStates().catch(() => undefined);
    const focusedRow = focusedId ? workspaces.find((row) => row.id === focusedId || focusedId.endsWith(`::${row.path}`)) : undefined;
    const focusedPath = focusedRow?.path ?? workspaceParts(focusedId).path;
    const projectList = await projects();
    const focusedProject = projectList.find((project) => project.id === focusedRow?.projectId) ?? projectList.find((project) => focusedPath === project.path);
    // A workspace on a paired Orca server has the focus with its id and path there, though neither list has it.
    const where = context ? await adapter.placeOf({ workspaceId: focusedId, path: focusedPath }).catch(() => null) : null;
    const other = where?.kind === "other" ? where : null;
    // A bot's chat focuses its home (`folder:<id>` in Orca's hidden Bots group, left out of workspace.list), so no
    // folder comes back for it: say so instead of showing an empty Teams tab. A path under a bots root is a bot home too.
    const botHome = isBotHomePath(focusedPath);
    const resolved = !!focusedPath && !botHome && where?.kind !== "unknown";
    const bot = context && !resolved && !other?.server ? await adapter.botNamed(context.displayName).catch(() => null) : null;
    const place: "workspace" | "bot" | "unknown" = other?.workspace?.bot ? "bot" : resolved ? "workspace" : botHome || bot ? "bot" : "unknown";
    const agents = focusedId ? await adapter.listAgents(focusedId) : [];
    for (const row of agents) if (row.terminalId && !adapter.agents.has(row.terminalId)) adapter.agents.set(row.terminalId, { ...row, terminalId: row.terminalId, workspaceId: focusedId, at: Date.now() });
    const leads = await Promise.all(store.leads().sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 40).map(async (lead) => leadRow(await leadView({ ...deps, live: liveState }, lead))));
    const inFocus = (lead: LeadRow) => (focusedPath ? lead.path === focusedPath : false);
    leads.sort((a, b) => Number(inFocus(b)) - Number(inFocus(a)) || Number(a.ended) - Number(b.ended) || b.createdAt.localeCompare(a.createdAt));
    return fitState({
      focused: context ? {
        workspaceId: focusedId,
        name: context.displayName,
        branch: context.branch,
        path: focusedPath,
        projectId: focusedProject?.id ?? null,
        projectPath: focusedProject?.path ?? null,
        projectName: focusedProject?.name ?? null,
        projectKind: focusedProject?.kind ?? null,
        hostId: other?.hostId ?? null,
        server: other?.server ? { id: other.server.id, name: other.server.name, worktreeId: other.workspace?.worktreeId ?? null, command: openCommand() } : null,
        silent: where?.kind === "unknown" ? where.silent.map((server) => server.name) : [],
        place,
        bot: place === "bot" ? { name: other?.workspace?.bot ?? bot?.name ?? context.displayName, on: other?.server?.name ?? bot?.on ?? null } : null,
        agents: agents.filter((row) => row.terminalId).map((row) => ({ terminalId: row.terminalId!, title: row.title, agent: row.agent, state: row.state, role: store.lead(row.terminalId) ? "lead" : store.member(row.terminalId) ? "member" : null })),
      } : null,
      leads,
      planners: store.planners().filter((job) => job.root === focusedPath).sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 5),
      projects: projectList,
      presets: await readPresets(orca),
      settings,
      locale: deps.locale(),
      server: adapter.onServer || viewer ? hostname() : null,
      viewer: !!viewed,
      pluginReady: { cli: adapter.cliPath !== null, problems: deps.problems() },
    });
  }

  /**
   * Starts the lead in a terminal or a chat, as its team says; a chat Orca refuses here falls back to a terminal. Orca's
   * launch takes the model; where it refuses one for an agent, the terminal launch's hook adds the CLI's own flags.
   */
  async function startLead(input: { path: string; workspaceId?: string | null; team: Team; prompt: string; chatPrompt?: string }): Promise<{ terminalId: string; surface: Surface; note: LaunchNote }> {
    const lead = input.team.lead;
    const wanted = surfaceOf(lead);
    const model = lead.model && lead.agent === "pi" ? await resolveModel(lead.model) : lead.model;
    const prompt = input.prompt;
    let started: { terminalId: string; surface: Surface; note: LaunchNote };
    try {
      started = await adapter.launch({ path: input.path, workspaceId: input.workspaceId, agent: lead.agent, model, effort: lead.effort, openCodeAgent: lead.openCodeAgent, prompt, chatPrompt: input.chatPrompt, focus: true, surface: wanted });
    } catch (error) {
      if (!(error instanceof LaunchRefused) || wanted !== "chat") throw error;
      started = await adapter.launch({ path: input.path, workspaceId: input.workspaceId, agent: lead.agent, model, effort: lead.effort, openCodeAgent: lead.openCodeAgent, prompt, focus: true, surface: "terminal" });
    }
    await noteLaunchAdjustment(lead.agent, started.note);
    return started;
  }

  /** Tells the user when a launch had to give up its model (or its terminal) so the lead's model was not ignored silently. */
  async function noteLaunchAdjustment(agent: string, note: LaunchNote): Promise<void> {
    if (!note) return;
    const lang = languageFromLocale(deps.locale());
    const text = note === "chat"
      ? inLanguage(lang, `${agent} takes a model only as a chat; it was started as one.`, `${agent} 只有以聊天方式运行才接收模型，已按聊天启动。`, `${agent} 只有以聊天方式執行才接收模型，已按聊天啟動。`)
      : note === "effort"
      ? inLanguage(lang, `${agent} doesn't take that effort at launch; it runs its own default effort.`, `${agent} 不接受所指定的推理强度，改用它自己的默认强度。`, `${agent} 不接受所指定的推理強度，改用它自己的預設強度。`)
      : agent === "opencode2"
      ? inLanguage(lang, `${agent}'s model could not be set at launch; it may run OpenCode's built-in default model.`, `${agent} 启动时没能设置模型，它可能在用 OpenCode 内置的默认模型。`, `${agent} 啟動時沒能設定模型，它可能在用 OpenCode 內建的預設模型。`)
      : inLanguage(lang, `${agent} doesn't take a model at launch; it runs its configured model.`, `${agent} 不在启动时接收模型，改用它自己配置的模型。`, `${agent} 不在啟動時接收模型，改用它自己設定的模型。`);
    await adapter.notify("[MC] Ensemble", text).catch(() => undefined);
  }

  /** Refuses a workspace in WSL: the plugin leaves its agents' launches alone, so they have no `agent-team`. */
  function notInWsl(path: string | null | undefined): void {
    if ((deps.platform ?? process.platform) === "win32" && isWslPath(path)) throw new Error("Agent teams can't run in a WSL workspace yet: its agents can't reach the plugin. Pick a Windows workspace.");
  }

  /**
   * Refuses a workspace that is not shown to be on the machine the plugin runs on (SSH, a paired Orca server, or a folder
   * that isn't here): the plugin can't write team files there or be reached by agents there. A plugin hosted on that
   * server itself sees the server's workspaces as local and goes on.
   */
  async function onThisHost(path: string | null | undefined, workspaceId?: string | null): Promise<void> {
    notInWsl(path);
    if (isBotHomePath(path)) throw new BotHomeError();
    if (!path && !workspaceId) return;
    const place = await adapter.placeOf({ path, workspaceId });
    if (place.kind === "other") throw new OtherHostError(place.hostId, place.server?.name);
    if (place.kind === "unknown") throw new UnknownHostError(path, place.silent.map((server) => server.name));
  }

  /** Starts a lead in a workspace (existing, or a new worktree of a project) on a team, with the user's request. */
  async function start(input: StartInput): Promise<{ terminalId: string; workspaceId: string | null; path: string }> {
    // Where the lead will run: a new worktree of the project, else the workspace (or the project) named.
    const target = input.newWorkspace && input.projectPath ? input.projectPath : (input.workspacePath ?? input.projectPath);
    await onThisHost(target, input.newWorkspace ? null : input.workspaceId);
    const settings = await deps.settings();
    const picked = await resolveTeam(input.team);
    let team = picked.team;
    const source = picked.source;
    const override = input.mode && isTeamMode(input.mode) && input.mode !== team.mode ? input.mode : null;
    const language = toLanguage(input.language ?? team.language, settings.language === "auto" ? languageFromLocale(deps.locale()) : settings.language);
    team = { ...team, language };
    const P = promptsFor(language);
    const launchId = newLaunchId();
    const sourceLabel = source.kind === "file" ? source.file : source.kind === "preset" ? `the preset "${teamTitle(team)}"` : "the team chosen at start";
    const prompt = P.leadStartPrompt(team, sourceLabel, input.request);
    const systemPrompt = P.orchestratorPrompt(team, sourceLabel);
    const chatMarked = `${promptsFor(language).chatNote(adapter.teamBin, adapter.teamShim)}\n\n${prompt}`;
    const base = { projectId: null, projectName: "", source, team, language, mode: override, locked: null, roles: [], brief: null };
    const wanted = surfaceOf(team.lead);
    const model = team.lead.model && team.lead.agent === "pi" ? await resolveModel(team.lead.model) : team.lead.model;
    const marked = wanted === "chat" ? chatMarked : `[ensemble:${launchId}]\n${prompt}`;
    if (input.newWorkspace && input.projectPath) {
      await store.addLaunch({ id: launchId, kind: "lead", prompt, systemPrompt, lead: { ...base, workspaceId: null, path: "" }, model, effort: team.lead.effort, createdAt: new Date().toISOString() });
      const made = await adapter.createWorkspace({ projectPath: input.projectPath, name: input.newWorkspace.name, baseBranch: input.newWorkspace.baseBranch, agent: team.lead.agent, model, effort: team.lead.effort, openCodeAgent: team.lead.openCodeAgent, prompt: marked, chatPrompt: chatMarked, surface: wanted }).catch(async (error: unknown) => {
        if (!(error instanceof LaunchRefused) || wanted !== "chat") throw error;
        return adapter.createWorkspace({ projectPath: input.projectPath!, name: input.newWorkspace!.name, baseBranch: input.newWorkspace!.baseBranch, agent: team.lead.agent, model, effort: team.lead.effort, openCodeAgent: team.lead.openCodeAgent, prompt: `[ensemble:${launchId}]\n${prompt}`, chatPrompt: chatMarked, surface: "terminal" });
      });
      await noteLaunchAdjustment(team.lead.agent, made.note);
      await store.updateIndex((index) => {
        const lead = index.leads[made.terminalId];
        index.leads[made.terminalId] = { ...(lead ?? { ...base, terminalId: made.terminalId, agentSessionId: null, createdAt: new Date().toISOString(), endedAt: null }), workspaceId: lead?.workspaceId ?? made.workspaceId, path: made.path, projectName: baseName(input.projectPath!) } as LeadSession;
      });
      return { terminalId: made.terminalId, workspaceId: made.workspaceId, path: made.path };
    }
    const path = input.workspacePath ?? input.projectPath;
    if (!path) throw new Error("Pick a workspace or a project.");
    const workspaceId = input.workspaceId ?? null;
    await store.addLaunch({ id: launchId, kind: "lead", prompt, systemPrompt, lead: { ...base, workspaceId, path }, model, effort: team.lead.effort, createdAt: new Date().toISOString() });
    const { terminalId } = await startLead({ path, workspaceId, team, prompt: marked, chatPrompt: chatMarked });
    await store.updateIndex((index) => {
      const lead = index.leads[terminalId];
      index.leads[terminalId] = { ...(lead ?? { ...base, terminalId, workspaceId, agentSessionId: null, createdAt: new Date().toISOString(), endedAt: null }), workspaceId: lead?.workspaceId ?? workspaceId, path, projectName: baseName(path) } as LeadSession;
    });
    return { terminalId, workspaceId: store.lead(terminalId)?.workspaceId ?? workspaceId, path };
  }

  /** Makes an agent already running in the focused workspace a team's lead. */
  async function adopt(input: { terminalId: string; workspaceId: string | null; path: string; team: StartInput["team"]; mode?: TeamMode; language?: PromptLanguage }): Promise<{ ok: true }> {
    await onThisHost(input.path, input.workspaceId);
    const settings = await deps.settings();
    const picked = await resolveTeam(input.team);
    let team = picked.team;
    const override = input.mode && input.mode !== team.mode ? input.mode : null;
    const language = toLanguage(input.language ?? team.language, settings.language === "auto" ? languageFromLocale(deps.locale()) : settings.language);
    team = { ...team, language };
    await store.setLead({ terminalId: input.terminalId, workspaceId: input.workspaceId, path: input.path, projectId: null, projectName: baseName(input.path), source: picked.source, team, language, mode: override, locked: null, roles: [], brief: null, agentSessionId: null, createdAt: new Date().toISOString(), endedAt: null });
    const label = picked.source.kind === "file" ? picked.source.file : `the team "${teamTitle(team)}"`;
    const sent = await adapter.sendIfIdle(input.terminalId, promptsFor(language).leadStartPrompt(team, label, ""));
    if (!sent) await adapter.send(input.terminalId, promptsFor(language).leadStartPrompt(team, label, ""));
    return { ok: true };
  }

  async function resolveTeam(choice: StartInput["team"]): Promise<{ team: Team; source: TeamSource }> {
    if (choice.kind === "file") {
      const found = (await teamFiles(choice.root)).find((entry) => entry.file === choice.file);
      if (!found?.team) throw new Error(`The team file ${choice.file} could not be read.`);
      return { team: found.team, source: { kind: "file", file: choice.file } };
    }
    if (choice.kind === "preset") {
      const preset = (await readPresets(orca)).find((entry) => entry.id === choice.presetId);
      if (!preset) throw new Error("The preset was not found.");
      return { team: { ...preset.team, preset: { id: preset.id, name: teamTitle(preset.team) } }, source: { kind: "preset", presetId: preset.id } };
    }
    const checked = checkTeam(choice.team);
    if (!checked.ok) throw new Error(checked.errors.join("\n"));
    return { team: checked.team, source: { kind: "inline" } };
  }

  async function setMode(input: { terminalId: string; mode: TeamMode }): Promise<{ ok: boolean; error?: string; notified?: boolean }> {
    const lead = store.lead(input.terminalId);
    if (!lead) return { ok: false, error: "That session is gone." };
    if (lead.locked) return { ok: false, error: inLanguage(lead.language, `This session is locked to ${lead.locked} mode.`, `本会话已锁定为${lead.locked === "team" ? "团队" : lead.locked === "swarm" ? "蜂群" : "委派"}模式。`, `本工作階段已鎖定為${lead.locked === "team" ? "團隊" : lead.locked === "swarm" ? "蜂群" : "委派"}模式。`) };
    const { team } = await teamOfLead(orca, lead);
    const next = input.mode === team.mode ? null : input.mode;
    await store.setSessionMode(input.terminalId, next);
    const notified = await adapter.sendIfIdle(input.terminalId, promptsFor(lead.language).modeChangedPrompt(next, team.mode));
    return { ok: true, notified };
  }

  async function confirmBrief(input: { terminalId: string }): Promise<{ ok: boolean; notified: boolean }> {
    const lead = store.lead(input.terminalId);
    if (!lead?.brief) return { ok: false, notified: false };
    await store.setPendingBrief(input.terminalId, { ...lead.brief, confirmedBy: "panel" });
    const text = inLanguage(lead.language, `${PLUGIN_MESSAGE_PREFIX} The user confirmed the brief and task plan in the Ensemble panel. Run agent-team kickoff now, with userConfirmation "confirmed in panel".`, `${PLUGIN_MESSAGE_PREFIX} 用户在「智能体团队」面板里确认了需求简报和任务计划。现在运行 agent-team kickoff，userConfirmation 填 "confirmed in panel"。`, `${PLUGIN_MESSAGE_PREFIX} 使用者在「代理團隊」面板裡確認了需求簡報和任務計畫。現在執行 agent-team kickoff，userConfirmation 填 "confirmed in panel"。`);
    const notified = await adapter.send(input.terminalId, text);
    return { ok: true, notified };
  }

  async function openReport(input: { runId: string }, viewer?: PanelViewer): Promise<{ ok: boolean; error?: string } & ShownInViewer> {
    const run = store.get(input.runId);
    const lead = run ? store.lead(run.leadAgentId) : undefined;
    if (!run || !lead) return { ok: false, error: "The run was not found." };
    if (adapter.onServer && !viewer) return { ok: false, error: "An Orca server has no editor to open the report in; the panel shows the run." };
    try {
      await onThisHost(lead.path);
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
    const file = await runReportFile(lead, run.id);
    if (viewer) return fileForViewer(viewer, lead.path, file);
    const workspaces = await adapter.listWorkspaces().catch(() => []);
    const ids = [...new Set([lead.workspaceId, workspaces.find((row) => row.id === lead.workspaceId || row.path === lead.path)?.id].filter((id): id is string => !!id))];
    for (const workspaceId of ids) {
      try {
        await adapter.openFile(workspaceId, file);
        return { ok: true };
      } catch {
        // Try the next id form.
      }
    }
    return { ok: false, error: "Orca could not open the run report." };
  }

  /** The file of the checkout at `root` for a paired desktop's window, which opens files of the workspace it shows. */
  async function fileForViewer(viewer: PanelViewer, root: string, file: string): Promise<{ ok: boolean; error?: string } & ShownInViewer> {
    const row = (await adapter.listWorkspaces().catch(() => [])).find((entry) => entry.path === root);
    if (!row) return { ok: false, error: "That checkout is not a workspace in Orca." };
    if (!isViewed(viewer, row)) return { ok: false, error: `Open the workspace ${row.name} in Orca first, then open this again.` };
    return { ok: true, show: { method: "editor.open", params: { workspaceId: row.id, path: file } } };
  }

  /** Opens a file of the checkout at `root` in Orca (a team file opens in the team editor). */
  async function openFileAt(root: string, file: string, viewer?: PanelViewer): Promise<{ ok: boolean; error?: string } & ShownInViewer> {
    if (viewer) return fileForViewer(viewer, root, file);
    const workspaces = await adapter.listWorkspaces().catch(() => []);
    const row = workspaces.find((entry) => entry.path === root);
    if (!row) return { ok: false, error: "That checkout is not a workspace in Orca." };
    try {
      await adapter.openFile(row.id, file);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  const serverPanels = new ServerPanels((args, timeoutMs) => adapter.runCli(args, timeoutMs), adapter.servers);

  return {
    state,
    /** Shows Ensemble's own panel on a paired server, for the server's workspace that has the focus. */
    openOnServer: async (input: { environment: string; worktreeId: string }) => serverPanels.open(input),
    openTeamFile: async ({ root, file }: { root: string; file: string }, viewer?: PanelViewer) => openFileAt(root, file, viewer),
    /** Starts a planner agent that reads the project and writes a team file, opened in the team editor when done. */
    planTeam: async ({ root, workspaceId, goal, name, language, agent, model }: { root: string; workspaceId?: string | null; goal: string; name: string; language?: PromptLanguage; agent?: string; model?: string }) => {
      await onThisHost(root, workspaceId);
      const settings = await deps.settings();
      const lang = toLanguage(language, settings.language === "auto" ? languageFromLocale(deps.locale()) : settings.language);
      // The planner agent and model: what was asked, else the plugin's planner defaults, else claude with its own model.
      const plannerAgent = agent?.trim() || settings.plannerAgent.trim() || "claude";
      const plannerModel = model?.trim() || settings.plannerModel.trim() || undefined;
      let file = `${TEAMS_DIR}/${teamFileName(name || "team")}`;
      for (let index = 2; existsSync(join(root, file)); index += 1) file = `${TEAMS_DIR}/${teamFileName(`${name || "team"}-${index}`)}`;
      const launchId = newLaunchId();
      const prompt = plannerPrompt(goal, file, lang, await adapter.installedAgents());
      await store.addLaunch({ id: launchId, kind: "planner", prompt, systemPrompt: "", planner: { root, file, goal }, model: plannerModel, createdAt: new Date().toISOString() });
      const { terminalId } = await adapter.launch({ path: root, workspaceId, agent: plannerAgent, model: plannerModel, prompt: `[ensemble:${launchId}]\n${prompt}`, focus: false });
      if (!store.planner(terminalId)) await store.setPlanner({ terminalId, root, file, goal, status: "planning", errors: [], startedAt: new Date().toISOString(), endedAt: null });
      return { terminalId, file };
    },
    /** Forgets a planner job row (failed, finished or stuck) from the panel. */
    dismissPlanner: async ({ terminalId }: { terminalId: string }) => {
      await store.removePlanner(terminalId);
      return { ok: true };
    },
    createTeam: async ({ root, name, presetId }: { root: string; name: string; presetId?: string }, viewer?: PanelViewer): Promise<{ file: string; opened: boolean; error?: string } & ShownInViewer> => {
      await onThisHost(root);
      const preset = presetId ? (await readPresets(orca)).find((entry) => entry.id === presetId) : undefined;
      const team: Team = preset ? { ...structuredClone(preset.team), name: name.trim() || teamTitle(preset.team), preset: { id: preset.id, name: teamTitle(preset.team) } } : { ...blankTeam(name.trim()), language: undefined };
      const file = await saveTeamFile(root, team);
      // A server has no editor: its panel edits the file itself, or a paired desktop that shows the panel opens it.
      if (adapter.onServer && !viewer) return { file, opened: false };
      const opened = await openFileAt(root, file, viewer);
      return { file, opened: opened.ok, error: opened.error, show: opened.show };
    },
    session: async ({ terminalId }: { terminalId: string }) => {
      const lead = store.lead(terminalId);
      return lead ? leadView({ ...deps, live: liveState }, lead) : null;
    },
    runDetail: async ({ runId }: { runId: string }) => {
      await store.load();
      const run = store.get(runId);
      return run ? detailView(run, deps) : null;
    },
    leadRuns: async ({ terminalId }: { terminalId: string }) => store.allRuns().filter((run) => run.leadAgentId === terminalId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((run) => runView(run, (agentId) => store.member(agentId))),
    setMode,
    confirmBrief,
    openReport,
    // A start in the workspace a paired desktop shows brings the lead's tab up there, as a local start does.
    start: async (input: StartInput, viewer?: PanelViewer): Promise<Awaited<ReturnType<typeof start>> & ShownInViewer> => {
      const started = await start(input);
      return viewer && !input.newWorkspace ? { ...started, show: { method: "terminal.focus", params: { terminalId: started.terminalId } } } : started;
    },
    adopt,
    // `shown` is "workspace" for a chat: Orca lets a plugin open the chat's workspace, not its tab. `title` is what the
    // tab is called, when the plugin named it (a member's).
    focus: async ({ terminalId }: { terminalId: string }, viewer?: PanelViewer): Promise<{ ok: boolean; shown: "agent" | "workspace" | null; title?: string; error?: string } & ShownInViewer> => {
      if (viewer) return { ok: true, shown: "agent", show: { method: "terminal.focus", params: { terminalId } } };
      const member = store.member(terminalId);
      const lead = store.lead(member?.leadTerminalId ?? terminalId);
      const seen = adapter.agents.get(terminalId);
      const { shown, error } = await adapter.focusTerminal(terminalId, lead?.workspaceId ?? seen?.workspaceListId ?? seen?.workspaceId);
      return { ok: shown !== null, shown, ...(member ? { title: member.tabName ?? member.title } : {}), ...(error ? { error } : {}) };
    },
    endSession: async ({ terminalId }: { terminalId: string }) => {
      await endLead(terminalId);
      return { ok: true };
    },
    nudge: async ({ runId }: { runId: string }) => {
      await advance(runId);
      return { ok: true };
    },
    // An agent's models for the team editor: Orca's own list, else its CLI's, else suggestions. `wait`: when Orca has no
    // list yet, have it list them (as its model picker does when opened), which runs the agent's CLI.
    agentModels: async ({ agent, wait }: { agent: string; wait?: boolean }) =>
      modelChoices(agent, wait === true, { orca: (name, waiting) => orcaModels.list(name, waiting), cli: (name) => adapter.agentModels(name) }),
    /** The agent CLIs this host has, for the editor's suggestions: null when Orca can't list them. */
    installedAgents: async () => adapter.installedAgents(),
    validateTeam: async ({ team }: { team: unknown }) => {
      const checked = checkTeam(team);
      return checked.ok ? { ok: true as const, team: checked.team } : { ok: false as const, errors: checked.errors };
    },
    saveTeam: async ({ root, team, file }: { root: string; team: Team; file?: string }) => {
      await onThisHost(root);
      return { file: await saveTeamFile(root, team, file) };
    },
    teamFiles: async ({ root }: { root: string }) => {
      const hostId = await adapter.hostOf({ path: root });
      if (hostId) throw new OtherHostError(hostId);
      return teamFiles(root);
    },
    presets: async () => readPresets(orca),
    savePreset: async ({ preset }: { preset: { id?: string; team: Team } }) => {
      const checked = checkTeam(preset.team);
      if (!checked.ok) return { ok: false as const, errors: checked.errors };
      const list = await readPresets(orca);
      // Saving a team as a preset again updates the preset of the same name.
      const id = preset.id ?? list.find((item) => teamTitle(item.team).toLowerCase() === teamTitle(checked.team).toLowerCase())?.id ?? newPresetId();
      const entry: Preset = { id, team: checked.team, updatedAt: new Date().toISOString() };
      await writePresets(orca, list.some((item) => item.id === id) ? list.map((item) => (item.id === id ? entry : item)) : [...list, entry]);
      return { ok: true as const, id };
    },
    /** Saves a preset edited in the team editor: same id, new team; its name must stay unique. */
    updatePreset: async ({ id, team }: { id: string; team: unknown }) => {
      const checked = checkTeam(team);
      if (!checked.ok) return { ok: false as const, errors: checked.errors };
      const list = await readPresets(orca);
      const preset = list.find((item) => item.id === id);
      if (!preset) return { ok: false as const, errors: ["preset: no preset has this id"] };
      const title = teamTitle(checked.team);
      if (list.some((item) => item.id !== id && teamTitle(item.team).toLowerCase() === title.toLowerCase())) {
        return { ok: false as const, errors: [`name: another preset is also called "${title}"`] };
      }
      const entry: Preset = { ...preset, team: { ...checked.team, preset: undefined }, updatedAt: new Date().toISOString() };
      await writePresets(orca, list.map((item) => (item.id === id ? entry : item)));
      return { ok: true as const, preset: entry };
    },
    renamePreset: async ({ id, name }: { id: string; name: string }) => {
      const title = name.trim();
      if (!title) return { ok: false as const, error: "empty" as const };
      const list = await readPresets(orca);
      const preset = list.find((item) => item.id === id);
      if (!preset) return { ok: false as const, error: "missing" as const };
      if (list.some((item) => item.id !== id && teamTitle(item.team).toLowerCase() === title.toLowerCase())) return { ok: false as const, error: "taken" as const };
      await writePresets(orca, list.map((item) => (item.id === id ? { ...item, team: { ...item.team, name: title }, updatedAt: new Date().toISOString() } : item)));
      return { ok: true as const };
    },
    deletePreset: async ({ id }: { id: string }) => {
      await writePresets(orca, (await readPresets(orca)).filter((item) => item.id !== id));
      return { ok: true };
    },
  };
}

export type Api = ReturnType<typeof createApi>;
