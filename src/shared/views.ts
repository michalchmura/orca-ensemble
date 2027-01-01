// What the panel, the team editor and the run report get from the worker.
import type { RunEvent } from "./flow";
import type { CollabMode, PromptLanguage, TeamMode } from "./modes";
import type { Preset, Team } from "./team";

/**
 * Set on a panel request when a desktop paired with this Orca server shows the panel in its own window (the fork's Orca,
 * docs/remote-hosts.md): the workspace of this server that has the focus there.
 */
export interface PanelViewer {
  workspaceId: string | null;
}

/** What that window should show: the server's worker has none, so the panel asks Orca for it (src/ui/orca.ts). */
export interface ShownInViewer {
  show?: { method: "editor.open"; params: { workspaceId: string; path: string } } | { method: "terminal.focus"; params: { terminalId: string } };
}

export interface RunView {
  id: string;
  mode: CollabMode;
  title: string;
  status: "active" | "closed";
  round: number;
  rounds: number;
  planApproval: boolean;
  language: PromptLanguage;
  createdAt: string;
  updatedAt: string;
  brief: { title: string; goal: string; acceptance: string[] } | null;
  members: { role: string; agentId: string; title: string; state: "working" | "done" | "attention" | "failed"; task: string; retired: boolean; agent: string | null; model: string | null }[];
  tasks: { id: string; title: string; role: string | null; state: "todo" | "doing" | "done" | "dropped"; owner: string | null; ownerTitle: string | null; waitingOn: string[]; plan: "pending" | "approved" | "rejected" | null; sentBack: boolean }[];
  posts: { seq: number; round: number; author: string; kind: string; text: string; to: string[]; at: string }[];
  postCount: number;
  claims: { role: string; path: string }[];
  events: RunEvent[];
  batches: { round: number; title: string; packets: number; taskIds: string[]; warnings: number; followUp: boolean; summarized: boolean }[];
  /** Swarm runs: each handoff between agents (the goal, a pass between members, a result back, the lead's summary). */
  handoffs: { seq: number; at: string; from: string; to: string; taskId: string | null; kind: "goal" | "pass" | "return" | "summary"; context: string }[];
}

export interface RunDetail {
  id: string;
  /** The lead's terminal. */
  leadAgentId: string;
  mode: CollabMode;
  title: string;
  reason: string;
  status: "active" | "closed";
  round: number;
  rounds: number;
  planApproval: boolean;
  language: PromptLanguage;
  createdAt: string;
  updatedAt: string;
  brief: { title: string; goal: string; requirements: string[]; acceptance: string[]; constraints: string[]; outOfScope: string[]; userConfirmation: string; autoApproved?: boolean } | null;
  leadReadSeq: number;
  members: { role: string; agentId: string; title: string; state: "working" | "done" | "attention" | "failed"; task: string; result: string | null; collected: boolean; readSeq: number; inboxSeq: number; retired: boolean; dispatchedAt: string; agent: string | null; model: string | null; live: string | null }[];
  tasks: { id: string; title: string; detail: string; role: string | null; deps: string[]; waitingOn: string[]; files: string[]; state: "todo" | "doing" | "done" | "dropped"; owner: string | null; ownerTitle: string | null; result: string; plan: { text: string; status: "pending" | "approved" | "rejected"; feedback: string; delivered: boolean } | null; feedback: string; createdBy: string; updatedAt: string }[];
  posts: { seq: number; round: number; author: string; agentId: string; kind: string; text: string; to: string[]; files: string[]; at: string }[];
  claims: { role: string; agentId: string; path: string; at: string }[];
  events: RunEvent[];
  batches: { round: number; title: string; reason: string; at: string; taskIds: string[]; warnings: string[]; followUp: boolean; summary: string; summaryAt: string | null }[];
  /** Swarm runs: each handoff between agents. */
  handoffs: { seq: number; at: string; from: string; to: string; taskId: string | null; kind: "goal" | "pass" | "return" | "summary"; context: string }[];
}

export interface PendingBriefView {
  brief: { title: string; goal: string; requirements: string[]; acceptance: string[]; constraints: string[]; outOfScope: string[] };
  roles: string[];
  rounds: number;
  planApproval: boolean;
  tasks: { title: string; detail: string; role: string | null; after: string[]; files: string[] }[];
  at: string;
  confirmed: boolean;
}

