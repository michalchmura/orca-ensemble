// The team on Orca: lead and members are agent CLIs in Orca terminals; they reach the plugin through `agent-team`
// commands, served here. This module holds the lead's context, starting and messaging members, moving a run along
// (staffing, handing out tasks, review rounds, notices), and the commands themselves.
import * as z from "zod";
import {
  addBatch, addHandoff, addPost, addTasks, assignTasks, attachPacket, batchToSummarize, briefText, claimPaths, claimTask, completeTask, confirmsBrief, createRun,
  DEFAULT_TEAM_ROUNDS, excerpt, finishMember, heldTasks, inboxOf, inboxText, leadInbox, markCollected, markHandoffDelivered, markInbox, markPlansNotified, markVerdictsDelivered, MAX_NUDGES,
  MAX_ROUNDS, MEMBER_POST_KINDS, memberName, memberOf, memberTitle, nextStep, owedHandoffs, pathsOverlap, pendingPlans, rejectTask, releaseClaims, releaseTask, tabName,
  retireMember, retireRole, resolveHandoff, reviewPlan, returnToLead, roundComplete, runFinished, runSummary, startBatch, startRound, submitPlan, summarizeBatch, summarizeSwarm, taskBoardText, taskDetail, taskOf,
  taskReady, TO_ALL, touchMember, undeliveredHandoffs, undeliveredVerdicts, unstaffedRoles, updateMember, updateTasks, upsertMember, wakeMembers, workingMembers, mayTake,
  boardPage, type BoardTask, type Brief, type Handoff, type NewTask, type PendingBrief, type Run, type RunMember, type TaskChange,
} from "../shared/collab";
import { logEvents, type FlowParty, type NewEvent } from "../shared/flow";
import { allowsMode, effectiveMode, inLanguage, isChinese, isPromptLanguage, LEAD_TOOLS, MEMBER_TOOLS, MODE_SPECS, PLUGIN_MESSAGE_PREFIX, TEAM_BIN, type CollabMode, type PromptLanguage, type TeamMode } from "../shared/modes";
import type { RoleNote } from "../shared/prompt";
import { promptsFor } from "../shared/prompts";
import type { ShimRequest, ShimResponse } from "../shared/ipc";
import { maxMembersOf, parseTeam, runtimeLabel, type Team } from "../shared/team";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { chatSessionId, isChatHandle, resolvePiModel, surfaceOf, type Surface } from "../shared/agents";
import { LaunchRefused, type LaunchNote, type OrcaAdapter } from "./adapter";
import { asCaller, type Caller as ShellCaller } from "./caller";
import { detectOrchestration, Orchestra, resetOrchestrationSupport, type Dispatch } from "./orchestra";
import { asActor, newLaunchId, type LeadSession, type MemberSession, type SessionRole, type Store } from "./store";
import { claudeTranscript, claudeTurn, isOrcaMail, lastReplyFromScreen, orcaConversation, ownerWords, typedAfter, userMessagesAfter } from "./transcripts";

const BOARD_LIMIT = 24_000;

const now = () => new Date().toISOString();

/** A handoff moves a task the sender is doing, and the files it claims, to the receiver. */
function handOverTask(run: Run, task: BoardTask | undefined, from: string, to: { agentId: string; role: string; title: string }, at: string): Run {
  if (!task || task.owner !== from || task.state !== "doing") return run;
  return {
    ...run,
    updatedAt: at,
    tasks: run.tasks.map((entry) => (entry.id === task.id ? { ...entry, owner: to.agentId, ownerTitle: to.title, updatedAt: at } : entry)),
    claims: run.claims.map((claim) => (claim.agentId === from && task.files.includes(claim.path) ? { ...claim, agentId: to.agentId, role: to.role } : claim)),
  };
}
export interface Result {
  text?: string;
  isError?: boolean;
  structuredContent?: unknown;
}
const ok = (text: string, structuredContent?: unknown): Result => ({ text, ...(structuredContent === undefined ? {} : { structuredContent }) });
const fail = (text: string): Result => ({ isError: true, text });
const key = (value: string) => value.trim().toLowerCase();
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

/** The caller of a command: the Orca terminal it runs in. */
interface Caller {
  id: string;
  workspaceId: string | null;
}

interface ToolDef<S extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string;
  title: string;
  description: string;
  input: S;
  execute(input: z.output<S>, context: { agent: Caller; signal: AbortSignal }): Promise<Result>;
}
function defineTool<S extends z.ZodTypeAny>(tool: ToolDef<S>): ToolDef {
  return tool as unknown as ToolDef;
}

let adapterRef: OrcaAdapter | null = null;
const orca = (): OrcaAdapter => adapterRef!;
let store: Store = null as unknown as Store;

/** Reads a team for a lead: its team file again (edits apply), a preset, or the copy taken when the session started. */
let readTeamRef: (lead: LeadSession) => Promise<{ team: Team; source: string }> = async (lead) => ({ team: lead.team, source: "the session's copy" });

/** The plugin's setting: whether a member's tab also names its run (#92). */
let runTitleInTabsRef: () => Promise<boolean> = async () => false;

/** Orca's own orchestration: one Run per team run, every member a supervised dispatch of it. */
let orchestra: Orchestra | null = null;

