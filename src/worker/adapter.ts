// The worker's view of Orca: the host API it was granted, plus Orca's own CLI for what the host API leaves out (typing
// into a terminal of a workspace that isn't focused, launching an agent with a model and effort, mailing a chat). The
// CLI is the one Orca ships beside the worker's own executable, aimed at the same Orca profile.
//
// An agent runs in a terminal or as a chat (Orca's graphical client). A chat has no terminal: it is reached by Orca's
// orchestration mail, which Orca delivers when its current turn ends, and which needs a terminal as the sender. The
// plugin keeps one quiet terminal per workspace for that ("Ensemble"), made when a chat first needs a message.
import { execFile, execFileSync } from "node:child_process";
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { homedir, platform } from "node:os";
import { delimiter, dirname, isAbsolute, join, posix, win32 } from "node:path";
import { CHAT_HANDLE_PREFIX, chatHandleFromPaneKey, chatSessionId, isChatHandle, parseOmpModels, parsePiModels, type Surface } from "../shared/agents";
import { commandLineTooLong, connectionDenied, orcaCliName, workspaceParts } from "../shared/paths";
import { isOwnHost, LOCAL_HOST } from "../shared/hosts";
import { botListings, type BotListing } from "../shared/bots";
import { PairedServers, type PairedServer, type ServerWorkspace } from "./servers";
import type { PanelViewer } from "../shared/views";
import { callerIs } from "./caller";
import { clearLaunchAttempt, setLaunchAttempt, takeAppliedOpenCodeProfile, takeHookHandled, takeHookLaunchNote, warmOpenCode } from "./hooks";

/** The `orca` object Orca passes to the worker's activate(). Only what this plugin uses. */
export interface OrcaWorker {
  api: { major: number; minor: number };
  host: { call<T = unknown>(method: string, params?: unknown, options?: { signal?: AbortSignal }): Promise<T>; has(method: string): boolean };
  commands: { register(id: string, handler: (args: unknown) => unknown): { dispose(): void } };
  events: { on(event: string, handler: (payload: any) => unknown): { dispose(): void } };
  hooks: { on(hook: string, handler: (event: any, next: (event: any) => unknown) => unknown): { dispose(): void } };
  panels: { handle(name: string, handler: (input: any, context: { panel?: { id: string; viewer?: PanelViewer }; signal?: AbortSignal }) => unknown): { dispose(): void }; post(name: string, data: unknown, options?: { panel?: string }): void };
  storage: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void>; onDidChange?(handler: (change: { key: string }) => void): { dispose(): void } };
  settings: { get(key: string): Promise<unknown> };
  log(message: string): void;
}

export type AgentState = "working" | "blocked" | "waiting" | "done";

export interface AgentRow {
  terminalId: string | null;
  title: string | null;
  agent: string | null;
  state: AgentState;
  stateStartedAt: number;
  sessionId?: string | null;
}

/**
 * Why Orca refused a launch: the agent can't be a chat there ("chat"), Orca can't give it a model at launch ("model"),
 * or it takes a model only in its chat ("model-chat"; dsh is one), or it doesn't take the effort asked ("effort").
 */
export type LaunchRefusal = "chat" | "model" | "model-chat" | "effort";

/** A refused launch, by why. */
export class LaunchRefused extends Error {
  constructor(readonly reason: LaunchRefusal, message: string) {
    super(message);
  }
}

/** What a retried launch gave up: the model ("model"), the effort ("effort"), or the terminal it was asked for ("chat"). */
export type LaunchNote = "prompt-undelivered" | "model" | "effort" | "chat" | null;