/** A lead session as the panel lists it. */
export interface LeadView {
  terminalId: string;
  workspaceId: string | null;
  workspaceName: string;
  path: string;
  teamTitle: string;
  source: string;
  team: Team;
  language: PromptLanguage;
  configured: TeamMode;
  override: TeamMode | null;
  locked: CollabMode | null;
  effective: TeamMode;
  state: "working" | "blocked" | "waiting" | "done" | "ended" | "unknown";
  createdAt: string;
  ended: boolean;
  roles: { name: string; candidate: string; agent: string; model?: string }[];
  members: { terminalId: string; role: string; title: string; agent: string; model?: string; state: string }[];
  pendingBrief: PendingBriefView | null;
  run: RunView | null;
  /** Which run `run` is, also where the state listing left `run` out: `session` returns it. */
  latestRun: { id: string; status: "active" | "closed"; updatedAt: string } | null;
  runCount: number;
}

/**
 * A lead session as `state` lists it, small enough for up to 40 of them in one reply: of the team only what the panel
 * shows, and `run` only while it is active and the reply has room for it.
 */
export type LeadRow = Omit<LeadView, "team"> & { team: Pick<Team, "lead" | "preset"> };

export interface ProjectView {
  id: string;
  name: string;
  path: string;
  kind: "git" | "folder";
  hostId: string;
  teams: { file: string; title: string; errors: string[]; mode: TeamMode | null }[];
}

export interface WorkspaceAgentView {
  terminalId: string;
  title: string | null;
  agent: string | null;
  state: string;
  role: "lead" | "member" | null;
}

export interface AppState {
  /** The focused workspace, with its agents. */
  focused: { workspaceId: string | null; name: string; branch: string; path: string | null; projectId: string | null; projectPath: string | null; projectName: string | null; projectKind: "git" | "folder" | null; /** The host the workspace is on when it is not the plugin's own (`ssh:…`, `runtime:…`): teams can't run there. */ hostId?: string | null; /** The paired Orca server it is on, its id there when the server listed it, and the command that shows Ensemble's panel there. */ server?: { id: string; name: string; worktreeId: string | null; command: string } | null; /** Paired servers that didn't answer when nothing showed where the workspace is. */ silent?: string[]; /** What the focus is: a workspace with a folder Ensemble can use, a bot's chat (its home holds notes only), or a workspace whose folder Orca doesn't tell this plugin (another computer's, or hidden). Teams start and are edited only for `workspace`. */ place?: "workspace" | "bot" | "unknown"; /** The bot whose chat is focused; `on` names the paired computer it runs on, null for this one or unknown. */ bot?: { name: string; on: string | null } | null; agents: WorkspaceAgentView[] } | null;
  leads: LeadRow[];
  /** Planner agents writing team files in the focused checkout, newest first. */
  planners: { terminalId: string; file: string; goal: string; status: "planning" | "done" | "failed"; errors: string[]; startedAt: string }[];
  projects: ProjectView[];
  presets: Preset[];
  settings: { language: "auto" | PromptLanguage; directive: boolean; defaultTeam: string; plannerAgent: string; plannerModel: string; runTitleInTabs: boolean };
  locale: string;
  /** The machine's name when a headless Orca server hosts this worker: nothing has the focus there, and it has no editors. */
  server?: string | null;
  /** A paired desktop shows this panel and has the workspace `focused` open, so it works as on that desktop itself. */
  viewer?: boolean;
  pluginReady: { cli: boolean; problems: string[] };
}

export interface StartInput {
  /** A project (new worktree) or an existing workspace path. */
  projectPath?: string;
  workspacePath?: string;
  /** The focused workspace's id, so its own workspace is named when several share a folder (#49). */
  workspaceId?: string | null;
  newWorkspace?: { name: string; baseBranch?: string };
  team: { kind: "file"; file: string; root: string } | { kind: "preset"; presetId: string } | { kind: "inline"; team: Team };
  request: string;
  mode?: TeamMode;
  language?: PromptLanguage;
}