export function initCollaboration(adapter: OrcaAdapter, runs: Store, readTeam: typeof readTeamRef, teamBin = "agent-team", teamShim: string | null = null, runTitleInTabs: () => Promise<boolean> = async () => false): void {
  adapterRef = adapter;
  runTitleInTabsRef = runTitleInTabs;
  store = runs;
  readTeamRef = readTeam;
  orchestra = new Orchestra(adapter, (leadId) => store.lead(leadId)?.terminalId ?? null);
  // A probe belongs to the Orca it asked: a second init (another Orca, or a test) asks again.
  resetOrchestrationSupport();
  void detectOrchestration(adapter).then((on) => adapter.orca.log(`[ensemble] Orca orchestration ${on ? "on: members ride Orca's Runs" : "not available: members are dispatched by the plugin"}`)).catch(() => undefined);
  adapter.teamBin = teamBin;
  adapter.teamShim = teamShim;
  // A chat's team lead: the chat itself when it leads, else its member's lead.
  adapter.chatLead = (handle) => (store.lead(handle) ? handle : store.member(handle)?.leadTerminalId ?? null);
  // Mail to a chat leaves from the team's workspace: the lead's path, else its member's.
  adapter.chatHome = (handle) => {
    const member = store.member(handle);
    return store.lead(handle)?.path ?? (member ? store.lead(member.leadTerminalId)?.path : null) ?? null;
  };
  adapter.chatWorkspaceId = (handle) => {
    const member = store.member(handle);
    return store.lead(handle)?.workspaceId ?? (member ? store.lead(member.leadTerminalId)?.workspaceId : null) ?? null;
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The lead and its members

interface LeadContext {
  lead: LeadSession;
  workspaceId: string;
  team: Team;
  file: string;
  override: TeamMode | null;
  locked: CollabMode | null;
  effective: TeamMode;
  sessionRoles: SessionRole[];
}

async function leadContext(caller: { id: string; workspaceId?: string | null }): Promise<LeadContext> {
  await store.load();
  const lead = store.lead(caller.id);
  if (!lead) throw new Error(`This terminal is not an agent team's lead. Start a team session from the Ensemble panel, or begin the first prompt of a new agent with "@team".`);
  if (lead.endReason === "user") throw new Error("This team session has ended. Start a new session to run team commands.");
  const { team, source } = await readTeamRef(lead);
  const override = lead.mode;
  const locked = lead.locked;
  return { lead, workspaceId: lead.workspaceId ?? caller.workspaceId ?? "", team, file: source, override, locked, effective: effectiveMode(team.mode, override, locked), sessionRoles: team.candidates.length ? lead.roles : [] };
}

/** A chat's conversation as Orca keeps it, whatever agent runs the chat; null for a terminal, or when it can't be read. */
async function chatConversation(leadId: string) {
  return isChatHandle(leadId) ? orcaConversation((args, timeoutMs) => orca().runCli(args, timeoutMs), chatSessionId(leadId)) : null;
}

/** A chat lead's last messages when its brief is recorded: only what the user says after them can confirm it. */
async function chatSnapshot(leadId: string): Promise<string[] | undefined> {
  return (await chatConversation(leadId))?.filter((message) => message.role === "user").map((message) => message.text).slice(-3);
}

/**
 * Whether the user confirmed the brief: Confirm in the panel, or their own words in the lead's Claude transcript, in its
 * chat (any agent's, as Orca keeps it) or on its screen.
 */
async function userConfirmed(leadId: string, pending: PendingBrief & { confirmedBy?: string; transcript?: string[]; chat?: string[] }, quote: string): Promise<boolean> {
  if (pending.confirmedBy === "panel") return true;
  const lead = store.lead(leadId);
  const after = Date.parse(pending.at);
  const transcript = lead ? await claudeTranscript(lead.path, lead.agentSessionId) : null;
  if (transcript) {
    const messages = transcript.filter((message) => message.role === "user" && !isOrcaMail(message.text)).map((message) => ({ role: "user" as const, text: ownerWords(message.text), seq: message.at }));
    if (confirmsBrief(messages, after, quote)) return true;
  }
  // A chat has no screen: what the user said after the messages it had when the brief was recorded.
  if (pending.chat) {
    const conversation = await chatConversation(leadId);
    if (conversation && confirmsBrief(userMessagesAfter(conversation, pending.chat), 0, quote)) return true;
  }
  const screen = await orca().readTerminal(leadId, 400);
  return confirmsBrief(typedAfter(screen, pending.transcript ?? []), 0, quote);
}

interface MemberSpec extends RoleNote {
  agent: string;
  model?: string;
  effort?: string;
  openCodeAgent?: string;
  /** Chat (Orca's graphical client) or terminal; unset is a chat when the agent can be one. */
  surface?: Surface;
  formed: boolean;
}

const HELPER = "helper";
const RESERVED = new Set([HELPER, "lead", TO_ALL, "anyone"]);

/**
 * A fixed role of the team, a role the lead formed from a candidate, a candidate itself, or the helper (on the lead's
 * model), which only a team without candidates has: with a preset pool, every model comes from the pool.
 */
function roleSpec(ctx: LeadContext, name: string): MemberSpec | null {
  const fixed = ctx.team.roles.find((role) => key(role.name) === key(name));
  if (fixed) return { ...fixed, formed: false };
  const formed = ctx.sessionRoles.find((role) => key(role.name) === key(name));
  const candidateOf = ctx.team.candidates.find((entry) => key(entry.name) === key(formed?.candidate ?? ""));
  if (formed) return { name: formed.name, agent: formed.agent, model: formed.model, effort: formed.effort, openCodeAgent: formed.openCodeAgent ?? candidateOf?.openCodeAgent, ...(candidateOf?.surface ? { surface: candidateOf.surface } : {}), folders: formed.folders, instructions: formed.instructions, formed: true };
  // Work can go straight to a candidate: its member runs on the candidate's model, with its description as notes.
  const candidate = ctx.team.candidates.find((entry) => key(entry.name) === key(name));
  if (candidate) return { name: candidate.name, agent: candidate.agent, model: candidate.model, effort: candidate.effort, openCodeAgent: candidate.openCodeAgent, ...(candidate.surface ? { surface: candidate.surface } : {}), folders: [], instructions: candidate.notes, formed: true };
  if (key(name) === HELPER && !ctx.team.candidates.length) {
    return { name: HELPER, agent: ctx.team.lead.agent, model: ctx.team.lead.model, effort: ctx.team.lead.effort, openCodeAgent: ctx.team.lead.openCodeAgent, ...(ctx.team.lead.surface ? { surface: ctx.team.lead.surface } : {}), folders: [], instructions: "Helps the lead with work no role owns.", formed: false };
  }
  return null;
}

const headerFor = (spec: MemberSpec, lang: PromptLanguage) => (spec.formed ? promptsFor(lang).roleHeader(spec) : "");

/** The roles of a run as prompts list them: its active members' roles, plus `extra`. */
function rosterOf(ctx: LeadContext, run: Run, extra: readonly Pick<MemberSpec, "name">[] = []): RoleNote[] {
  const names = [...new Set([...run.members.filter((member) => !member.retired).map((member) => member.role), ...extra.map((spec) => spec.name)].map(key))];
  return names.map((name) => roleSpec(ctx, name) ?? { name, folders: [], instructions: "" });
}

// ---------------------------------------------------------------------------------------------------------------------
// Members: started in Orca terminals of the lead's workspace

const sameRuntime = (a: { agent: string; model?: string; effort?: string }, b: { agent: string; model?: string; effort?: string }) =>
  a.agent === b.agent && (a.model ?? "") === (b.model ?? "") && (a.effort ?? "") === (b.effort ?? "");

/** Agents of a workspace, refreshed into the adapter's map; Orca lists only agents that still run. */
async function refreshAgents(workspaceId: string | null | undefined): Promise<void> {
  const rows = await orca().listAgents(workspaceId ?? undefined);
  for (const row of rows) {
    if (!row.terminalId) continue;
    const was = orca().agents.get(row.terminalId);
    // A working agent's state comes from events; agents.list confirms it runs and fills in what events didn't.
    orca().agents.set(row.terminalId, { ...(was ?? { workspaceId: workspaceId ?? null }), ...row, terminalId: row.terminalId, state: was && Date.now() - was.at < 5000 ? was.state : row.state, at: Date.now(), workspaceId: was?.workspaceId ?? workspaceId ?? null });
  }
}

/** Whether the agent in a terminal still runs. */
async function agentAlive(terminalId: string, workspaceId: string | null): Promise<boolean> {
  if (orca().agents.has(terminalId) && Date.now() - orca().agents.get(terminalId)!.at < 15_000) return true;
  await refreshAgents(workspaceId);
  if (orca().agents.has(terminalId) && Date.now() - orca().agents.get(terminalId)!.at < 15_000) return true;
  return orca().terminalAlive(terminalId);
}

/** Idle: waiting for input. */
async function isIdleAgent(terminalId: string, workspaceId: string | null): Promise<boolean> {
  if (!orca().stateOf(terminalId)) await refreshAgents(workspaceId);
  if (!orca().stateOf(terminalId)) {
    // A chat is found in its team's workspace.
    const lead = store.lead(store.member(terminalId)?.leadTerminalId ?? terminalId);
    const probed = await orca().probeState(terminalId, lead?.path, lead?.workspaceId);
    return probed === "done" || probed === "waiting";
  }
  if (orca().isIdle(terminalId)) return true;
  // Still "working", but its terminal has been silent: a turn Orca missed is over (#37).
  if (orca().stateOf(terminalId) !== "working" || !(await quietMember(terminalId))) return false;
  orca().noteIdle(terminalId);
  return true;
}

/** How long a member's terminal is silent before it counts as waiting for input, whatever Orca's status says (#37). */
const QUIET_TURN_MS = 60_000;

/**
 * Whether a member's terminal has printed nothing, and had nothing typed into it, for QUIET_TURN_MS (since `since`, when
 * given): its TUI would repaint if it worked. Orca can miss a short turn: no "working", so no "done" after it either, and
 * the member would count as working for good (#37). Not for Claude, whose transcript tells, nor a chat, which prints nothing.
 */
async function quietMember(terminalId: string, since?: number): Promise<boolean> {
  const member = store.member(terminalId);
  if (!member || member.agent === "claude" || isChatHandle(terminalId)) return false;
  if (since !== undefined && Date.now() - since < QUIET_TURN_MS) return false;
  const quiet = await orca().quietFor(terminalId);
  return quiet !== null && quiet >= QUIET_TURN_MS;
}

/** When each member was last seen working since it was given work; a "done" before that is the idle start, not an end. */
const seenWorking = new Map<string, number>();

export function noteAgentWorking(terminalId: string): void {
  seenWorking.set(terminalId, Date.now());
  orca().noteWorking(terminalId);
}

/** The role's idle member for this lead on the role's agent and model. */
async function reusableMember(leadId: string, spec: MemberSpec): Promise<string | "busy" | null> {
  const lead = store.lead(leadId);
  const mine = store.members().filter((member) => member.leadTerminalId === leadId && key(member.role) === key(spec.name) && sameRuntime(member, spec)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  let busy = false;
  for (const member of mine) {
    if (!(await agentAlive(member.terminalId, lead?.workspaceId ?? null))) continue;
    // Orca can still list a closed terminal's agent for a while: ask the terminal itself before giving it work.
    if (!isChatHandle(member.terminalId) && !(await orca().terminalAlive(member.terminalId))) continue;
    if (await isIdleAgent(member.terminalId, lead?.workspaceId ?? null)) return member.terminalId;
    busy = true;
  }
  return busy ? "busy" : null;
}

/** What the tab of a lead's member is called for the work it gets now. */
async function memberTab(leadId: string, title: string): Promise<string> {
  return tabName(title, (await runTitleInTabsRef().catch(() => false)) ? store.leadRun(leadId, true) : undefined);
}

/** Names a reused member's tab after the run it now works in, when that changes its name. */
async function renameReused(leadId: string, member: MemberSession): Promise<void> {
  const tab = await memberTab(leadId, member.title);
  if (tab === (member.tabName ?? member.title)) return;
  await store.patchMember(member.terminalId, { tabName: tab === member.title ? undefined : tab });
  void orca().rename(member.terminalId, tab);
}

/**
 * Continues the role's idle member with the prompt, or starts one in the lead's workspace, as a chat or in a terminal.
 * Orca's own launch takes the model; where it refuses one for an agent (pi before 1.4.261), the agent is started in a
 * terminal and the launch hook adds the CLI's own model flags, after resolving the model against the agent's list.
 */
async function dispatch(ctx: LeadContext, leadId: string, spec: MemberSpec, prompt: string, lang: PromptLanguage): Promise<{ agentId: string; title: string; continued: boolean; surface: Surface; note: string | null }> {
  const existing = await reusableMember(leadId, spec);
  if (store.lead(leadId)?.endedAt) throw new Error("This team session has ended.");
  if (existing === "busy") throw new Error(inLanguage(lang, `${spec.name} is busy with other work; wait for it to finish, or give the work to another role.`, `${spec.name} 正忙于其他工作；请等它完成，或把工作交给别的角色。`, `${spec.name} 正忙於其他工作；請等它完成，或把工作交給別的角色。`));
  if (existing) {
    // Through sendMember, so a reused member's dispatch stops speaking for its next turn: a typed new task leaves the
    // old dispatch settled, and reading it would finish the member before it started.
    const sent = await sendMember(existing, prompt);
    if (sent) {
      seenWorking.delete(existing);
      const reused = store.member(existing);
      if (reused) await renameReused(leadId, reused);
      return { agentId: existing, title: store.member(existing)?.title ?? spec.name, continued: true, surface: store.member(existing)?.surface ?? "terminal", note: null };
    }
    // Still there: it is busy or won't take input, and says so. Gone (its terminal was closed since): a new member
    // of the role takes the task, below.
    if (await orca().terminalAlive(existing)) throw new Error(inLanguage(lang, `Could not hand the task to ${spec.name}: it didn't take the input (it may be busy); try again shortly.`, `无法把任务交给 ${spec.name}：它没有接收输入（可能正在忙），请稍后再试。`, `無法把任務交給 ${spec.name}：它沒有接收輸入（可能正在忙），請稍後再試。`));
    console.error(`[ensemble] ${existing} (${spec.name}) is gone; a new member takes the task`);
  }
  const P = promptsFor(lang);
  // Named after its role; a lead's second member of a role (a retired one's successor) gets a number.
  const title = memberTitle(spec.name, store.members().filter((entry) => entry.leadTerminalId === leadId).map((entry) => entry.title));
  const tab = await memberTab(leadId, title);
  const launchId = newLaunchId();
  const systemPrompt = P.memberSystemPrompt(ctx.team, spec);
  const wanted = surfaceOf(spec);
  const model = spec.model && spec.agent === "pi" ? await resolveModel(spec.model) : spec.model;
  const member = { leadTerminalId: leadId, role: spec.name, agent: spec.agent, model: spec.model, effort: spec.effort, openCodeAgent: spec.openCodeAgent, surface: wanted, title, ...(tab === title ? {} : { tabName: tab }) };
  const terminalBody = spec.agent === "claude" ? prompt : P.memberStartPrompt(ctx.team, spec, prompt);
  await store.addLaunch({ id: launchId, kind: "member", prompt: terminalBody, systemPrompt, member, model, effort: spec.effort, createdAt: now() });
  // The marker lets the launch hook tie this launch to its terminal; agents without a system prompt get the
  // standing instructions in their first message. A chat has no launch hook: it gets the instructions and a stable
  // command (or the plugin's full path) in its first message, and no marker.
  const forTerminal = `[ensemble:${launchId}]\n${terminalBody}`;
  const forChat = `${P.chatNote(orca().teamBin, orca().teamShim)}\n\n${P.memberStartPrompt(ctx.team, spec, prompt)}`;
  let notes: string[] = [];
  let started: { terminalId: string; surface: Surface; note: LaunchNote };
  try {
    // As the lead when it is the one calling: the launch then shows in its chat as a handoff to this member.
    started = await orca().launch({ path: ctx.lead.path, workspaceId: ctx.lead.workspaceId, agent: spec.agent, model, effort: spec.effort, openCodeAgent: spec.openCodeAgent, prompt: wanted === "chat" ? forChat : forTerminal, chatPrompt: forChat, surface: wanted, as: leadId });
  } catch (error) {
    if (!(error instanceof LaunchRefused) || wanted !== "chat") throw error;
    notes = [inLanguage(lang, `${spec.name}: this Orca cannot open ${spec.agent} as a chat here; started it in a terminal instead.`, `${spec.name}：Orca 这个版本不能以图形界面打开 ${spec.agent}，改用命令行（终端）。`, `${spec.name}：Orca 這個版本不能以圖形介面開啟 ${spec.agent}，改用命令列（終端）。`)];
    started = await orca().launch({ path: ctx.lead.path, workspaceId: ctx.lead.workspaceId, agent: spec.agent, model, effort: spec.effort, openCodeAgent: spec.openCodeAgent, prompt: forTerminal, surface: "terminal", as: leadId });
  }
  if (store.lead(leadId)?.endedAt) {
    await orca().closeTerminal(started.terminalId);
    throw new Error("The team session ended while the member was starting.");
  }
  if (started.note) notes.push(launchNoteText(spec.agent, started.note, lang));
  const { terminalId } = started;
  const ran = started.surface;
  // A chat has no launch hook to take the launch's record.
  if (ran === "chat") await store.dropLaunch(launchId);
  if (!store.member(terminalId)) await store.setMember({ terminalId, ...member, surface: ran, createdAt: now() });
  void orca().rename(terminalId, tab);
  seenWorking.delete(terminalId);
  return { agentId: terminalId, title, continued: false, surface: ran, note: notes.join(" ") || null };
}

/** What a retried launch gave up (the model, or the terminal), for the lead and the run's report. */
export function launchNoteText(agent: string, note: Exclude<LaunchNote, null>, lang: PromptLanguage): string {
  if (note === "chat") return inLanguage(lang, `${agent}: this agent takes a model only as a chat; it was started as one.`, `${agent}：这个智能体只有以聊天方式运行才接收模型，已按聊天启动。`, `${agent}：這個代理只有以聊天方式執行才接收模型，已按聊天啟動。`);
  if (note === "effort") return inLanguage(lang, `${agent}: this agent doesn't take that effort at launch; it runs its own default effort.`, `${agent}：这个智能体不接受所指定的推理强度，改用它自己的默认强度。`, `${agent}：這個代理不接受所指定的推理強度，改用它自己的預設強度。`);
  if (note === "prompt-undelivered") return inLanguage(lang, `${agent}: the assignment was not delivered. Please resend it.`, `${agent}：任务未送达，请重新发送。`, `${agent}：任務未送達，請重新發送。`);
  // OpenCode 2 gets its model on the session the launch hook prepares; when that fails, OpenCode can fall back to its
  // built-in default rather than the configured model (#29).
  if (agent === "opencode2") return inLanguage(lang, `${agent}: its model could not be set at launch, so it may run OpenCode's built-in default model. If its turn fails with "Model unavailable", close its terminal and hand the work out again.`, `${agent}：启动时没能给它设置模型，它可能在用 OpenCode 内置的默认模型。如果它的回合以「Model unavailable」失败，请关掉它的终端，再重新派发这项工作。`, `${agent}：啟動時沒能給它設定模型，它可能在用 OpenCode 內建的預設模型。如果它的回合以「Model unavailable」失敗，請關掉它的終端，再重新派發這項工作。`);
  return inLanguage(lang, `${agent}: this agent doesn't take a model at launch; it runs its configured model.`, `${agent}：这个智能体不在启动时接收模型，改用它自己配置的模型。`, `${agent}：這個代理不在啟動時接收模型，改用它自己設定的模型。`);
}

/**
 * Puts a member under Orca's orchestration: the team run's one Orca Run, and for this turn one task and one dispatch
 * to the member (no `--inject`: the task is already in the prompt the plugin launched the member with, or the handoff
 * mail carries it). Called once the member is in the run, so its first `agent-team` call finds its run even while
 * Orca waits for its turn to start. Returns the dispatch (null when Orca's orchestration is off or has no Run for the
 * run), and a note for the lead when Orca would not take the member (the plugin then dispatches it itself).
 *
 * Delegation and swarm use it: a delegated task is one turn and one report, and so is a swarm handoff (the member
 * hands it on or returns it), which is what an Orca dispatch is. A team member works many turns (claims, reviews,
 * mentions), each of which would end without worker_done and have Orca escalate it to the lead, so team stays the
 * plugin's own.
 */
async function attachWorker(ctx: LeadContext, leadId: string, member: { agentId: string; title: string }, spec: MemberSpec | null, lang: PromptLanguage, task?: { title: string; spec: string }, settleIfFinished = true): Promise<{ dispatch: Dispatch | null; note: string | null }> {
  const teamRun = store.leadRun(leadId, true);
  if (!orchestra?.enabled() || !teamRun || (teamRun.mode !== "delegation" && teamRun.mode !== "swarm")) return { dispatch: null, note: null };
  // A reused member's earlier dispatch that never settled is closed before the new task gets its own.
  const earlier = store.member(member.agentId);
  if (earlier?.dispatchId) {
    await orchestra.abandon(earlier.dispatchId).catch(() => undefined);
    await store.setMember({ ...earlier, dispatchId: undefined, orcaTaskId: undefined });
  }
  const orcaRun = teamRun.orcaRunId ?? (await orchestra.runFor(teamRun.id, leadId, `${teamRun.id} ${teamRun.title}`));
  if (!orcaRun) return { dispatch: null, note: null };
  if (teamRun.orcaRunId !== orcaRun) await store.mutate(teamRun.id, (current) => ({ ...current, orcaRunId: orcaRun }));
  // The spec is the role, not the task: Orca queues it as another turn, and the task is already in the launch prompt.
  const dispatch = await orchestra.startWorker({ runId: orcaRun, leadId, handle: member.agentId, title: task?.title ?? member.title, spec: task?.spec ?? (spec ? specBrief(spec) : ""), workspacePath: ctx.lead.path });
  if (!dispatch) {
    return { dispatch: null, note: spec ? inLanguage(lang, `${spec.name}: Orca's orchestration did not take this member; the plugin dispatches it itself.`, `${spec.name}：Orca 编排没有接管这个成员，插件自己派发。`, `${spec.name}：Orca 編排沒有接管這個成員，外掛自己派發。`) : null };
  }
  if (settleIfFinished) {
    const live = memberOf(store.get(teamRun.id) ?? teamRun, member.agentId);
    if (live && live.state !== "working" && live.state !== "attention") {
      // It reported before Orca saw it start: nothing will settle the dispatch, so settle it now.
      await orchestra.abandon(dispatch.dispatchId).catch(() => undefined);
      return { dispatch: null, note: null };
    }
  }
  const current = store.member(member.agentId);
  if (current) await store.setMember({ ...current, dispatchId: dispatch.dispatchId, orcaTaskId: dispatch.taskId, orcaRunId: orcaRun });
  return { dispatch, note: null };
}

/** A swarm handoff's Orca task: the role's instructions, who passed the work on, and what they left. */
function handoffBrief(spec: MemberSpec | null, fromTitle: string, context: string): string {
  return [
    spec?.instructions.trim() ?? "",
    spec?.folders.length ? `Folders: ${spec.folders.join(", ")}` : "",
    fromTitle ? `Handed off by ${fromTitle}.` : "",
    context.trim(),
    `Work through the agent-team command (${TEAM_BIN} report <json>) and report with worker_done.`,
  ].filter(Boolean).join("\n\n").slice(0, 20_000);
}

/** A pi model as Orca passes it: a bare id one provider lists is completed to that provider; near matches name the choices. */
export async function resolveModel(model: string): Promise<string> {
  const choice = resolvePiModel(model, await orca().piModels());
  if (choice.ok) return choice.model;
  const hint = choice.matches.length ? ` (${choice.error === "ambiguous" ? "one of" : "near"}: ${choice.matches.join(", ")})` : "";
  throw new Error(`pi has no model "${model}"${hint}. Put a provider/id model in the team, such as ${choice.matches[0] ?? "provider/id"}.`);
}

/** A worker's task for Orca: what it is, and that the team's own tools carry its work and its report. */
function specBrief(spec: MemberSpec): string {
  return [spec.instructions.trim(), spec.folders.length ? `Folders: ${spec.folders.join(", ")}` : "", `Work through the agent-team command (${TEAM_BIN} report <json>) and report with worker_done.`].filter(Boolean).join("\n\n").slice(0, 20_000);
}

/**
 * Sends to a member, never interrupting a turn.
 *
 * A chat member goes through Orca's dispatch when it has one: mail reaches a chat at its turn's end, and the dispatch
 * is what Orca wakes it from. A terminal member keeps the plugin's own typed message (idle check, then `send`) even
 * when it has a dispatch. The premise a fallback here would rest on — that a terminal worker only gets a "run
 * orchestration check" notice and never executes the message — does not hold: verified against Orca 1.4,
 * `orchestration send --to dispatch:<id>` to a terminal worker makes a *follow-up* dispatch whose body Orca injects into
 * the agent as a fresh `=== TASK ===` turn, which the worker executes (subject and `--type` are dropped, and each send
 * burns a new task). That is right for a task, not for the messages the plugin sends mid-run (board mentions, verdicts,
 * wake-ups), which a running member reads in its next tool result anyway. Its dispatch still reports the member's end of
 * turn (see onAgentStatus).
 *
 * Without Orca's orchestration (an older Orca) every member takes the plugin's path.
 */
async function sendMember(id: string, text: string, leadId?: string): Promise<boolean> {
  const member = store.member(id);
  const lead = member ? store.lead(member.leadTerminalId) : undefined;
  if (orchestra?.governs(member) && member.leadTerminalId && member.surface === "chat") {
    const sent = await orchestra.send(member.dispatchId, member.leadTerminalId, "Ensemble", text);
    if (sent) {
      noteAgentWorking(id);
      // A follow-up dispatch is the one that now ends this member's turn; keep the earlier one for reference only.
      if (sent.dispatchId !== member.dispatchId) await store.setMember({ ...member, dispatchId: sent.dispatchId });
      return true;
    }
  }
  const workspaceId = lead?.workspaceId ?? null;
  if (!(await isIdleAgent(id, workspaceId))) return false;
  const typed = await orca().send(id, text);
  // Typed into the agent by the plugin: its dispatch speaks of an earlier turn from now on.
  if (typed && orchestra?.holds(member)) Orchestra.sent(member.dispatchId);
  return typed;
}

/** Sends to an idle agent only, so a message never interrupts a turn; returns whether it went in. */
async function sendIfIdle(id: string, text: string): Promise<boolean> {
  if (store.member(id)) return sendMember(id, text);
  const lead = store.lead(id);
  if (lead?.endedAt) return false;
  const workspaceId = lead?.workspaceId ?? null;
  if (!(await isIdleAgent(id, workspaceId))) return false;
  return orca().send(id, text);
}

/** Like sendIfIdle, but gives an agent whose turn just ended a few seconds to report idle. */
async function sendWhenIdle(id: string, text: string, attempts = 8): Promise<boolean> {
  if (store.lead(id)?.endedAt) return false;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await sendIfIdle(id, text)) return true;
    const member = store.member(id);
    const workspaceId = member ? (store.lead(member.leadTerminalId)?.workspaceId ?? null) : (store.lead(id)?.workspaceId ?? null);
    if (!(await agentAlive(id, workspaceId))) return false;
    if (orca().isIdle(id) && !(await orca().terminalAlive(id))) return false;
    await sleep(750);
  }
  return false;
}

/** What a member said last: its report, its Claude transcript, or its screen. */
const reports = new Map<string, string>();
async function lastMessage(id: string): Promise<string | null> {
  const reported = reports.get(id);
  if (reported) {
    reports.delete(id);
    return reported;
  }
  const member = store.member(id);
  const lead = member ? store.lead(member.leadTerminalId) : store.lead(id);
  const sessionId = orca().agents.get(id)?.sessionId ?? null;
  if (lead && sessionId) {
    const transcript = await claudeTranscript(lead.path, sessionId);
    const last = transcript?.filter((message) => message.role === "assistant").at(-1)?.text;
    if (last) return last;
  }
  const screen = lastReplyFromScreen(await orca().readTerminal(id, 300));
  return screen || null;
}

/**
 * Whether an agent's turn that began at `since` has ended, and what it said: from Claude's transcript (its last message
 * ended the turn), null when that can't be told. Orca's "done" alone isn't enough: an agent reports idle while it starts.
 */
async function turnEnded(terminalId: string, since: number): Promise<{ ended: boolean | null; text: string | null }> {
  const member = store.member(terminalId);
  const lead = member ? store.lead(member.leadTerminalId) : store.lead(terminalId);
  const agent = member?.agent ?? lead?.team.lead.agent ?? orca().agents.get(terminalId)?.agent ?? null;
  const sessionId = orca().agents.get(terminalId)?.sessionId ?? (member ? null : lead?.agentSessionId) ?? null;
  if (agent === "claude" && lead) {
    if (!sessionId) return { ended: null, text: null };
    const turn = await claudeTurn(lead.path, sessionId);
    if (turn.found) return { ended: turn.ended && turn.endedAt >= since - 2000, text: turn.text || null };
  }
  return { ended: null, text: null };
}

/** Replaces a finished member's result with its own report, in the member, its delegated task and the flow. */
function amendReport(run: Run, agentId: string, result: string): Run {
  const text = excerpt(result, 4000);
  const index = run.events.map((event) => event.component === "reports" && event.action === "report" && event.from === agentId).lastIndexOf(true);
  return {
    ...run,
    updatedAt: now(),
    members: run.members.map((member) => (member.agentId === agentId ? { ...member, result: text, collected: false } : member)),
    tasks: run.tasks.map((task) => (task.owner === agentId && task.state === "done" && task === [...run.tasks].reverse().find((entry) => entry.owner === agentId && entry.state === "done") ? { ...task, result: text } : task)),
    events: index < 0 ? run.events : run.events.map((event, at) => (at === index ? { ...event, note: excerpt(result.replace(/\s+/g, " "), 160) } : event)),
  };
}

/** A member's turn has ended: its transcript says so, or (no transcript) it worked since its dispatch and went idle. */
async function memberTurnEnded(terminalId: string, member: RunMember): Promise<{ ended: boolean; text: string | null }> {
  const since = Date.parse(member.dispatchedAt);
  const turn = await turnEnded(terminalId, since);
  if (turn.ended !== null) return { ended: turn.ended, text: turn.text };
  const agent = store.member(terminalId)?.agent;
  // Claude without a transcript yet: wait for the next event; other agents: idle after work, past a short start.
  return { ended: agent !== "claude" && workedSince(terminalId, since), text: null };
}

/** Whether an agent was seen working since `since`, past a short start: it also reports idle while it starts. */
function workedSince(terminalId: string, since: number): boolean {
  return (seenWorking.get(terminalId) ?? 0) >= since && Date.now() - since > 15_000;
}

function closeRunForEndedLead(run: Run, stamp: string): Run {
  if (run.status !== "active") return run;
  const note = inLanguage(run.language, "Lead session ended.", "协调器会话已结束。", "協調者工作階段已結束。");
  let next = run;
  for (const member of workingMembers(next)) {
    const report = reports.get(member.agentId);
    reports.delete(member.agentId);
    next = finishMember(next, member.agentId, report !== undefined ? "completed" : "failed", report ?? note, stamp);
  }
  if (next.mode === "team") {
    next = addPost(next, {
      author: "lead",
      agentId: next.leadAgentId,
      kind: "note",
      text: inLanguage(next.language, "Lead session ended; run closed.", "协调器会话已结束，运行已关闭。", "協調者工作階段已結束，執行已關閉。"),
      to: [],
      files: [],
    }, stamp).run;
  }
  return { ...next, status: "closed", claims: [], updatedAt: stamp };
}

const endingLeads = new Set<string>();

/** Ends a lead session and cascade-closes any active runs it led, releasing claims and abandoning dispatches. */
async function endLead(terminalId: string, reason: "user" | "gone" = "user"): Promise<void> {
  if (endingLeads.has(terminalId)) return;
  endingLeads.add(terminalId);
  try {
    await store.load();
    const lead = store.lead(terminalId);
    const stamp = now();
    if (lead && (!lead.endedAt || reason === "user")) await store.patchLead(terminalId, { endedAt: stamp, endReason: reason });
    const active = store.activeRuns().filter((run) => run.leadAgentId === terminalId);
    for (const run of active) {
      await reconcile(run.id, false).catch((error) => console.error(`[ensemble] could not reconcile ${run.id} before closing`, error));
      const closed = await store.mutate(run.id, (current) => {
        // A lead seen again during reconciliation recovers its active run.
        if (reason === "gone" && !store.lead(terminalId)?.endedAt) return current;
        return closeRunForEndedLead(current, stamp);
      });
      if (closed.status !== "closed") continue;
      for (const member of closed.members) {
        const session = store.member(member.agentId);
        if (orchestra?.holds(session)) {
          await orchestra.abandon(session.dispatchId).catch(() => undefined);
          await store.setMember({ ...session, dispatchId: undefined, orcaTaskId: undefined });
        }
      }
    }
  } finally {
    endingLeads.delete(terminalId);
  }
}

/** Closes the lead's active run so a new one can start; refuses while its members still work. */
async function closeActive(leadId: string, lang: PromptLanguage): Promise<string | null> {
  const active = store.leadRun(leadId, true);
  if (!active) return null;
  if (!roundComplete(active) && active.members.length) {
    const working = workingMembers(active).map((member) => member.title).join(", ");
    const modeZh = active.mode === "team" ? "团队" : active.mode === "swarm" ? "蜂群" : "委派";
    const modeHant = active.mode === "team" ? "團隊" : active.mode === "swarm" ? "蜂群" : "委派";
    return inLanguage(
      lang,
      `Run ${active.id} (${active.mode} mode) is still working (${working}). End your turn until it finishes (the plugin tells you), or use ${LEAD_TOOLS.send} to adjust it.`,
      `运行 ${active.id}（${modeZh}模式）还在进行（${working}）。先结束你的回合等它完成（插件会通知你），或用 ${LEAD_TOOLS.send} 调整。`,
      `執行 ${active.id}（${modeHant}模式）還在進行（${working}）。先結束你的回合等它完成（外掛會通知你），或用 ${LEAD_TOOLS.send} 調整。`,
    );
  }
  await store.mutate(active.id, (run) => ({ ...run, status: "closed", claims: [], updatedAt: now() }));
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Moving a run along

const staffing = new Set<string>();
const isStaffing = (runId: string) => [...staffing].some((lock) => lock.startsWith(`${runId}:`));
/** Why a role of a run could not be staffed at its last try, by `<run>:<role>`: for the lead, not only the plugin log (#38). */
const staffFailures = new Map<string, { role: string; message: string }>();
const staffFailuresOf = (runId: string) => [...staffFailures].filter(([lock]) => lock.startsWith(`${runId}:`)).map(([, failure]) => failure);

/** Roles with ready work and no member that the plugin can still staff: known roles, while the run has room. */
function staffableRoles(ctx: LeadContext, run: Run): string[] {
  if (run.members.filter((member) => !member.retired).length >= maxMembersOf(ctx.team)) return [];
  return unstaffedRoles(run).filter((role) => { const spec = roleSpec(ctx, role); return spec !== null && spec.name !== HELPER; });
}

/** Starts a member for each role that has a ready task but no member in the run yet, up to the team's maxMembers. */
async function staff(runId: string): Promise<void> {
  const run = store.get(runId);
  if (!run || run.mode !== "team" || run.status !== "active" || !run.brief || store.lead(run.leadAgentId)?.endedAt) return;
  const roles = unstaffedRoles(run).filter((role) => !staffing.has(`${runId}:${key(role)}`));
  if (!roles.length) return;
  const ctx = await leadContext({ id: run.leadAgentId, workspaceId: run.workspaceId });
  for (const role of roles) {
    const current = store.get(runId)!;
    if (current.status !== "active" || store.lead(current.leadAgentId)?.endedAt) break;
    if (current.members.filter((member) => !member.retired).length >= maxMembersOf(ctx.team)) break;
    const spec = roleSpec(ctx, role);
    if (!spec) continue; // An unknown role: the task stays open, and the lead sees it on the board.
    const lock = `${runId}:${key(spec.name)}`;
    if (staffing.has(lock)) continue;
    staffing.add(lock);
    try {
      const started = await dispatch(ctx, run.leadAgentId, spec, promptsFor(current.language).teamKickoffPrompt(current, current.brief!, rosterOf(ctx, current, [spec]), spec, headerFor(spec, current.language)), current.language);
      const staffed = await store.mutate(runId, (latest) => {
        if (latest.status !== "active" || store.lead(latest.leadAgentId)?.endedAt) return latest;
        // New work after the lead was told the run finished opens a new round, so the lead hears back again.
        const reopened = roundComplete(latest) && latest.notifiedRound >= latest.round ? { ...latest, round: latest.round + 1, rounds: Math.max(latest.rounds, latest.round + 1) } : latest;
        return addPost(upsertMember(reopened, { role: spec.name, agentId: started.agentId, title: started.title, task: "" }, now()), { author: "lead", agentId: run.leadAgentId, kind: "note", text: inLanguage(latest.language, `${memberName({ title: started.title, role: spec.name })} joined the run for its open tasks.`, `${memberName({ title: started.title, role: spec.name }, true)}为它的待办任务加入了运行。`, `${memberName({ title: started.title, role: spec.name }, true)}為它的待辦任務加入了執行。`), to: [], files: [] }, now()).run;
      });
      if (staffed.status !== "active" || store.lead(staffed.leadAgentId)?.endedAt) {
        if (!started.continued) await orca().closeTerminal(started.agentId);
        continue;
      }
      if (!started.continued) await attachWorker(ctx, run.leadAgentId, started, spec, current.language).catch(() => undefined);
      staffFailures.delete(lock);
    } catch (error) {
      console.error(`[ensemble] run ${runId}: could not staff ${role}`, error);
      staffFailures.set(lock, { role: spec.name, message: error instanceof Error ? error.message : String(error) });
    } finally {
      staffing.delete(lock);
    }
  }
}

type Action =
  | { kind: "dispatch"; run: Run; assignments: { taskId: string; agentId: string }[] }
  | { kind: "verdicts"; run: Run; owners: { agentId: string; taskIds: string[]; dispatchedAt: string }[] }
  | { kind: "plans"; taskIds: string[] }
  | { kind: "round"; run: Run }
  | { kind: "remind"; run: Run; owed: { agentId: string; round: boolean; taskIds: string[]; dispatchedAt: string }[] }
  | { kind: "handoff"; handoffs: { seq: number; handoff: Handoff }[] }
  | { kind: "tell"; mail: number; attention: { agentId: string; told: string; previous: string }[] }
  | { kind: "notify"; round: number; previous: number };

/**
 * Runs whose lead is being told something right now, and whether more came up for it meanwhile. One notice goes out at a
 * time: with two, the later one took the posts of the first as told and marked them read though they never went in (#89).
 */
const telling = new Map<string, { more: boolean }>();

/**
 * After a change: staff roles that have work, hand open tasks to idle members, tell the lead about plans waiting for it,
 * start the next team round, or tell an idle lead that its run needs it. Whether to act is decided inside the run's
 * serialized update, so two callers racing (a hook and the sweep's reconcile) never act twice.
 */
function advance(runId: string, depth = 0): Promise<void> {
  return asActor("plugin", () => moveAlong(runId, depth));
}

async function moveAlong(runId: string, depth: number): Promise<void> {
  if (depth > 6) return;
  const live = store.get(runId);
  if (!live || live.status !== "active") return;
  if (store.lead(live.leadAgentId)?.endedAt) return;
  await staff(runId).catch((error) => console.error(`[ensemble] staffing ${runId} failed`, error));
  let action: Action | null = null;
  await store.mutate(runId, (current) => {
    if (current.status !== "active" || store.lead(current.leadAgentId)?.endedAt) return current;
    const step = nextStep(current);
    if (step.kind === "dispatch") {
      const next = assignTasks(current, step.assignments, now());
      action = { kind: "dispatch", run: next, assignments: step.assignments };
      return next;
    }
    if (step.kind === "verdicts") {
      // The owners wait idle for the lead's verdict: they go back to work with it now.
      let next = markVerdictsDelivered(current, step.taskIds, true, now());
      const owners = new Map<string, string[]>();
      for (const id of step.taskIds) {
        const owner = taskOf(current, id)!.owner!;
        owners.set(owner, [...(owners.get(owner) ?? []), id]);
      }
      const stamp = now();
      for (const owner of owners.keys()) next = updateMember(next, owner, { state: "working", collected: false, dispatchedAt: stamp }, stamp);
      action = { kind: "verdicts", run: next, owners: [...owners].map(([agentId, taskIds]) => ({ agentId, taskIds, dispatchedAt: stamp })) };
      return next;
    }
    if (step.kind === "plans") {
      action = { kind: "plans", taskIds: step.taskIds };
      return markPlansNotified(current, step.taskIds, true, now());
    }
    if (step.kind === "remind") {
      // Idle members that still owe work go back to it: the round's prompt that missed them, or a reminder of their task.
      const stamp = now();
      let next = current;
      const owed: { agentId: string; round: boolean; taskIds: string[]; dispatchedAt: string }[] = [];
      for (const agentId of step.agentIds) {
        const member = memberOf(current, agentId)!;
        const round = member.roundOwed === current.round;
        owed.push({ agentId, round, taskIds: heldTasks(current, agentId).map((task) => task.id), dispatchedAt: stamp });
        next = updateMember(next, agentId, { state: "working", collected: false, dispatchedAt: stamp, roundOwed: 0, reminders: round ? member.reminders : member.reminders + 1 }, stamp);
      }
      action = { kind: "remind", run: next, owed };
      return next;
    }
    if (step.kind === "deliver-handoff") {
      // Marked delivered only once the message went in below; the owed marker is kept until then.
      action = { kind: "handoff", handoffs: step.handoffSeqs.map((seq) => ({ seq, handoff: current.handoffs.find((entry) => entry.seq === seq)! })).filter((entry) => entry.handoff) };
      return current;
    }
    if (step.kind === "next-round") {
      const started = startRound(current, now());
      action = { kind: "round", run: started };
      return started;
    }
    if (step.kind === "tell-lead") {
      // The notice on its way doesn't have this yet: it is told once that one went in or was given back.
      const underway = telling.get(runId);
      if (underway) {
        underway.more = true;
        return current;
      }
      // Marked as told before sending, so two callers never send it twice; given back below when it isn't sent.
      const attention = step.attention.map((agentId) => {
        const member = memberOf(current, agentId)!;
        return { agentId, told: member.dispatchedAt, previous: member.attentionTold };
      });
      action = { kind: "tell", mail: step.mail, attention };
      let next: Run = step.mail ? { ...current, leadMailNotified: Math.max(current.leadMailNotified, step.mail) } : current;
      for (const entry of attention) next = updateMember(next, entry.agentId, { attentionTold: entry.told }, now());
      telling.set(runId, { more: false });
      return next;
    }
    if (step.kind === "notify-lead") {
      action = { kind: "notify", round: current.round, previous: current.notifiedRound };
      return { ...current, notifiedRound: current.round };
    }
    return current;
  }).catch(() => undefined);
  const taken = action as Action | null;
  if (!taken) return;
  if (taken.kind === "dispatch") {
    const ctx = await leadContext({ id: taken.run.leadAgentId, workspaceId: taken.run.workspaceId }).catch(() => null);
    for (const { taskId, agentId } of taken.assignments) {
      const member = memberOf(taken.run, agentId);
      const task = taskOf(taken.run, taskId);
      // assignTasks skips an assignment that went stale between planning and applying it.
      if (!member || !task || task.owner !== agentId || task.state !== "doing") continue;
      const spec = ctx ? roleSpec(ctx, member.role) : null;
      const sent = await sendWhenIdle(agentId, promptsFor(taken.run.language).assignmentPrompt(taken.run, task, spec ? headerFor(spec, taken.run.language) : "")).catch(() => false);
      if (sent) continue;
      // The member couldn't take it: the task goes back on the board, and the member is busy (or gone).
      await store.mutate(runId, (current) => releaseTask(current, agentId, task.id, now()).run);
      await notReached(runId, agentId, member.dispatchedAt, { round: false, reminded: false });
    }
    await advance(runId, depth + 1);
    return;
  }
  if (taken.kind === "verdicts") {
    for (const owner of taken.owners) {
      const tasks = owner.taskIds.map((id) => taskOf(taken.run, id)).filter((task): task is BoardTask => !!task);
      const sent = await sendWhenIdle(owner.agentId, promptsFor(taken.run.language).planReviewedPrompt(taken.run, tasks)).catch(() => false);
      if (sent) {
        await store.log(runId, tasks.map((task) => ({ component: "plans", action: "verdict", direction: "out", from: "plugin", to: [owner.agentId], subject: task.id, note: task.plan?.status ?? "" })));
        continue;
      }
      // Not delivered: keep the verdicts for the owner's next tool result, or for when its turn ends.
      await store.mutate(runId, (current) => markVerdictsDelivered(current, owner.taskIds, false, now()));
      await notReached(runId, owner.agentId, owner.dispatchedAt, { round: false, reminded: false });
    }
    await advance(runId, depth + 1);
    return;
  }
  if (taken.kind === "plans") {
    const run = store.get(runId)!;
    const plans = taken.taskIds.map((id) => taskOf(run, id)).filter((task): task is BoardTask => !!task);
    const sent = await sendWhenIdle(run.leadAgentId, plans.map((task) => promptsFor(run.language).planWaitingPrompt(run, task)).join("\n\n---\n\n"), 4).catch(() => false);
    // Not sent (the lead is busy): agent-team wait shows them, and the lead's turn end or the sweep tries again.
    if (!sent) {
      await store.mutate(runId, (current) => markPlansNotified(current, taken.taskIds, false, now()));
    } else {
      const seen = new Set<string>();
      await store.log(runId, plans.flatMap((task) => (seen.has(task.id) ? [] : [{ component: "plans" as const, action: "notify" as const, direction: "out" as const, from: "plugin" as const, to: ["lead"], subject: (seen.add(task.id), task.id), note: excerpt(task.plan?.text, 140) }])));
    }
    return;
  }
  if (taken.kind === "tell") {
    try {
      const run = store.get(runId)!;
      // Everything the lead hasn't been given, not only what is new since the last notice: that one may not have gone in.
      const mail = leadInbox(run).filter((post) => post.seq <= taken.mail);
      const attention = taken.attention.map((entry) => memberOf(run, entry.agentId)).filter((member): member is RunMember => !!member);
      const sent = mail.length || attention.length ? await sendWhenIdle(run.leadAgentId, promptsFor(run.language).leadAttentionPrompt(run, mail, attention), 4).catch(() => false) : true;
      if (sent) {
        await store.mutate(runId, (current) => (mail.length ? markInbox(current, "lead", mail.at(-1)!.seq, now()) : current));
        if (mail.length || attention.length) await store.log(runId, [{ component: run.mode === "delegation" ? "reports" : "board", action: "notify", direction: "out", from: "plugin", to: ["lead"], subject: mail.length ? `#${mail.at(-1)!.seq}` : "attention", note: excerpt([...mail.map((post) => post.text), ...attention.map((member) => `${member.title}: needs the user`)].join(" · "), 140) }]);
      } else {
        // The lead is busy: give the notice back, so its turn end or the sweep sends it (mail also rides its command output).
        await store.mutate(runId, (current) => {
          let back: Run = { ...current, leadMailNotified: current.leadInboxSeq };
          for (const entry of taken.attention) if (memberOf(back, entry.agentId)?.attentionTold === entry.told) back = updateMember(back, entry.agentId, { attentionTold: entry.previous }, now());
          return back;
        });
      }
    } finally {
      const { more } = telling.get(runId)!;
      telling.delete(runId);
      // Not awaited: the caller is often a member's command, which has nothing to do with what came up meanwhile.
      if (more) void advance(runId).catch((error) => console.error(`[ensemble] telling the lead of ${runId}`, error));
    }
    return;
  }
  if (taken.kind === "round") {
    for (const member of taken.run.members.filter((entry) => entry.state === "working")) {
      const sent = await sendWhenIdle(member.agentId, promptsFor(taken.run.language).teamRoundPrompt(taken.run, member.readSeq)).catch(() => false);
      if (sent) continue;
      // Busy in a turn of its own: it gets the round's prompt once that turn ends. Gone: it fails.
      await notReached(runId, member.agentId, member.dispatchedAt, { round: true, reminded: false });
    }
    await advance(runId, depth + 1);
    return;
  }
  if (taken.kind === "remind") {
    const prompts = promptsFor(taken.run.language);
    for (const entry of taken.owed) {
      const member = memberOf(taken.run, entry.agentId);
      const tasks = entry.taskIds.map((id) => taskOf(taken.run, id)).filter((task): task is BoardTask => !!task);
      // A swarm member that stopped while holding work handed to it still owes that handoff.
      const handoffs = taken.run.mode === "swarm" ? owedHandoffs(taken.run, entry.agentId) : [];
      if (!member || (!entry.round && !tasks.length && !handoffs.length)) continue;
      const text = entry.round
        ? prompts.teamRoundPrompt(taken.run, member.readSeq)
        : handoffs.length
          ? prompts.swarmReminderPrompt(taken.run, handoffs)
          : prompts.taskReminderPrompt(taken.run, tasks);
      const sent = await sendWhenIdle(entry.agentId, text).catch(() => false);
      if (sent) {
        const logged = entry.round
          ? []
          : handoffs.length
            ? handoffs.map((handoff) => ({ component: "handoffs" as const, action: "notify" as const, direction: "out" as const, from: "plugin" as const, to: [entry.agentId], subject: `H${handoff.seq}`, note: "" }))
            : tasks.map((task) => ({ component: "tasks" as const, action: "notify" as const, direction: "out" as const, from: "plugin" as const, to: [entry.agentId], subject: task.id, note: "" }));
        await store.log(runId, logged);
        continue;
      }
      await notReached(runId, entry.agentId, entry.dispatchedAt, { round: entry.round, reminded: !entry.round });
    }
    await advance(runId, depth + 1);
    return;
  }
  const run = store.get(runId)!;
  if (taken.kind === "handoff") {
    const P = promptsFor(run.language);
    let deliveredAny = false;
    for (const { seq, handoff } of taken.handoffs) {
      const receiver = run.members.find((entry) => entry.agentId === handoff.to);
      const task = handoff.taskId ? taskOf(run, handoff.taskId) : null;
      const fromMember = run.members.find((entry) => entry.agentId === handoff.from);
      const fromTitle = fromMember?.title ?? handoff.from;
      const msg = P.handoffPrompt(run, fromTitle, task?.title ?? null, handoff.context);
      const ctx = await leadContext({ id: run.leadAgentId, workspaceId: run.workspaceId }).catch(() => null);
      const spec = ctx ? roleSpec(ctx, receiver?.role ?? handoff.to) : null;
      let delivered = false;
      let agentId = receiver?.agentId ?? "";
      let startedTitle: string | null = null;
      // A live receiver takes the note when idle; a busy one keeps it queued for its turn end. Only a role with no
      // usable member gets a new member started with it.
      const usable = receiver && !receiver.retired && receiver.state !== "failed";
      if (usable) delivered = await sendWhenIdle(receiver.agentId, msg).catch(() => false);
      if (!delivered && !usable && spec) {
        const started = await dispatch(ctx!, run.leadAgentId, spec, msg, run.language).catch(() => null);
        if (started) {
          agentId = started.agentId;
          startedTitle = started.title;
          delivered = true;
        }
      }
      if (delivered) {
        deliveredAny = true;
        await store.mutate(runId, (current) => {
          const withMember = memberOf(current, agentId) ? current : upsertMember(current, { role: spec!.name, agentId, title: startedTitle ?? spec!.name, task: "" }, now());
          const woken = updateMember(withMember, agentId, { state: "working", collected: false, dispatchedAt: now(), reminders: 0 }, now());
          return resolveHandoff(woken, seq, agentId, now());
        });
        await store.log(runId, [{ component: "handoffs" as const, action: "handoff" as const, direction: "out" as const, from: "plugin" as const, to: [agentId], subject: `H${seq}`, note: "" }]);
      }
    }
    // Nothing went in (the receiver is busy): its turn end or the sweep delivers it then.
    if (deliveredAny) await advance(runId, depth + 1);
    return;
  }
  const sent = await sendWhenIdle(run.leadAgentId, promptsFor(run.language).leadNoticePrompt(run), 4).catch(() => false);
  // Not sent (the lead is busy): give the notice back, so the lead's turn end or the sweep sends it.
  if (!sent) await store.mutate(runId, (current) => (current.notifiedRound === taken.round ? { ...current, notifiedRound: taken.previous } : current));
  else await store.log(runId, [{ component: run.mode === "team" ? "tasks" : run.mode === "swarm" ? "handoffs" : "reports", action: "notify", direction: "out", from: "plugin", to: ["lead"], subject: run.mode === "team" ? String(taken.round) : run.mode === "swarm" ? (runFinished(run) ? "all results returned" : "not finished") : `batch ${taken.round}`, note: "" }]);
}

/**
 * A prompt the plugin had for a member didn't go in. A member whose agent is alive is busy in a turn of its own (a
 * background command woke it, or it went on by itself): it stays at work, and the end of that turn brings it back. It
 * then still gets the round's prompt (`round`), and a reminder that didn't reach it isn't counted (`reminded`). A member
 * whose agent is gone fails, and its tasks go back on the board.
 */
async function notReached(runId: string, agentId: string, dispatchedAt: string, missed: { round: boolean; reminded: boolean }): Promise<void> {
  const run = store.get(runId);
  const alive = await agentAlive(agentId, run ? (store.lead(run.leadAgentId)?.workspaceId ?? null) : null).catch(() => false);
  if (!alive) logGone(runId, agentId, dispatchedAt, "its work goes back to the board");
  await store.mutate(runId, (current) => {
    const member = memberOf(current, agentId);
    if (!member || member.dispatchedAt !== dispatchedAt || member.state !== "working") return current;
    if (!alive) return finishMember(current, agentId, "failed", GONE_NOTE, now());
    const patch: Partial<RunMember> = {};
    if (missed.round) patch.roundOwed = current.round;
    if (missed.reminded) patch.reminders = Math.max(0, member.reminders - 1);
    return Object.keys(patch).length ? updateMember(current, agentId, patch, now()) : current;
  });
}

/**
 * Finishes a member only if it is still on the work it had when the caller looked, and was given that work well before
 * the turn ended, so a late event for an earlier turn can't end newer work. A real turn takes longer than the margin; a
 * turn that really was shorter is caught up by reconcile.
 */
const DISPATCH_MARGIN_MS = 3000;
/**
 * Finishes a member's current turn. When it did finish and Orca's orchestration holds a dispatch for it, that dispatch
 * is abandoned: the plugin ended the turn from the member's own report, so Orca would otherwise keep the worker open and
 * escalate "stopped without reporting" to the lead. Abandoning fences the dispatch and leaves the agent running, ready
 * for the next task.
 */
async function finishIfCurrent(runId: string, seen: RunMember, endedAt: number, outcome: "completed" | "failed" | "canceled", message: string | null): Promise<Run> {
  const after = await store.mutate(runId, (current) => {
    const member = memberOf(current, seen.agentId);
    if (!member || (member.state !== "working" && member.state !== "attention") || member.dispatchedAt !== seen.dispatchedAt) return current;
    if (Date.parse(member.dispatchedAt) > endedAt - DISPATCH_MARGIN_MS) return current;
    return finishMember(current, seen.agentId, outcome, message, now());
  });
  const session = store.member(seen.agentId);
  const finished = memberOf(after, seen.agentId)?.state !== "working" && memberOf(after, seen.agentId)?.state !== "attention";
  if (finished && orchestra?.holds(session)) {
    await orchestra.abandon(session.dispatchId).catch(() => undefined);
    await store.setMember({ ...session, dispatchId: undefined });
  }
  return after;
}

/** A member's result when its agent stopped or its terminal was closed before it reported. */
const GONE_NOTE = "(the member's agent stopped or its terminal was closed)";
const PLANNER_GONE_NOTE = "Planner terminal closed before finishing.";

/** How long ago `since` was, as `42 s` or `9.8 min`. */
export function workedFor(since: string, at: number = Date.now()): string {
  const ms = Math.max(0, at - Date.parse(since));
  if (!Number.isFinite(ms)) return "an unknown time";
  return ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${(ms / 60_000).toFixed(1)} min`;
}

/**
 * A line in the plugin's log for a member found gone: how long it had worked on its current work, and what Orca last
 * said of its terminal. A terminal can vanish with no record of why in Orca's own logs (#32); this at least dates it.
 */
function logGone(runId: string, agentId: string, dispatchedAt: string, consequence: string): void {
  const why = orca().goneReason(agentId);
  console.error(`[ensemble] run ${runId}: ${agentId} is gone after ${workedFor(dispatchedAt)} of work${why ? ` (${why})` : ""}; ${consequence}`);
}

/**
 * What a member's ended turn left: its own report, its transcript's last message, or its screen. A member that went
 * idle because its terminal closed did no turn: what is left on its screen (a welcome, the agent's exit summary) is no
 * report, and the member failed.
 */
async function turnResult(agentId: string, text: string | null): Promise<{ gone: boolean; message: string | null }> {
  const reported = reports.get(agentId);
  reports.delete(agentId);
  if (reported) return { gone: false, message: reported };
  if (text) return { gone: false, message: text };
  if (!(await orca().terminalAlive(agentId))) return { gone: true, message: GONE_NOTE };
  return { gone: false, message: await lastMessage(agentId) };
}

/** Catches up members whose lifecycle events were missed, for example while the plugin reloaded. */
async function reconcile(runId: string, advanceRun = true): Promise<void> {
  const run = store.get(runId);
  if (!run || run.status !== "active") return;

  const workspaceId = store.lead(run.leadAgentId)?.workspaceId ?? null;
  if (workingMembers(run).length) await refreshAgents(workspaceId);
  for (const member of workingMembers(run)) {
    if (Date.now() - Date.parse(member.dispatchedAt) < 30_000) continue;
    // Orca's orchestration supervises the member: the dispatch's state is the answer, not the agent's screen — as long
    // as its dispatch still speaks of the work it is on (the plugin types work into terminal members itself).
    const session = store.member(member.agentId);
    if (orchestra?.governs(session) && session.dispatchId) {
      const dispatch = Orchestra.informative(await orchestra.show(session.dispatchId));
      if (dispatch) {
        const settled = Orchestra.settled(dispatch);
        if (settled.settled) {
          const message = reports.get(member.agentId) ?? (await lastMessage(member.agentId));
          reports.delete(member.agentId);
          await finishIfCurrent(runId, member, Date.now(), outcomeOf(dispatch), message);
          continue;
        }
        // A dispatch only settles through worker_done or a stop: a member that reports with its own tool, ends a
        // wake-up turn, or loses its agent leaves it open. The agent is then the better witness.
        const gone = /exit|unverifi/i.test(dispatch.liveness ?? "");
        const stale = Date.now() - Date.parse(member.dispatchedAt) > 600_000;
        if (gone || stale) {
          if (!(await agentAlive(member.agentId, workspaceId))) {
            logGone(runId, member.agentId, member.dispatchedAt, "the member fails");
            await finishIfCurrent(runId, member, Date.now(), "failed", GONE_NOTE);
            continue;
          }
          const state = orca().stateOf(member.agentId);
          const turn = await memberTurnEnded(member.agentId, member);
          const ended = state === "done" || state === "waiting" ? turn.ended || stale : turn.ended;
          if (ended) {
            const message = reports.get(member.agentId) ?? turn.text ?? (await lastMessage(member.agentId));
            reports.delete(member.agentId);
            await finishIfCurrent(runId, member, Date.now(), "completed", message);
            continue;
          }
        }
        // Orca's own "waiting on a human" is attention; a plain wait for input is not.
        const waiting = /attention|blocked|waitingOnHuman|permission/i.test(dispatch.activity ?? "");
        await store.mutate(runId, (current) => {
          const live = memberOf(current, member.agentId);
          if (!live || (live.state !== "working" && live.state !== "attention")) return current;
          const next = waiting ? "attention" : "working";
          return live.state === next ? current : updateMember(current, member.agentId, { state: next }, now());
        });
        continue;
      }
    }
    if (!(await agentAlive(member.agentId, workspaceId))) {
      logGone(runId, member.agentId, member.dispatchedAt, "the member fails");
      await finishIfCurrent(runId, member, Date.now(), "failed", GONE_NOTE);
      continue;
    }
    const state = orca().stateOf(member.agentId);
    const since = Date.parse(member.dispatchedAt);
    const finishTurn = async (text: string | null) => {
      const result = await turnResult(member.agentId, text);
      if (result.gone) logGone(runId, member.agentId, member.dispatchedAt, "the member fails");
      await finishIfCurrent(runId, member, Date.now(), result.gone ? "failed" : "completed", result.message);
    };
    if (state === "blocked") {
      if (member.state !== "attention") await store.mutate(runId, (current) => (memberOf(current, member.agentId)?.state === "working" ? updateMember(current, member.agentId, { state: "attention" }, now()) : current));
    } else if (state === "done" || state === "waiting") {
      // Its turn ended, or it has been idle for long enough that it never will, or (no "working" seen) since its terminal fell silent.
      const turn = await memberTurnEnded(member.agentId, member);
      if (turn.ended || Date.now() - since > 600_000 || (await quietMember(member.agentId, since))) await finishTurn(turn.text);
    } else if (member.state === "working" && (await quietMember(member.agentId, since))) {
      // Orca says "working", or nothing, but its terminal has been silent: Orca missed a short turn and its end (#37).
      orca().noteIdle(member.agentId);
      await finishTurn(null);
    } else if (member.state === "attention") {
      await store.mutate(runId, (current) => (memberOf(current, member.agentId)?.state === "attention" ? updateMember(current, member.agentId, { state: "working" }, now()) : current));
    }
  }
  if (advanceRun) await advance(runId);
}

/** What a member's finished turn comes to, from Orca's dispatch when that says it, else from the agent's own status. */
function outcomeOf(dispatch: { state: string } | null, mainAgent?: { outcome?: string }): "completed" | "failed" | "canceled" {
  return dispatch ? Orchestra.settled(dispatch).outcome : mainAgent?.outcome === "failure" ? "failed" : mainAgent?.outcome === "cancellation" || mainAgent?.outcome === "interruption" ? "canceled" : "completed";
}

/** An agent's status changed: a member's turn ended or it needs attention; a lead's turn ended. */
export async function onAgentStatus(payload: { terminalId?: string; state: string; sessionId?: string; mainAgent?: { outcome?: string } }): Promise<void> {
  const terminalId = payload.terminalId;
  if (!terminalId) return;
  await store.load();
  if (payload.state === "working") seenWorking.set(terminalId, Date.now());
  const lead = store.lead(terminalId);
  if (lead?.endedAt && lead.endReason !== "user") await store.patchLead(terminalId, { endedAt: null, endReason: undefined });
  if (lead && payload.sessionId && lead.agentSessionId !== payload.sessionId) await store.patchLead(terminalId, { agentSessionId: payload.sessionId });
  const run = store.memberRun(terminalId);
  const member = run ? memberOf(run, terminalId) : undefined;
  if (run && member) {
    if (payload.state === "blocked" && member.state === "working") {
      await store.mutate(run.id, (current) => updateMember(current, terminalId, { state: "attention" }, now()));
      // The lead isn't waiting in a command: wake it, so it can tell the user who waits for them.
      void advance(run.id).catch((error) => console.error(`[ensemble] attention in ${run.id}`, error));
    }
    if (payload.state === "working" && member.state === "attention") await store.mutate(run.id, (current) => updateMember(current, terminalId, { state: "working" }, now()));
    if (payload.state === "done" && (member.state === "working" || member.state === "attention")) {
      // Orca's orchestration supervises the member: its dispatch is what says the work is over and how it ended, and
      // the agent's screen is only a heuristic next to it. A dispatch that can't be read leaves the plugin's reading.
      const session = store.member(terminalId);
      let dispatch: Awaited<ReturnType<Orchestra["show"]>> = null;
      if (orchestra?.governs(session)) dispatch = Orchestra.informative(await orchestra.show(session.dispatchId));
      if (dispatch) {
        // Settled: Orca knows the turn is over. Open: the agent went idle without a worker_done (it reported through
        // its own tool, or the turn was a wake-up), which is not proof of anything by itself — the sweep decides, and
        // finishes the member once its agent is idle.
        if (Orchestra.settled(dispatch).settled) {
          const message = reports.get(terminalId) ?? (await lastMessage(terminalId));
          reports.delete(terminalId);
          await finishIfCurrent(run.id, member, Date.now(), outcomeOf(dispatch, payload.mainAgent), message);
          await advance(run.id);
        } else if (reports.has(terminalId)) {
          // The member's own report is in: that is its result, whatever Orca's dispatch says.
          const message = reports.get(terminalId)!;
          reports.delete(terminalId);
          await finishIfCurrent(run.id, member, Date.now(), "completed", message);
          await advance(run.id);
        }
      } else {
        const turn = await memberTurnEnded(terminalId, member);
        if (turn.ended) {
          const result = await turnResult(terminalId, turn.text);
          if (result.gone) logGone(run.id, terminalId, member.dispatchedAt, "the member fails");
          await finishIfCurrent(run.id, member, Date.now(), result.gone ? "failed" : outcomeOf(null, payload.mainAgent), result.message);
          await advance(run.id);
        }
      }
    }
  }
  const planner = store.planner(terminalId);
  if (planner && planner.status === "planning" && payload.state === "done") await finishPlanner(terminalId);
  if (lead && !lead.endedAt && payload.state === "done") {
    // A delegation lead that collected every report of a batch ends its turn with the batch's summary.
    // The transcript may trail the status by a moment: try again shortly.
    for (const delay of [0, 1500, 4000, 9000]) {
      if (delay) await sleep(delay);
      if (await trySummarize(terminalId)) break;
    }
    const led = store.leadRun(terminalId, true);
    if (led) await advance(led.id);
  }
}

/** Marks planner jobs whose terminal is gone as failed: called by the worker's liveness loop, twice in a row. */
export async function reapGonePlanners(store: Store, adapter: OrcaAdapter, missing: Set<string>): Promise<void> {
  const seenRecently = (id: string) => Date.now() - (adapter.agents.get(id)?.at ?? 0) < 120_000;
  for (const job of store.planners().filter((entry) => entry.status === "planning")) {
    if (seenRecently(job.terminalId) || (await adapter.terminalAlive(job.terminalId).catch(() => true))) {
      missing.delete(job.terminalId);
      continue;
    }
    if (missing.has(job.terminalId)) {
      await store.setPlanner({ ...job, status: "failed", errors: [PLANNER_GONE_NOTE], endedAt: now() });
      missing.delete(job.terminalId);
    } else missing.add(job.terminalId);
  }
  for (const id of missing) if (store.planner(id)?.status !== "planning") missing.delete(id);
}

/** A planner's turn ended: check the team file it wrote, and open it in the team editor. */
async function finishPlanner(terminalId: string): Promise<void> {
  const job = store.planner(terminalId);
  if (!job || job.status !== "planning") return;
  const since = Date.parse(job.startedAt);
  for (const delay of [0, 1500, 4000]) {
    if (delay) await sleep(delay);
    const turn = await claudeTurn(job.root, orca().agents.get(terminalId)?.sessionId ?? null);
    if (turn.found && !(turn.ended && turn.endedAt >= since)) continue;
    const parsed = parseTeam(await readFile(join(job.root, job.file), "utf8").catch(() => ""));
    // Without a transcript, a missing or broken file says the planner failed only once it has worked: an agent that is
    // still starting reports idle too, before it has written anything (#64). Its turn's end checks the file again.
    if (!turn.found && !parsed.ok && !workedSince(terminalId, since)) continue;
    await store.setPlanner({ ...job, status: parsed.ok ? "done" : "failed", errors: parsed.ok ? [] : parsed.errors, endedAt: now() });
    if (parsed.ok) {
      const workspaces = await orca().listWorkspaces().catch(() => []);
      const row = workspaces.find((entry) => entry.path === job.root);
      if (row) await orca().openFile(row.id, job.file).catch(() => undefined);
      await orca().notify("[MC] Ensemble", `${job.file}`);
    }
    return;
  }
}

/** Records a lead's last reply as its run's summary, once its turn ended after the results were collected. */
async function trySummarize(leadId: string): Promise<boolean> {
  const newest = store.leadRun(leadId, false);
  if (!newest) return true;
  if (newest.mode === "swarm") {
    if (newest.handoffs.some((handoff) => handoff.kind === "summary")) return true;
    const returned = newest.handoffs.filter((handoff) => handoff.kind === "return");
    if (!returned.length) return true;
    // The lead sums up once the run is finished and it has collected the results with agent-team wait: before that,
    // its last reply is the kickoff or a mid-run message, not the summary.
    const owners = new Set(returned.map((handoff) => handoff.from));
    const collected = newest.members.filter((member) => owners.has(member.agentId));
    if (!runFinished(newest) || !collected.length || !collected.every((member) => member.collected)) return false;
    const since = newest.leadCollectedAt ? Date.parse(newest.leadCollectedAt) : Date.parse(returned.at(-1)!.at);
    const turn = await turnEnded(leadId, since);
    const summary = turn.ended === true ? turn.text : turn.ended === null && orca().isIdle(leadId) ? await lastMessage(leadId) : null;
    if (!summary) return false;
    await asActor("lead", () => store.mutate(newest.id, (current) => summarizeSwarm(current, summary, now())));
    return true;
  }
  const batch = batchToSummarize(newest);
  if (!batch) return true;
  const collected = newest.events.filter((event) => event.component === "reports" && event.action === "collect").at(-1)?.at;
  const turn = await turnEnded(leadId, collected ? Date.parse(collected) : Date.parse(batch.at));
  const summary = turn.ended === true ? turn.text : turn.ended === null && orca().isIdle(leadId) ? await lastMessage(leadId) : null;
  if (!summary) return false;
  await asActor("lead", () => store.mutate(newest.id, (current) => summarizeBatch(current, summary, now())));
  return true;
}

/** Moves every active run along every minute, so a notice the lead was too busy for, or a missed event, is caught up. */
let sweeping: ReturnType<typeof setInterval> | null = null;
export function startSweep(): () => void {
  if (!sweeping) {
    sweeping = setInterval(() => {
      for (const run of store.activeRuns()) void reconcile(run.id).catch((error) => orca().orca.log(`sweep of ${run.id} failed: ${String(error)}`));
      for (const lead of store.leads().filter((entry) => !entry.endedAt && orca().isIdle(entry.terminalId))) void trySummarize(lead.terminalId).catch(() => undefined);
    }, 30_000);
    sweeping.unref?.();
  }
  return () => {
    if (sweeping) clearInterval(sweeping);
    sweeping = null;
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Mail: messages addressed to an agent arrive with its next team tool result, so they reach it mid-turn without an
// interruption; an idle recipient is also woken (see agent-team post).

/** Appends the lead's unread messages and the plans waiting for it to a tool result. */
async function withLeadMail(leadId: string, result: Result, lang: PromptLanguage): Promise<Result> {
  const run = store.leadRun(leadId, false);
  if (!run || (run.mode !== "team" && run.mode !== "swarm")) return result;
  const mail = leadInbox(run);
  const plans = pendingPlans(run);
  if (!mail.length && !plans.length) return result;
  if (mail.length) await store.mutate(run.id, (current) => markInbox(current, "lead", mail.at(-1)!.seq, now()));
  const extra = [
    inboxText(mail, lang),
    plans.length
      ? `${inLanguage(lang, `📝 Plans waiting for your approval (${LEAD_TOOLS.tasks}, review):`, `📝 等你审批的计划（${LEAD_TOOLS.tasks}，review）：`, `📝 等你審核的計畫（${LEAD_TOOLS.tasks}，review）：`)}\n${plans.map((task) => `- ${task.id} "${task.title}" ${inLanguage(lang, "by", "提交者", "提交者")} ${task.ownerTitle}: ${excerpt(task.plan!.text, 400)}`).join("\n")}`
      : "",
  ].filter(Boolean).join("\n\n");
  return { ...result, text: `${result.text ?? ""}\n\n${extra}` };
}

/** Appends the member's unread messages, and the lead's verdicts on its plans, to a tool result. */
async function withMail(runId: string, agentId: string, result: Result): Promise<Result> {
  const run = store.get(runId);
  if (!run) return result;
  const mail = inboxOf(run, agentId);
  const verdicts = undeliveredVerdicts(run).filter((task) => task.owner === agentId);
  if (!mail.length && !verdicts.length) return result;
  await store.mutate(runId, (current) => {
    const read = mail.length ? markInbox(current, agentId, mail.at(-1)!.seq, now()) : current;
    const delivered = verdicts.length ? markVerdictsDelivered(read, verdicts.map((task) => task.id), true, now()) : read;
    return logEvents(delivered, verdicts.map((task) => ({ component: "plans", action: "verdict", direction: "out", from: "plugin", to: [agentId], subject: task.id, note: task.plan?.status ?? "" })), now());
  });
  const P = promptsFor(run.language);
  const heading = inLanguage(run.language, "🧾 The lead decided on your plans:", "🧾 协调器对你的计划作出了决定：", "🧾 協調者對你的計畫作出了決定：");
  const extra = [inboxText(mail, run.language), verdicts.length ? `${heading}\n${verdicts.map((task) => `- ${P.verdictLine(task)}`).join("\n")}` : ""].filter(Boolean).join("\n\n");
  return { ...result, text: `${result.text ?? ""}\n\n${extra}` };
}

/** In auto mode, the first run fixes the session's mode for good. */
async function lockIfAuto(ctx: LeadContext, leadId: string, mode: CollabMode): Promise<void> {
  if (ctx.effective === "auto" && !ctx.locked) await store.lockSession(leadId, mode);
}

/** Mirrors a delegated task on the run's task board, owned by its member, so the dashboard shows it. */
function mirrorTask(run: Run, role: string, agentId: string, title: string, task: string): Run {
  const result = addTasks(run, [{ title: excerpt(task.split("\n").find((line) => line.trim()) ?? task, 80), detail: task, role }], "lead", now());
  const id = result.added[0]?.id;
  const mirrored = { ...result.run, tasks: result.run.tasks.map((entry) => (entry.id === id ? { ...entry, state: "doing" as const, owner: agentId, ownerTitle: title } : entry)) };
  return id ? attachPacket(mirrored, id) : mirrored;
}

/** A sub-agent's context in a delegation run: started for the packet, or an idle member continued with what it already knows. */
function contextEvent(agentId: string, spec: MemberSpec, continued: boolean, note = ""): NewEvent {
  return { component: "contexts", action: continued ? "continue" : "start", direction: "out", from: "plugin", to: [agentId], subject: spec.name, note: note || runtimeLabel(spec) };
}

function leadTeamRun(leadId: string): Run | undefined {
  const run = store.leadRun(leadId, false);
  return run && (run.mode === "team" || run.mode === "swarm") ? run : undefined;
}

/** The plugin is about to act on its own (hand out a task, start a round), so a wait shouldn't stop yet. */
function nextStepPending(run: Run): boolean {
  const step = nextStep(run);
  return step.kind === "dispatch" || step.kind === "verdicts" || step.kind === "next-round" || step.kind === "deliver-handoff";
}

/** The caller's team run; a member that is idle in the run's view but calls a tool is in a turn, so it is marked working. */
async function memberTeamRun(agentId: string): Promise<{ run: Run; member: RunMember } | null> {
  const found = store.memberRun(agentId);
  const seen = found ? memberOf(found, agentId) : undefined;
  if (!found || !seen || (found.mode !== "team" && found.mode !== "swarm")) return null;
  const run = seen.state === "done" && !seen.retired ? await store.mutate(found.id, (current) => touchMember(current, agentId, now())) : found;
  return { run, member: memberOf(run, agentId)! };
}

/** Roles in one batch whose folders overlap, which then edit the same files at the same time. */
function overlappingRoles(specs: readonly MemberSpec[]): [string, string][] {
  const pairs: [string, string][] = [];
  for (let i = 0; i < specs.length; i += 1) {
    for (let j = i + 1; j < specs.length; j += 1) {
      const a = specs[i]!;
      const b = specs[j]!;
      const left = a.folders.length ? a.folders : [""];
      const right = b.folders.length ? b.folders : [""];
      if (left.some((x) => right.some((y) => pathsOverlap(x, y)))) pairs.push([a.name, b.name]);
    }
  }
  return pairs;
}

/**
 * The team tools in one language: descriptions, parameter notes and every result an agent reads. An agent gets the set
 * of its language (its LANGUAGE_LABEL), so a Chinese team works and replies in Chinese.
 */
function buildTools(lang: PromptLanguage): { lead: ToolDef[]; member: ToolDef[] } {
  const zh = isChinese(lang);
  const tr = (en: string, zh: string, zhHant: string) => inLanguage(lang, en, zh, zhHant);
  const P = promptsFor(lang);
  const L = LEAD_TOOLS;
  const leadMail = (leadId: string, result: Result) => withLeadMail(leadId, result, lang);
  const modeName = (mode: TeamMode) => inLanguage(lang, mode, ({ auto: "自动", team: "团队", delegation: "委派", swarm: "蜂群", none: "无" } as const)[mode], ({ auto: "自動", team: "團隊", delegation: "委派", swarm: "蜂群", none: "無" } as const)[mode]);

  const MODE_HINT: Record<TeamMode, string> = inLanguage(lang, {
        auto: `Pick per request: team mode (intake with the user, ${L.brief}, confirmation, ${L.kickoff}), delegation mode (${L.delegate}) or swarm mode (agree a goal with the user, ${L.brief}, confirm, then ${L.kickoff} with one entry member). The first run you start fixes the session to that mode.`,
        team: `Team mode: agree a brief and a task plan with the user first (${L.brief}), then ${L.kickoff}. ${L.delegate} is refused.`,
        delegation: `Delegation mode: split the request and run ${L.delegate}. ${L.kickoff} is refused.`,
        swarm: `Swarm mode: agree a goal and success criteria with the user first (${L.brief}), then ${L.kickoff} naming one entry member (entryRole). From then on members hand work to each other and report back to you; ${L.delegate} is refused.`,
        none: `No collaboration: do the work yourself and start no members. ${L.delegate} and ${L.kickoff} are refused.`,
      }, {
        auto: `按需求选择：团队模式（先与用户对接需求，${L.brief}，用户确认后 ${L.kickoff}）、委派模式（${L.delegate}）或蜂群模式（先与用户对接目标，${L.brief}，确认后 ${L.kickoff} 指定一个入口成员）。第一次启动运行后，本会话就固定为那个模式。`,
        team: `团队模式：先和用户确定需求简报与任务计划（${L.brief}），再 ${L.kickoff}。${L.delegate} 会被拒绝。`,
        delegation: `委派模式：拆分需求后运行 ${L.delegate}。${L.kickoff} 会被拒绝。`,
        swarm: `蜂群模式：先和用户商定目标与成功标准（${L.brief}），确认后运行 ${L.kickoff} 并指定一个入口成员（entryRole），之后成员之间自主交接，汇总后交回给你。${L.delegate} 会被拒绝。`,
        none: `无协作：你自己完成工作，不启动任何成员。${L.delegate} 和 ${L.kickoff} 会被拒绝。`,
      }, {
        auto: `按需求選擇：團隊模式（先與使用者釐清需求，${L.brief}，使用者確認後 ${L.kickoff}）、委派模式（${L.delegate}）或蜂群模式（先與使用者釐清目標，${L.brief}，確認後 ${L.kickoff} 指定一個入口成員）。第一次啟動執行後，本工作階段就固定為那個模式。`,
        team: `團隊模式：先和使用者確定需求簡報與任務計畫（${L.brief}），再 ${L.kickoff}。${L.delegate} 會被拒絕。`,
        delegation: `委派模式：拆分需求後執行 ${L.delegate}。${L.kickoff} 會被拒絕。`,
        swarm: `蜂群模式：先和使用者議定目標與成功標準（${L.brief}），確認後執行 ${L.kickoff} 並指定一個入口成員（entryRole），之後成員之間自主交接，彙整後交回給你。${L.delegate} 會被拒絕。`,
        none: `無協作：你自己完成工作，不啟動任何成員。${L.delegate} 和 ${L.kickoff} 會被拒絕。`,
      });

  const refusal = (ctx: LeadContext): string => {
    if (ctx.locked) {
      return tr(
        `This session is locked to ${ctx.locked} mode: in auto mode, the first run fixed it for the whole session. ${MODE_HINT[ctx.locked]} Only resetting the session changes it.`,
        `本会话已锁定为${modeName(ctx.locked)}模式：自动模式下第一次运行就固定了整个会话的模式。${MODE_HINT[ctx.locked]} 只有重置会话才能更改。`,
        `本工作階段已鎖定為${modeName(ctx.locked)}模式：自動模式下第一次執行就固定了整個工作階段的模式。${MODE_HINT[ctx.locked]} 只有重設工作階段才能更改。`,
      );
    }
    const how = ctx.override ? tr("The user switched this session to it", "用户为本会话切换到了该模式", "使用者為本工作階段切換到了該模式") : tr("The team file sets it", "来自团队文件", "來自團隊檔案");
    return tr(
      `This session is in ${ctx.effective} mode (${how}). ${MODE_HINT[ctx.effective]} The user can switch the mode with the "Mode" button on your chat's composer.`,
      `本会话处于${modeName(ctx.effective)}模式（${how}）。${MODE_HINT[ctx.effective]} 用户可以用对话输入框旁的「模式」按钮切换。`,
      `本工作階段處於${modeName(ctx.effective)}模式（${how}）。${MODE_HINT[ctx.effective]} 使用者可以用對話輸入框旁的「模式」按鈕切換。`,
    );
  };

  const hint = (ctx: LeadContext): string => {
    const fixed = ctx.team.roles.map((role) => role.name);
    const formed = ctx.sessionRoles.map((role) => role.name);
    return [
      fixed.length ? tr(`Roles: ${fixed.join(", ")}.`, `固定角色：${fixed.join(", ")}。`, `固定角色：${fixed.join(", ")}。`) : "",
      formed.length ? tr(`Roles you formed: ${formed.join(", ")}.`, `你建的角色：${formed.join(", ")}。`, `你建的角色：${formed.join(", ")}。`) : "",
      ctx.team.candidates.length
        ? tr(`Candidates: ${ctx.team.candidates.map((candidate) => candidate.name).join(", ")}. Give one work under a job name: role "tester" and candidate "<name>"; or form a role on one with ${L.role}.`, `候选成员：${ctx.team.candidates.map((candidate) => candidate.name).join(", ")}。交给候选成员的工作要起一个岗位名：role 填 "tester" 这样的岗位，candidate 填候选成员名；也可以用 ${L.role} 在某个候选上建角色。`, `候選成員：${ctx.team.candidates.map((candidate) => candidate.name).join(", ")}。交給候選成員的工作要起一個職務名稱：role 填 "tester" 這樣的職務，candidate 填候選成員名；也可以用 ${L.role} 在某個候選上建角色。`)
        : tr(`Or "${HELPER}".`, `或者用 "${HELPER}"。`, `或者用 "${HELPER}"。`),
    ].filter(Boolean).join(" ");
  };
  const unknownRole = (ctx: LeadContext, role: string) => tr(`Unknown role "${role}". ${hint(ctx)}`, `未知角色「${role}」。${hint(ctx)}`, `未知角色「${role}」。${hint(ctx)}`);
  const notAJob = (name: string) => tr(
    `${name} is a candidate, not a job. Name the job in role (such as api, tester or docs) and the candidate in candidate: {"role": "tester", "candidate": "${name}"}.`,
    `${name} 是候选成员，不是岗位。请在 role 里写岗位名（例如 api、tester 或 docs），在 candidate 里写候选成员：{"role": "tester", "candidate": "${name}"}。`,
    `${name} 是候選成員，不是職務。請在 role 裡寫職務名稱（例如 api、tester 或 docs），在 candidate 裡寫候選成員：{"role": "tester", "candidate": "${name}"}。`,
  );

  /**
   * The role the lead names for a piece of work: a fixed role or one it formed, or, with `candidate`, a new role on that
   * candidate, formed for the session with the candidate's description as its notes (`form`, for the caller to save). A
   * candidate's own name is not a job, so its member would carry the model's name: that is refused.
   */
  const jobRole = (ctx: LeadContext, role: string, candidate?: string): { spec: MemberSpec; form: SessionRole | null } | string => {
    const name = role.trim();
    const wanted = candidate?.trim() ?? "";
    const fixed = ctx.team.roles.find((entry) => key(entry.name) === key(name));
    const formed = ctx.sessionRoles.find((entry) => key(entry.name) === key(name));
    if (fixed && wanted) return tr(`${fixed.name} is a fixed role of the team; it runs on its own model, so give it work without a candidate, or name another job.`, `${fixed.name} 是团队的固定角色，运行在自己的模型上；交给它的工作不要带 candidate，或者另起一个岗位名。`, `${fixed.name} 是團隊的固定角色，執行在自己的模型上；交給它的工作不要帶 candidate，或者另起一個職務名稱。`);
    if (formed && wanted && key(formed.candidate) !== key(wanted)) return tr(`${formed.name} runs on ${formed.candidate}. Move it with ${L.role} (name "${formed.name}", candidate "${wanted}") first, or name another job.`, `${formed.name} 运行在 ${formed.candidate} 上。请先用 ${L.role}（name "${formed.name}"，candidate "${wanted}"）把它换过去，或者另起一个岗位名。`, `${formed.name} 執行在 ${formed.candidate} 上。請先用 ${L.role}（name "${formed.name}"，candidate "${wanted}"）把它換過去，或者另起一個職務名稱。`);
    if (fixed || formed) {
      const spec = roleSpec(ctx, name);
      return spec ? { spec, form: null } : unknownRole(ctx, name);
    }
    const isCandidate = ctx.team.candidates.some((entry) => key(entry.name) === key(name));
    if (wanted) {
      const pick = ctx.team.candidates.find((entry) => key(entry.name) === key(wanted));
      const list = ctx.team.candidates.map((entry) => `${entry.name} (${runtimeLabel(entry)})`).join(", ");
      if (!pick) return ctx.team.candidates.length ? tr(`There is no candidate "${wanted}". Candidates: ${list}.`, `没有候选成员「${wanted}」。候选成员：${list}。`, `沒有候選成員「${wanted}」。候選成員：${list}。`) : tr(`This team has no candidate members, so it uses its fixed roles. ${hint(ctx)}`, `这个团队没有候选成员，只用固定角色。${hint(ctx)}`, `這個團隊沒有候選成員，只用固定角色。${hint(ctx)}`);
      if (RESERVED.has(key(name))) return tr(`"${name}" is reserved; pick another job name.`, `「${name}」是保留名，请换一个岗位名。`, `「${name}」是保留名，請換一個職務名稱。`);
      if (isCandidate) return notAJob(name);
      const form: SessionRole = { name, candidate: pick.name, agent: pick.agent, model: pick.model, effort: pick.effort, openCodeAgent: pick.openCodeAgent, folders: [], instructions: pick.notes.trim(), createdAt: now() };
      const spec = roleSpec({ ...ctx, sessionRoles: [...ctx.sessionRoles, form] }, name);
      return spec ? { spec, form } : unknownRole(ctx, name);
    }
    if (isCandidate) return notAJob(name);
    const spec = roleSpec(ctx, name);
    return spec ? { spec, form: null } : unknownRole(ctx, name);
  };

  /** Resolves the roles one call names, forming new ones as it goes; returns the context with them, or the first problem. */
  const jobRoles = (ctx: LeadContext, asks: readonly { role: string; candidate?: string }[]): { ctx: LeadContext; specs: MemberSpec[]; formed: SessionRole[] } | string => {
    let working = ctx;
    const specs: MemberSpec[] = [];
    const formed: SessionRole[] = [];
    for (const ask of asks) {
      const result = jobRole(working, ask.role, ask.candidate);
      if (typeof result === "string") return result;
      if (result.form) {
        working = { ...working, sessionRoles: [...working.sessionRoles, result.form] };
        formed.push(result.form);
      }
      specs.push(result.spec);
    }
    return { ctx: working, specs, formed };
  };

  /** A member as the lead's tool output names it: its title, with its role when the title is not just the role. */
  const memberLine = (title: string, spec: MemberSpec) => (key(title) === key(spec.name) ? `${title} (${runtimeLabel(spec)})` : `${title} (${spec.name}, ${runtimeLabel(spec)})`);

  const rosterText = (ctx: LeadContext): string => {
    const { team } = ctx;
    const lines: string[] = [];
    if (team.roles.length) {
      lines.push(tr("Fixed roles:", "固定角色：", "固定角色："), tr("| Role | Agent/model | Folders |", "| 角色 | Agent/模型 | 文件夹 |", "| 角色 | Agent/模型 | 資料夾 |"), "| --- | --- | --- |", ...team.roles.map((role) => `| ${role.name} | ${runtimeLabel(role)} | ${role.folders.length ? role.folders.join(", ") : tr("(any)", "（不限）", "（不限）")} |`));
    }
    if (team.candidates.length) {
      lines.push("", tr("Candidate members (give one work under a job name: role is the job, such as tester, candidate is the candidate; assign by description, and never give a candidate work its description rules out):", "候选成员（交给它们的工作要起一个岗位名：role 是岗位，例如 tester，candidate 是候选成员；按描述分工，描述里排除的工作绝不交给它）：", "候選成員（交給它們的工作要起一個職務名稱：role 是職務，例如 tester，candidate 是候選成員；按描述分工，描述裡排除的工作絕不交給它）："));
      for (const candidate of team.candidates) {
        lines.push(`- ${candidate.name} (${runtimeLabel(candidate)})`, ...(candidate.notes.trim() ? candidate.notes.trim().split("\n").map((line) => `  ${line.trim()}`) : [tr("  (no description)", "  （无描述）", "  （無描述）")]));
      }
      lines.push("", ctx.sessionRoles.length ? tr("Roles you formed in this session:", "本会话中你建的角色：", "本工作階段中你建的角色：") : tr("Roles you formed in this session: none.", "本会话中你建的角色：无。", "本工作階段中你建的角色：無。"));
      if (ctx.sessionRoles.length) lines.push(tr("| Role | Candidate | Folders | Instructions |", "| 角色 | 候选成员 | 文件夹 | 说明 |", "| 角色 | 候選成員 | 資料夾 | 說明 |"), "| --- | --- | --- | --- |", ...ctx.sessionRoles.map((role) => `| ${role.name} | ${role.candidate} (${runtimeLabel(role)}) | ${role.folders.length ? role.folders.join(", ") : tr("(any)", "（不限）", "（不限）")} | ${excerpt(role.instructions, 120) || "-"} |`));
    } else {
      lines.push(`| ${HELPER} | ${runtimeLabel(team.lead)} | ${tr("(any; delegation only, when no role fits)", "（不限；仅委派模式，没有合适角色时使用）", "（不限；僅委派模式，沒有合適角色時使用）")} |`);
    }
    return lines.join("\n");
  };

  /** The roles of a team run: the given ones, else those its tasks name, else every fixed role, else every formed role. */
  const teamSpecs = (ctx: LeadContext, names: readonly string[] | undefined, tasks: readonly NewTask[]): MemberSpec[] | string => {
    const fromTasks = tasks.map((task) => task.role).filter((role): role is string => !!role);
    const wanted = names?.length ? names : fromTasks.length ? fromTasks : ctx.team.roles.length ? ctx.team.roles.map((role) => role.name) : ctx.sessionRoles.map((role) => role.name);
    if (!wanted.length) return tr(`No roles yet. ${hint(ctx)}`, `还没有角色。${hint(ctx)}`, `還沒有角色。${hint(ctx)}`);
    const specs: MemberSpec[] = [];
    for (const name of [...wanted, ...fromTasks]) {
      const spec = roleSpec(ctx, name);
      if (!spec || spec.name === HELPER) return unknownRole(ctx, name);
      if (!specs.some((entry) => key(entry.name) === key(spec.name))) specs.push(spec);
    }
    return specs;
  };

  const planText = (tasks: readonly NewTask[]): string[] =>
    tasks.map((task, index) => `${index + 1}. ${task.title} (${task.role ?? tr("anyone", "任何人", "任何人")})${task.after?.length ? ` · ${tr("after", "等待", "等待")} ${task.after.join(", ")}` : ""}${task.files?.length ? ` · ${tr("files", "文件", "檔案")}: ${task.files.join(", ")}` : ""}${task.detail ? `\n   ${task.detail}` : ""}`);

  /** What agent-team wait shows the lead, and the last board post it includes. */
  // How the lead and members read one task in full; boards that shorten a task say so with these.
  const leadReadsOne = `${L.board} '{"task":"T1"}'`;
  const memberReadsOne = `${MEMBER_TOOLS.read} '{"task":"T1"}'`;
  const oneTask = (run: Run, id: string) => {
    const task = taskOf(run, id);
    return task ? ok(taskDetail(run, task, lang)) : fail(tr(`There is no task ${id}. Tasks: ${run.tasks.map((entry) => entry.id).join(", ") || "none"}.`, `没有任务 ${id}。现有任务：${run.tasks.map((entry) => entry.id).join(", ") || "无"}。`, `沒有任務 ${id}。現有任務：${run.tasks.map((entry) => entry.id).join(", ") || "無"}。`));
  };

  const resultsText = (run: Run): { text: string; readSeq: number } => {
    if (run.mode === "team") {
      const unread = run.posts.filter((post) => post.seq > run.leadReadSeq).length;
      const page = boardPage(run, run.leadReadSeq, BOARD_LIMIT);
      return { text: [runSummary(run, leadReadsOne), "", tr(`Board since your last read (${unread} posts):`, `你上次读取后的黑板（${unread} 条）：`, `你上次讀取後的黑板（${unread} 條）：`), page.text, page.more ? tr(`Read the rest with ${L.board}.`, `其余内容用 ${L.board} 读取。`, `其餘內容用 ${L.board} 讀取。`) : ""].filter(Boolean).join("\n"), readSeq: page.lastSeq };
    }
    const state = (member: RunMember) => (inLanguage(lang, member.state, ({ working: "进行中", done: "已完成", attention: "需处理", failed: "失败" } as const)[member.state], ({ working: "進行中", done: "已完成", attention: "需處理", failed: "失敗" } as const)[member.state]));
    const members = run.members.map((member) => [`## ${memberName(member, zh)}: ${state(member)}`, member.state === "working" || member.state === "attention" ? tr("(no result yet)", "（还没有结果）", "（還沒有結果）") : member.result ?? tr("(finished without a final reply)", "（结束时没有最终回复）", "（結束時沒有最終回覆）")].join("\n"));
    return { text: [runSummary(run), "", ...members].join("\n\n"), readSeq: run.leadReadSeq };
  };

  const notInTeam = tr("You are not in a team run right now, so there is no board. Report in your final reply; the lead reads it.", "你现在不在团队运行中，没有黑板。请在最终回复里汇报，协调器会阅读。", "你現在不在團隊執行中，沒有黑板。請在最終回覆裡回報，協調者會閱讀。");

  // ----- Lead tools

  const statusTool = defineTool({
    name: L.status,
    title: tr("Team status", "团队状态", "團隊狀態"),
    description: tr(
      "The team's roles and candidate members, this session's collaboration mode (team, delegation, auto or none), the roles you formed and the run in progress. Call it before acting on each request.",
      "团队的角色和候选成员、本会话的协作模式（团队、委派、自动或无）、你建的角色以及进行中的运行。处理每个需求前先调用它。",
      "團隊的角色和候選成員、本工作階段的協作模式（團隊、委派、自動或無）、你建的角色以及進行中的執行。處理每個需求前先呼叫它。",
    ),
    input: z.object({}),
    async execute(_input, { agent }) {
      const ctx = await leadContext(agent);
      const run = store.leadRun(agent.id, false);
      const source = ctx.locked
        ? tr(" (auto settled on it; locked for this session)", "（自动模式已确定，本会话锁定）", "（自動模式已確定，本工作階段鎖定）")
        : ctx.override ? tr(` (switched by the user for this session; the team file says ${ctx.team.mode})`, `（用户为本会话切换；团队文件设置为 ${modeName(ctx.team.mode)}）`, `（使用者為本工作階段切換；團隊檔案設定為 ${modeName(ctx.team.mode)}）`) : tr(" (from the team file)", "（来自团队文件）", "（來自團隊檔案）");
      return leadMail(agent.id, ok([
        tr(`Team file: ${ctx.file}`, `团队文件：${ctx.file}`, `團隊檔案：${ctx.file}`) + (ctx.team.goal.trim() ? tr(` · goal: ${ctx.team.goal.trim()}`, ` · 目标：${ctx.team.goal.trim()}`, ` · 目標：${ctx.team.goal.trim()}`) : ""),
        tr(`Mode: ${ctx.effective}${source}.`, `模式：${modeName(ctx.effective)}${source}。`, `模式：${modeName(ctx.effective)}${source}。`),
        MODE_HINT[ctx.effective],
        "",
        rosterText(ctx),
        "",
        run ? runSummary(run) : tr("No run yet.", "还没有运行。", "還沒有執行。"),
      ].join("\n"), { mode: ctx.effective, configured: ctx.team.mode, override: ctx.override, locked: ctx.locked, run: run ? { id: run.id, mode: run.mode, status: run.status, round: run.round, rounds: run.rounds } : null }));
    },
  });

  const roleTool = defineTool({
    name: L.role,
    title: tr("Form a role", "建角色", "建角色"),
    description: tr(
      "With candidate members: form a role for this session on one candidate with its own instructions and folders, change its candidate, or remove it. Giving work with a role name and a candidate forms the role by itself, so this is only needed for instructions, folders or a move. A role can only run on a candidate's agent and model.",
      "有候选成员时：在某个候选上为本会话建一个有自己说明和文件夹的角色，更换它的候选，或删除它。派工时写了岗位名（role）和候选成员（candidate）就会自动建好角色，所以只有要设置说明、文件夹或更换候选时才需要它。角色只能运行在候选成员的 agent 和模型上。",
      "有候選成員時：在某個候選上為本工作階段建一個有自己說明和資料夾的角色，更換它的候選，或刪除它。派工時寫了職務名稱（role）和候選成員（candidate）就會自動建好角色，所以只有要設定說明、資料夾或更換候選時才需要它。角色只能執行在候選成員的 agent 和模型上。",
    ),
    input: z.object({
      name: z.string().min(1).describe(tr("Short lowercase role name, such as api or tester", "简短的小写角色名，例如 api 或 tester", "簡短的小寫角色名，例如 api 或 tester")),
      candidate: z.string().optional().describe(tr("The candidate member to run it on; required for a new role", "运行它的候选成员；新角色必填", "執行它的候選成員；新角色必填")),
      instructions: z.string().optional().describe(tr("What the role does and how; repeated in each task it gets", "这个角色做什么、怎么做；会附在它的每个任务里", "這個角色做什麼、怎麼做；會附在它的每個任務裡")),
      folders: z.array(z.string()).optional().describe(tr("Folders the role owns; empty for no limit", "角色负责的文件夹；为空表示不限", "角色負責的資料夾；為空表示不限")),
      remove: z.boolean().optional().describe(tr("Remove the role instead", "改为删除这个角色", "改為刪除這個角色")),
    }),
    async execute({ name, candidate, instructions, folders, remove }, { agent }) {
      const ctx = await leadContext(agent);
      if (!ctx.team.candidates.length) return fail(tr(`This team has no candidate members, so it uses its fixed roles: ${ctx.team.roles.map((role) => role.name).join(", ")}.`, `这个团队没有候选成员，只用固定角色：${ctx.team.roles.map((role) => role.name).join(", ")}。`, `這個團隊沒有候選成員，只用固定角色：${ctx.team.roles.map((role) => role.name).join(", ")}。`));
      const roleName = name.trim();
      if (RESERVED.has(key(roleName))) return fail(tr(`"${roleName}" is reserved; pick another name.`, `「${roleName}」是保留名，请换一个。`, `「${roleName}」是保留名，請換一個。`));
      if (ctx.team.roles.some((role) => key(role.name) === key(roleName))) return fail(tr(`"${roleName}" is a fixed role of the team; pick another name.`, `「${roleName}」是团队的固定角色，请换一个名字。`, `「${roleName}」是團隊的固定角色，請換一個名字。`));
      if (ctx.team.candidates.some((entry) => key(entry.name) === key(roleName))) return fail(tr(`"${roleName}" is a candidate's name, not a job; name the role after its job, such as api or tester.`, `「${roleName}」是候选成员的名字，不是岗位；请按岗位给角色起名，例如 api 或 tester。`, `「${roleName}」是候選成員的名字，不是職務；請按職務給角色起名，例如 api 或 tester。`));
      const existing = ctx.sessionRoles.find((role) => key(role.name) === key(roleName));
      const active = store.leadRun(agent.id, true);
      const busy = active?.members.some((member) => !member.retired && key(member.role) === key(roleName) && (member.state === "working" || member.state === "attention"));
      if (remove) {
        if (!existing) return fail(tr(`There is no role "${roleName}" you formed.`, `你没有建过角色「${roleName}」。`, `你沒有建過角色「${roleName}」。`));
        if (busy) return fail(tr(`A member of ${roleName} is still working: end your turn, and change the role once the plugin tells you it reported.`, `${roleName} 的成员还在工作：先结束你的回合，插件告诉你它已汇报后再修改这个角色。`, `${roleName} 的成員還在工作：先結束你的回合，外掛告訴你它已回報後再修改這個角色。`));
        await store.setSessionRoles(agent.id, ctx.sessionRoles.filter((role) => role !== existing));
        if (active) await store.mutate(active.id, (current) => retireRole(current, roleName, now()));
        return leadMail(agent.id, ok(tr(`Removed ${roleName}.`, `已删除 ${roleName}。`, `已刪除 ${roleName}。`)));
      }
      const pick = candidate ? ctx.team.candidates.find((entry) => key(entry.name) === key(candidate)) : existing ? ctx.team.candidates.find((entry) => key(entry.name) === key(existing.candidate)) : undefined;
      const list = ctx.team.candidates.map((entry) => `${entry.name} (${runtimeLabel(entry)})`).join(", ");
      if (!pick) return fail(candidate ? tr(`There is no candidate "${candidate}". Candidates: ${list}.`, `没有候选成员「${candidate}」。候选成员：${list}。`, `沒有候選成員「${candidate}」。候選成員：${list}。`) : tr(`Pick a candidate for the new role. Candidates: ${list}.`, `请为新角色选择一个候选成员。候选成员：${list}。`, `請為新角色選擇一個候選成員。候選成員：${list}。`));
      const previous = existing ? roleSpec(ctx, existing.name) : null;
      const moved = previous !== null && (previous.agent !== pick.agent || previous.model !== pick.model || previous.effort !== pick.effort || previous.openCodeAgent !== pick.openCodeAgent);
      if (moved && busy) return fail(tr(`A member of ${roleName} is still working on ${existing!.candidate}: end your turn, and change it once the plugin tells you it reported.`, `${roleName} 的成员还在 ${existing!.candidate} 上工作：先结束你的回合，插件告诉你它已汇报后再修改。`, `${roleName} 的成員還在 ${existing!.candidate} 上工作：先結束你的回合，外掛告訴你它已回報後再修改。`));
      const role: SessionRole = {
        name: existing?.name ?? roleName,
        candidate: pick.name,
        agent: pick.agent,
        model: pick.model,
        effort: pick.effort,
        openCodeAgent: pick.openCodeAgent,
        folders: (folders ?? existing?.folders ?? []).map((folder) => folder.trim()).filter(Boolean),
        instructions: (instructions ?? existing?.instructions ?? "").trim(),
        createdAt: existing?.createdAt ?? now(),
      };
      await store.setSessionRoles(agent.id, [...ctx.sessionRoles.filter((entry) => entry !== existing), role]);
      // Moving a role to another model retires its member in a run in progress; open tasks of the role get a new member.
      if (moved && active) {
        await store.mutate(active.id, (current) => retireRole(current, role.name, now()));
        await advance(active.id);
      }
      const where = `${pick.name} (${runtimeLabel(pick)})`;
      return leadMail(agent.id, ok(tr(
        `${existing ? "Updated" : "Formed"} ${role.name} on ${where}${role.folders.length ? `, folders ${role.folders.join(", ")}` : ""}.${moved ? " Its earlier member is retired." : ""}`,
        `已${existing ? "更新" : "建立"}角色 ${role.name}，运行在 ${where}${role.folders.length ? `，文件夹 ${role.folders.join(", ")}` : ""}。${moved ? "它之前的成员已退役。" : ""}`,
        `已${existing ? "更新" : "建立"}角色 ${role.name}，執行在 ${where}${role.folders.length ? `，資料夾 ${role.folders.join(", ")}` : ""}。${moved ? "它之前的成員已退役。" : ""}`,
      )));
    },
  });

  const delegateTool = defineTool({
    name: L.delegate,
    title: tr("Delegate tasks", "委派任务", "委派任務"),
    description: tr(
      `Delegation mode (${MODE_SPECS.delegation.pattern}): give self-contained tasks to roles. Each member sees only its own task and reports back only to you. Returns at once; then end your turn: the plugin messages you when the members have reported.`,
      `委派模式（${MODE_SPECS.delegation.pattern}）：把独立完整的任务交给角色。每个成员只看到自己的任务，只向你汇报。立即返回，之后结束你的回合：成员汇报后插件会给你发消息。`,
      `委派模式（${MODE_SPECS.delegation.pattern}）：把獨立完整的任務交給角色。每個成員只看到自己的任務，只向你回報。立即回傳，之後結束你的回合：成員回報後外掛會給你發訊息。`,
    ),
    input: z.object({
      tasks: z.array(z.object({
        role: z.string().min(1).describe(tr(`A fixed role, a role you formed, a new job name such as api or tester (with candidate), or "${HELPER}" (teams without candidates) when nothing fits. The member is named after it.`, `固定角色、你建的角色、新的岗位名（例如 api 或 tester，同时填 candidate），或在都不合适时用 "${HELPER}"（仅限没有候选成员的团队）。成员以它命名。`, `固定角色、你建的角色、新的職務名稱（例如 api 或 tester，同時填 candidate），或在都不合適時用 "${HELPER}"（僅限沒有候選成員的團隊）。成員以它命名。`)),
        candidate: z.string().optional().describe(tr("For a new job name: the candidate that does it (assign by its description); the role is formed on it for this session. Reuse the role name for later work on the same job.", "新岗位名时填：由哪个候选成员来做（按其描述分工）；会在它上面为本会话建好这个角色。之后同一岗位的工作继续用这个角色名。", "新職務名稱時填：由哪個候選成員來做（按其描述分工）；會在它上面為本工作階段建好這個角色。之後同一職務的工作繼續用這個角色名。")),
        task: z.string().min(1).describe(tr("A self-contained task: context, files, acceptance criteria and what to report back", "独立完整的任务：背景、文件、验收标准，以及要汇报什么", "獨立完整的任務：背景、檔案、驗收標準，以及要回報什麼")),
      })).min(1).max(8),
      title: z.string().optional().describe(tr("A short title for the user's request", "用户需求的简短标题", "使用者需求的簡短標題")),
      reason: z.string().optional().describe(tr("In auto mode: why delegation fits this request", "自动模式下：为什么这个需求适合委派", "自動模式下：為什麼這個需求適合委派")),
    }),
    async execute({ tasks, title, reason }, { agent }) {
      const ctx = await leadContext(agent);
      if (!allowsMode(ctx.effective, "delegation")) return fail(refusal(ctx));
      const resolved = jobRoles(ctx, tasks);
      if (typeof resolved === "string") return fail(resolved);
      // Several tasks for one role go to that role as one task, so its member works through them in order.
      const byRole = new Map<string, { spec: MemberSpec; tasks: string[] }>();
      tasks.forEach((entry, index) => {
        const spec = resolved.specs[index]!;
        const group = byRole.get(key(spec.name)) ?? { spec, tasks: [] };
        group.tasks.push(entry.task.trim());
        byRole.set(key(spec.name), group);
      });
      let run = store.leadRun(agent.id, true);
      if (run && run.mode !== "delegation") {
        const blocked = await closeActive(agent.id, lang);
        if (blocked) return fail(blocked);
        run = undefined;
      }
      if (run) {
        const busy = [...byRole.values()].filter((group) => run!.members.some((member) => key(member.role) === key(group.spec.name) && (member.state === "working" || member.state === "attention")));
        if (busy.length) return fail(tr(`${busy.map((group) => group.spec.name).join(", ")} still work on run ${run.id}: end your turn until they report (the plugin tells you), or use ${L.send} to change their task.`, `${busy.map((group) => group.spec.name).join(", ")} 还在运行 ${run.id} 中工作：先结束你的回合等它们汇报（插件会通知你），或用 ${L.send} 修改它们的任务。`, `${busy.map((group) => group.spec.name).join(", ")} 還在執行 ${run.id} 中工作：先結束你的回合等它們回報（外掛會通知你），或用 ${L.send} 修改它們的任務。`));
      }
      if (resolved.formed.length) await store.setSessionRoles(agent.id, resolved.ctx.sessionRoles);
      await lockIfAuto(ctx, agent.id, "delegation");
      if (run) {
        run = await store.mutate(run.id, (current) => ({ ...startBatch(current, now()), title: title?.trim() || current.title, reason: reason?.trim() || current.reason }));
      } else {
        const first = tasks[0]!.task;
        if (store.lead(agent.id)?.endedAt) return fail(tr("This team session has ended.", "这个团队会话已结束。", "這個團隊工作階段已結束。"));
        run = await store.create(createRun({ id: store.newId(), leadAgentId: agent.id, workspaceId: ctx.workspaceId, mode: "delegation", title: title?.trim() || excerpt(first, 60), reason, language: lang, now: now() }));
      }
      const overlaps = overlappingRoles([...byRole.values()].map((group) => group.spec));
      const warnings = overlaps.map(([a, b]) => tr(`${a} and ${b} may edit the same files at the same time; make sure their tasks touch different files.`, `${a} 和 ${b} 可能同时改同一批文件，请确保它们的任务涉及不同文件。`, `${a} 和 ${b} 可能同時改同一批檔案，請確保它們的任務涉及不同檔案。`));
      // The split is recorded before the packets go out, so the dashboard shows it first.
      run = await store.mutate(run.id, (current) => addBatch(current, { title: title?.trim() || excerpt(tasks[0]!.task, 60), reason: reason?.trim() ?? "", warnings: overlaps.map(([a, b]) => `${a} ↔ ${b}`), followUp: false }, now()));
      const lines: string[] = [];
      for (const { spec, tasks: parts } of byRole.values()) {
        const task = parts.length === 1 ? parts[0]! : parts.map((part, index) => `### ${tr("Part", "第", "第")} ${index + 1}${inLanguage(lang, "", " 部分", " 部分")}\n${part}`).join("\n\n");
        const header = headerFor(spec, lang);
        try {
          const started = await dispatch(ctx, agent.id, spec, P.delegationTaskPrompt(run, header ? `${header}\n\n${task}` : task), lang);
          run = await store.mutate(run.id, (current) => current.status === "active" && !store.lead(current.leadAgentId)?.endedAt
            ? mirrorTask(upsertMember(current, { role: spec.name, agentId: started.agentId, title: started.title, task }, now()), spec.name, started.agentId, started.title, task)
            : current);
          if (run.status !== "active" || store.lead(run.leadAgentId)?.endedAt) {
            if (!started.continued) await orca().closeTerminal(started.agentId);
            break;
          }
          run = await store.log(run.id, [contextEvent(started.agentId, spec, started.continued)]);
          lines.push(`- ${memberLine(started.title, spec)}: ${started.continued ? tr("continued", "沿用已有成员", "沿用已有成員") : tr("started", "已启动", "已啟動")}`);
          if (started.note) lines.push(`  ${started.note}`);
          // Every delegated task is its own Orca dispatch, a reused member's too.
          const attached = await attachWorker(ctx, agent.id, started, spec, lang);
          if (attached.note) lines.push(`  ${attached.note}`);
        } catch (error) {
          lines.push(`- ${spec.name}: ${tr("not started", "未启动", "未啟動")}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return ok([
        tr(`Delegation run ${run.id} "${run.title}", batch ${run.round}:`, `委派运行 ${run.id}「${run.title}」，第 ${run.round} 批：`, `委派執行 ${run.id}「${run.title}」，第 ${run.round} 批：`),
        ...lines,
        ...(warnings.length ? ["", tr("Warnings:", "注意：", "注意："), ...warnings.map((warning) => `- ${warning}`)] : []),
        "",
        tr("End your turn now: the plugin messages you when the members have reported, and when one writes to you or needs the user.", "现在结束你的回合：成员汇报、有成员给你发消息或需要用户处理时，插件会给你发消息。", "現在結束你的回合：成員回報、有成員給你發訊息或需要使用者處理時，外掛會給你發訊息。"),
      ].join("\n"), { runId: run.id, members: run.members.map(({ role, agentId, title: memberTitle, state }) => ({ role, agentId, title: memberTitle, state })) });
    },
  });

  const BriefInput = z.object({
    title: z.string().min(1),
    goal: z.string().min(1),
    requirements: z.array(z.string().min(1)).min(1),
    acceptance: z.array(z.string().min(1)).min(1).describe(tr("Acceptance criteria the result is checked against", "用来检查结果的验收标准", "用來檢查結果的驗收標準")),
    constraints: z.array(z.string()).default([]),
    outOfScope: z.array(z.string()).default([]),
  });

  const PlanTaskInput = z.object({
    title: z.string().min(1),
    detail: z.string().optional().describe(tr("What done means for this task", "这个任务怎样算完成", "這個任務怎樣算完成")),
    role: z.string().optional().describe(tr("The role that should do it: a fixed or formed role, or a new job name such as tester (with candidate); omit for anyone", "应该由哪个角色做：固定角色、你建的角色，或新的岗位名（例如 tester，同时填 candidate）；不填表示任何人", "應該由哪個角色做：固定角色、你建的角色，或新的職務名稱（例如 tester，同時填 candidate）；不填表示任何人")),
    candidate: z.string().optional().describe(tr("For a new job name in role: the candidate that does it; the role is formed on it for this session", "role 是新岗位名时填：由哪个候选成员来做；会在它上面为本会话建好这个角色", "role 是新職務名稱時填：由哪個候選成員來做；會在它上面為本工作階段建好這個角色")),
    after: z.array(z.union([z.number().int().min(1), z.string().min(1)])).optional().describe(tr("Earlier tasks in this list it waits for: by position (1 is the first task) or by id (the first task becomes T1)", "它要等待的、本列表中排在前面的任务：写序号（1 表示第一个任务）或任务编号（第一个任务会成为 T1）", "它要等待的、本清單中排在前面的任務：寫序號（1 表示第一個任務）或任務編號（第一個任務會成為 T1）")),
    files: z.array(z.string()).optional().describe(tr("Paths it will change; claimed for its owner while it works", "它会改动的路径；负责人工作期间会被认领", "它會改動的路徑；負責人工作期間會被認領")),
  });

  const briefTool = defineTool({
    name: L.brief,
    title: tr("Record the brief", "记录需求简报", "記錄需求簡報"),
    description: tr(
      `Team mode (${MODE_SPECS.team.pattern}), end of intake: record the brief and the task plan you are about to show the user. Show them in full and end your turn; once the user confirms in their reply, run ${L.kickoff}. Call it again to replace them after a correction. When the team auto-approves briefs, recording it starts the team at once, without asking the user.`,
      `团队模式（${MODE_SPECS.team.pattern}），需求对接的最后一步：记录你要展示给用户的需求简报和任务计划。完整展示后结束本轮；用户回复确认后再运行 ${L.kickoff}。用户修改后再次调用以替换。团队开启了自动审批时，记录后立即启动团队，不再请用户确认。`,
      `團隊模式（${MODE_SPECS.team.pattern}），需求釐清的最後一步：記錄你要呈現給使用者的需求簡報和任務計畫。完整呈現後結束本輪；使用者回覆確認後再執行 ${L.kickoff}。使用者修改後再次呼叫以替換。團隊開啟了自動核准時，記錄後立即啟動團隊，不再請使用者確認。`,
    ),
    input: z.object({
      brief: BriefInput,
      tasks: z.array(PlanTaskInput).max(30).optional().describe(tr("The work broken into tasks for the shared task board; one task per role when omitted", "拆分到共享任务板上的任务；不填则每个角色一个任务", "拆分到共享任務看板上的任務；不填則每個角色一個任務")),
      roles: z.array(z.string().min(1)).optional().describe(tr("The roles taking part (fixed roles, formed roles, or job names the tasks form); the roles the tasks name when omitted", "参与的角色（固定角色、你建的角色，或任务中新建的岗位名）；不填则为任务中指定的角色", "參與的角色（固定角色、你建的角色，或任務中建立的職務名稱）；不填則為任務中指定的角色")),
      rounds: z.number().int().min(1).max(MAX_ROUNDS).optional().describe(tr("1 = work only; 2 (default) adds a review round in which members check each other's done tasks", "1 = 只做工作；2（默认）增加一轮互评，成员检查彼此已完成的任务", "1 = 只做工作；2（預設）增加一輪互評，成員檢查彼此已完成的任務")),
      planApproval: z.boolean().optional().describe(tr("Members submit a plan per task and wait for your approval before doing it", "成员每个任务先提交计划，等你批准后再做", "成員每個任務先提交計畫，等你核准後再做")),
      reason: z.string().optional().describe(tr("In auto mode: why team mode fits this request", "自动模式下：为什么这个需求适合团队模式", "自動模式下：為什麼這個需求適合團隊模式")),
      entryRole: z.string().optional().describe(tr("Auto-approved teams only: the role or candidate that receives the goal first; giving one starts a swarm run instead of a team", "仅自动审批的团队：第一个接到目标的角色或候选成员；给出后启动蜂群运行而非团队运行", "僅自動核准的團隊：第一個接到目標的角色或候選成員；給出後啟動蜂群執行而非團隊執行")),
      entryContext: z.string().optional().describe(tr("Auto-approved swarm runs only: opening context for the entry member", "仅自动审批的蜂群运行：给入口成员的开场说明", "僅自動核准的蜂群執行：給入口成員的開場說明")),
    }),
    async execute({ brief, tasks, roles, rounds, planApproval, reason, entryRole, entryContext }, { agent }) {
      const ctx = await leadContext(agent);
      if (!allowsMode(ctx.effective, "team") && !allowsMode(ctx.effective, "swarm")) return fail(refusal(ctx));
      const plan: NewTask[] = (tasks ?? []).map((task) => ({ title: task.title, detail: task.detail, role: task.role?.trim() || null, after: (task.after ?? []).map(String), files: task.files }));
      // Every role the brief names is checked first; new job names are formed on their candidates when it is recorded.
      const asks = [...(tasks ?? []).filter((task) => task.role?.trim()).map((task) => ({ role: task.role!, candidate: task.candidate })), ...(roles ?? []).map((role) => ({ role }))];
      const resolved = jobRoles(ctx, asks);
      if (typeof resolved === "string") return fail(resolved);
      const specs = teamSpecs(resolved.ctx, roles, plan);
      if (typeof specs === "string") return fail(specs);
      const check = addTasks(createRun({ id: "R0", leadAgentId: agent.id, workspaceId: ctx.workspaceId, mode: "team", title: "check", language: lang, now: now() }), plan, "lead", now());
      if (check.errors.length) return fail(`${tr("The task plan has problems:", "任务计划有问题：", "任務計畫有問題：")}\n${check.errors.map((error) => `- ${error}`).join("\n")}`);
      // Only what the user says after this point can confirm the brief.
      const tail = await orca().readTerminal(agent.id, 400);
      const chat = await chatSnapshot(agent.id);
      const recorded = { title: brief.title.trim(), goal: brief.goal.trim(), requirements: brief.requirements, acceptance: brief.acceptance, constraints: brief.constraints, outOfScope: brief.outOfScope };
      const pending: NonNullable<LeadSession["brief"]> = { brief: recorded, roles: specs.map((spec) => spec.name), rounds: rounds ?? DEFAULT_TEAM_ROUNDS, reason: reason?.trim() ?? "", tasks: plan, planApproval: planApproval === true, seq: 0, at: now(), transcript: tail, ...(chat ? { chat } : {}) };
      // A team that auto-approves briefs starts on this one without asking the user.
      const auto = ctx.team.autoApprove === true;
      if (auto) pending.confirmedBy = "auto";
      if (resolved.formed.length) await store.setSessionRoles(agent.id, resolved.ctx.sessionRoles);
      await store.setPendingBrief(agent.id, pending);
      const shown = [
        briefText({ ...recorded, userConfirmation: "" }, lang),
        "",
        tr("Task plan:", "任务计划：", "任務計畫："),
        ...(plan.length ? planText(plan) : pending.roles.map((role, index) => tr(`${index + 1}. ${role}: its part of the brief (${role})`, `${index + 1}. ${role}：简报中属于它的部分（${role}）`, `${index + 1}. ${role}：簡報中屬於它的部分（${role}）`))),
        "",
        tr(`Roles: ${pending.roles.join(", ")} · rounds: ${pending.rounds}${pending.planApproval ? " · plans need your approval" : ""}`, `角色：${pending.roles.join(", ")} · 轮数：${pending.rounds}${pending.planApproval ? " · 计划需要你审批" : ""}`, `角色：${pending.roles.join(", ")} · 輪數：${pending.rounds}${pending.planApproval ? " · 計畫需要你審核" : ""}`),
      ];
      if (auto) {
        // Same rule as kickoff: a swarm lock, or an auto-approved team given an entry role, starts a swarm run.
        const swarm = ctx.effective === "swarm" || (ctx.effective === "auto" && !!entryRole?.trim());
        const started = swarm
          ? await startSwarm(await leadContext(agent), agent.id, store.pendingBrief(agent.id) ?? pending, "", entryRole, entryContext)
          : await startTeam(await leadContext(agent), agent.id, store.pendingBrief(agent.id) ?? pending, "");
        if (started.isError) {
          return fail([
            tr(`Brief recorded. The team auto-approves briefs, but it could not start yet: ${started.text}`, `需求简报已记录。团队开启了自动审批，但暂时无法启动：${started.text}`, `需求簡報已記錄。團隊開啟了自動核准，但暫時無法啟動：${started.text}`),
            tr(`Run ${L.kickoff} (no userConfirmation needed) once that is resolved.`, `问题解决后运行 ${L.kickoff}（不需要 userConfirmation）。`, `問題解決後執行 ${L.kickoff}（不需要 userConfirmation）。`),
          ].join("\n"));
        }
        return ok([
          tr("Brief recorded and auto-approved: this team starts without asking the user. Show the user the brief and task plan below for their information; don't ask them to confirm.", "需求简报已记录并自动审批：本团队无需用户确认即开工。请把下面的简报和任务计划告知用户，不要请对方确认。", "需求簡報已記錄並自動核准：本團隊無需使用者確認即開工。請把下面的簡報和任務計畫告知使用者，不要請對方確認。"),
          "",
          ...shown,
          "",
          started.text ?? "",
        ].join("\n"), started.structuredContent);
      }
      return ok([
        tr("Brief recorded. Show it to the user as below, with the task plan and the roles taking part, ask them to confirm or correct it, and end your turn. Don't start members yet.", "需求简报已记录。请把下面的简报、任务计划和参与角色展示给用户，请对方确认或修改，然后结束本轮。先不要启动成员。", "需求簡報已記錄。請把下面的簡報、任務計畫和參與角色呈現給使用者，請對方確認或修改，然後結束本輪。先不要啟動成員。"),
        "",
        ...shown,
        "",
        tr(`When they confirm, run ${L.kickoff} with their confirming words. When they correct it, run ${L.brief} again.`, `用户确认后，用其确认原话运行 ${L.kickoff}；用户修改后，再次运行 ${L.brief}。`, `使用者確認後，用其確認原話執行 ${L.kickoff}；使用者修改後，再次執行 ${L.brief}。`),
      ].join("\n"));
    },
  });

  /**
   * Starts a team run on a recorded brief the user confirmed, or the team auto-approved: posts the brief, fills the task
   * board and starts the roles together.
   */
  /**
   * Starts a team run on a recorded brief the user confirmed, or the team auto-approved: posts the brief, fills the task
   * board and starts the roles together.
   */
  async function startTeam(ctx: LeadContext, leadId: string, pending: NonNullable<LeadSession["brief"]>, userConfirmation: string): Promise<Result> {
      const tasks = pending.tasks ?? [];
      const specs = teamSpecs(ctx, pending.roles, tasks);
      if (typeof specs === "string") return fail(`${specs} ${tr(`Record the brief again with ${L.brief}.`, `请用 ${L.brief} 重新记录简报。`, `請用 ${L.brief} 重新記錄簡報。`)}`);
      const blocked = await closeActive(leadId, lang);
      if (blocked) return fail(blocked);
      await lockIfAuto(ctx, leadId, "team");
      const autoApproved = pending.confirmedBy === "auto";
      const full: Brief = { ...pending.brief, userConfirmation: autoApproved ? "" : userConfirmation.trim(), ...(autoApproved ? { autoApproved: true } : {}) };
      if (store.lead(leadId)?.endedAt) return fail(tr("This team session has ended.", "这个团队会话已结束。", "這個團隊工作階段已結束。"));
      let run = await store.create(createRun({ id: store.newId(), leadAgentId: leadId, workspaceId: ctx.workspaceId, mode: "team", title: full.title, reason: pending.reason, rounds: pending.rounds, brief: full, planApproval: pending.planApproval, language: lang, now: now() }));
      await store.setPendingBrief(leadId, null);
      const plan = tasks.length ? tasks : specs.map((spec) => ({
        title: tr(`${spec.name}: its part of the brief`, `${spec.name}：简报中属于它的部分`, `${spec.name}：簡報中屬於它的部分`),
        detail: tr(`Do the part of the brief that falls to the ${spec.name} role. Split it into further tasks (${MEMBER_TOOLS.task}, action "add") when it is large.`, `完成简报中属于 ${spec.name} 角色的部分。工作量大时拆成更多任务（${MEMBER_TOOLS.task}，action "add"）。`, `完成簡報中屬於 ${spec.name} 角色的部分。工作量大時拆成更多工（${MEMBER_TOOLS.task}，action "add"）。`),
        role: spec.name,
      }));
      // Kickoff starts these roles itself; staffing (from a member's first tool call, or the sweep) must not race it.
      const locks = specs.map((spec) => `${run.id}:${key(spec.name)}`);
      for (const lock of locks) staffing.add(lock);
      const lines: string[] = [];
      try {
        run = await store.mutate(run.id, (current) => addTasks(addPost(current, { author: "lead", agentId: leadId, kind: "brief", text: briefText(full, lang), to: [], files: [] }, now()).run, plan, "lead", now()).run);
        const roster = rosterOf(ctx, run, specs);
        for (const spec of specs) {
          try {
            const started = await dispatch(ctx, leadId, spec, P.teamKickoffPrompt(run, full, roster, spec, headerFor(spec, lang)), lang);
            run = await store.mutate(run.id, (current) => current.status === "active" && !store.lead(current.leadAgentId)?.endedAt
              ? upsertMember(current, { role: spec.name, agentId: started.agentId, title: started.title, task: "" }, now())
              : current);
            if (run.status !== "active" || store.lead(run.leadAgentId)?.endedAt) {
              if (!started.continued) await orca().closeTerminal(started.agentId);
              break;
            }
            lines.push(`- ${memberLine(started.title, spec)}: ${started.continued ? tr("continued", "沿用已有成员", "沿用已有成員") : tr("started", "已启动", "已啟動")}`);
            if (started.note) lines.push(`  ${started.note}`);
            const attached = started.continued ? { note: null } : await attachWorker(ctx, leadId, started, spec, lang);
            if (attached.note) lines.push(`  ${attached.note}`);
          } catch (error) {
            lines.push(`- ${spec.name}: ${tr("not started", "未启动", "未啟動")}: ${error instanceof Error ? error.message : String(error)}`);
            staffFailures.set(`${run.id}:${key(spec.name)}`, { role: spec.name, message: error instanceof Error ? error.message : String(error) });
          }
        }
      } finally {
        for (const lock of locks) staffing.delete(lock);
      }
      return ok([
        tr(`Team run ${run.id} "${run.title}" started, ${run.rounds} round${run.rounds === 1 ? "" : "s"}${run.planApproval ? ", plans need your approval" : ""}. The brief is post #1 on the board.`, `团队运行 ${run.id}「${run.title}」已启动，共 ${run.rounds} 轮${run.planApproval ? "，计划需要你审批" : ""}。简报是黑板上的第 1 条帖子。`, `團隊執行 ${run.id}「${run.title}」已啟動，共 ${run.rounds} 輪${run.planApproval ? "，計畫需要你審核" : ""}。簡報是黑板上的第 1 條貼文。`),
        ...lines,
        "",
        taskBoardText(run, lang, leadReadsOne),
        "",
        tr("End your turn now. The plugin hands open tasks to idle members, starts members for roles with work, runs the review round by itself, and messages you when a plan waits for you, a member writes to you or needs the user, and when the run has finished.", "现在结束你的回合。插件会把待办任务派给空闲成员、为有任务但没有成员的角色启动成员、自动进行互评轮；有计划等你审批、有成员给你发消息或需要用户处理、运行结束时，插件会给你发消息。", "現在結束你的回合。外掛會把待辦任務派給空閒成員、為有任務但沒有成員的角色啟動成員、自動進行互評輪；有計畫等你審核、有成員給你發訊息或需要使用者處理、執行結束時，外掛會給你發訊息。"),
      ].join("\n"), { runId: run.id, members: run.members.map(({ role, agentId, title }) => ({ role, agentId, title })) });
  }

  /**
   * Starts a swarm run on a recorded brief: posts the brief, starts the entry member with the goal.
   */
  async function startSwarm(ctx: LeadContext, leadId: string, pending: NonNullable<LeadSession["brief"]>, userConfirmation: string, entryRole: string | undefined, entryContext: string | undefined): Promise<Result> {
    const roleName = entryRole?.trim() || (pending.roles[0] ?? "");
    if (!roleName) return fail(tr(`Name the entry member: the role or candidate that gets the goal first (entryRole).`, `请用 entryRole 指定入口成员：第一个接到目标的角色或候选成员。`, `請用 entryRole 指定入口成員：第一個接到目標的角色或候選成員。`));
    const spec = roleSpec(ctx, roleName);
    if (!spec) return fail(unknownRole(ctx, roleName));
    const blocked = await closeActive(leadId, lang);
    if (blocked) return fail(blocked);
    await lockIfAuto(ctx, leadId, "swarm");
    const autoApproved = pending.confirmedBy === "auto";
    const full: Brief = { ...pending.brief, userConfirmation: autoApproved ? "" : userConfirmation.trim(), ...(autoApproved ? { autoApproved: true } : {}) };
    if (store.lead(leadId)?.endedAt) return fail(tr("This team session has ended.", "这个团队会话已结束。", "這個團隊工作階段已結束。"));
    let run = await store.create(createRun({ id: store.newId(), leadAgentId: leadId, workspaceId: ctx.workspaceId, mode: "swarm", title: full.title, reason: pending.reason, rounds: 1, brief: full, planApproval: false, language: lang, now: now() }));
    await store.setPendingBrief(leadId, null);
    const P = promptsFor(lang);
    // The roster lists every role of the brief, so the entry member knows whom it can hand off to.
    const roster = rosterOf(ctx, run, [...pending.roles.map((name) => ({ name })), spec]);
    const goalContext = entryContext?.trim() || "";
    const kickoffPrompt = P.swarmKickoffPrompt(run, full, roster, spec, headerFor(spec, lang), goalContext);
    const lines: string[] = [];
    const lock = `${run.id}:${key(spec.name)}`;
    staffing.add(lock);
    try {
      const started = await dispatch(ctx, leadId, spec, kickoffPrompt, lang);
      run = await store.mutate(run.id, (current) => {
        if (current.status !== "active" || store.lead(leadId)?.endedAt) return current;
        const withMember = upsertMember(current, { role: spec.name, agentId: started.agentId, title: started.title, task: "" }, now());
        const { run: withHandoff, handoff } = addHandoff(withMember, { at: now(), from: leadId, to: started.agentId, taskId: null, kind: "goal", context: excerpt(`${full.goal}${goalContext ? `\n\n${goalContext}` : ""}`, 2000) }, now());
        // The goal was in the launch prompt: it reached the entry member already, so it owes nothing.
        const delivered = markHandoffDelivered(withHandoff, handoff.seq, now());
        return addPost(delivered, { author: "lead", agentId: leadId, kind: "brief", text: briefText(full, lang), to: [], files: [] }, now()).run;
      });
      if (run.status !== "active" || store.lead(leadId)?.endedAt) {
        if (!started.continued) await orca().closeTerminal(started.agentId);
        return fail(tr("This team session has ended.", "这个团队会话已结束。", "這個團隊工作階段已結束。"));
      }
      lines.push(`- ${memberLine(started.title, spec)}: ${started.continued ? tr("continued", "沿用已有成员", "沿用已有成員") : tr("started", "已启动", "已啟動")}`);
      if (started.note) lines.push(`  ${started.note}`);
      // The goal handoff is the swarm run's first Orca task and dispatch: the entry member's launch prompt carries the
      // goal, so the plugin injects nothing. A reused member's earlier dispatch is closed and the goal gets its own.
      const attached = await attachWorker(ctx, leadId, started, spec, lang, { title: full.title, spec: handoffBrief(spec, "", `${full.goal}${goalContext ? `\n\n${goalContext}` : ""}`) });
      if (attached.note) lines.push(`  ${attached.note}`);
    } catch (error) {
      if (store.lead(leadId)?.endedAt) return fail(tr("This team session has ended.", "这个团队会话已结束。", "這個團隊工作階段已結束。"));
      lines.push(`- ${spec.name}: ${tr("not started", "未启动", "未啟動")}: ${error instanceof Error ? error.message : String(error)}`);
      staffFailures.set(lock, { role: spec.name, message: error instanceof Error ? error.message : String(error) });
    } finally {
      staffing.delete(lock);
    }
    return ok([
      tr(`Swarm run ${run.id} "${run.title}" started. The goal was handed to ${spec.name}.`, `蜂群运行 ${run.id}「${run.title}」已启动。目标已交给 ${spec.name}。`, `蜂群執行 ${run.id}「${run.title}」已啟動。目標已交給 ${spec.name}。`),
      ...lines,
      "",
      tr("End your turn. The swarm runs on its own; the plugin messages you when a member reports back or needs attention.", "结束你的回合。蜂群会自主运行；有成员交回结果或需要关注时插件会给你发消息。", "結束你的回合。蜂群會自主執行；有成員交回結果或需要關注時外掛會給你發訊息。"),
    ].join("\n"), { runId: run.id, members: run.members.map(({ role, agentId, title }) => ({ role, agentId, title })) });
  }

  const kickoffTool = defineTool({
    name: L.kickoff,
    title: tr("Start a team or swarm run", "启动团队或蜂群运行", "啟動團隊或蜂群執行"),
    description: tr(
      `Team mode (${MODE_SPECS.team.pattern}) or swarm mode (${MODE_SPECS.swarm.pattern}): start the run on the brief recorded with ${L.brief}, once the user has confirmed them. For team mode, posts the brief, fills the task board and starts the roles. For swarm mode, posts the brief and starts the entry member with the goal. Returns at once; then end your turn: the plugin messages you when the run needs you. A team/swarm that auto-approves briefs starts when ${L.brief} records one; run this only when that start failed.`,
      `团队模式（${MODE_SPECS.team.pattern}）或蜂群模式（${MODE_SPECS.swarm.pattern}）：用户确认后，按 ${L.brief} 记录的简报启动运行。团队模式下会发布简报、填好任务板并同时启动各角色；蜂群模式下会发布简报并以目标启动入口成员。立即返回，之后结束你的回合：运行需要你时插件会给你发消息。开启了自动审批时在 ${L.brief} 记录简报后直接启动，只有那次失败时才需要运行它。`,
      `團隊模式（${MODE_SPECS.team.pattern}）或蜂群模式（${MODE_SPECS.swarm.pattern}）：使用者確認後，按 ${L.brief} 記錄的簡報啟動執行。團隊模式下會發布簡報、填好任務看板並同時啟動各角色；蜂群模式下會發布簡報並以目標啟動入口成員。立即回傳，之後結束你的回合：執行需要你時外掛會給你發訊息。開啟了自動核准時在 ${L.brief} 記錄簡報後直接啟動，只有那次失敗時才需要執行它。`,
    ),
    input: z.object({
      userConfirmation: z.string().optional().describe(tr("The user's words confirming the brief, quoted exactly from the message they sent after you showed it; not needed when the team auto-approves briefs", "用户确认简报的原话，必须原样引用你展示简报之后用户发的消息；开启自动审批时不需要", "使用者確認簡報的原話，必須原樣引用你展示簡報之後使用者發的訊息；開啟自動核准時不需要")),
      entryRole: z.string().optional().describe(tr("Swarm mode: the role or candidate that receives the goal first", "蜂群模式：第一个接到目标的角色或候选成员", "蜂群模式：第一個接到目標的角色或候選成員")),
      entryContext: z.string().optional().describe(tr("Swarm mode: opening context for the entry member (what to focus on, constraints)", "蜂群模式：给入口成员的开场说明（关注点、约束等）", "蜂群模式：給入口成員的開場說明（關注點、限制等）")),
    }),
    async execute({ userConfirmation, entryRole, entryContext }, { agent }) {
      const ctx = await leadContext(agent);
      const isSwarm = allowsMode(ctx.effective, "swarm") && !allowsMode(ctx.effective, "team");
      const isTeam = allowsMode(ctx.effective, "team");
      if (!isTeam && !isSwarm && !allowsMode(ctx.effective, "swarm")) return fail(refusal(ctx));
      if (!allowsMode(ctx.effective, "team") && !allowsMode(ctx.effective, "swarm")) return fail(refusal(ctx));
      const pending = store.pendingBrief(agent.id);
      if (!pending) return fail(tr(`No brief is recorded. Finish intake: run ${L.brief} with the brief, show it to the user and end your turn; start after they confirm.`, `还没有记录需求简报。请先完成需求对接：用 ${L.brief} 记录简报，展示给用户并结束本轮；用户确认后再启动。`, `還沒有記錄需求簡報。請先完成需求釐清：用 ${L.brief} 記錄簡報，呈現給使用者並結束本輪；使用者確認後再啟動。`));
      if (pending.confirmedBy !== "auto" && !(userConfirmation?.trim() && (await userConfirmed(agent.id, pending, userConfirmation)))) {
        return fail(tr(
          `userConfirmation must quote the user's reply to the brief recorded with ${L.brief}: a message they sent after you showed it. It does not match one. Show the user the brief, end your turn, and call this tool once they confirm.`,
          `userConfirmation 必须引用用户对 ${L.brief} 所记录简报的回复，也就是你展示简报之后用户发的消息，现在对不上。请把简报展示给用户并结束本轮，等用户确认后再调用。`,
          `userConfirmation 必須引用使用者對 ${L.brief} 所記錄簡報的回覆，也就是你展示簡報之後使用者發的訊息，現在對不上。請把簡報呈現給使用者並結束本輪，等使用者確認後再呼叫。`,
        ));
      }
      // If the effective mode includes swarm, check whether this is a swarm kickoff by presence of entryRole
      // or by effective mode being specifically swarm.
      const runAsSwarm = ctx.effective === "swarm" || (ctx.effective === "auto" && !!entryRole);
      if (runAsSwarm) return startSwarm(ctx, agent.id, pending, userConfirmation ?? "", entryRole, entryContext);
      return startTeam(ctx, agent.id, pending, userConfirmation ?? "");
    },
  });

  const tasksTool = defineTool({
    name: L.tasks,
    title: tr("Manage the task board", "管理任务板", "管理任務看板"),
    description: tr(
      "Team mode: add tasks, edit or reassign them (role), reopen a task (state todo; with feedback a done task goes back to its role), drop tasks, and approve or send back plans that wait for your approval. Members take open tasks; idle ones get them handed by the plugin.",
      "团队模式：新增任务、修改或改派任务（role）、重新打开任务（state todo；已完成的任务带 feedback 会退回给原角色）、取消任务，以及批准或打回等你审批的计划。成员会自己领取待办任务，空闲成员由插件派发。",
      "團隊模式：新增任務、修改或改派任務（role）、重新開啟任務（state todo；已完成的任務帶 feedback 會退回給原角色）、取消任務，以及核准或退回等你審核的計畫。成員會自己認領待辦任務，空閒成員由外掛派發。",
    ),
    input: z.object({
      add: z.array(z.object({
        title: z.string().min(1),
        detail: z.string().optional(),
        role: z.string().optional().describe(tr("The role that should do it: a fixed or formed role, or a new job name such as tester (with candidate); omit for anyone", "应该由哪个角色做：固定角色、你建的角色，或新的岗位名（例如 tester，同时填 candidate）；不填表示任何人", "應該由哪個角色做：固定角色、你建的角色，或新的職務名稱（例如 tester，同時填 candidate）；不填表示任何人")),
        candidate: z.string().optional().describe(tr("For a new job name in role: the candidate that does it; the role is formed on it for this session", "role 是新岗位名时填：由哪个候选成员来做；会在它上面为本会话建好这个角色", "role 是新職務名稱時填：由哪個候選成員來做；會在它上面為本工作階段建好這個角色")),
        after: z.array(z.union([z.number().int().min(1), z.string().min(1)])).optional().describe(tr("Tasks it waits for: ids such as T2 (a bare 2 is T2), or the position of an earlier task in this add list, counted from 1", "它要等待的任务：任务编号，例如 T2（只写 2 也表示 T2），或本次 add 列表中排在它前面的任务的序号（从 1 开始）", "它要等待的任務：任務編號，例如 T2（只寫 2 也表示 T2），或本次 add 清單中排在它前面的任務的序號（從 1 開始）")),
        files: z.array(z.string()).optional(),
      })).optional(),
      update: z.array(z.object({
        id: z.string().min(1),
        title: z.string().optional(),
        detail: z.string().optional(),
        role: z.string().nullable().optional().describe(tr("Reassign to a role, or null for anyone", "改派给某个角色，null 表示任何人", "改派給某個角色，null 表示任何人")),
        candidate: z.string().optional().describe(tr("For a new job name in role: the candidate that does it; the role is formed on it for this session", "role 是新岗位名时填：由哪个候选成员来做；会在它上面为本会话建好这个角色", "role 是新職務名稱時填：由哪個候選成員來做；會在它上面為本工作階段建好這個角色")),
        state: z.enum(["todo", "dropped"]).optional().describe(tr("todo reopens (a done task needs feedback); dropped cancels", "todo 重新打开（已完成的任务需要 feedback）；dropped 取消", "todo 重新開啟（已完成的任務需要 feedback）；dropped 取消")),
        after: z.array(z.union([z.number().int().min(1), z.string().min(1)])).optional().describe(tr("Ids of earlier tasks it waits for, such as T2 (2 means T2)", "它要等待的、排在它前面的任务编号，例如 T2（写 2 也表示 T2）", "它要等待的、排在它前面的任務編號，例如 T2（寫 2 也表示 T2）")),
        feedback: z.string().optional().describe(tr("Why it is reopened or reassigned; the next owner reads it", "为什么重新打开或改派；下一个负责人会看到", "為什麼重新開啟或改派；下一個負責人會看到")),
      })).optional(),
      review: z.array(z.object({
        id: z.string().min(1),
        approve: z.boolean(),
        feedback: z.string().optional().describe(tr("Required when sending a plan back", "打回计划时必填", "退回計畫時必填")),
      })).optional(),
    }),
    async execute({ add, update, review }, { agent }) {
      const ctx = await leadContext(agent);
      const run = leadTeamRun(agent.id);
      if (!run || run.status !== "active") return fail(tr(`There is no team run in progress. Start one with ${L.kickoff} after intake.`, `没有进行中的团队运行。完成需求对接后用 ${L.kickoff} 启动。`, `沒有進行中的團隊執行。完成需求釐清後用 ${L.kickoff} 啟動。`));
      const anyone = (role: string) => key(role) === "anyone" || role.trim() === "任何人";
      // Every role these changes name is checked first; new job names are formed on their candidates.
      const named = [...(add ?? []), ...(update ?? [])].filter((entry): entry is typeof entry & { role: string } => typeof entry.role === "string" && entry.role.trim() !== "" && !anyone(entry.role));
      const resolved = jobRoles(ctx, named);
      if (typeof resolved === "string") return fail(resolved);
      const helperRole = named.find((entry) => roleSpec(resolved.ctx, entry.role)?.name === HELPER);
      if (helperRole) return fail(unknownRole(ctx, helperRole.role));
      if (resolved.formed.length) await store.setSessionRoles(agent.id, resolved.ctx.sessionRoles);
      // Tasks name the role as it is spelled where it was made.
      const roleName = (role: string) => roleSpec(resolved.ctx, role)?.name ?? role;
      const errors: string[] = [];
      await store.mutate(run.id, (current) => {
        let state = current;
        if (add?.length) {
          const result = addTasks(state, add.map(({ candidate: _candidate, ...task }) => ({ ...task, role: task.role && !anyone(task.role) ? roleName(task.role) : null })), "lead", now());
          errors.push(...result.errors);
          state = result.run;
        }
        for (const { candidate: _candidate, ...change } of update ?? []) {
          const before = taskOf(state, change.id);
          if (before?.state === "done" && change.state === "todo") {
            const result = rejectTask(state, change.id, change.feedback ?? "", now());
            if (result.error) errors.push(result.error);
            else state = updateTasks(result.run, [{ ...change, state: undefined, feedback: undefined } as TaskChange], now()).run;
            continue;
          }
          const result = updateTasks(state, [{ ...change, role: change.role === undefined ? undefined : change.role && !anyone(change.role) ? roleName(change.role) : null } as TaskChange], now());
          errors.push(...result.errors);
          state = result.run;
          // A member that loses a task it is working on is told, so it stops instead of doing it twice.
          const after = taskOf(state, change.id);
          if (before?.state === "doing" && before.owner && before.ownerTitle && after?.owner !== before.owner) {
            const reason = change.feedback ? ` (${change.feedback.trim()})` : "";
            const text = inLanguage(lang, `${before.id} "${before.title}": the lead ${after?.state === "dropped" ? "dropped it" : "took it off you"}${reason}. Stop working on it.`, `${before.id}「${before.title}」：协调器${after?.state === "dropped" ? "已取消这个任务" : "已把它从你这里收回"}${reason}。请停止这个任务。`, `${before.id}「${before.title}」：協調者${after?.state === "dropped" ? "已取消這個任務" : "已把它從你這裡收回"}${reason}。請停止這個任務。`);
            state = addPost(state, { author: "lead", agentId: agent.id, kind: "note", text, to: [before.ownerTitle], files: [] }, now()).run;
          }
        }
        // A verdict reaches its owner through the plugin: the next tool result of a working owner, or a wake-up when idle.
        for (const verdict of review ?? []) {
          const result = reviewPlan(state, verdict.id, verdict.approve, verdict.feedback ?? "", now());
          if (result.error) errors.push(result.error);
          else state = result.run;
        }
        return { ...state, status: "active" };
      });
      await advance(run.id);
      const latest = store.get(run.id)!;
      return leadMail(agent.id, ok([
        errors.length ? `${tr("Some changes were not made:", "部分修改没有完成：", "部分修改沒有完成：")}\n${errors.map((error) => `- ${error}`).join("\n")}\n` : tr("Done.", "已完成。", "已完成。"),
        taskBoardText(latest, lang, leadReadsOne),
        "",
        tr("End your turn; the plugin messages you when the members have reported.", "结束你的回合；成员汇报后插件会给你发消息。", "結束你的回合；成員回報後外掛會給你發訊息。"),
      ].join("\n")));
    },
  });

  const broadcastTool = defineTool({
    name: L.broadcast,
    title: tr("Post to the team", "发给团队", "發給團隊"),
    description: tr(
      "Team mode: post a message from you on the board and send it to the members (all, or the given roles). Use it to settle a contradiction or answer a question; members that finished go back to work on it.",
      "团队模式：以你的名义在黑板上发帖并发给成员（全部，或指定角色）。用于解决分歧或回答问题；已完成的成员会据此继续工作。",
      "團隊模式：以你的名義在黑板上發文並傳給成員（全部，或指定角色）。用於解決分歧或回答問題；已完成的成員會據此繼續工作。",
    ),
    input: z.object({
      message: z.string().min(1),
      roles: z.array(z.string().min(1)).optional().describe(tr("Only these roles; every member of the run when omitted", "只发给这些角色；不填则发给本次运行的所有成员", "只發給這些角色；不填則發給本次執行的所有成員")),
    }),
    async execute({ message, roles }, { agent }) {
      await leadContext(agent);
      const run = leadTeamRun(agent.id);
      if (!run) return fail(tr(`There is no team run. Start one with ${L.kickoff} after intake.`, `没有团队运行。完成需求对接后用 ${L.kickoff} 启动。`, `沒有團隊執行。完成需求釐清後用 ${L.kickoff} 啟動。`));
      const wanted = roles?.length ? new Set(roles.map(key)) : null;
      const targets = run.members.filter((member) => member.state !== "failed" && !member.retired && (!wanted || wanted.has(key(member.role))));
      if (!targets.length) return fail(tr(`No member of run ${run.id} matches ${roles?.join(", ")}.`, `运行 ${run.id} 中没有成员匹配 ${roles?.join(", ")}。`, `執行 ${run.id} 中沒有成員符合 ${roles?.join(", ")}。`));
      let posted = 0;
      let next = await store.mutate(run.id, (current) => {
        const result = addPost({ ...current, status: "active" }, { author: "lead", agentId: agent.id, kind: "note", text: message, to: roles?.length ? roles : [TO_ALL], files: [] }, now());
        posted = result.post.seq;
        return result.run;
      });
      const idle: RunMember[] = [];
      for (const member of targets) {
        // Only an idle member is woken, and its state follows only a send that went through, so no turn is interrupted.
        const unread = inboxOf(store.get(run.id)!, member.agentId);
        const sent = await sendIfIdle(member.agentId, promptsFor(next.language).mentionPrompt(next, unread.length ? unread : next.posts.filter((post) => post.seq === posted))).catch(() => false);
        if (!sent) continue;
        idle.push(member);
        next = await store.mutate(run.id, (current) => markInbox(wakeMembers(current, [member.agentId], now()), member.agentId, Math.max(posted, unread.at(-1)?.seq ?? 0), now()));
      }
      const running = targets.filter((member) => !idle.includes(member));
      return leadMail(agent.id, ok([
        tr(`Posted on the board of run ${run.id} (round ${next.round} of ${next.rounds}).`, `已发到运行 ${run.id} 的黑板（第 ${next.round}/${next.rounds} 轮）。`, `已發到執行 ${run.id} 的黑板（第 ${next.round}/${next.rounds} 輪）。`),
        idle.length ? tr(`Sent to: ${idle.map((member) => member.title).join(", ")}.`, `已发给：${idle.map((member) => member.title).join(", ")}。`, `已發給：${idle.map((member) => member.title).join(", ")}。`) : "",
        running.length ? tr(`Still working, it reaches them with their next tool result: ${running.map((member) => member.title).join(", ")}.`, `仍在工作的成员会在下一次工具返回中收到：${running.map((member) => member.title).join(", ")}。`, `仍在工作的成員會在下一次工具回傳時收到：${running.map((member) => member.title).join(", ")}。`) : "",
        tr("End your turn; the plugin messages you when they answer or report.", "结束你的回合；他们回复或汇报后插件会给你发消息。", "結束你的回合；他們回覆或回報後外掛會給你發訊息。"),
      ].filter(Boolean).join("\n")));
    },
  });

  const sendTool = defineTool({
    name: L.send,
    title: tr("Message a member", "发消息给成员", "發訊息給成員"),
    description: tr(
      "Send a follow-up to one member of the current run, for example to fix an incomplete result. The member must have finished its turn.",
      "给当前运行的某个成员发后续消息，例如让它补全不完整的结果。该成员必须已结束本轮。",
      "給目前執行的某個成員發後續訊息，例如讓它補全不完整的結果。該成員必須已結束本輪。",
    ),
    input: z.object({
      role: z.string().optional().describe(tr("The member's role", "成员的角色", "成員的角色")),
      agentId: z.string().optional().describe(tr("The member's agent id, when several members share a role", "成员的 agent id（多个成员共用一个角色时）", "成員的 agent id（多個成員共用一個角色時）")),
      message: z.string().min(1),
    }),
    async execute({ role, agentId, message }, { agent }) {
      const ctx = await leadContext(agent);
      const run = store.leadRun(agent.id, false);
      if (!run) return fail(tr(`There is no run yet. Use ${L.delegate} or ${L.kickoff}.`, `还没有运行。请用 ${L.delegate} 或 ${L.kickoff}。`, `還沒有執行。請用 ${L.delegate} 或 ${L.kickoff}。`));
      const member = agentId ? memberOf(run, agentId) : [...run.members].reverse().find((entry) => role !== undefined && key(entry.role) === key(role) && !entry.retired);
      if (!member) return fail(tr(`No member of run ${run.id} matches ${agentId ?? role ?? "(no role or agentId given)"}. Members: ${run.members.map((entry) => memberName(entry)).join(", ")}.`, `运行 ${run.id} 中没有成员匹配 ${agentId ?? role ?? "（未给出 role 或 agentId）"}。成员：${run.members.map((entry) => memberName(entry, true)).join(", ")}。`, `執行 ${run.id} 中沒有成員符合 ${agentId ?? role ?? "（未給出 role 或 agentId）"}。成員：${run.members.map((entry) => memberName(entry, true)).join(", ")}。`));
      if (!(await isIdleAgent(member.agentId, ctx.lead.workspaceId))) return fail(tr(`${member.title} is still working: end your turn and send it once it has reported (the plugin tells you), so the message doesn't interrupt it. In team mode, a board post reaches it in its next command output.`, `${member.title} 还在工作：先结束你的回合，等它汇报后再发（插件会通知你），以免打断它。团队模式下，黑板帖子会在它下一次命令输出中送达。`, `${member.title} 還在工作：先結束你的回合，等它回報後再發（外掛會通知你），以免打斷它。團隊模式下，黑板貼文會在它下一次命令輸出中送達。`));
      const spec = roleSpec(ctx, member.role);
      const header = spec ? headerFor(spec, run.language) : "";
      const MP = promptsFor(run.language);
      if (run.mode === "team" || run.mode === "swarm") {
        let posted = 0;
        const withPost = await store.mutate(run.id, (current) => {
          const result = addPost({ ...current, status: "active" }, { author: "lead", agentId: agent.id, kind: "note", text: message, to: [member.title], files: [] }, now());
          posted = result.post.seq;
          return result.run;
        });
        const unread = inboxOf(withPost, member.agentId);
        const sent = await sendIfIdle(member.agentId, MP.mentionPrompt(withPost, unread)).catch(() => false);
        if (!sent) return leadMail(agent.id, fail(tr(`${member.title} just started working; it gets your message with its next tool result.`, `${member.title} 刚开始工作，会在下一次工具返回中收到你的消息。`, `${member.title} 剛開始工作，會在下一次工具回傳時收到你的訊息。`)));
        await store.mutate(run.id, (current) => markInbox(wakeMembers(current, [member.agentId], now()), member.agentId, Math.max(posted, unread.at(-1)?.seq ?? 0), now()));
      } else {
        const sent = await sendIfIdle(member.agentId, MP.delegationTaskPrompt(run, header ? `${header}\n\n${message}` : message)).catch(() => false);
        if (!sent) return leadMail(agent.id, fail(tr(`${member.title} just started working: end your turn and send it once it has reported.`, `${member.title} 刚开始工作：先结束你的回合，等它汇报后再发。`, `${member.title} 剛開始工作：先結束你的回合，等它回報後再發。`)));
        await store.mutate(run.id, (current) => {
          const batch = startBatch({ ...current, status: "active" }, now());
          // A follow-up is a packet of its own for one member, in the member's existing context.
          const opened = addBatch(batch, { title: excerpt(message.split("\n").find((line) => line.trim()) ?? message, 60), reason: "", warnings: [], followUp: true }, now());
          return mirrorTask(updateMember(opened, member.agentId, { state: "working", collected: false, task: message, dispatchedAt: now() }, now()), member.role, member.agentId, member.title, message);
        });
        if (spec) await store.log(run.id, [contextEvent(member.agentId, spec, true, member.title)]);
      }
      return leadMail(agent.id, ok(tr(`Sent to ${member.title}. End your turn; the plugin messages you when it reports.`, `已发给 ${member.title}。结束你的回合；它汇报后插件会给你发消息。`, `已發給 ${member.title}。結束你的回合；它回報後外掛會給你發訊息。`)));
    },
  });

  // The lead never waits in this command: it ends its turn, and the plugin messages it when the run needs it (see
  // nextStep). The command only collects what has come in, so the lead's session isn't held up while members work.
  const waitTool = defineTool({
    name: L.wait,
    title: tr("Collect the team's results", "收取团队结果", "收取團隊結果"),
    description: tr(
      "Returns at once with what has come in: members' results, messages to you, plans waiting for your approval, members that need the user. Never wait for members in a command: after you act, end your turn, and the plugin messages you when every member has finished, a plan waits, a member writes to you or needs the user.",
      "立即返回已经收到的内容：成员的结果、发给你的消息、等你审批的计划、需要用户处理的成员。不要在命令里等成员：处理完后结束你的回合，所有成员完成、有计划待审批、有成员给你发消息或需要用户处理时，插件会给你发消息。",
      "立即回傳已經收到的內容：成員的結果、發給你的訊息、等你審核的計畫、需要使用者處理的成員。不要在命令裡等成員：處理完後結束你的回合，所有成員完成、有計畫待審核、有成員給你發訊息或需要使用者處理時，外掛會給你發訊息。",
    ),
    // Older leads may still pass a timeout; it is ignored.
    input: z.object({ timeoutSeconds: z.number().optional().describe(tr("Ignored: this command returns at once", "已忽略：本命令立即返回", "已忽略：本命令立即回傳")) }),
    async execute(_input, { agent }) {
      const ctx = await leadContext(agent);
      const first = store.leadRun(agent.id, false);
      if (!first) return fail(tr(`There is no run yet. Use ${L.delegate} or ${L.kickoff}.`, `还没有运行。请用 ${L.delegate} 或 ${L.kickoff}。`, `還沒有執行。請用 ${L.delegate} 或 ${L.kickoff}。`));
      // Catch up on members whose turn end was missed meanwhile (for example while the plugin reloaded), once.
      if (first.members.some((member) => member.state === "working" || member.state === "attention")) await reconcile(first.id).catch((error) => console.error(`[ensemble] reconcile ${first.id} failed`, error));
      // A run isn't finished while the plugin is starting members for roles that have work.
      const finished = (run: Run) => runFinished(run) && !isStaffing(run.id) && (run.mode !== "team" || !staffableRoles(ctx, run).length);
      const run = store.get(first.id)!;
      const final = finished(run);
      const { text, readSeq } = resultsText(run);
      await store.mutate(run.id, (current) => ({ ...markCollected(current, now(), readSeq), notifiedRound: final ? Math.max(current.notifiedRound, current.round) : current.notifiedRound }));
      const endTurn = tr("End your turn now; the plugin messages you when the run needs you.", "现在结束你的回合；运行需要你时插件会给你发消息。", "現在結束你的回合；執行需要你時外掛會給你發訊息。");
      const stalled = promptsFor(lang).stalledLine(run);
      // No member at work, and a role with work could not be started: that, not "still working", is why nothing moves.
      const unstaffed = !final && run.mode === "team" && !workingMembers(run).length ? staffFailuresOf(run.id).filter((failure) => staffableRoles(ctx, run).some((role) => key(role) === key(failure.role))) : [];
      const head = final
        ? run.mode === "team"
          ? tr("The team run has finished. Check the done tasks against the brief's acceptance criteria, send back what misses them, and report to the user.", "团队运行已结束。请对照简报的验收标准检查已完成的任务，把不达标的打回，然后向用户汇报。", "團隊執行已結束。請對照簡報的驗收標準檢查已完成的任務，把不達標的退回，然後向使用者回報。") + (stalled ? `\n${stalled}` : "")
          : run.mode === "swarm"
            ? tr("Every member has reported back. Check the success criteria, then report to the user; your reply is recorded as the swarm's summary.", "所有成员都已交回结果。请对照成功标准检查，然后向用户汇报；你的回复会记录为这次蜂群运行的总结。", "所有成員都已交回結果。請對照成功標準檢查，然後向使用者回報；你的回覆會記錄為這次蜂群執行的總結。")
            : tr("Every member has finished.", "所有成员都已完成。", "所有成員都已完成。")
        : pendingPlans(run).length
          ? tr(`Plans wait for your approval: review them with ${L.tasks}, then end your turn.`, `有计划等你审批：用 ${L.tasks} 审批，然后结束你的回合。`, `有計畫等你審核：用 ${L.tasks} 審核，然後結束你的回合。`)
          : run.members.some((member) => member.state === "attention")
            ? tr(`A member needs the user (a permission prompt or an error): tell the user which one. ${endTurn}`, `有成员需要用户处理（权限请求或出错）：告诉用户是哪一个。${endTurn}`, `有成員需要使用者處理（權限請求或發生錯誤）：告訴使用者是哪一個。${endTurn}`)
            : unstaffed.length
              ? tr(
                  `No member is working: the plugin could not start a member for ${unstaffed.map((failure) => `${failure.role} (${failure.message})`).join("; ")}. It tries again every 30 seconds. Remove the cause, or give the tasks to another role (${L.tasks}), and tell the user if it needs them.`,
                  `没有成员在工作：插件无法为 ${unstaffed.map((failure) => `${failure.role}（${failure.message}）`).join("；")} 启动成员，每 30 秒会重试一次。请排除原因，或把任务交给别的角色（${L.tasks}）；需要用户处理时告诉用户。`,
                  `沒有成員在工作：外掛無法為 ${unstaffed.map((failure) => `${failure.role}（${failure.message}）`).join("；")} 啟動成員，每 30 秒會重試一次。請排除原因，或把任務交給別的角色（${L.tasks}）；需要使用者處理時告訴使用者。`,
                )
              : run.mode === "swarm" && stalled
                ? tr(`The swarm run is not finished. ${stalled} ${endTurn}`, `蜂群运行尚未结束。${stalled}${endTurn}`, `蜂群執行尚未結束。${stalled}${endTurn}`)
                : tr(`Members are still working. ${endTurn}`, `成员还在工作。${endTurn}`, `成員還在工作。${endTurn}`);
      return leadMail(agent.id, ok(`${head}\n\n${text}`, { runId: run.id, final, members: run.members.map(({ role, title, state }) => ({ role, title, state })) }));
    },
  });

  const boardTool = defineTool({
    name: L.board,
    title: tr("Read the team board", "读取团队黑板", "讀取團隊黑板"),
    description: tr("Team mode: read the shared board of the current team run: the task board, the brief and every member's posts. With task, one task in full: its detail, whole result, plan and feedback.", "团队模式：读取当前团队运行的共享黑板：任务板、需求简报和每个成员的帖子。给出 task 时读取单个任务的全文：说明、完整结果、计划和打回意见。", "團隊模式：讀取目前團隊執行的共享黑板：任務看板、需求簡報和每個成員的貼文。給出 task 時讀取單個任務的全文：說明、完整結果、計畫和退回意見。"),
    input: z.object({
      since: z.number().int().min(0).optional().describe(tr("Only posts after this number", "只读取这个编号之后的帖子", "只讀取這個編號之後的貼文")),
      task: z.string().min(1).optional().describe(tr("A task id such as T1: show that task in full instead of the board", "任务编号，例如 T1：只显示这个任务的全文，不显示黑板", "任務編號，例如 T1：只顯示這個任務的全文，不顯示黑板")),
    }),
    async execute({ since, task }, { agent }) {
      await leadContext(agent);
      const run = leadTeamRun(agent.id);
      if (!run) return fail(tr("There is no team run.", "没有团队运行。", "沒有團隊執行。"));
      if (task) return leadMail(agent.id, oneTask(run, task));
      const page = boardPage(run, since ?? 0, BOARD_LIMIT);
      await store.mutate(run.id, (current) => ({ ...current, leadReadSeq: Math.max(current.leadReadSeq, page.lastSeq) }));
      return leadMail(agent.id, ok(`${runSummary(run, leadReadsOne)}\n\n${page.text}`));
    },
  });

  const closeTool = defineTool({
    name: L.close,
    title: tr("Close the run", "结束运行", "結束執行"),
    description: tr(
      "End the current run once the user accepted its result: it is closed, file claims are released, and with closeMembers the members' terminals are closed. A new run also closes the previous one.",
      "用户接受结果后结束当前运行：运行关闭、释放文件认领；设置 closeMembers 时会关闭成员的终端。启动新运行也会关闭上一次运行。",
      "使用者接受結果後結束目前執行：執行關閉、釋放檔案認領；設定 closeMembers 時會關閉成員的終端。啟動新執行也會關閉上一次執行。",
    ),
    input: z.object({
      closeMembers: z.boolean().optional().describe(tr("Close the members' terminals; they are started again when needed", "关闭成员的终端；需要时会重新启动", "關閉成員的終端；需要時會重新啟動")),
      archiveMembers: z.boolean().optional().describe(tr("Same as closeMembers", "同 closeMembers", "同 closeMembers")),
      note: z.string().optional().describe(tr("A closing note for the board", "写在黑板上的结束说明", "寫在黑板上的結束說明")),
    }),
    async execute({ closeMembers, archiveMembers: legacyArchive, note }, { agent }) {
      const archiveMembers = closeMembers ?? legacyArchive;
      await leadContext(agent);
      const run = store.leadRun(agent.id, true);
      if (!run) return ok(tr("No run is in progress.", "没有进行中的运行。", "沒有進行中的執行。"));
      const working = workingMembers(run);
      if (working.length) return fail(tr(`${working.map((member) => member.title).join(", ")} still work: end your turn until they report (the plugin tells you).`, `${working.map((member) => member.title).join(", ")} 还在工作：先结束你的回合，等它们汇报（插件会通知你）。`, `${working.map((member) => member.title).join(", ")} 還在工作：先結束你的回合，等它們回報（外掛會通知你）。`));
      await store.mutate(run.id, (current) => {
        const noted = note?.trim() && (current.mode === "team" || current.mode === "swarm") ? addPost(current, { author: "lead", agentId: agent.id, kind: "note", text: note.trim(), to: [], files: [] }, now()).run : current;
        return { ...noted, status: "closed", claims: [], updatedAt: now() };
      });
      let archived = 0;
      let stopped = 0;
      if (archiveMembers) {
        for (const member of run.members) {
          // Orca's orchestration stops the member's worker first, so its dispatch is fenced and nothing else reaches
          // the agent. It closes only a terminal Orca started itself; the plugin's close below covers the rest. A stop
          // that fails is the plugin's to log, never the lead's to hear about.
          const session = store.member(member.agentId);
          if (orchestra?.holds(session)) {
            const result = await orchestra.stop(session.dispatchId);
            if (result.ok) stopped += 1;
            else orca().orca.log(`[ensemble] run ${run.id}: Orca did not stop the worker of ${member.title} (${session.dispatchId}): ${result.error ?? result.state}`);
          }
          if (!(await isIdleAgent(member.agentId, store.lead(agent.id)?.workspaceId ?? null))) continue;
          await orca().closeTerminal(member.agentId).then(() => { archived += 1; }, () => undefined);
        }
      }
      const open = run.tasks.filter((task) => task.state === "todo" || task.state === "doing");
      const ids = open.map((task) => task.id).join(", ");
      const stoppedNote = (inLanguage(lang, ` Stopped ${stopped} member worker${stopped === 1 ? "" : "s"} in Orca.`, `已停止 ${stopped} 个成员的 Orca 工作单元。`, `已停止 ${stopped} 個成員的 Orca 工作單元。`));
      return ok(inLanguage(lang, `Closed run ${run.id} "${run.title}".${archiveMembers ? ` Closed ${archived} member terminal${archived === 1 ? "" : "s"}.${stopped ? stoppedNote : ""}` : ""}${open.length ? ` ${open.length} task${open.length === 1 ? " was" : "s were"} still open: ${ids}.` : ""}`, `已结束运行 ${run.id}「${run.title}」。${archiveMembers ? `已关闭 ${archived} 个成员的终端。${stopped ? stoppedNote : ""}` : ""}${open.length ? `还有 ${open.length} 个任务未完成：${ids}。` : ""}`, `已結束執行 ${run.id}「${run.title}」。${archiveMembers ? `已關閉 ${archived} 個成員的終端。${stopped ? stoppedNote : ""}` : ""}${open.length ? `還有 ${open.length} 個任務未完成：${ids}。` : ""}`));
    },
  });

  // ----- Member tools

  const readTool = defineTool({
    name: MEMBER_TOOLS.read,
    title: tr("Read the team board", "读取团队黑板", "讀取團隊黑板"),
    description: tr("Read your team run's shared board: the brief the user agreed, the task board, claimed files and every member's posts. With task, one task in full: its detail, whole result, plan and feedback.", "读取你所在团队运行的共享黑板：用户确认的需求简报、任务板、已认领的文件和每个成员的帖子。给出 task 时读取单个任务的全文：说明、完整结果、计划和打回意见。", "讀取你所在團隊執行的共享黑板：使用者確認的需求簡報、任務看板、已認領的檔案和每個成員的貼文。給出 task 時讀取單個任務的全文：說明、完整結果、計畫和退回意見。"),
    input: z.object({
      since: z.number().int().min(0).optional().describe(tr("Only posts after this number; all posts and the brief when omitted", "只读取这个编号之后的帖子；不填则读取全部帖子和简报", "只讀取這個編號之後的貼文；不填則讀取全部貼文和簡報")),
      task: z.string().min(1).optional().describe(tr("A task id such as T1: show that task in full instead of the board", "任务编号，例如 T1：只显示这个任务的全文，不显示黑板", "任務編號，例如 T1：只顯示這個任務的全文，不顯示黑板")),
    }),
    async execute({ since, task }, { agent }) {
      await store.load();
      const found = await memberTeamRun(agent.id);
      if (!found) return fail(notInTeam);
      const { run, member } = found;
      if (task) return withMail(run.id, agent.id, oneTask(run, task));
      const claims = run.claims.length ? `\n\n${tr("Claimed paths", "已认领的路径", "已認領的路徑")}: ${run.claims.map((claim) => `${claim.path || "."} (${claim.role})`).join(", ")}` : "";
      const page = boardPage(run, since ?? 0, BOARD_LIMIT);
      const ready = run.tasks.filter((task) => taskReady(run, task) && mayTake(member, task)).map((task) => task.id);
      await store.mutate(run.id, (current) => markInbox(updateMember(current, agent.id, { readSeq: Math.max(memberOf(current, agent.id)?.readSeq ?? 0, page.lastSeq) }, now()), agent.id, page.lastSeq, now()));
      return withMail(run.id, agent.id, ok([
        tr(`Team run ${run.id}, round ${run.round} of ${run.rounds}. You are ${key(member.title) === key(member.role) ? `the ${member.role} member` : memberName(member)}.`, `团队运行 ${run.id}，第 ${run.round}/${run.rounds} 轮。你是${key(member.title) === key(member.role) ? ` ${member.role} 角色的成员` : ` ${memberName(member, true)}`}。`, `團隊執行 ${run.id}，第 ${run.round}/${run.rounds} 輪。你是${key(member.title) === key(member.role) ? ` ${member.role} 角色的成員` : ` ${memberName(member, true)}`}。`) + (member.retired ? tr(" You were replaced in this run: take no more tasks.", "你在这次运行中已被替换：不要再领取任务。", "你在這次執行中已被替換：不要再認領任務。") : ""),
        "",
        taskBoardText(run, lang, memberReadsOne),
        ready.length ? tr(`Ready for you: ${ready.join(", ")}.`, `你可以领取：${ready.join(", ")}。`, `你可以認領：${ready.join(", ")}。`) : tr("No task is ready for you.", "现在没有你可以领取的任务。", "現在沒有你可以認領的任務。"),
        "",
        page.text + claims,
      ].join("\n")));
    },
  });

  const postTool = defineTool({
    name: MEMBER_TOOLS.post,
    title: tr("Post to the team board", "在团队黑板发帖", "在團隊黑板發文"),
    description: tr(
      `Post on your team run's shared board. Kinds: update (a decision others depend on), finding (a problem in someone's work), question (set "to"), answer, done (your part is finished: what changed and how you checked it). Address roles, "lead" or "${TO_ALL}" with "to"; addressed members get it in their next tool result, and are woken when idle.`,
      `在团队运行的共享黑板上发帖。kind：update（别人依赖的决定）、finding（别人工作中的问题）、question（需设置 "to"）、answer、done（你的部分完成了：改了什么、怎么验证的）。用 "to" 指定角色、成员名、"lead" 或 "${TO_ALL}"；收件成员会在下一次工具返回中收到，空闲时会被唤醒。`,
      `在團隊執行的共享黑板上發文。kind：update（別人依賴的決定）、finding（別人工作中的問題）、question（需設定 "to"）、answer、done（你的部分完成了：改了什麼、怎麼驗證的）。用 "to" 指定角色、成員名、"lead" 或 "${TO_ALL}"；收件成員會在下一次工具回傳時收到，空閒時會被喚醒。`,
    ),
    input: z.object({
      kind: z.enum(MEMBER_POST_KINDS),
      text: z.string().min(1),
      to: z.array(z.string().min(1)).optional().describe(tr(`Role names, a member's title, "lead", or "${TO_ALL}"`, `角色名、成员名、"lead" 或 "${TO_ALL}"`, `角色名、成員名、"lead" 或 "${TO_ALL}"`)),
      files: z.array(z.string().min(1)).optional().describe(tr("Files the post is about", "帖子涉及的文件", "貼文涉及的檔案")),
    }),
    async execute({ kind, text, to, files }, { agent }) {
      await store.load();
      const found = await memberTeamRun(agent.id);
      if (!found) return fail(notInTeam);
      const { member } = found;
      const recipients = [...new Set((to ?? []).map((name) => name.trim()).filter(Boolean))];
      let posted = 0;
      const run = await store.mutate(found.run.id, (current) => {
        const result = addPost(current, { author: member.role, agentId: agent.id, kind, text, to: recipients, files: files ?? [] }, now());
        posted = result.post.seq;
        return result.run;
      });
      const notes: string[] = [];
      const everyone = recipients.some((name) => key(name) === TO_ALL);
      if (recipients.some((name) => key(name) === "lead")) {
        // The plugin wakes an idle lead with it (and keeps trying while it's busy); a busy one also gets it in its output.
        await advance(run.id).catch((error) => console.error(`[ensemble] telling the lead of ${run.id}`, error));
        const told = (store.get(run.id)?.leadInboxSeq ?? 0) >= posted;
        const ended = !!store.lead(run.leadAgentId)?.endedAt;
        notes.push(told ? tr("The lead was told.", "已通知协调器。", "已通知協調者。") : ended ? tr("The lead session has ended.", "协调器会话已结束。", "協調者工作階段已結束。") : tr("The lead gets it as soon as it is free.", "协调器空闲时会收到。", "協調者空閒時會收到。"));
      }
      const targets = run.members.filter((entry) => entry.agentId !== agent.id && !entry.retired && entry.state !== "failed" && (everyone || recipients.some((name) => key(name) === key(entry.role) || key(name) === key(entry.title))));
      for (const name of recipients) {
        if (key(name) !== "lead" && key(name) !== TO_ALL && !run.members.some((entry) => key(entry.role) === key(name) || key(entry.title) === key(name))) notes.push(tr(`No member of this run has the role or title "${name}".`, `本次运行中没有角色或成员名为「${name}」的成员。`, `本次執行中沒有角色或成員名為「${name}」的成員。`));
      }
      for (const target of targets) {
        if (target.state === "working" || target.state === "attention") {
          notes.push(tr(`${target.title} gets it with its next tool result.`, `${target.title} 会在下一次工具返回中收到。`, `${target.title} 會在下一次工具回傳時收到。`));
        } else if (target.state === "done" && target.nudges < MAX_NUDGES && run.status === "active") {
          const unread = inboxOf(store.get(run.id)!, target.agentId);
          const sent = await sendIfIdle(target.agentId, promptsFor(run.language).mentionPrompt(run, unread)).catch(() => false);
          if (sent) await store.mutate(run.id, (current) => markInbox(updateMember(current, target.agentId, { state: "working", nudges: target.nudges + 1, collected: false, dispatchedAt: now() }, now()), target.agentId, unread.at(-1)?.seq ?? posted, now()));
          notes.push(sent ? tr(`${target.title} was woken to answer.`, `已唤醒 ${target.title} 来回复。`, `已喚醒 ${target.title} 來回復。`) : tr(`${target.title} will see it on the board.`, `${target.title} 会在黑板上看到。`, `${target.title} 會在黑板上看到。`));
        } else {
          notes.push(tr(`${target.title} will see it on the board.`, `${target.title} 会在黑板上看到。`, `${target.title} 會在黑板上看到。`));
        }
      }
      return withMail(run.id, agent.id, ok([tr(`Posted #${posted}.`, `已发帖 #${posted}。`, `已發文 #${posted}。`), ...notes, kind === "done" ? tr("Your claims are released. End your turn now unless a task is ready for you.", "你的认领已释放。如果没有可领取的任务，请现在结束本轮。", "你的認領已釋放。如果沒有可認領的任務，請現在結束本輪。") : ""].filter(Boolean).join(" ")));
    },
  });

  const claimTool = defineTool({
    name: MEMBER_TOOLS.claim,
    title: tr("Claim files", "认领文件", "認領檔案"),
    description: tr(
      "Claim the files or folders you are about to edit, so no other member edits them at the same time; or release them. Nothing is claimed when another member holds an overlapping path. Claiming a task already claims its files.",
      "认领你要修改的文件或文件夹，避免其他成员同时修改；也可以释放。别人持有重叠路径时不会认领任何路径。领取任务时已经一并认领了它的文件。",
      "認領你要修改的檔案或資料夾，避免其他成員同時修改；也可以釋放。別人持有重疊路徑時不會認領任何路徑。認領任務時已經一併認領了它的檔案。",
    ),
    input: z.object({
      paths: z.array(z.string()).min(1).describe(tr('Repository-relative files or folders; "." is the whole repository', '仓库内的相对路径（文件或文件夹）；"." 表示整个仓库', '倉庫內的相對路徑（檔案或資料夾）；"." 表示整個倉庫')),
      release: z.boolean().optional().describe(tr("Release these paths instead of claiming them", "改为释放这些路径", "改為釋放這些路徑")),
    }),
    async execute({ paths, release }, { agent }) {
      await store.load();
      const found = await memberTeamRun(agent.id);
      if (!found) return fail(notInTeam);
      if (release) {
        await store.mutate(found.run.id, (current) => releaseClaims(current, agent.id, paths));
        return withMail(found.run.id, agent.id, ok(tr(`Released ${paths.join(", ")}.`, `已释放 ${paths.join(", ")}。`, `已釋放 ${paths.join(", ")}。`)));
      }
      let conflicts: ReturnType<typeof claimPaths>["conflicts"] = [];
      await store.mutate(found.run.id, (current) => {
        const result = claimPaths(current, agent.id, paths, now());
        conflicts = result.conflicts;
        return result.run;
      });
      if (conflicts.length) {
        await store.log(found.run.id, [{ component: "claims", action: "conflict", direction: "in", from: agent.id, to: [...new Set(conflicts.map((conflict) => conflict.heldBy))], subject: conflicts.map((conflict) => conflict.path).join(", "), note: conflicts.map((conflict) => `${conflict.held} (${conflict.heldBy})`).join(", ") }]);
        return withMail(found.run.id, agent.id, fail(inLanguage(lang, `Nothing claimed: ${conflicts.map((conflict) => `${conflict.path} overlaps ${conflict.held}, held by ${conflict.heldBy}`).join("; ")}. Ask them on the board (${MEMBER_TOOLS.post} kind "question" with "to") instead of editing it.`, `没有认领任何路径：${conflicts.map((conflict) => `${conflict.path} 与 ${conflict.held} 重叠（被 ${conflict.heldBy} 持有）`).join("；")}。请在黑板上问对方（${MEMBER_TOOLS.post}，kind "question"，设置 "to"），不要直接修改。`, `沒有認領任何路徑：${conflicts.map((conflict) => `${conflict.path} 與 ${conflict.held} 重疊（被 ${conflict.heldBy} 持有）`).join("；")}。請在黑板上問對方（${MEMBER_TOOLS.post}，kind "question"，設定 "to"），不要直接修改。`)));
      }
      return withMail(found.run.id, agent.id, ok(tr(`Claimed ${paths.join(", ")}. Your claims are released when you post "done" or your turn ends.`, `已认领 ${paths.join(", ")}。发 "done" 帖子或本轮结束时会自动释放。`, `已認領 ${paths.join(", ")}。發 "done" 貼文或本輪結束時會自動釋放。`)));
    },
  });

  const taskTool = defineTool({
    name: MEMBER_TOOLS.task,
    title: tr("Work with the task board", "操作任务板", "操作任務看板"),
    description: tr(
      'Your team run\'s task board. action "claim": take a ready task (the given id, or the next ready one for you); "done": finish your task with a result (what you changed and how you checked it); "release": put your task back; "add": add a task for work you found (title, detail, role, after, files); "plan": submit your plan for a task when the run needs plan approval; "reject": send another member\'s done task back to its role with a reason (review); "show": one task in full (id), with its whole result.',
      '你所在团队运行的任务板。action "claim"：领取一个可做的任务（指定 id，或领取下一个适合你的）；"done"：带 result 完成你的任务（改了什么、怎么验证的）；"release"：把任务放回任务板；"add"：为你发现的工作新增任务（title、detail、role、after、files）；"plan"：需要计划审批时提交任务计划；"reject"：带理由把别的成员已完成的任务打回给原角色（评审）；"show"：查看单个任务的全文（id），包括完整结果。',
      '你所在團隊執行的任務看板。action "claim"：認領一個可做的任務（指定 id，或認領下一個適合你的）；"done"：帶 result 完成你的任務（改了什麼、怎麼驗證的）；"release"：把任務放回任務看板；"add"：為你發現的工作新增任務（title、detail、role、after、files）；"plan"：需要計畫審核時提交任務計畫；"reject"：帶理由把別的成員已完成的任務退回給原角色（評審）；"show"：檢視單個任務的全文（id），包括完整結果。',
    ),
    input: z.object({
      action: z.enum(["claim", "done", "release", "add", "plan", "reject", "show"]),
      id: z.string().optional().describe(tr("The task, such as T3", "任务编号，例如 T3", "任務編號，例如 T3")),
      result: z.string().optional().describe(tr('For "done": what you changed and how you checked it', '"done" 用：改了什么、怎么验证的', '"done" 用：改了什麼、怎麼驗證的')),
      text: z.string().optional().describe(tr('For "plan": what you will change and how you will check it', '"plan" 用：准备改什么、怎么验证', '"plan" 用：準備改什麼、怎麼驗證')),
      reason: z.string().optional().describe(tr('For "reject": what is wrong', '"reject" 用：问题是什么', '"reject" 用：問題是什麼')),
      title: z.string().optional().describe(tr('For "add"', '"add" 用', '"add" 用')),
      detail: z.string().optional().describe(tr('For "add": what done means', '"add" 用：怎样算完成', '"add" 用：怎樣算完成')),
      role: z.string().optional().describe(tr('For "add": the role that should do it; omit for anyone', '"add" 用：应由哪个角色做；不填表示任何人', '"add" 用：應由哪個角色做；不填表示任何人')),
      after: z.array(z.union([z.number().int().min(1), z.string().min(1)])).optional().describe(tr('For "add": ids of tasks it waits for, such as T2', '"add" 用：它要等待的任务编号，例如 T2', '"add" 用：它要等待的任務編號，例如 T2')),
      files: z.array(z.string()).optional().describe(tr('For "add": paths it will change', '"add" 用：它会改动的路径', '"add" 用：它會改動的路徑')),
    }),
    async execute(input, { agent }) {
      await store.load();
      const found = await memberTeamRun(agent.id);
      if (!found) return fail(notInTeam);
      const { member } = found;
      const runId = found.run.id;
      const need = (value: string | undefined, what: string) => (value?.trim() ? null : tr(`Give ${what}.`, `请提供${what}。`, `請提供${what}。`));
      let error: string | undefined;
      let reply = "";
      if (input.action === "show") {
        const missing = need(input.id, tr("the task's id", "任务编号", "任務編號"));
        return withMail(runId, agent.id, missing ? fail(missing) : oneTask(found.run, input.id!));
      }
      if (input.action === "claim") {
        if (member.retired) return withMail(runId, agent.id, fail(tr("You were replaced in this run; take no more tasks. End your turn.", "你在这次运行中已被替换，不要再领取任务。请结束本轮。", "你在這次執行中已被替換，不要再認領任務。請結束本輪。")));
        let task: BoardTask | undefined;
        await store.mutate(runId, (current) => { const result = claimTask(current, agent.id, input.id, now()); error = result.error; task = result.task; return result.run; });
        if (task) {
          reply = [
            tr(`${task.id} is yours: ${task.title}`, `${task.id} 归你了：${task.title}`, `${task.id} 歸你了：${task.title}`),
            task.detail,
            task.files.length ? tr(`Files (claimed for you): ${task.files.join(", ")}`, `文件（已为你认领）：${task.files.join(", ")}`, `檔案（已為你認領）：${task.files.join(", ")}`) : "",
            task.feedback ? tr(`Sent back before: ${task.feedback}`, `之前被打回的原因：${task.feedback}`, `之前被退回的原因：${task.feedback}`) : "",
            found.run.planApproval ? tr(`Submit your plan (action "plan") and end your turn; work once it is approved.`, `先提交计划（action "plan"）并结束本轮，批准后再动手。`, `先提交計畫（action "plan"）並結束本輪，核准後再動手。`) : tr(`When it is finished, mark it done (action "done").`, `完成后标记为完成（action "done"）。`, `完成後標記為完成（action "done"）。`),
          ].filter(Boolean).join("\n");
        }
      } else if (input.action === "done") {
        error = need(input.id, tr("the task id", "任务编号", "任務編號")) ?? need(input.result, tr("a result: what you changed and how you checked it", "结果：改了什么、怎么验证的", "結果：改了什麼、怎麼驗證的")) ?? undefined;
        if (!error) await store.mutate(runId, (current) => { const result = completeTask(current, agent.id, input.id!, input.result!, now()); error = result.error; return result.run; });
        if (!error) {
          const run = store.get(runId)!;
          const ready = run.tasks.filter((task) => taskReady(run, task) && mayTake(member, task)).map((task) => task.id);
          const id = input.id!.toUpperCase();
          reply = ready.length
            ? tr(`${id} is done. Ready for you next: ${ready.join(", ")} (action "claim").`, `${id} 已完成。接下来你可以领取：${ready.join(", ")}（action "claim"）。`, `${id} 已完成。接下來你可以認領：${ready.join(", ")}（action "claim"）。`)
            : tr(`${id} is done. No task is ready for you: post "done" with a summary and end your turn; you are woken when one opens up.`, `${id} 已完成。现在没有你可以领取的任务：发一条 "done" 帖子总结后结束本轮，有新任务时会唤醒你。`, `${id} 已完成。現在沒有你可以認領的任務：發一條 "done" 貼文總結後結束本輪，有新任務時會喚醒你。`);
        }
      } else if (input.action === "release") {
        error = need(input.id, tr("the task id", "任务编号", "任務編號")) ?? undefined;
        if (!error) await store.mutate(runId, (current) => { const result = releaseTask(current, agent.id, input.id!, now()); error = result.error; return result.run; });
        if (!error) reply = tr(`${input.id!.toUpperCase()} is back on the board. Say why on the board (${MEMBER_TOOLS.post}).`, `${input.id!.toUpperCase()} 已放回任务板。请在黑板上说明原因（${MEMBER_TOOLS.post}）。`, `${input.id!.toUpperCase()} 已放回任務看板。請在黑板上說明原因（${MEMBER_TOOLS.post}）。`);
      } else if (input.action === "add") {
        error = need(input.title, tr("a title", "标题", "標題")) ?? undefined;
        const role = input.role?.trim() && key(input.role) !== "anyone" && input.role.trim() !== "任何人" ? input.role.trim() : null;
        if (!error && role) {
          const run = store.get(runId)!;
          const ctx = await leadContext({ id: run.leadAgentId, workspaceId: run.workspaceId }).catch(() => null);
          const spec = ctx ? roleSpec(ctx, role) : null;
          const roles = run.members.filter((entry) => !entry.retired).map((entry) => entry.role).join(", ");
          if (!spec || spec.name === HELPER) error = tr(`Unknown role "${role}". Roles in this run: ${roles}; ask the lead for another.`, `未知角色「${role}」。本次运行中的角色：${roles}；需要其他角色请问协调器。`, `未知角色「${role}」。本次執行中的角色：${roles}；需要其他角色請問協調者。`);
        }
        if (!error) {
          let added: BoardTask[] = [];
          await store.mutate(runId, (current) => { const result = addTasks(current, [{ title: input.title!, detail: input.detail, role, after: input.after, files: input.files }], member.role, now()); error = result.errors[0]; added = result.added; return result.run; });
          if (!error) reply = tr(`Added ${added.map((task) => task.id).join(", ")}. It goes to ${role ?? "anyone"} once it is ready.`, `已新增 ${added.map((task) => task.id).join(", ")}。可以开始时会交给 ${role ?? "任何人"}。`, `已新增 ${added.map((task) => task.id).join(", ")}。可以開始時會交給 ${role ?? "任何人"}。`);
        }
      } else if (input.action === "plan") {
        error = need(input.id, tr("the task id", "任务编号", "任務編號")) ?? need(input.text, tr("the plan", "计划内容", "計畫內容")) ?? undefined;
        if (!error) await store.mutate(runId, (current) => { const result = submitPlan(current, agent.id, input.id!, input.text!, now()); error = result.error; return result.run; });
        if (!error) reply = tr(`Plan for ${input.id!.toUpperCase()} submitted. End your turn now; you are woken when the lead approves it or sends it back.`, `${input.id!.toUpperCase()} 的计划已提交。请现在结束本轮；协调器批准或打回时会唤醒你。`, `${input.id!.toUpperCase()} 的計畫已提交。請現在結束本輪；協調者核准或退回時會喚醒你。`);
      } else {
        error = need(input.id, tr("the task id", "任务编号", "任務編號")) ?? need(input.reason, tr("the reason", "理由", "理由")) ?? undefined;
        const task = input.id ? taskOf(store.get(runId)!, input.id) : undefined;
        if (!error && task?.owner === agent.id) error = tr("That is your own task; fix it yourself.", "这是你自己的任务，请自己修正。", "這是你自己的任務，請自己修正。");
        if (!error) {
          let rejected: BoardTask | undefined;
          await store.mutate(runId, (current) => {
            const result = rejectTask(current, input.id!, input.reason!, now());
            error = result.error;
            rejected = result.task;
            if (!result.task) return result.run;
            const text = inLanguage(lang, `Sent ${result.task.id} "${result.task.title}" back: ${input.reason!.trim()}`, `已打回 ${result.task.id}「${result.task.title}」：${input.reason!.trim()}`, `已退回 ${result.task.id}「${result.task.title}」：${input.reason!.trim()}`);
            return addPost(result.run, { author: member.role, agentId: agent.id, kind: "finding", text, to: result.task.role ? [result.task.role] : [TO_ALL], files: result.task.files }, now()).run;
          });
          if (rejected) reply = tr(`${rejected.id} goes back to ${rejected.role ?? "anyone"} with your reason.`, `${rejected.id} 已带着你的理由退回给 ${rejected.role ?? "任何人"}。`, `${rejected.id} 已帶著你的理由退回給 ${rejected.role ?? "任何人"}。`);
        }
      }
      if (error) return withMail(runId, agent.id, fail(error));
      await advance(runId);
      return withMail(runId, agent.id, ok(reply));
    },
  });

  const reportTool = defineTool({
    name: MEMBER_TOOLS.report,
    title: tr("Report your result", "汇报结果", "回報結果"),
    description: tr(
      "Hand your result to the lead: what you changed (files), how you checked it, and anything left or blocked. In a delegation run it finishes your task at once; in a team run it posts \"done\" with it; in a swarm run it passes your result back to the lead. End your turn after it.",
      "把结果交给协调器：改了哪些文件、怎么验证的、还有什么没完成或受阻。委派运行中会立即完成你的任务；团队运行中会以 \"done\" 帖子发出；蜂群运行中会把结果交回协调器。之后结束本轮。",
      "把結果交給協調者：改了哪些檔案、怎麼驗證的、還有什麼沒完成或受阻。委派執行中會立即完成你的任務；團隊執行中會以 \"done\" 貼文發出；蜂群執行中會把結果交回協調者。之後結束本輪。",
    ),
    input: z.object({ result: z.string().min(1).describe(tr("Your report, at most 300 words", "你的汇报，不超过 500 字", "你的回報，不超過 500 字")) }),
    async execute({ result }, { agent }) {
      await store.load();
      const run = store.memberRun(agent.id);
      const member = run ? memberOf(run, agent.id) : undefined;
      if (!run || !member) return fail(notInTeam);
      if (run.mode === "team") {
        await store.mutate(run.id, (current) => addPost(touchMember(current, agent.id, now()), { author: member.role, agentId: agent.id, kind: "done", text: result, to: [], files: [] }, now()).run);
        await advance(run.id);
        return withMail(run.id, agent.id, ok(tr("Posted as done. End your turn unless a task is ready for you.", "已作为 done 帖子发出。如果没有可领取的任务，请结束本轮。", "已作為 done 貼文發出。如果沒有可認領的任務，請結束本輪。")));
      }
      if (run.mode === "swarm") {
        // A swarm member returning its result: record a "return" handoff and finish the member.
        if (member.state === "working" || member.state === "attention") {
          await store.mutate(run.id, (current) => {
            const withReturn = returnToLead(touchMember(current, agent.id, now()), agent.id, result, now());
            return finishMember(withReturn, agent.id, "completed", result, now());
          });
          await advance(run.id);
        } else {
          await store.mutate(run.id, (current) => amendReport(current, agent.id, result), { trace: false });
        }
        // Orca's side of the same report: worker_done from this member's own shell settles its dispatch and shows the
        // final result to the lead (a handoff, by contrast, wakes only the receiver and tells the lead nothing).
        const session = store.member(agent.id);
        if (orchestra?.holds(session) && session.orcaTaskId) {
          const done = await orchestra.workerDone(agent.id, session.dispatchId, session.orcaTaskId, "succeeded", member.title, excerpt(result, 4000));
          if (done) await store.setMember({ ...session, dispatchId: undefined, orcaTaskId: undefined });
        }
        return withMail(run.id, agent.id, ok(tr("Your result was handed back to the lead. End your turn now.", "你的结果已交回协调器。请现在结束本轮。", "你的結果已交回協調者。請現在結束本輪。")));
      }
      if (member.state === "working" || member.state === "attention") {
        await store.mutate(run.id, (current) => finishMember(current, agent.id, "completed", result, now()));
        await advance(run.id);
      } else {
        // Already counted as finished (its turn looked over): the report replaces what was taken from its screen.
        await store.mutate(run.id, (current) => amendReport(current, agent.id, result), { trace: false });
      }
      // Orca's side of the same report: worker_done from this member's own shell settles its dispatch, and Orca shows
      // the result in the lead's chat as an update from the worker.
      const session = store.member(agent.id);
      if (orchestra?.holds(session) && session.orcaTaskId) {
        const done = await orchestra.workerDone(agent.id, session.dispatchId, session.orcaTaskId, "succeeded", member.title, excerpt(result, 4000));
        if (done) await store.setMember({ ...session, dispatchId: undefined, orcaTaskId: undefined });
      }
      return ok(tr("The lead has your report. End your turn now.", "协调器已收到你的汇报。请现在结束本轮。", "協調者已收到你的回報。請現在結束本輪。"));
    },
  });

  // Changes a tool makes are the lead's or the calling member's in the data flow.
  const as = (tool: ToolDef, actorOf: (agentId: string) => FlowParty): ToolDef => ({
    ...tool,
    execute: (input, context) => asActor(actorOf(context.agent.id), () => Promise.resolve(tool.execute(input, context))),
  });

  const handoffTool = defineTool({
    name: MEMBER_TOOLS.handoff,
    title: tr("Hand off work to another member", "把工作交接给另一个成员", "把工作交接給另一個成員"),
    description: tr(
      "Swarm mode: pass your current work to another member, with the context of what you have done and what is left. The receiver is started (or woken if idle) with your note. Use this when a part of the work is better done by a different role.",
      "蜂群模式：把当前工作传给另一个成员，并附上你的进展和还剩什么。接手方会带着你的说明被启动（或唤醒）。当一部分工作更适合由另一个角色来做时使用。",
      "蜂群模式：把目前的工作傳給另一個成員，並附上你的進展和還剩什麼。接手方會帶著你的說明被啟動（或喚醒）。當一部分工作更適合由另一個角色來做時使用。",
    ),
    input: z.object({
      to: z.string().min(1).describe(tr("The role or title of the member that should receive the work", "接手工作的成员的角色或标题", "接手工作的成員的角色或標題")),
      context: z.string().min(1).describe(tr("What you did, what is left, and what the receiver should focus on (at most 2000 characters)", "你做了什么、还剩什么、接手方应关注什么（最多 2000 字）", "你做了什麼、還剩什麼、接手方應關注什麼（最多 2000 字）")),
      taskId: z.string().optional().describe(tr("The task being handed over, such as T3", "要交接的任务编号，例如 T3", "要交接的任務編號，例如 T3")),
    }),
    async execute({ to, context, taskId }, { agent }) {
      await store.load();
      const run = store.memberRun(agent.id);
      const member = run ? memberOf(run, agent.id) : undefined;
      if (!run || !member) return fail(notInTeam);
      if (run.mode !== "swarm") return fail(tr("agent-team handoff is only available in a swarm run.", "agent-team handoff 只在蜂群运行中可用。", "agent-team handoff 只在蜂群執行中可用。"));
      const ctx = await leadContext({ id: run.leadAgentId, workspaceId: run.workspaceId }).catch(() => null);
      const targetMember = run.members.find((entry) => !entry.retired && (key(entry.role) === key(to) || key(entry.title) === key(to)));
      const spec = ctx ? roleSpec(ctx, to) : null;
      if (!spec && !targetMember) return fail(tr(`No role or member "${to}" in this swarm. Members: ${run.members.filter((entry) => !entry.retired).map((entry) => memberName(entry)).join(", ")}.`, `蜂群中没有角色或成员「${to}」。成员：${run.members.filter((entry) => !entry.retired).map((entry) => memberName(entry, true)).join("、")}。`, `蜂群中沒有角色或成員「${to}」。成員：${run.members.filter((entry) => !entry.retired).map((entry) => memberName(entry, true)).join("、")}。`));
      // A handoff to yourself would owe the work back to you once your turn ends, so it is refused.
      if (targetMember?.agentId === agent.id) return fail(tr("You cannot hand off to yourself. Pick another member, or keep working on it.", "不能把工作交给你自己。请选择其他成员，或继续自己完成。", "不能把工作交給你自己。請選擇其他成員，或繼續自己完成。"));
      const ctx2 = ctx ?? await leadContext({ id: run.leadAgentId, workspaceId: run.workspaceId });
      const task = taskId ? taskOf(run, taskId) : null;
      const P = promptsFor(run.language);
      const handoffMsg = P.handoffPrompt(run, member.title, task?.title ?? null, context);
      // Deliver first, so the record can name the receiver's real agent id: a role name would not match a member when
      // the plugin retries delivery.
      let delivered = false;
      let receiver: { agentId: string; role: string; title: string } | null = targetMember ? { agentId: targetMember.agentId, role: targetMember.role, title: targetMember.title } : null;
      if (targetMember) {
        // With Orca's orchestration the handoff is one task and one dispatch in the run, and the sender hands it over
        // with Orca's mail: Orca wakes the receiver and tells the lead nothing of it. A receiver that is busy gets it
        // queued; one Orca won't take (or no sender shell to send from) falls back to the plugin's own delivery.
        const attached = await attachWorker(ctx2, run.leadAgentId, targetMember, spec, run.language, { title: task?.title ?? `${member.title} → ${targetMember.title}`, spec: handoffBrief(spec, member.title, context) }, false).catch(() => ({ dispatch: null, note: null }));
        if (attached.dispatch) delivered = await orchestra!.handoff(agent.id, attached.dispatch.dispatchId, "Ensemble", handoffMsg).catch(() => false);
        if (!delivered) delivered = await sendWhenIdle(targetMember.agentId, handoffMsg).catch(() => false);
      } else if (spec) {
        const dispatched = await dispatch(ctx2, run.leadAgentId, spec, handoffMsg, run.language).catch(() => null);
        if (dispatched) {
          receiver = { agentId: dispatched.agentId, role: spec.name, title: dispatched.title };
          delivered = true;
          // The receiver's launch prompt carries the handoff; Orca records it as the handoff's own task and dispatch.
          await attachWorker(ctx2, run.leadAgentId, receiver, spec, run.language, { title: task?.title ?? `${member.title} → ${dispatched.title}`, spec: handoffBrief(spec, member.title, context) }, false).catch(() => ({ dispatch: null, note: null }));
        }
      }
      await store.mutate(run.id, (current) => {
        const withMember = receiver && !memberOf(current, receiver.agentId) ? upsertMember(current, { role: receiver.role, agentId: receiver.agentId, title: receiver.title, task: "" }, now()) : current;
        const { run: withHandoff, handoff } = addHandoff(withMember, { at: now(), from: agent.id, to: receiver?.agentId ?? spec!.name, taskId: taskId ?? null, kind: "pass", context: excerpt(context, 2000) }, now());
        // The receiver takes over the task and its file claims, so the sender's turn end does not nudge it about work it handed off.
        const moved = taskId && receiver ? handOverTask(withHandoff, taskOf(withHandoff, taskId), agent.id, receiver, now()) : withHandoff;
        // Not delivered: it stays owed, and the plugin hands it over when the receiver is free.
        if (!delivered || !receiver) return moved;
        // A delivered handoff is a new turn for the receiver, so it is working again (not done) until it reports back.
        const woken = updateMember(moved, receiver.agentId, { state: "working", collected: false, dispatchedAt: now(), reminders: 0 }, now());
        return markHandoffDelivered(woken, handoff.seq, now());
      });
      // The sender's turn is over: its dispatch is settled without worker_done (only a final result goes to the lead
      // as worker_done), so Orca neither holds the sender open nor escalates it. A later handoff to it gets a new one.
      const sender = store.member(agent.id);
      if (orchestra?.holds(sender)) {
        await orchestra.abandon(sender.dispatchId).catch(() => undefined);
        await store.setMember({ ...sender, dispatchId: undefined, orcaTaskId: undefined });
      }
      await advance(run.id);
      return withMail(run.id, agent.id, ok(delivered
        ? tr(`Handed off to ${to}. End your turn now.`, `已交给 ${to}。请现在结束你的回合。`, `已交給 ${to}。請現在結束你的回合。`)
        : tr(`Handoff recorded for ${to}; the plugin will deliver it once they are free. End your turn now.`, `已记录给 ${to} 的交接；插件会在对方空闲时送达。请现在结束你的回合。`, `已記錄給 ${to} 的交接；外掛會在對方閒置時送達。請現在結束你的回合。`)));
    },
  });

  return {
    lead: [statusTool, roleTool, delegateTool, briefTool, kickoffTool, tasksTool, broadcastTool, sendTool, waitTool, boardTool, closeTool].map((tool) => as(tool, () => "lead")),
    member: [readTool, taskTool, postTool, claimTool, handoffTool, reportTool].map((tool) => as(tool, (agentId) => agentId)),
  };
}

const TOOLSETS: Record<PromptLanguage, { lead: ToolDef[]; member: ToolDef[] }> = { en: buildTools("en"), zh: buildTools("zh"), "zh-Hant": buildTools("zh-Hant") };

/** The tools of the given language; English when an agent carries no language label. */
export function toolsFor(language: string | null | undefined): { lead: ToolDef[]; member: ToolDef[] } {
  return TOOLSETS[isPromptLanguage(language) ? language : "en"];
}


// ---------------------------------------------------------------------------------------------------------------------
// The `agent-team` command

/** The fields of a command, one per line, for `agent-team help <command>`. */
/** A field's type as help shows it: `string`, `number | string`, `object[]`, `"a" | "b"`. */
function typeOf(spec: any): string {
  if (!spec) return "any";
  if (Array.isArray(spec.anyOf)) return spec.anyOf.map(typeOf).join(" | ");
  if (spec.enum) return spec.enum.map((value: unknown) => JSON.stringify(value)).join(" | ");
  if (spec.type === "array") {
    const item = typeOf(spec.items);
    return item.includes(" | ") ? `(${item})[]` : `${item}[]`;
  }
  return spec.type ?? "any";
}

/**
 * A command's fields for `agent-team help`: each with its type and description; an object (or a list of objects) also
 * lists its own fields below it, so what a task's `after` takes is in the help too.
 */
function fieldsOf(schema: z.ZodTypeAny): string[] {
  const lines = (properties: Record<string, any>, required: readonly string[], indent: string): string[] =>
    Object.entries(properties).flatMap(([field, spec]) => {
      const object = spec.type === "array" && spec.items?.properties ? spec.items : spec.type === "object" && spec.properties ? spec : null;
      const head = `${indent}${field}${required.includes(field) ? "" : "?"}: ${typeOf(spec)}${spec.description ? `  ${spec.description}` : ""}`;
      return [head, ...(object ? lines(object.properties, object.required ?? [], `${indent}    `) : [])];
    });
  try {
    const json = z.toJSONSchema(schema, { unrepresentable: "any", io: "input" }) as { properties?: Record<string, any>; required?: string[] };
    return lines(json.properties ?? {}, json.required ?? [], "  ");
  } catch {
    return [];
  }
}

const shown = new Set<string>();

/** Runs one `agent-team` command for the terminal that sent it. */
export async function handleShim(request: ShimRequest, caller: ShellCaller | null = null): Promise<ShimResponse> {
  await store.load();
  const terminalId = request.terminalId;
  if (!terminalId) return { isError: true, text: "agent-team runs only inside Orca, in a terminal or a chat: neither ORCA_TERMINAL_HANDLE nor ORCA_AGENT_SESSION_ID is set." };
  orca().learnProfile(request.userDataPath);
  // Any Orca terminal (the planner, a person) may check a team file.
  if (request.command.trim().toLowerCase() === "check-team") {
    const given = String((request.input as { text?: unknown; file?: unknown })?.file ?? (request.input as { text?: unknown })?.text ?? "").trim();
    if (!given) return { isError: true, text: "Usage: agent-team check-team <path to a .team.json file>" };
    const path = isAbsolute(given) ? given : join(request.cwd, given);
    const parsed = parseTeam(await readFile(path, "utf8").catch(() => ""));
    return parsed.ok ? { isError: false, text: `OK: ${given} is a valid team (${parsed.team.roles.length} roles, ${parsed.team.candidates.length} candidates, mode ${parsed.team.mode}).` } : { isError: true, text: `${given} has problems:\n${parsed.errors.map((error) => `- ${error}`).join("\n")}` };
  }
  const lead = store.lead(terminalId);
  if (lead?.endReason === "user") return { isError: true, text: "This team session has ended. Start a new session to run team commands." };
  if (lead?.endedAt) await store.patchLead(terminalId, { endedAt: null, endReason: undefined });
  const member = store.member(terminalId);
  const memberLead = member ? store.lead(member.leadTerminalId) : undefined;
  const lang: PromptLanguage = lead?.language ?? memberLead?.language ?? "en";
  const tools = lead ? TOOLSETS[lang].lead : member ? TOOLSETS[lang].member : [];
  if (!tools.length) {
    return { isError: true, text: inLanguage(lang, "This terminal is not part of an agent team. Start a team session from the Ensemble panel, or begin a new agent's first prompt with @team.", "这个终端不属于任何智能体团队。请在「智能体团队」面板里启动团队会话，或在新 agent 的第一条消息开头写 @team。", "這個終端不屬於任何代理團隊。請在「代理團隊」面板裡啟動團隊工作階段，或在新 agent 的第一條訊息開頭寫 @team。") };
  }
  noteAgentWorking(terminalId);
  const name = request.command.trim().toLowerCase();
  if (!name || name === "help" || name === "--help" || name === "-h") {
    const topic = typeof (request.input as { command?: unknown })?.command === "string" ? String((request.input as { command: string }).command) : "";
    const tool = topic ? tools.find((entry) => entry.name === `${TEAM_BIN} ${topic}` || entry.name === topic) : undefined;
    if (tool) return { isError: false, text: [`${tool.name}: ${tool.title}`, tool.description, "", inLanguage(lang, "Fields (JSON):", "字段（JSON）：", "欄位（JSON）："), ...fieldsOf(tool.input)].join("\n") };
    return { isError: false, text: [inLanguage(lang, "Commands (`agent-team <command> '<json>'`, or the JSON on stdin):", "命令（`agent-team <命令> '<json>'`，长文本用 stdin）：", "命令（`agent-team <命令> '<json>'`，長文字用 stdin）："), ...tools.map((entry) => `  ${entry.name.replace(`${TEAM_BIN} `, "")}  ${entry.title}`), "", inLanguage(lang, "`agent-team help <command>` shows its fields.", "`agent-team help <命令>` 查看字段。", "`agent-team help <命令>` 檢視欄位。")].join("\n") };
  }
  const tool = tools.find((entry) => entry.name === `${TEAM_BIN} ${name}`);
  if (!tool) return { isError: true, text: `${inLanguage(lang, "Unknown command", "未知命令", "未知命令")} "${name}". ${inLanguage(lang, "Commands", "可用命令", "可用命令")}: ${tools.map((entry) => entry.name.replace(`${TEAM_BIN} `, "")).join(", ")}.` };
  const parsed = tool.input.safeParse(request.input ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "(input)"}: ${issue.message}`).join("; ");
    return { isError: true, text: `${tool.name}: ${issues}\n${inLanguage(lang, "Fields", "字段", "欄位")}:\n${fieldsOf(tool.input).join("\n")}` };
  }
  const controller = new AbortController();
  const actor = lead ? "lead" : terminalId;
  try {
    // Run as the calling agent: what the tool launches or sends for it goes out from the agent's own shell.
    const result = await asCaller(caller, () => asActor(actor, () => tool.execute(parsed.data, { agent: { id: terminalId, workspaceId: request.workspaceId }, signal: controller.signal })));
    let text = result.text ?? "";
    // The lead's standing instructions, once per session (agents without a system prompt get them only this way).
    if (lead && tool.name === LEAD_TOOLS.status && (!shown.has(terminalId) || (request.input as { instructions?: unknown })?.instructions === true)) {
      shown.add(terminalId);
      const ctx = await leadContext({ id: terminalId });
      text = `${promptsFor(lang).orchestratorPrompt(ctx.team, ctx.file)}\n\n---\n\n${text}`;
    }
    return { isError: result.isError === true, text };
  } catch (error) {
    return { isError: true, text: error instanceof Error ? error.message : String(error) };
  }
}

export { advance, endLead, lastMessage, leadContext, reconcile, reports, sendIfIdle, trySummarize, userConfirmed };
export type { LeadContext };