/** Orca refusing a launch before it started anything: as a chat, or with a model it can't pass to this agent. */
export function launchRefusal(message: string, code?: string): LaunchRefusal | null {
  if (/can['’]t open as a chat|cannot open as a chat|no structured session/i.test(message)) return "chat";
  if (/only supports --model and --effort in chat mode/i.test(message)) return "model-chat";
  if (/does not support launch-time model selection/i.test(message)) return "model";
  if (/does not support --model\b/i.test(message)) return "model";
  if (/empty model catalog|model catalog is empty|no models? (?:available|found|configured|listed)|has no models\b|no models in (?:the )?catalog/i.test(message)) return "model";
  if (/\b(?:unknown|unsupported|invalid|unavailable) model\b|model\b[^.\n]*\b(?:not found|not available|not supported|not listed|not in (?:the )?catalog|unavailable)/i.test(message)) return "model";
  if (code && /^(?:catalog_empty|empty_catalog|model_not_found|model_not_in_catalog|unknown_model|unsupported_model)$/i.test(code)) return "model";
  if (/does not support (?:--)?effort/i.test(message)) return "effort";
  if (/\b(?:unknown|unsupported|invalid|unavailable) effort\b|effort\b[^.\n]*\b(?:not found|not available|not supported|unavailable)/i.test(message)) return "effort";
  return null;
}

/** Whether a launch failed before reaching Orca because the caller's shell may not connect to it. */
function launchConnectionDenied(error: unknown): boolean {
  const failure = error as { code?: unknown; message?: unknown } | null | undefined;
  if (connectionDenied(failure)) return true;
  const message = typeof failure?.message === "string" ? failure.message : "";
  return /\b(?:EPERM|EACCES)\b/.test(message) && /connect|permission denied/i.test(message);
}

const WORKTREE_SELECTOR_PREFIX = /^(?:id|folder|path|name|branch|identity|issue):/;

/** An Orca `--worktree` selector for a workspace id when known, else its path. Ids that already carry a selector
 * prefix are passed through so they are not double-prefixed. */
export function worktreeSelector(workspaceId?: string | null, path?: string | null): string | null {
  if (workspaceId) {
    if (WORKTREE_SELECTOR_PREFIX.test(workspaceId) || workspaceId === "current" || workspaceId === "active") return workspaceId;
    if (workspaceId.startsWith("wt2:")) return `identity:${workspaceId}`;
    return `id:${workspaceId}`;
  }
  return path ? `path:${path}` : null;
}

export interface WorkspaceRow {
  id: string;
  kind: "worktree" | "folder";
  name: string;
  project?: string | null;
  projectId?: string | null;
  path: string;
  branch: string | null;
  hostId: string | null;
}

/** Whether a path is a folder on this machine. */
export function isFolderHere(path: string | null | undefined): boolean {
  if (!path) return false;
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Where a workspace is: on the plugin's own machine (`own`), shown to be on another host (`other`, with the paired
 * server's workspace when one lists it), or not shown to be either (`unknown`; `silent` servers didn't answer).
 */
export type WorkspacePlace = { kind: "own" } | { kind: "other"; hostId: string; server: PairedServer | null; workspace: ServerWorkspace | null } | { kind: "unknown"; silent: PairedServer[] };

/** The Orca profile folder Orca was started with: its --user-data-dir, else the platform default. */
function profileFromParent(): string | null {
  if (platform() === "win32") return null;
  try {
    const args = execFileSync("ps", ["-o", "args=", "-p", String(process.ppid)], { encoding: "utf8" });
    const match = args.match(/--user-data-dir=(\S+)/);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

function defaultProfile(): string {
  if (platform() === "darwin") return join(homedir(), "Library", "Application Support", "orca");
  if (platform() === "win32") return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "orca");
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "orca");
}

/** What `orca terminal show` says of a terminal's life; Orca 1.4.29x names no `status`, older ones may. */
export interface TerminalShown {
  status?: string;
  exitCause?: { kind?: string } | null;
  orphaned?: boolean;
  connected?: boolean;
}

/**
 * Whether a terminal Orca still shows is gone: it exited (`status`, from older Orcas), its process ended for a reason
 * Orca recorded (`exitCause`, such as `operator_close` when the user closed it), or it is left with no pane and no
 * connection to its process.
 */
export function terminalGone(terminal: TerminalShown | null | undefined): boolean {
  if (!terminal) return true;
  if (terminal.status === "exited") return true;
  if (terminal.exitCause) return true;
  return terminal.orphaned === true && terminal.connected === false;
}

/** What `terminal show` said of a terminal `terminalGone` counts as gone, in a few words for the plugin's log. */
export function goneShown(terminal: TerminalShown | null | undefined): string {
  if (!terminal) return "terminal show: no terminal";
  if (terminal.exitCause) return `terminal show: exit cause ${terminal.exitCause.kind ?? "unnamed"}`;
  if (terminal.status === "exited") return "terminal show: status exited";
  return `terminal show: orphaned ${String(terminal.orphaned)}, connected ${String(terminal.connected)}`;
}

/** Linux's name for the launcher in Orca's resources/bin, which the shim in Orca's profile folder runs. */
const LINUX_LAUNCHER = "orca-ide";

/**
 * The `orca` CLI Orca ships beside the worker's executable (macOS: Contents/Resources/bin/orca; Windows:
 * resources\bin\orca.exe beside Orca.exe; a Linux package: resources/bin/orca-ide). On Windows only there, or from the
 * runtime Orca ships in the same folder (resources\runtime\<name>\orca-runtime.exe, #60): the folders above an install in
 * C:\Program Files include C:\, where any signed-in user can create one.
 */
export function cliBeside(execPath: string, os: NodeJS.Platform = platform()): string | null {
  const name = orcaCliName(os);
  if (os === "win32") {
    const dir = dirname(execPath);
    const cli = join(dir, "resources", "bin", name);
    if (existsSync(cli)) return cli;
    const bundled = join(dir, "..", "..", "bin", name);
    return /[\\/]resources[\\/]runtime[\\/][^\\/]+$/i.test(dir) && existsSync(bundled) ? bundled : null;
  }
  const marker = ".app/Contents/";
  const at = execPath.indexOf(marker);
  if (at >= 0) {
    const cli = join(execPath.slice(0, at + marker.length), "Resources", "bin", name);
    if (existsSync(cli)) return cli;
  }
  for (let dir = dirname(execPath), depth = 0; depth < 5; dir = dirname(dir), depth += 1) {
    for (const candidate of [join(dir, "resources", "bin", name), join(dir, "bin", name)]) if (existsSync(candidate)) return candidate;
  }
  // A Linux package (deb, rpm) has no `orca` beside it, only the launcher its shim runs, beside Orca's executable.
  if (os === "linux") {
    const launcher = join(dirname(execPath), "resources", "bin", LINUX_LAUNCHER);
    if (existsSync(launcher)) return launcher;
    // A headless Orca server (`orca serve`) runs plugins under its bundled Node (<release>/runtimes/node-…/bin/node)
    // and ships its CLI as <release>/bin/orca-ide, the server-only launcher.
    for (let dir = dirname(execPath), depth = 0; depth < 5; dir = dirname(dir), depth += 1) {
      const server = join(dir, "bin", LINUX_LAUNCHER);
      if (existsSync(server) && existsSync(join(dir, "orcad"))) return server;
    }
  }
  return null;
}

/** Whether an executable is the Node a headless Orca server bundles (`<release>/runtimes/node-…/bin/node`, beside `orcad`). */
export function isServerExec(execPath: string): boolean {
  for (let dir = dirname(execPath), depth = 0; depth < 5; dir = dirname(dir), depth += 1) if (existsSync(join(dir, "orcad")) && existsSync(join(dir, "bin", LINUX_LAUNCHER))) return true;
  return false;
}

/** Whether a file named `orca` is some other program: GNOME's screen reader is a Python script at /usr/bin/orca. */
function notOrcaCli(path: string): boolean {
  try {
    const fd = openSync(path, "r");
    try {
      const head = Buffer.alloc(64);
      const read = readSync(fd, head, 0, head.length, 0);
      return /^#!\S*python/.test(head.subarray(0, read).toString("utf8"));
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** Why there is no CLI, and on Linux what makes one findable: the shim Orca keeps in its profile folder, on PATH. */
export function cliMissing(os: NodeJS.Platform = platform()): string {
  const base = "The orca CLI was not found: it is neither beside Orca nor named by ORCA_CLI_COMMAND, ORCA_CLI_BIN_DIR or PATH.";
  if (os !== "linux") return base;
  return `${base} Link Orca's own shim into a folder on PATH, then restart the plugin: ln -sfn ~/.config/orca/linux-orca-cli-shim/orca ~/.local/bin/orca && orca plugin restart <the plugin's key in orca plugin list>`;
}

/**
 * The `orca` CLI in the resources folder Orca names in the worker's environment. Since Orca runs plugins on its own
 * compiled runtime, the worker's executable no longer says where Orca is: the runtime may sit under the resources folder
 * or in the user's profile. Orca passes ORCA_APP_RESOURCES_PATH to it, and none of its ORCA_CLI_* variables (#60).
 */
export function cliInResources(env: NodeJS.ProcessEnv = process.env, os: NodeJS.Platform = platform()): string | null {
  const resources = env.ORCA_APP_RESOURCES_PATH?.trim();
  if (!resources || !isAbsolute(resources)) return null;
  for (const name of os === "linux" ? [orcaCliName(os), LINUX_LAUNCHER] : [orcaCliName(os)]) {
    const cli = join(resources, "bin", name);
    if (existsSync(cli)) return cli;
  }
  return null;
}

/**
 * The `orca` CLI Orca names in the worker's own environment. Linux ships its CLI as a shim in the user-data folder
 * (nothing named `orca` sits beside the AppImage) and exports it to every process it starts as ORCA_CLI_COMMAND, with
 * ORCA_CLI_BIN_DIR as its folder.
 */
export function cliFromEnv(env: NodeJS.ProcessEnv = process.env, os: NodeJS.Platform = platform()): string | null {
  const name = orcaCliName(os);
  for (const candidate of [env.ORCA_CLI_COMMAND, env.ORCA_CLI_BIN_DIR ? join(env.ORCA_CLI_BIN_DIR, name) : null]) if (candidate && existsSync(candidate)) return candidate;
  return null;
}

/**
 * The `orca` on PATH, for a host that ships no CLI beside Orca and names none: Linux AppImage puts its shim first on the
 * PATH of everything Orca starts. Not on Windows, where any signed-in user can create a C:\orca.exe.
 */
export function cliOnPath(env: NodeJS.ProcessEnv = process.env, os: NodeJS.Platform = platform()): string | null {
  if (os === "win32") return null;
  return onPath(orcaCliName(os), env);
}

/** A program in one of the folders of `env.PATH`. */
function onPath(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate) && !notOrcaCli(candidate)) return candidate;
  }
  return null;
}

/** The Windows variables a program needs to start and find its folders; the worker's others stay behind. */
const WINDOWS_ENV = new Set(["SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH"]);

/** A Windows variable by name in any case, as Windows reads them; a plain object (not process.env) is case-sensitive. */
function windowsVar(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const upper = name.toUpperCase();
  return Object.entries(env).find(([key, value]) => key.toUpperCase() === upper && value)?.[1];
}

/**
 * How the worker runs Orca's CLI, with a small environment of its own aimed at the plugin's Orca profile (none of the
 * worker's ORCA_* variables, which would make the CLI act for someone else): the launcher macOS and Linux ship runs
 * directly through its own shebang (an ELF wrapper on NixOS, `#!/usr/bin/env bash` elsewhere), with the worker's PATH
 * kept so bash and the CLI's tools are found; the native launcher Windows ships runs directly, without a console window
 * flashing up for each call.
 */
export function cliCommand(cli: string, args: string[], profile: string, os: NodeJS.Platform = platform(), env: NodeJS.ProcessEnv = process.env): { file: string; args: string[]; options: { env: NodeJS.ProcessEnv; windowsHide: boolean } } {
  if (os !== "win32") {
    return { file: cli, args, options: { env: { HOME: homedir(), PATH: `${posix.dirname(cli)}:${env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin"}`, TMPDIR: env.TMPDIR ?? "/tmp", ORCA_USER_DATA_PATH: profile }, windowsHide: true } };
  }
  const kept = Object.fromEntries(Object.entries(env).filter(([key, value]) => value && WINDOWS_ENV.has(key.toUpperCase())));
  const systemRoot = windowsVar(env, "SystemRoot") ?? "C:\\Windows";
  const path = [win32.dirname(cli), win32.join(systemRoot, "System32"), systemRoot].join(";");
  return { file: cli, args, options: { env: { ...kept, PATH: path, ORCA_USER_DATA_PATH: profile }, windowsHide: true } };
}

/** What the workspace's Ensemble terminal says it is for. */
const SENDER_NOTE = [
  "Ensemble: this terminal carries team messages to the lead and members that run as chats.",
  "Keep it open while a team works; closing it is safe, it comes back when needed.",
  "Ensemble：这个终端用来给以图形界面（聊天）运行的协调器和成员转发团队消息。团队工作时请保留它；关掉也没关系，需要时会重新打开。",
];

/**
 * The command the Ensemble terminal starts with: its note, then nothing, so it stays quiet. Orca types the command into
 * the shell the terminal runs: a login shell on macOS and Linux. On Windows that is whatever shell Orca's terminals use
 * (PowerShell by default, cmd, Git Bash or WSL), and PowerShell and cmd have no printf, exec or tail (#32): there it is a
 * single `echo` of the note on one line, which each of those shells runs, and the shell then stays open by itself.
 */
export function senderCommand(os: NodeJS.Platform = platform()): string {
  const lines = SENDER_NOTE.map((line) => line.replace(/'/g, ""));
  if (os === "win32") return `echo '${lines.join(" ")}'`;
  return `printf '%b\n' '${lines.join("\n")}'; exec tail -f /dev/null`;
}

/**
 * How to ask pi or omp for its models (`<agent> --list-models`, or another fixed command line of the plugin's own, such
 * as `omp models --json`): in a login shell so its own PATH applies, or cmd on Windows.
 */
export function listModelsCommand(agent: "pi" | "omp", os: NodeJS.Platform = platform(), env: NodeJS.ProcessEnv = process.env, line = `${agent} --list-models`): { file: string; args: string[] } {
  if (os === "win32") return { file: windowsVar(env, "ComSpec") ?? "cmd.exe", args: ["/d", "/s", "/c", line] };
  const shell = (env.SHELL && existsSync(env.SHELL) ? env.SHELL : null) ?? (os === "darwin" ? "/bin/zsh" : onPath("bash", env)) ?? "/bin/sh";
  return { file: shell, args: ["-lc", line] };
}

/** Orca can open the reserved pane before OpenCode attaches when the launch is revealed immediately. */
function deferOpenCodeFocus(agent: string, surface: Surface): boolean {
  return surface === "terminal" && (agent === "opencode" || agent === "opencode2");
}

export class OrcaAdapter {
  /** Agents by terminal id, kept from agent.status.changed and agents.list. */
  readonly agents = new Map<string, AgentRow & { workspaceId: string | null; workspaceListId?: string; at: number }>();
  /** Chats by their agent's session id, learned from status events: agents.list names a chat only by session. */
  private readonly chatsBySession = new Map<string, string>();
  /** The workspace path a message to a chat is sent from (the team's), set by the collaboration code. */
  chatHome: (handle: string) => string | null = () => null;
  /** The workspace id a message to a chat is sent from, set by the collaboration code; null when unknown. */
  chatWorkspaceId: (handle: string) => string | null = () => null;
  /** The lead of a chat's team (or the chat itself when it leads), set by the collaboration code. */
  chatLead: (handle: string) => string | null = () => null;
  /** The `agent-team` command, for agents whose shell has no PATH from the launch hook (chats). */
  teamBin = "agent-team";
  /** Consumes an unconsumed PendingLaunch when a launch failed, opened as a chat, or skipped the launch hook. */
  consumePendingLaunch?: (launchId: string) => { prompt: string; systemPrompt?: string } | undefined;
  /** The stable `agent-team` installed in ~/.local/bin, which a chat's first message names; null when it could not be installed. */
  teamShim: string | null = null;
  private cli: string | null;
  private profile: string | null;
  /** Whether Orca named the profile itself; then nothing an agent reports changes it. */
  private readonly pinned: boolean;

  constructor(readonly orca: OrcaWorker) {
    // In the resources folder Orca names, else beside its executable; on Linux, the shim Orca names in this worker's environment.
    this.cli = cliInResources() ?? cliBeside(process.execPath) ?? cliFromEnv() ?? cliOnPath();
    // Orca names its profile folder in every plugin worker's environment; older Orcas leave it to a guess.
    const fromOrca = process.env.ORCA_USER_DATA_PATH || null;
    this.pinned = !!fromOrca;
    this.profile = fromOrca ?? profileFromParent();
  }

  /** The profile an agent's shell reported; it wins over a guess, never over the one Orca named. */
  learnProfile(userDataPath: string | null | undefined): void {
    if (!this.pinned && userDataPath && userDataPath !== this.profile) this.profile = userDataPath;
  }

  get cliPath(): string | null {
    return this.cli;
  }

  /** The profile folder of the Orca this worker runs in: the one learned or guessed, else the platform default. */
  get profilePath(): string {
    return this.profile ?? defaultProfile();
  }

  /**
   * Runs `orca <args> --json` as the agent `as` when that agent's command is being handled (from its own shell: Orca
   * knows it as the one acting, and a launch shows in its chat as a handoff), else as the plugin.
   */
  cliAs<T = any>(as: string | null | undefined, args: string[], timeoutMs = 60_000): Promise<T> {
    const caller = callerIs(as);
    return caller ? caller.exec<T>(args, timeoutMs) : this.runCli<T>(args, timeoutMs);
  }

  /** Runs `orca <args> --json` against the plugin's Orca; resolves with its `result`. */
  runCli<T = any>(args: string[], timeoutMs = 60_000): Promise<T> {
    const cli = this.cli;
    if (!cli) return Promise.reject(new Error(cliMissing()));
    const run = cliCommand(cli, [...args, "--json"], this.profilePath);
    return new Promise((resolve, reject) => {
      try {
        execFile(run.file, run.args, { ...run.options, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
          let parsed: any = null;
          try {
            parsed = JSON.parse(stdout);
          } catch {
            // Not JSON: fall through to the error below.
          }
          if (parsed?.ok) return resolve(parsed.result as T);
          const message = parsed?.error?.message ?? error?.message ?? (String(stdout).trim() || "orca CLI failed");
          reject(Object.assign(new Error(message), { code: parsed?.error?.code as string | undefined }));
        });
      } catch (error) {
        // Node throws some failures before the call starts; Windows' length limit gets its own message, others stay as they are.
        const tooLong = commandLineTooLong(error as { code?: unknown }, platform());
        reject(tooLong ? new Error(tooLong) : error);
      }
    });
  }

  /**
   * Runs `orca <args>` and resolves with its output when the command succeeds, without expecting JSON: for capability
   * probes such as `orchestration worker-start --help`, which prints help text and exits 0.
   */
  rawCli(args: string[], timeoutMs = 60_000): Promise<string> {
    const cli = this.cli;
    if (!cli) return Promise.reject(new Error(cliMissing()));
    const run = cliCommand(cli, args, this.profilePath);
    return new Promise((resolve, reject) => {
      execFile(run.file, run.args, { ...run.options, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))));
    });
  }

  // ----- Agents and terminals

  /** The terminal or chat a status event is about: chats come with a pane key only. */
  static handleOf(payload: { terminalId?: string; paneKey?: string }): string | null {
    return payload.terminalId ?? chatHandleFromPaneKey(payload.paneKey);
  }

  noteStatus(payload: { terminalId?: string; paneKey?: string; workspaceId: string | null; workspaceListId?: string; title?: string; state: AgentState; sessionId?: string; mainAgent?: { stateStartedAt: number } }): void {
    const handle = OrcaAdapter.handleOf(payload);
    if (!handle) return;
    if (payload.sessionId && isChatHandle(handle)) this.chatsBySession.set(payload.sessionId, handle);
    const was = this.agents.get(handle);
    this.agents.set(handle, {
      terminalId: handle,
      title: payload.title ?? was?.title ?? null,
      agent: was?.agent ?? null,
      state: payload.state,
      stateStartedAt: payload.mainAgent?.stateStartedAt ?? Date.now(),
      sessionId: payload.sessionId ?? was?.sessionId ?? null,
      workspaceId: payload.workspaceId,
      workspaceListId: payload.workspaceListId ?? was?.workspaceListId,
      at: Date.now(),
    });
  }

  /** Marks an agent working: it is running a command, so it is in a turn. */
  noteWorking(terminalId: string): void {
    const was = this.agents.get(terminalId);
    if (was) this.agents.set(terminalId, { ...was, state: "working", at: Date.now() });
    this.workedAt.set(terminalId, Date.now());
  }
  /** When each agent was last typed into or ran a command: its terminal may not have printed the turn yet. */
  private readonly workedAt = new Map<string, number>();

  /** Marks an agent idle: its turn is over, though Orca didn't say so (see quietFor). */
  noteIdle(terminalId: string): void {
    const was = this.agents.get(terminalId);
    if (was) this.agents.set(terminalId, { ...was, state: "done", at: Date.now() });
  }

  /**
   * How long, in ms, a terminal has printed nothing and had nothing typed into it. A TUI agent repaints while it works,
   * so a long silence means it waits for input, whatever its status says: Orca can miss a short turn, and then reports no
   * end of it either (#37). Null when it can't be told: a chat, a gone terminal, or no output since Orca attached the
   * terminal (Orca's own idle check reads that the same way).
   */
  async quietFor(terminalId: string): Promise<number | null> {
    if (isChatHandle(terminalId)) return null;
    try {
      const result = await this.runCli<{ terminal?: { connected?: boolean; lastOutputAt?: number | null } }>(["terminal", "show", "--terminal", terminalId], 15_000);
      const last = result?.terminal?.lastOutputAt;
      if (result?.terminal?.connected === false || typeof last !== "number") return null;
      return Math.max(0, Date.now() - Math.max(last, this.workedAt.get(terminalId) ?? 0));
    } catch {
      return null;
    }
  }

  stateOf(terminalId: string): AgentState | null {
    return this.agents.get(terminalId)?.state ?? null;
  }

  /** Idle: waiting for input. Unknown counts as not idle, so nothing is typed into an agent mid-turn. */
  isIdle(terminalId: string): boolean {
    const state = this.stateOf(terminalId);
    return state === "done" || state === "waiting";
  }

  /** Agents of a workspace. Before host API 1.10, agents.list knows only the focused workspace. */
  async listAgents(workspaceId?: string): Promise<AgentRow[]> {
    const scoped = workspaceId && (this.orca.api.major > 1 || this.orca.api.minor >= 10);
    try {
      const listed = await this.orca.host.call<{ agents: AgentRow[] }>("agents.list", scoped ? { workspaceId } : {});
      const result = { agents: listed.agents.map((row) => (row.terminalId || !row.sessionId || !this.chatsBySession.has(row.sessionId) ? row : { ...row, terminalId: this.chatsBySession.get(row.sessionId)! })) };
      if (scoped || !workspaceId) return result.agents;
      const focused = await this.focusedWorkspace().catch(() => null);
      const same = (a?: string | null, b?: string | null) => {
        if (!a || !b) return false;
        if (a === b) return true;
        const pa = workspaceParts(a);
        const pb = workspaceParts(b);
        // Two full workspace ids differ only when they name different workspaces (folder workspaces share a path).
        if (pa.projectId && pb.projectId) return false;
        return (pa.path ?? a) === (pb.path ?? b);
      };
      return focused?.workspaceId && same(focused.workspaceId, workspaceId) ? result.agents : [];
    } catch {
      return [];
    }
  }

  /**
   * An agent's state when no status event told it yet (the worker just started, or its workspace isn't focused):
   * idle when its terminal printed nothing for a while, else working; a chat's as `orca agent list` shows it (`path`: the
   * chat's workspace). Cached for 10 s; null when the terminal is gone or the chat isn't listed.
   */
  private probes = new Map<string, { at: number; state: AgentState | null }>();
  async probeState(terminalId: string, path?: string | null, workspaceId?: string | null): Promise<AgentState | null> {
    const known = this.agents.get(terminalId);
    if (known) return known.state;
    if (isChatHandle(terminalId)) return ((await this.listedChats(path, workspaceId)) ?? (path || workspaceId ? await this.listedChats() : null))?.get(terminalId) ?? null;
    const cached = this.probes.get(terminalId);
    if (cached && Date.now() - cached.at < 10_000) return cached.state;
    let state: AgentState | null = null;
    try {
      const result = await this.runCli<{ terminal: { connected?: boolean; lastOutputAt?: number; agentIdentity?: string | null } }>(["terminal", "show", "--terminal", terminalId], 15_000);
      const quiet = Date.now() - (result.terminal.lastOutputAt ?? 0);
      state = result.terminal.connected === false ? null : quiet > 15_000 ? "done" : "working";
    } catch {
      state = null;
    }
    this.probes.set(terminalId, { at: Date.now(), state });
    return state;
  }

  /**
   * The states of the chats `orca agent list` shows (of the workspace at `path`, or all), by handle: agents.list names a
   * chat only by its agent's session, which a worker learns from a status event, and a chat idle since before the worker
   * started sends none (#38). Cached for 10 s; null when the CLI can't tell.
   */
  private chatListings = new Map<string, { at: number; chats: Promise<Map<string, AgentState> | null> }>();
  private listedChats(path?: string | null, workspaceId?: string | null): Promise<Map<string, AgentState> | null> {
    const scope = workspaceId ?? path ?? "";
    const cached = this.chatListings.get(scope);
    if (cached && Date.now() - cached.at < 10_000) return cached.chats;
    type Listed = { agents?: { kind?: string; orcaSessionId?: string; paneKey?: string; state?: AgentState }[] };
    const selector = worktreeSelector(workspaceId, path);
    const chats = this.runCli<Listed>(["agent", "list", ...(selector ? ["--worktree", selector] : [])], 15_000)
      .then((result) => {
        const states = new Map<string, AgentState>();
        for (const row of result.agents ?? []) {
          const handle = chatHandleFromPaneKey(row.paneKey) ?? (row.kind === "chat" && row.orcaSessionId ? `${CHAT_HANDLE_PREFIX}${row.orcaSessionId}` : null);
          if (handle && row.state) states.set(handle, row.state);
        }
        return states;
      })
      .catch(() => null);
    this.chatListings.set(scope, { at: Date.now(), chats });
    return chats;
  }

  async listWorkspaces(): Promise<WorkspaceRow[]> {
    const result = await this.orca.host.call<{ workspaces: WorkspaceRow[] }>("workspace.list", {});
    return result.workspaces;
  }

  private hosts: { at: number; read: Promise<{ workspaces: WorkspaceRow[]; projects: { id: string; path: string; hostId?: string | null }[] }> } | null = null;

  /** Orca's lists, read at most every 15 s; one that fails reads as empty. */
  private async hostLists() {
    if (!this.hosts || Date.now() - this.hosts.at > 15_000) {
      const read = Promise.all([
        this.listWorkspaces().catch(() => [] as WorkspaceRow[]),
        this.orca.host.call<{ projects: { id: string; path: string; hostId?: string | null }[] }>("project.list", {}).then((result) => result.projects ?? []).catch(() => []),
      ]).then(([workspaces, projects]) => ({ workspaces: workspaces ?? [], projects }));
      this.hosts = { at: Date.now(), read };
    }
    return this.hosts.read;
  }

  /**
   * What Orca's lists say of a workspace, found by id (`<projectId>::<path>` from hooks and the focus, or
   * `workspace.list`'s id) or by path, from its row and its project's: another host's id (`ssh:…`, `runtime:…`), "local",
   * or null when they don't have it, as for a workspace on a paired Orca server.
   */
  private async listedHost(where: { workspaceId?: string | null; path?: string | null }): Promise<string | null> {
    if (!where.workspaceId && !where.path) return null;
    const { workspaces, projects } = await this.hostLists();
    const id = where.workspaceId ?? null;
    const parts = workspaceParts(id);
    const idProject = parts.projectId || null;
    const path = where.path ?? parts.path;
    const host = (value: string | null | undefined) => (isOwnHost(value) ? LOCAL_HOST : value!);
    const projectHost = (projectId: string | null | undefined) => host(projects.find((entry) => entry.id === projectId)?.hostId);
    // The same path can be a local workspace and one on another host (`/home/me/repo` on two Linux machines): by path
    // alone, it is another host's only when every match is. An id that names another project than the rows at its path
    // is not one of them.
    const byId = id ? workspaces.filter((entry) => entry.id === id) : [];
    const byPath = byId.length || !path ? [] : workspaces.filter((entry) => entry.path === path && (!idProject || !entry.projectId || entry.projectId === idProject));
    const rows = byId.length ? byId : byPath;
    const hosts = rows.length
      ? rows.map((entry) => (isOwnHost(entry.hostId) ? projectHost(entry.projectId ?? idProject) : entry.hostId!))
      : idProject
      ? projects.filter((entry) => entry.id === idProject).map((entry) => host(entry.hostId))
      : projects.filter((entry) => entry.path === path).map((entry) => host(entry.hostId));
    if (!hosts.length) return null;
    return hosts.includes(LOCAL_HOST) ? LOCAL_HOST : hosts[0]!;
  }

  /**
   * The other host Orca's lists name for a workspace (`ssh:…`, `runtime:…`); null when it is local or they don't have it.
   * For the launch hook, which has no time to ask more and writes nothing; `placeOf` is for everything that writes.
   */
  async hostOf(where: { workspaceId?: string | null; path?: string | null }): Promise<string | null> {
    const host = await this.listedHost(where);
    return host === LOCAL_HOST ? null : host;
  }

  /** The Orca servers paired with this Orca. */
  readonly servers = new PairedServers((args, timeoutMs) => this.runCli(args, timeoutMs));

  /**
   * Where a workspace is. It is the plugin's own only when its folder is on this disk and Orca lists it as local, or
   * Orca's lists don't have it (they can be behind) and no paired server does either. `quick` (the prompt hook, which has
   * two seconds) doesn't ask the servers.
   */
  async placeOf(where: { workspaceId?: string | null; path?: string | null }, quick = false): Promise<WorkspacePlace> {
    const id = where.workspaceId ?? null;
    const path = where.path ?? workspaceParts(id).path;
    const listed = await this.listedHost({ workspaceId: id, path });
    const here = isFolderHere(path);
    if (listed === LOCAL_HOST && here) return { kind: "own" };
    const elsewhere = listed && listed !== LOCAL_HOST ? listed : null;
    if (quick) return elsewhere ? { kind: "other", hostId: elsewhere, server: null, workspace: null } : here ? { kind: "own" } : { kind: "unknown", silent: [] };
    if (elsewhere && !elsewhere.startsWith("runtime:")) return { kind: "other", hostId: elsewhere, server: null, workspace: null };
    const { found, silent } = await this.servers.find({ workspaceId: id, path });
    if (elsewhere) {
      const server = (await this.servers.list()).find((entry) => `runtime:${entry.id}` === elsewhere) ?? null;
      return { kind: "other", hostId: elsewhere, server, workspace: found && found.server.id === server?.id ? found : null };
    }
    if (found) return { kind: "other", hostId: `runtime:${found.server.id}`, server: found.server, workspace: found };
    return here && !silent.length ? { kind: "own" } : { kind: "unknown", silent };
  }

  /** Whether this worker is hosted by a headless Orca server, which has no window: no focused workspace, no editors. */
  readonly onServer: boolean = isServerExec(process.execPath);

  private bots: { at: number; read: Promise<BotListing[]> } | null = null;

  /** The bot `orca bot list` lists under this name (a bot chat's context names its bot), at most every 60 s; null when none does or the CLI can't tell. */
  async botNamed(name: string | null | undefined): Promise<BotListing | null> {
    if (!name) return null;
    if (!this.bots || Date.now() - this.bots.at > 60_000) this.bots = { at: Date.now(), read: this.runCli(["bot", "list"], 15_000).then(botListings).catch(() => []) };
    const wanted = name.trim().toLowerCase();
    return (await this.bots.read).find((bot) => bot.name.trim().toLowerCase() === wanted) ?? null;
  }

  async focusedWorkspace(): Promise<{ workspaceId?: string; branch: string; displayName: string; terminals: { id: string; title?: string }[] } | null> {
    return this.orca.host.call("workspace.readContext", {});
  }

  async readTerminal(terminalId: string, maxLines = 400): Promise<string[]> {
    if (isChatHandle(terminalId)) return [];
    try {
      const result = await this.orca.host.call<{ lines: string[] }>("terminal.read", { terminalId, maxLines });
      return result.lines;
    } catch {
      return [];
    }
  }

  /** Chats that refused mail as gone: their tab was closed. */
  private readonly goneChats = new Set<string>();

  /** What Orca last said of a terminal or chat found gone, for the plugin's log (#32). */
  private readonly goneReasons = new Map<string, string>();

  /** Why the terminal or chat was last found gone, as Orca put it; null when it wasn't, or nothing was said. */
  goneReason(terminalId: string): string | null {
    return this.goneReasons.get(terminalId) ?? null;
  }

  /**
   * Whether a chat is still open: Orca lists the agents of its workspace by session, so a chat whose session no longer
   * shows (and that said nothing for a minute) was closed. Without a way to tell, it counts as open.
   */
  private async chatAlive(handle: string): Promise<boolean> {
    if (this.goneChats.has(handle)) {
      this.goneReasons.set(handle, "the chat refused mail as closed");
      return false;
    }
    const known = this.agents.get(handle);
    const scoped = this.orca.api.major > 1 || this.orca.api.minor >= 10;
    if (!known?.sessionId || !known.workspaceId || !scoped || Date.now() - known.at < 60_000) return true;
    const rows = await this.listAgents(known.workspaceId);
    const alive = !rows.length || rows.some((row) => row.sessionId === known.sessionId);
    if (!alive) this.goneReasons.set(handle, "its session is no longer among the workspace's agents");
    return alive;
  }

  /** Whether the terminal (or chat) still runs; a closed one is gone for good, and drops out of the agents seen. */
  async terminalAlive(terminalId: string): Promise<boolean> {
    if (isChatHandle(terminalId)) return this.chatAlive(terminalId);
    let alive: boolean;
    let reason: string;
    try {
      const result = await this.runCli<{ terminal: TerminalShown }>(["terminal", "show", "--terminal", terminalId], 15_000);
      alive = !terminalGone(result.terminal);
      reason = goneShown(result.terminal);
    } catch (error) {
      const message = String((error as Error).message);
      const code = (error as { code?: string }).code;
      // A stale handle can also mean it was presented to the wrong Orca runtime.
      alive = code !== "terminal_not_found" && code !== "terminal_gone";
      reason = `terminal show: ${code ? `${code}: ` : ""}${message}`.slice(0, 300);
    }
    if (alive) {
      this.goneReasons.delete(terminalId);
    } else {
      this.agents.delete(terminalId);
      this.goneReasons.set(terminalId, reason);
    }
    return alive;
  }

  /** Types text into an agent and submits it, when it is idle; returns whether it went in. */
  async sendIfIdle(terminalId: string, text: string): Promise<boolean> {
    if (!this.isIdle(terminalId)) return false;
    return this.send(terminalId, text);
  }

  /** Types text into an agent's terminal and submits it, wherever the terminal is; a chat gets it as Orca mail. */
  async send(terminalId: string, text: string): Promise<boolean> {
    if (isChatHandle(terminalId)) return this.mail(terminalId, text);
    try {
      const result = await this.runCli<{ send: { accepted: boolean } }>(["terminal", "send", "--terminal", terminalId, "--text", text, "--enter"], 30_000);
      if (result.send.accepted) this.noteWorking(terminalId);
      return result.send.accepted;
    } catch {
      // The host API reaches a terminal of the focused workspace without the CLI.
      try {
        const result = await this.orca.host.call<{ accepted: boolean }>("terminal.sendText", { terminalId, text, enter: true });
        if (result.accepted) this.noteWorking(terminalId);
        return result.accepted;
      } catch {
        return false;
      }
    }
  }

  /** A launch's CLI call (as the lead when it is the one calling), with Orca's refusals as LaunchRefused. */
  private async launchCli<T>(args: string[], timeoutMs: number, as?: string | null): Promise<T> {
    try {
      try {
        return await this.cliAs<T>(as, args, timeoutMs);
      } catch (error) {
        const caller = callerIs(as);
        if (!caller || !launchConnectionDenied(error)) throw error;
        this.orca.log(`[ensemble] launch for ${caller.handle} was denied Orca access; retrying from the plugin.`);
        return await this.runCli<T>(args, timeoutMs);
      }
    } catch (error) {
      const message = (error as Error).message;
      const refused = launchRefusal(message, (error as { code?: string }).code);
      throw refused ? new LaunchRefused(refused, message) : error;
    }
  }

  private noteLaunched(handle: string, agent: string, surface: Surface): void {
    this.agents.set(handle, { terminalId: handle, title: null, agent, state: "working", stateStartedAt: Date.now(), workspaceId: null, at: Date.now() });
    if (surface === "chat") this.goneChats.delete(handle);
    this.goneReasons.delete(handle);
  }

  private launchPrompt(agent: string, surface: Surface, prompt: string, openCodeAgent?: string): string {
    const marker = prompt.match(/^(\[ensemble:L[0-9A-F]{8}\])(?:\n|$)/)?.[1];
    if (agent === "opencode2" && openCodeAgent && marker) return marker;
    if (platform() === "win32" || surface !== "terminal") return prompt;
    if (agent !== "opencode" && agent !== "opencode2" && agent !== "claude" && agent !== "codex") return prompt;
    return marker ?? prompt;
  }

  private async deliverFallback(terminalId: string, agent: string, getText: () => string | null): Promise<boolean> {
    // An accepted send can still land before the agent takes over the terminal.
    try {
      const { wait } = await this.runCli<{ wait: { satisfied: boolean } }>(
        ["terminal", "wait", "--terminal", terminalId, "--for", "tui-idle", "--timeout-ms", "30000"],
        35_000,
      );
      if (!wait.satisfied) {
        this.orca.log(`[ensemble] fallback delivery to ${terminalId} skipped: the agent did not become ready for input.`);
        return false;
      }
    } catch (error) {
      this.orca.log(`[ensemble] fallback delivery to ${terminalId} skipped: could not wait for the agent (${String(error)}).`);
      return false;
    }
    // OpenCode can report idle before its composer takes input.
    if (agent === "opencode" || agent === "opencode2") await new Promise((resolve) => setTimeout(resolve, 2_000));
    const text = getText();
    if (text === null) return true;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (await this.send(terminalId, text)) return true;
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 400));
    }
    this.orca.log(`[ensemble] fallback delivery to ${terminalId} failed after launch hook was skipped.`);
    return false;
  }

  private async finishLaunchHook(input: { agent: string; prompt: string; terminalId: string; surface: Surface; openCodeAgent?: string }): Promise<LaunchNote | undefined> {
    const marker = input.prompt.match(/^\[ensemble:(L[0-9A-F]{8})\](?:\n|$)/);
    if (!marker) return;
    const launchId = marker[1]!;
    const hookHandled = takeHookHandled(launchId);
    if (input.agent === "opencode2" && input.openCodeAgent && !takeAppliedOpenCodeProfile(launchId)) {
      this.consumePendingLaunch?.(launchId);
      takeHookLaunchNote(launchId);
      await this.closeTerminal(input.terminalId).catch(() => undefined);
      throw new Error(`Could not start OpenCode agent profile "${input.openCodeAgent}" in this workspace.`);
    }
    if (input.surface === "chat") {
      this.consumePendingLaunch?.(launchId);
      return;
    }
    if (hookHandled) return;
    const sent = this.launchPrompt(input.agent, input.surface, input.prompt);
    if (sent === `[ensemble:${launchId}]`) {
      const body = input.prompt.slice(marker[0].length);
      this.orca.log(`[ensemble] launch hook skipped for ${input.terminalId} (${input.agent}); delivering full assignment via fallback.`);
      const delivered = await this.deliverFallback(input.terminalId, input.agent, () => {
        if (takeHookHandled(launchId)) return null;
        const skipped = this.consumePendingLaunch?.(launchId);
        return [skipped?.systemPrompt, skipped?.prompt || body].filter(Boolean).join("\n\n");
      });
      if (!delivered && !takeHookHandled(launchId)) return "prompt-undelivered";
    }
  }

  /**
   * Readies what a launch's hook needs before Orca starts the agent, where that takes longer than the two seconds Orca
   * gives the hook: OpenCode 2's background service, started and listing the launch's model (any model, without one), so
   * the hook can set it on the session it prepares (#29, #37). Launches into one folder for one model at the same time
   * share one wait. Replaced in tests.
   */
  prepareLaunch = async (agent: string, path: string, model?: string): Promise<void> => {
    if (agent !== "opencode2" && agent !== "opencode") return;
    const key = `${agent}\n${path}\n${model ?? ""}`;
    let warming = this.warming.get(key);
    if (!warming) {
      warming = warmOpenCode({ executable: agent, cwd: path, model }).then((warmed) => {
        if (!warmed.ready) this.orca.log(`[ensemble] ${agent}: OpenCode's background service was not ready before the launch (${warmed.error}); its model may not be set.`);
      });
      this.warming.set(key, warming);
      void warming.finally(() => this.warming.delete(key));
    }
    await warming;
  };
  private readonly warming = new Map<string, Promise<void>>();

  /**
   * Starts an agent in the workspace at `path`, as a chat or in a terminal, with an optional model, effort and first
   * prompt. When Orca refuses the model, the launch is retried where the model works (an agent that takes one only as a
   * chat) or without it, and `note` says which. Throws LaunchRefused when Orca refuses the surface before starting.
   */
  async launch(input: { path: string; workspaceId?: string | null; agent: string; model?: string; effort?: string; openCodeAgent?: string; prompt: string; chatPrompt?: string; focus?: boolean; surface?: Surface; as?: string | null }): Promise<{ terminalId: string; surface: Surface; note: LaunchNote }> {
    return this.withModelFallback(input, (reduced) => this.launchOnce({ ...input, ...reduced }));
  }

  /** A launch exactly as asked; a model Orca won't pass is LaunchRefused, for `launch` to retry. */
  private async launchOnce(input: { path: string; workspaceId?: string | null; agent: string; model?: string; effort?: string; openCodeAgent?: string; prompt: string; focus?: boolean; surface?: Surface; as?: string | null }): Promise<{ terminalId: string; surface: Surface; hookNote: LaunchNote }> {
    const surface = input.surface ?? "terminal";
    const marker = input.prompt.match(/^\[ensemble:(L[0-9A-F]{8})\](?:\n|$)/);
    const launchId = marker?.[1] ?? null;
    const hookModel = input.agent === "opencode2" && surface === "terminal" && !!launchId;
    // The workspace id resolves the lead's own workspace when several Orca workspaces share its folder (#49).
    const worktree = worktreeSelector(input.workspaceId, input.path) ?? `path:${input.path}`;
    const args = ["agent", "launch", "--agent", input.agent, "--worktree", worktree, "--surface", surface, "--prompt", this.launchPrompt(input.agent, surface, input.prompt, input.openCodeAgent)];
    if (input.model && !hookModel) args.push("--model", input.model);
    if (input.model && input.effort && !hookModel) args.push("--effort", input.effort);
    const focusAfterLaunch = input.focus && deferOpenCodeFocus(input.agent, surface);
    if (input.focus && !focusAfterLaunch) args.push("--focus");
    if (launchId && surface === "terminal" && (input.agent === "opencode2" || input.agent === "opencode")) await this.prepareLaunch(input.agent, input.path, input.model);
    if (launchId) setLaunchAttempt(launchId, { model: input.model, effort: input.effort });
    let result: { outcome: { kind: string; handle?: string }; agentTerminalHandle?: string };
    try {
      result = await this.launchCli<{ outcome: { kind: string; handle?: string }; agentTerminalHandle?: string }>(args, 120_000, input.as);
    } finally {
      if (launchId) clearLaunchAttempt(launchId);
    }
    const terminalId = result.outcome?.handle ?? result.agentTerminalHandle;
    if (!terminalId) throw new Error(`Orca did not start ${input.agent}.`);
    // Orca may still open a terminal when it couldn't check that the agent can be a chat there.
    const ran: Surface = result.outcome?.kind === "structured" || isChatHandle(terminalId) ? "chat" : "terminal";
    this.noteLaunched(terminalId, input.agent, ran);
    const delivery = await this.finishLaunchHook({ agent: input.agent, prompt: input.prompt, terminalId, surface: ran, openCodeAgent: input.openCodeAgent });
    if (focusAfterLaunch) await this.focusTerminal(terminalId);
    return { terminalId, surface: ran, hookNote: delivery ?? (launchId ? takeHookLaunchNote(launchId) : null) };
  }

  /**
   * A launch that keeps the model where Orca can pass it: an agent that takes a model only in its chat is started as a
   * chat (`"chat"`); any other agent Orca won't give a model is started without it (`"model"`), and its own configured
   * model applies; an effort Orca won't pass is dropped alone (`"effort"`). A chat refusal stays a LaunchRefused for the caller, which retries in a terminal.
   */
  private async withModelFallback<R extends { terminalId: string; surface: Surface; hookNote?: LaunchNote }>(input: { model?: string; effort?: string; surface?: Surface; chatPrompt?: string }, run: (input: { model?: string; effort?: string; surface?: Surface; prompt?: string; workspaceId?: string | null }) => Promise<R>): Promise<Omit<R, "hookNote"> & { note: LaunchNote }> {
    const surface = input.surface ?? "terminal";
    try {
      const { hookNote, ...rest } = await run(input);
      return { ...rest, note: hookNote ?? null };
    } catch (error) {
      if (!(error instanceof LaunchRefused)) throw error;
      // The agent won't take this effort (Orca: "Agent <a> model <m> does not support effort <e>"): keep the model, drop the
      // effort, and its own default applies. A model refusal on the retry is handled as usual.
      if (error.reason === "effort") {
        if (!input.effort) throw error;
        const retried = await this.withModelFallback({ ...input, effort: undefined }, run);
        return { ...retried, note: retried.note ?? "effort" };
      }
      if (!input.model) throw error;
      // A chat gets a chat's prompt: the marker means nothing there, and the member needs the plugin's path in it.
      if (error.reason === "model-chat" && surface !== "chat" && input.chatPrompt) {
        const inChat = (effort: string | undefined) => run({ ...input, effort, surface: "chat", prompt: input.chatPrompt });
        try {
          try {
            const { hookNote, ...rest } = await inChat(input.effort);
            return { ...rest, note: hookNote ?? "chat" };
          } catch (again) {
            // Same as above: an effort the chat won't take is dropped alone, the model stays.
            if (!(again instanceof LaunchRefused) || again.reason !== "effort" || !input.effort) throw again;
            const { hookNote, ...rest } = await inChat(undefined);
            return { ...rest, note: hookNote ?? "chat" };
          }
        } catch (again) {
          if (!(again instanceof LaunchRefused) || again.reason !== "chat") throw again;
        }
        const { hookNote, ...rest } = await run({ ...input, model: undefined, surface: "terminal" });
        return { ...rest, note: hookNote ?? "model" };
      }
      if (error.reason === "model" || error.reason === "model-chat") {
        const { hookNote, ...rest } = await run({ ...input, model: undefined });
        return { ...rest, note: hookNote ?? "model" };
      }
      throw error;
    }
  }

  /** Creates a worktree workspace in a project and starts the lead in it; returns the lead's terminal or chat. */
  async createWorkspace(input: { projectPath: string; name: string; agent: string; model?: string; effort?: string; openCodeAgent?: string; prompt: string; chatPrompt?: string; baseBranch?: string; surface?: Surface; as?: string | null }): Promise<{ terminalId: string; workspaceId: string; path: string; surface: Surface; note: LaunchNote }> {
    return this.withModelFallback(input, (reduced) => this.createWorkspaceOnce({ ...input, ...reduced }));
  }

  /** A worktree and its lead exactly as asked; a model Orca won't pass is LaunchRefused, for the retry above. */
  private async createWorkspaceOnce(input: { projectPath: string; name: string; agent: string; model?: string; effort?: string; openCodeAgent?: string; prompt: string; baseBranch?: string; surface?: Surface; as?: string | null }): Promise<{ terminalId: string; workspaceId: string; path: string; surface: Surface; hookNote: LaunchNote }> {
    const surface = input.surface ?? "terminal";
    const marker = input.prompt.match(/^\[ensemble:(L[0-9A-F]{8})\](?:\n|$)/);
    const launchId = marker?.[1] ?? null;
    const hookModel = input.agent === "opencode2" && surface === "terminal" && !!launchId;
    const args = ["worktree", "create", "--repo", `path:${input.projectPath}`, "--name", input.name, "--agent", input.agent, "--surface", surface, "--prompt", this.launchPrompt(input.agent, surface, input.prompt, input.openCodeAgent)];
    const focusAfterLaunch = deferOpenCodeFocus(input.agent, surface);
    if (!focusAfterLaunch) args.push("--activate");
    if (input.model && !hookModel) args.push("--model", input.model);
    if (input.model && input.effort && !hookModel) args.push("--effort", input.effort);
    if (input.baseBranch) args.push("--base-branch", input.baseBranch);
    if (launchId && surface === "terminal" && (input.agent === "opencode2" || input.agent === "opencode")) await this.prepareLaunch(input.agent, input.projectPath, input.model);
    if (launchId) setLaunchAttempt(launchId, { model: input.model, effort: input.effort });
    let result: { worktree: { id: string; path: string }; launch?: { outcome?: { kind?: string; handle?: string } }; agentTerminalHandle?: string };
    try {
      result = await this.launchCli<{ worktree: { id: string; path: string }; launch?: { outcome?: { kind?: string; handle?: string } }; agentTerminalHandle?: string }>(args, 180_000, input.as);
    } finally {
      if (launchId) clearLaunchAttempt(launchId);
    }
    const terminalId = result.launch?.outcome?.handle ?? result.agentTerminalHandle;
    if (!terminalId) throw new Error("Orca created the workspace but did not start the lead.");
    const ran: Surface = result.launch?.outcome?.kind === "structured" || isChatHandle(terminalId) ? "chat" : "terminal";
    this.noteLaunched(terminalId, input.agent, ran);
    const delivery = await this.finishLaunchHook({ agent: input.agent, prompt: input.prompt, terminalId, surface: ran, openCodeAgent: input.openCodeAgent });
    if (focusAfterLaunch) await this.focusTerminal(terminalId);
    return { terminalId, workspaceId: result.worktree.id, path: result.worktree.path, surface: ran, hookNote: delivery ?? (launchId ? takeHookLaunchNote(launchId) : null) };
  }

  /** Names an agent's tab: a terminal's title, or a chat's name. */
  async rename(handle: string, title: string): Promise<void> {
    const args = isChatHandle(handle) ? ["chat", "rename", "--session", chatSessionId(handle), "--name", title] : ["terminal", "rename", "--terminal", handle, "--title", title];
    await this.runCli(args).catch(() => undefined);
  }

  // ----- Mail to chats

  /** The quiet terminal each workspace's mail to chats is sent from, by workspace id (or path when no id is known). */
  private readonly senders = new Map<string, string>();

  /** The terminal mail to chats in the workspace at `path` comes from, made when there is none. */
  private async sender(path: string, workspaceId?: string | null): Promise<string> {
    const key = workspaceId ?? path;
    const known = this.senders.get(key);
    if (known && (await this.terminalAlive(known))) return known;
    const selector = worktreeSelector(workspaceId, path) ?? `path:${path}`;
    const created = await this.runCli<{ terminal: { handle: string } }>(["terminal", "create", "--worktree", selector, "--title", "[MC] Ensemble", "--command", senderCommand()], 60_000);
    this.senders.set(key, created.terminal.handle);
    return created.terminal.handle;
  }

  /**
   * Sends text to a chat as Orca mail: an idle chat gets it as its next message, a busy one when its turn ends. Mail
   * needs a terminal as its sender: the workspace's Ensemble terminal. A chat that is gone refuses it.
   */
  async mail(handle: string, text: string): Promise<boolean> {
    // A chat that belongs to an Orca bot refuses an untyped message ("A bot takes --type question ..."); a question wakes it.
    // The bot answers a question by mail to the sender, which the plugin does not read; "question" is used only because it wakes the bot.
    const botTyped = async (send: (extra: string[]) => Promise<unknown>): Promise<void> => {
      try {
        await send([]);
      } catch (error) {
        if (!/takes --type/i.test((error as Error).message)) throw error;
        await send(["--type", "question"]);
      }
    };
    const home = this.chatHome(handle);
    if (!home) return false;
    const homeWorkspaceId = this.chatWorkspaceId(handle);
    const subject = (text.replace(/^\[[^\]]*\]\s*/, "").split("\n").find((line) => line.trim()) ?? "Ensemble").trim().slice(0, 80) || "Ensemble";
    // The lead is calling: the message goes out from the lead's own shell, as the lead (no sender terminal needed).
    const lead = this.chatLead(handle);
    if (callerIs(lead)) {
      try {
        await botTyped((extra) => this.cliAs(lead, ["orchestration", "send", "--to", `orca_session_id:${chatSessionId(handle)}`, "--subject", subject, "--body", text, ...extra], 30_000));
        this.noteWorking(handle);
        return true;
      } catch {
        // Fall back to the workspace's sender terminal below.
      }
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const from = await this.sender(home, homeWorkspaceId);
      try {
        await botTyped((extra) => this.runCli(["orchestration", "send", "--from", from, "--to", `orca_session_id:${chatSessionId(handle)}`, "--subject", subject, "--body", text, ...extra], 30_000));
        this.noteWorking(handle);
        return true;
      } catch (error) {
        const code = (error as { code?: string }).code ?? "";
        if (/sender|terminal_not_found|no_active/i.test(code) && attempt === 0) {
          this.senders.delete(homeWorkspaceId ?? home);
          continue;
        }
        if (code === "session_not_found" || code === "session_closed") this.goneChats.add(handle);
        else console.error(`[ensemble] mail to ${handle} failed (${code || "no code"}): ${(error as Error).message}`);
        return false;
      }
    }
    return false;
  }

  // ----- Models the host's agents can run

  private modelLists = new Map<string, { at: number; models: string[] }>();

  /**
   * The model selectors an agent lists, run in a login shell so its own PATH applies (cmd on Windows, where npm
   * installs them as `.cmd` shims). OMP 19 prints them as JSON (`omp models --json`); OMP before that, and pi, print the
   * table `--list-models` gave. Cached for 5 minutes; empty when it can't be run.
   */
  async agentModels(agent: "pi" | "omp"): Promise<string[]> {
    const known = this.modelLists.get(agent);
    if (known && Date.now() - known.at < 5 * 60_000) return known.models;
    let models = agent === "omp" ? await this.ompModelSelectors() : null;
    if (models === null) {
      const run = listModelsCommand(agent);
      models = await new Promise<string[]>((resolve) => {
        execFile(run.file, run.args, { timeout: 20_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout) => resolve(error && !stdout ? [] : parsePiModels(String(stdout))));
      });
    }
    this.modelLists.set(agent, { at: Date.now(), models });
    return models;
  }

  /** OMP 19's JSON catalog; null on an OMP that predates it, which uses the same table format as Pi. */
  private ompModelSelectors(): Promise<string[] | null> {
    const run = listModelsCommand("omp", platform(), process.env, "omp models --json");
    return new Promise((resolve) => {
      execFile(run.file, run.args, { timeout: 20_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout) => resolve(error ? null : parseOmpModels(String(stdout))));
    });
  }

  private installed: { at: number; agents: string[] | null } | null = null;

  /**
   * The agent CLIs this host has, as `orca agent installed --json` lists them (its `id`s); null when the CLI can't say.
   * Cached for a minute: it is only read for suggestions, never to decide whether a launch works.
   */
  async installedAgents(): Promise<string[] | null> {
    if (this.installed && Date.now() - this.installed.at < 60_000) return this.installed.agents;
    let agents: string[] | null = null;
    try {
      const result = await this.runCli<{ agents?: Array<{ id?: string } | string> }>(["agent", "installed"], 20_000);
      agents = (result.agents ?? []).map((entry) => (typeof entry === "string" ? entry : entry.id ?? "")).filter(Boolean);
    } catch {
      agents = null;
    }
    this.installed = { at: Date.now(), agents };
    return agents;
  }

  /** pi's models as `provider/id`. */
  piModels(): Promise<string[]> {
    return this.agentModels("pi");
  }

  /**
   * Shows an agent in Orca. Orca's host API and CLI can bring up a terminal, not a chat's tab: for a chat this opens its
   * workspace, and `shown` says so (#90). Never throws; `shown` is null, with Orca's `error`, when nothing came up.
   */
  async focusTerminal(terminalId: string, workspaceId?: string | null): Promise<{ shown: "agent" | "workspace" | null; error?: string }> {
    const failed = (error: unknown) => ({ shown: null, error: error instanceof Error ? error.message : String(error) });
    if (isChatHandle(terminalId)) {
      const workspace = worktreeSelector(workspaceId)?.replace(/^id:/, "");
      if (!workspace) return { shown: null, error: "the chat's workspace is unknown" };
      return this.orca.host.call("workspace.open", { workspaceId: workspace }).then(() => ({ shown: "workspace" as const }), failed);
    }
    return this.orca.host
      .call("terminal.focus", { terminalId })
      .catch(() => this.runCli(["terminal", "switch", "--terminal", terminalId]))
      .then(() => ({ shown: "agent" as const }), failed);
  }

  async closeTerminal(terminalId: string): Promise<void> {
    await this.orca.host.call("terminal.close", { terminalId }).catch(() => this.runCli(["terminal", "close", "--terminal", terminalId]).catch(() => undefined));
  }

  async notify(title: string, body?: string): Promise<void> {
    await this.orca.host.call("notifications.show", { title, ...(body ? { body: body.slice(0, 1000) } : {}) }).catch(() => undefined);
  }

  async openFile(workspaceId: string, path: string): Promise<void> {
    await this.orca.host.call("editor.open", { workspaceId, path });
  }
}
