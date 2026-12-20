// Orca's hooks: every agent Orca starts gets the `agent-team` command on its PATH; a launch the plugin started gets its
// real prompt and, for Claude, its standing instructions as an appended system prompt; and a new agent whose first
// prompt starts with `@team` becomes a team's lead, which is how a native "new session" turns into a team session.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix, win32 } from "node:path";
import { promisify } from "node:util";
import { cliModelArgs, FULL_ACCESS_ARGS, withFullAccess } from "../shared/agents";
import { inLanguage, isPromptLanguage, isTeamMode, languageFromLocale, PLUGIN_MESSAGE_PREFIX, type TeamMode } from "../shared/modes";
import { baseName, ENV, isWslPath } from "../shared/paths";
import { promptsFor } from "../shared/prompts";
import { blankTeam, teamTitle, type Team } from "../shared/team";
import type { LaunchNote, OrcaWorker } from "./adapter";
import type { LeadSession, Store, TeamSource } from "./store";
import { resolveNamedTeam } from "./teams";

/** A word of a shell command: its value, and the text it was written as when it comes from the command as given. */
export interface ShellWord {
  value: string;
  source?: string;
}

/**
 * Splits a POSIX shell command into words (quotes and backslashes as a shell reads them), keeping each word's source
 * text: a launch command can be a compound one (Orca starts omp as `printenv … && test -f "$ORCA_OMP_FRESH_CONFIG" && omp
 * --config "$ORCA_OMP_FRESH_CONFIG" …`), whose operators, redirections and expansions must reach the shell as written.
 */
export function shellTokens(command: string): ShellWord[] {
  const words: ShellWord[] = [];
  let current = "";
  let start = -1;
  let quote: "'" | '"' | null = null;
  const end = (at: number) => {
    if (start >= 0) words.push({ value: current, source: command.slice(start, at) });
    current = "";
    start = -1;
  };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quote === "'") {
      if (char === "'") quote = null;
      else current += char;
    } else if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === "\\" && index + 1 < command.length && '"\\$`\n'.includes(command[index + 1]!)) current += command[++index];
      else current += char;
    } else if (/\s/.test(char)) {
      end(index);
    } else {
      if (start < 0) start = index;
      if (char === "'" || char === '"') quote = char;
      else if (char === "\\" && index + 1 < command.length) current += command[++index];
      else current += char;
    }
  }
  end(command.length);
  return words;
}

/** Splits a POSIX shell command into words (quotes and backslashes as a shell reads them). */
export function shellWords(command: string): string[] {
  return shellTokens(command).map((word) => word.value);
}

/** Quotes a word for a POSIX shell, as Orca does. */
export function shellQuote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

export const LAUNCH_MARKER = /^\[ensemble:(L[0-9A-F]{8})\]\n?/;
/** `@team [name] [mode]` on the first line of a new agent's first prompt. */
export const TEAM_DIRECTIVE = /^@team(?:[ \t]+([^\n]*))?(?:\n|$)/i;
/**
 * The flags Orca passes a prompt as the value of: `--prompt` (OpenCode, mimo-code; `-p` its short form),
 * `--prompt-interactive` (antigravity, gemini, qoder) and `-i` (copilot).
 */
const PROMPT_FLAGS = new Set(["--prompt", "-p", "--prompt-interactive", "-i"]);

export function parseDirective(prompt: string): { name: string; mode: TeamMode | null; request: string } | null {
  const match = prompt.match(TEAM_DIRECTIVE);
  if (!match) return null;
  const words = (match[1] ?? "").trim().split(/\s+/).filter(Boolean);
  const mode = words.length && isTeamMode(words.at(-1)!.toLowerCase()) ? (words.pop()!.toLowerCase() as TeamMode) : null;
  return { name: words.join(" "), mode, request: prompt.slice(match[0].length).trim() };
}

export type OpenCodeSeedResult = string | { sessionId: string | null; submitted?: boolean; note?: LaunchNote; error?: string } | null;

export interface HookDeps {
  orca: OrcaWorker;
  store: Store;
  pluginRoot: string;
  socket: string;
  nodeBin: string;
  settings(): Promise<{ directive: boolean; defaultTeam: string; language: string }>;
  locale(): string;
  /** The platform the worker and its agents run on; the worker's own unless a test sets it. */
  platform?: NodeJS.Platform;
  /** The host a workspace is on when it is not the plugin's own (`ssh:…`, `runtime:…`), else null. */
  hostOf?: (where: { workspaceId?: string | null; path?: string | null }) => Promise<string | null>;
  /** Whether a workspace is shown to be on the plugin's own machine; an agent elsewhere can't be made a lead. */
  isHere?: (where: { workspaceId?: string | null; path?: string | null }) => Promise<boolean>;
  /** Seeds an OpenCode 2 session within the launch hook's budget; returns the session id (or details), or null to continue without it. */
  seedOpenCodeSession?: (input: { executable: string; cwd: string | null; env: Record<string, string>; prompt: string; model?: string; effort?: string; openCodeAgent?: string; timeoutMs?: number }) => Promise<OpenCodeSeedResult>;
}

/** Whether a workspace is on another host than the plugin's; a failed lookup counts as this host, as before. */
async function otherHost(deps: HookDeps, where: { workspaceId?: string | null; path?: string | null }): Promise<boolean> {
  if (!deps.hostOf || (!where.workspaceId && !where.path)) return false;
  return !!(await deps.hostOf(where).catch(() => null));
}

/** A workspace id from a hook (`<projectId>::<path>`) as its parts. */
function workspaceParts(workspaceId: string | null): { projectId: string | null; path: string | null } {
  if (!workspaceId) return { projectId: null, path: null };
  const at = workspaceId.indexOf("::");
  return at < 0 ? { projectId: null, path: null } : { projectId: workspaceId.slice(0, at), path: workspaceId.slice(at + 2) };
}

/** The lead session a native `@team` start makes, or why it can't. */
export async function nativeLead(deps: HookDeps, input: { terminalId: string; workspaceId: string | null; path: string; agent: string; directive: { name: string; mode: TeamMode | null } }): Promise<{ session: LeadSession; note: string } | null> {
  const settings = await deps.settings();
  const found = await resolveNamedTeam(deps.orca, input.path, input.directive.name, settings.defaultTeam);
  let team: Team;
  let source: TeamSource;
  let note = "";
  if (found) {
    team = found.team;
    source = found.source;
  } else {
    // No team file or preset fits: a team of one candidate, the agent the user started.
    team = { ...blankTeam(input.directive.name || "ad hoc"), lead: { agent: input.agent, model: undefined, effort: undefined }, candidates: [{ name: input.agent, agent: input.agent, model: undefined, effort: undefined, notes: "" }] };
    source = { kind: "inline" };
  }
  const override = input.directive.mode && input.directive.mode !== team.mode ? input.directive.mode : null;
  const language = team.language ?? (isPromptLanguage(settings.language) ? settings.language : languageFromLocale(deps.locale()));
  if (!found) {
    const english = input.directive.name
      ? `No team or preset named "${input.directive.name}" was found; the lead works with one candidate, ${input.agent}.`
      : "No team was chosen (this project has no single team file and no default team); the lead works with one candidate.";
    const simplified = input.directive.name
      ? `找不到名为「${input.directive.name}」的团队或预设；协调器将使用一位候选成员 ${input.agent}。`
      : "未选择团队（此项目没有唯一的团队文件，也没有默认团队）；协调器将使用一位候选成员。";
    const traditional = input.directive.name
      ? `找不到名為「${input.directive.name}」的團隊或預設組態；協調者將使用一位候選成員 ${input.agent}。`
      : "未選擇團隊（此專案沒有唯一的團隊檔案，也沒有預設團隊）；協調者將使用一位候選成員。";
    note = inLanguage(language, english, simplified, traditional);
  }
  const parts = workspaceParts(input.workspaceId);
  const session: LeadSession = {
    terminalId: input.terminalId,
    workspaceId: input.workspaceId,
    path: input.path,
    projectId: parts.projectId,
    projectName: baseName(input.path),
    source,
    team,
    language,
    mode: override,
    locked: null,
    roles: [],
    brief: null,
    agentSessionId: null,
    createdAt: new Date().toISOString(),
    endedAt: null,
  };
  return { session, note };
}

/**
 * A launch environment with `bin` first on its PATH, under one path key: Orca keeps a hook's only path key over the
 * agent's own. On Windows `Path` and `PATH` are one variable, so the first spelling an earlier hook set is extended and
 * any other dropped.
 */
function withBinOnPath(env: Record<string, string>, bin: string, os: NodeJS.Platform): Record<string, string> {
  // Orca rejects the entire launch hook result if its env contains a reserved ORCA_* key.
  const hookEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.toUpperCase().startsWith("ORCA_")));
  if (os !== "win32") {
    return { ...hookEnv, PATH: `${bin}:${hookEnv.PATH ?? process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}` };
  }
  const keys = Object.keys(hookEnv).filter((key) => key.toUpperCase() === "PATH");
  const key = keys[0] ?? "PATH";
  const rest = Object.fromEntries(Object.entries(hookEnv).filter(([name]) => name.toUpperCase() !== "PATH"));
  return { ...rest, [key]: `${bin};${hookEnv[key] ?? process.env.PATH ?? ""}` };
}

/** Agents already told to have no full-access flag; one log line each, not one per member. */
const warnedNoFullAccess = new Set<string>();

const sourceText = (session: LeadSession) => (session.source.kind === "file" ? session.source.file : session.source.kind === "preset" ? `the preset "${teamTitle(session.team)}"` : "the team chosen at start");

const execFileAsync = promisify(execFile);
/** Orca's `agent.launch.before` hook times out at 2 s; keep OpenCode 2 session seeding safely under it. */
export const OPENCODE_HOOK_BUDGET_MS = 1_400;
/** How long a launch waits, at most, for OpenCode's background service to start before the hook runs (#29). */
export const OPENCODE_WARM_START_MS = 15_000;
/** And then for the service to list models, which it can't for a moment after it starts. */
export const OPENCODE_WARM_CATALOG_MS = 3_000;

/** Runs a program and resolves with its output; `execFile`'s, replaced in tests. */
export type RunProgram = (file: string, args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv; windowsHide: boolean; timeout: number }) => Promise<{ stdout: string }>;

/**
 * Starts OpenCode's background service and waits until it lists models, before Orca launches an OpenCode 2 terminal
 * whose hook prepares its session (#29). The hook has Orca's two seconds, and a cold service takes several to start,
 * then lists no models for a moment: the hook's first `opencode2 api` call timed out (or found no model), and the member
 * started on OpenCode's built-in default model, which the account may not have. With a `model`, it waits for that one:
 * a service just started can list its built-in models before a configured provider's, and the first member then found
 * no model of its own (#37). Only reads (`GET /api/model`), so it is harmless for a launch Orca then refuses. Never
 * throws: says whether the models were listed, and if not why.
 */
export async function warmOpenCode(
  input: { executable: string; cwd: string | null; model?: string; env?: NodeJS.ProcessEnv; os?: NodeJS.Platform; startMs?: number; catalogMs?: number; pollMs?: number },
  run: RunProgram = (file, args, options) => execFileAsync(file, args, options),
): Promise<{ ready: boolean; error?: string }> {
  const env = input.env ?? process.env;
  const program = (input.os ?? process.platform) === "win32" ? windowsProgram(input.executable, env) : input.executable;
  if (!program) return { ready: false, error: `no ${input.executable}.exe to run on PATH` };
  const query = input.cwd ? `?${new URLSearchParams({ "location[directory]": input.cwd })}` : "";
  // A model as the team names it may carry its variant: `provider/id#variant`.
  const wanted = input.model?.split("#", 1)[0] || null;
  const listed = async (timeout: number): Promise<boolean> => {
    const result = await run(program, ["api", "GET", `/api/model${query}`], { cwd: input.cwd ?? undefined, env, windowsHide: true, timeout });
    const parsed = JSON.parse(result.stdout) as unknown[] | { data?: unknown[] };
    const rows = Array.isArray(parsed) ? parsed : parsed?.data;
    if (!Array.isArray(rows)) throw new Error("unexpected OpenCode response from /api/model");
    return wanted ? rows.some((row) => { const { providerID, id } = (row ?? {}) as { providerID?: string; id?: string }; return `${providerID}/${id}` === wanted; }) : rows.length > 0;
  };
  try {
    if (input.executable === "opencode") {
      const version = await run(program, ["--version"], { cwd: input.cwd ?? undefined, env, windowsHide: true, timeout: OPENCODE_HOOK_BUDGET_MS });
      if (!isOpenCode2(version.stdout)) return { ready: true };
    }
    // The first call starts the service when it isn't running.
    let ready = await listed(input.startMs ?? OPENCODE_WARM_START_MS);
    const until = Date.now() + (input.catalogMs ?? OPENCODE_WARM_CATALOG_MS);
    while (!ready && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, input.pollMs ?? 250));
      ready = await listed(Math.max(250, until - Date.now()));
    }
    return ready ? { ready: true } : { ready: false, error: wanted ? `OpenCode doesn't list ${wanted}` : "OpenCode lists no models" };
  } catch (error) {
    return { ready: false, error: error instanceof Error ? error.message : String(error) };
  }
}

const hookLaunchNotes = new Map<string, { note: Exclude<LaunchNote, null>; at: number }>();

function recordHookLaunchNote(launchId: string, note: Exclude<LaunchNote, null>): void {
  const cutoff = Date.now() - 5 * 60_000;
  for (const [id, entry] of hookLaunchNotes) if (entry.at < cutoff) hookLaunchNotes.delete(id);
  hookLaunchNotes.set(launchId, { note, at: Date.now() });
}

/** Returns and clears any unapplied-setting note recorded by `onAgentLaunch` for `launchId`. */
export function takeHookLaunchNote(launchId: string | null | undefined): LaunchNote {
  if (!launchId) return null;
  const entry = hookLaunchNotes.get(launchId);
  if (!entry) return null;
  hookLaunchNotes.delete(launchId);
  return entry.note;
}

/**
 * The program to run for a command on Windows, where `execFile` starts only an .exe or .com: the first match on the
 * environment's PATH by PATHEXT, as the terminal finds it, or the .exe an npm .cmd shim starts (OpenCode 2's
 * `@opencode/cli` puts `opencode2.cmd` on PATH for `bin\opencode.exe`). Null for anything else, rather than going through
 * cmd.exe, which would read the prompt in `--data` as a command line.
 */
export function windowsProgram(command: string, env: Record<string, string | undefined>, fs: { exists(path: string): boolean; read(path: string): string } = { exists: existsSync, read: (path) => readFileSync(path, "utf8") }): string | null {
  // Keys differ only in case on Windows; Node's spawn keeps the first in sorted order, so read that one.
  const value = (name: string) => {
    const key = Object.keys(env).filter((entry) => entry.toUpperCase() === name && env[entry] !== undefined).sort()[0];
    return key ? env[key] : undefined;
  };
  const extensions = (value("PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";").map((ext) => ext.trim().toLowerCase()).filter(Boolean);
  const names = extensions.includes(win32.extname(command).toLowerCase()) ? [command] : extensions.map((ext) => command + ext);
  const dirs = /[\\/]/.test(command) ? [""] : (value("PATH") ?? "").split(";").map((dir) => dir.trim().replace(/^"(.*)"$/, "$1")).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const file = dir ? win32.join(dir, name) : name;
      if (!fs.exists(file)) continue;
      const ext = win32.extname(file).toLowerCase();
      if (ext === ".exe" || ext === ".com") return file;
      if (ext !== ".cmd" && ext !== ".bat") return null;
      let shim: string;
      try {
        shim = fs.read(file);
      } catch {
        return null;
      }
      // npm's shim: "%dp0%\..\@opencode\cli\bin\opencode.exe"   %*  (older ones: "%~dp0\...").
      const target = shim.match(/"%(?:~dp0|dp0%)\\?([^"%]+?\.exe)"/i)?.[1];
      const program = target ? win32.join(win32.dirname(file), target) : null;
      return program && fs.exists(program) ? program : null;
    }
  }
  return null;
}

function isOpenCode2(version: string): boolean {
  return /^(opencode v)?2[.]/m.test(version.trim());
}

async function defaultSeedOpenCodeSession(input: { executable: string; cwd: string | null; env: Record<string, string>; prompt: string; model?: string; effort?: string; openCodeAgent?: string; timeoutMs?: number }): Promise<{ sessionId: string | null; submitted?: boolean; note?: LaunchNote; error?: string }> {
  const deadline = Date.now() + Math.max(200, input.timeoutMs ?? OPENCODE_HOOK_BUDGET_MS);
  const remaining = () => Math.max(100, deadline - Date.now() - 75);
  const env = { ...process.env, ...input.env };
  const program = process.platform === "win32" ? windowsProgram(input.executable, env) : input.executable;
  if (!program) return { sessionId: null, note: "model", error: `no ${input.executable}.exe to run on PATH` };
  const baseOptions = { cwd: input.cwd ?? undefined, env, windowsHide: true };
  const api = async (method: string, path: string, data?: object): Promise<unknown> => {
    const args = ["api", method, path, ...(data ? ["--data", JSON.stringify(data)] : [])];
    const result = await execFileAsync(program, args, { ...baseOptions, timeout: remaining() });
    return JSON.parse(result.stdout);
  };
  try {
    if (posix.basename(input.executable) !== "opencode2") {
      const version = await execFileAsync(program, ["--version"], { ...baseOptions, timeout: remaining() });
      if (!isOpenCode2(version.stdout)) return { sessionId: null };
    }
    const [requested, rawVariant] = input.model?.split("#", 2) ?? [];
    const getRows = async <T>(path: string): Promise<T[]> => {
      const query = input.cwd ? `?${new URLSearchParams({ "location[directory]": input.cwd })}` : "";
      const result = await api("GET", path + query) as T[] | { data?: T[] };
      const rows = Array.isArray(result) ? result : result?.data;
      if (!Array.isArray(rows)) throw new Error(`unexpected OpenCode response from ${path}`);
      return rows;
    };
    let selected: string | undefined = requested;
    if (requested || !input.openCodeAgent) {
      const catalog = await getRows<{ providerID: string; id: string }>("/api/model");
      const available = (model: string | undefined): model is string => !!model && catalog.some(({ providerID, id }) => model === `${providerID}/${id}`);
      if (!available(selected)) {
        const config = await getRows<{ info?: { model?: { providerID?: string; model?: string } } }>("/api/config");
        const model = [...config].reverse().find((source) => source.info?.model)?.info?.model;
        selected = model?.providerID && model.model ? `${model.providerID}/${model.model}` : undefined;
        if (!available(selected)) return { sessionId: null, note: "model", error: "no available configured default model" };
      }
    }
    const note = requested && selected !== requested ? "model" : null;
    const variant = note ? undefined : rawVariant || input.effort;
    const slash = selected?.indexOf("/") ?? -1;
    const postSession = async (withVariant: string | undefined) => {
      const created = await api("POST", "/api/session", {
        ...(input.cwd ? { location: { directory: input.cwd } } : {}),
        ...(input.openCodeAgent ? { agent: input.openCodeAgent } : {}),
        ...(selected ? { model: { providerID: selected.slice(0, slash), id: selected.slice(slash + 1), ...(withVariant ? { variant: withVariant } : {}) } } : {}),
      }) as { id?: string; agent?: string; data?: { id?: string; agent?: string } };
      const session = created.data ?? created;
      if (input.openCodeAgent && session.agent !== input.openCodeAgent) {
        throw new Error(`OpenCode did not select profile "${input.openCodeAgent}"`);
      }
      const sessionId = session.id;
      return typeof sessionId === "string" && sessionId ? sessionId : null;
    };
    const submit = async (sessionId: string): Promise<boolean> => {
      if (!input.prompt || remaining() < 250) return false;
      try {
        await api("POST", `/api/session/${encodeURIComponent(sessionId)}/prompt`, { text: input.prompt });
        return true;
      } catch {
        return false;
      }
    };
    try {
      const sessionId = await postSession(variant);
      return sessionId ? { sessionId, submitted: await submit(sessionId), ...(note ? { note } : {}) } : { sessionId: null, note: "model", error: "session response had no id" };
    } catch (error) {
      if (!note && !rawVariant && input.effort && remaining() >= 400) {
        const sessionId = await postSession(undefined).catch(() => null);
        if (sessionId) return { sessionId, submitted: await submit(sessionId), note: "effort", error: `effort "${input.effort}" rejected: ${error instanceof Error ? error.message : String(error)}` };
      }
      return { sessionId: null, note: "model", error: error instanceof Error ? error.message : String(error) };
    }
  } catch (error) {
    return { sessionId: null, note: "model", error: error instanceof Error ? error.message : String(error) };
  }
}

async function seedWithBudget(
  seed: NonNullable<HookDeps["seedOpenCodeSession"]>,
  input: { executable: string; cwd: string | null; env: Record<string, string>; prompt: string; model?: string; effort?: string; openCodeAgent?: string },
): Promise<{ sessionId: string | null; submitted?: boolean; note: LaunchNote; error?: string }> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const raw = await Promise.race([
      seed({ ...input, timeoutMs: OPENCODE_HOOK_BUDGET_MS }),
      new Promise<OpenCodeSeedResult>((resolve) => {
        timer = setTimeout(() => resolve({ sessionId: null, note: "model", error: `timed out after ${OPENCODE_HOOK_BUDGET_MS}ms` }), OPENCODE_HOOK_BUDGET_MS);
      }),
    ]);
    if (typeof raw === "string") return raw ? { sessionId: raw, note: null } : { sessionId: null, note: "model" };
    if (!raw) return { sessionId: null, note: "model" };
    return { sessionId: raw.sessionId || null, submitted: raw.submitted, note: raw.sessionId ? (raw.note ?? null) : (raw.note ?? "model"), ...(raw.error ? { error: raw.error } : {}) };
  } catch (error) {
    return { sessionId: null, note: "model", error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const appliedOpenCodeProfiles = new Set<string>();

export function takeAppliedOpenCodeProfile(launchId: string): boolean {
  return appliedOpenCodeProfiles.delete(launchId);
}

const launchAttempts = new Map<string, { model?: string; effort?: string }>();
const hookHandledLaunches = new Map<string, number>();

/** Records the model and effort of the current launch attempt so retries do not reuse refused settings. */
export function setLaunchAttempt(launchId: string, attempt: { model?: string; effort?: string }): void {
  launchAttempts.set(launchId, attempt);
}

/** Clears the in-flight launch attempt parameters once `launchCli` finishes. */
export function clearLaunchAttempt(launchId: string): void {
  launchAttempts.delete(launchId);
}

function markHookHandled(launchId: string): void {
  const cutoff = Date.now() - 5 * 60_000;
  for (const [id, at] of hookHandledLaunches) if (at < cutoff) hookHandledLaunches.delete(id);
  hookHandledLaunches.set(launchId, Date.now());
}

/** Returns whether `onAgentLaunch` handled `launchId`, clearing the record. */
export function takeHookHandled(launchId: string | null | undefined): boolean {
  if (!launchId) return false;
  const had = hookHandledLaunches.has(launchId);
  hookHandledLaunches.delete(launchId);
  return had;
}

/** Rewrites an agent launch; returns the changed event, or null to leave it as it is. */
export async function onAgentLaunch(deps: HookDeps, event: { agent: string; workspaceId: string | null; terminalId?: string; command: string; env: Record<string, string> }): Promise<typeof event> {
  const os = deps.platform ?? process.platform;
  // A launch in WSL stays exactly as it is, as Orca's plugin guide asks: the desktop's paths and pipe mean nothing there.
  if (os === "win32" && isWslPath(workspaceParts(event.workspaceId).path)) return event;
  // So does a launch on another host (SSH, a remote Orca server): this plugin's folder and socket are not there.
  if (await otherHost(deps, { workspaceId: event.workspaceId })) return event;
  const bin = (os === "win32" ? win32 : posix).join(deps.pluginRoot, "bin");
  const env = { ...withBinOnPath(event.env, bin, os), [ENV.socket]: deps.socket, [ENV.bin]: bin, [ENV.node]: deps.nodeBin };
  let tokens: ShellWord[];
  try {
    tokens = shellTokens(event.command);
  } catch {
    return { ...event, env };
  }
  const words = tokens.map((token) => token.value);
  const promptIndex = words.findIndex((word, index) => index > 0 && (LAUNCH_MARKER.test(word) || TEAM_DIRECTIVE.test(word)));
  if (promptIndex < 0 || !event.terminalId) return { ...event, env };
  const word = words[promptIndex]!;
  let prompt = word;
  let systemPrompt = "";
  const marker = word.match(LAUNCH_MARKER);
  let cliArgs: string[] = [];
  let member = false;
  let selectedModel: string | undefined;
  let selectedEffort: string | undefined;
  let openCodeAgent: string | undefined;
  let registerLaunch: (() => Promise<void>) | undefined;
  let seededOpenCodeSession = false;
  if (marker) {
    const launchId = marker[1]!;
    const launch = deps.store.pendingLaunch(launchId);
    const inlinePrompt = word.replace(LAUNCH_MARKER, "");
    if (!inlinePrompt && !launch) return { ...event, env };
    prompt = inlinePrompt || launch?.prompt || word;
    const attempt = launchAttempts.get(launchId);
    const model = event.agent === "pi" ? attempt?.model ?? launch?.model : attempt ? attempt.model : launch?.model;
    const effort = attempt ? attempt.effort : launch?.effort;
    // Orca passes most agents their model; when a launch couldn't pass them (pi, or a fallback for claude/codex),
    // add the CLI's own flags from the current attempt unless Orca already put them on the command line.
    cliArgs = cliModelArgs(event.agent, model, effort, words) ?? [];
    selectedModel = attempt?.model ?? launch?.model ?? launch?.lead?.team.lead.model ?? launch?.member?.model;
    selectedEffort = attempt ? attempt.effort : launch?.effort ?? launch?.lead?.team.lead.effort ?? launch?.member?.effort;
    openCodeAgent = event.agent === "opencode2" ? (launch?.lead?.team.lead.openCodeAgent ?? launch?.member?.openCodeAgent) : undefined;
    member = launch?.kind === "member";
    if (launch) {
      systemPrompt = launch.systemPrompt;
      registerLaunch = async () => {
        if (launch.kind === "member" && launch.member) await deps.store.setMember({ terminalId: event.terminalId!, ...launch.member, createdAt: new Date().toISOString() });
        if (launch.kind === "lead" && launch.lead) await deps.store.setLead({ terminalId: event.terminalId!, ...launch.lead, agentSessionId: null, createdAt: new Date().toISOString(), endedAt: null });
        if (launch.kind === "planner" && launch.planner) await deps.store.setPlanner({ terminalId: event.terminalId!, ...launch.planner, status: "planning", errors: [], startedAt: new Date().toISOString(), endedAt: null });
      };
    }
  } else {
    const settings = await deps.settings();
    const directive = settings.directive ? parseDirective(word) : null;
    const parts = workspaceParts(event.workspaceId);
    if (directive && parts.path) {
      const made = await nativeLead(deps, { terminalId: event.terminalId, workspaceId: event.workspaceId, path: parts.path, agent: event.agent, directive });
      if (made) {
        registerLaunch = () => deps.store.setLead(made.session);
        openCodeAgent = event.agent === "opencode2" ? made.session.team.lead.openCodeAgent : undefined;
        const P = promptsFor(made.session.language);
        prompt = P.leadStartPrompt(made.session.team, sourceText(made.session), directive.request) + (made.note ? `\n\n${PLUGIN_MESSAGE_PREFIX} ${made.note}` : "");
        systemPrompt = P.orchestratorPrompt(made.session.team, sourceText(made.session));
        selectedModel = made.session.team.lead.model;
        selectedEffort = made.session.team.lead.effort;
      }
    }
  }
  // Orca can end the options with `--` before the prompt (Claude's agent view: `claude --plugin-dir <dir> -- <prompt>`),
  // or pass the prompt as a flag's value (PROMPT_FLAGS). Every added flag goes before that boundary so it isn't read as the prompt.
  const dashes = words.indexOf("--", 1);
  const promptFlag = promptIndex > 1 && PROMPT_FLAGS.has(words[promptIndex - 1]!);
  const optionsEnd = dashes > 0 && dashes < promptIndex ? dashes : promptFlag ? promptIndex - 1 : promptIndex;
  // Words the plugin adds or changes are quoted; every other word keeps the text it was written as.
  const added = (...values: string[]): ShellWord[] => values.map((value) => ({ value }));
  let next = [...tokens];
  next[promptIndex] = { value: prompt };
  next.splice(optionsEnd, 0, ...added(...cliArgs));
  let at = optionsEnd + cliArgs.length;
  // Before full access, which can take out Orca's Auto flags ahead of this spot and so move the `--`.
  if (systemPrompt && event.agent === "claude" && !next.some((token) => token.value === "--append-system-prompt")) {
    next.splice(optionsEnd, 0, ...added("--append-system-prompt", systemPrompt));
    at += 2;
  }
  if (!openCodeAgent) await registerLaunch?.();
  // On Windows too: there Orca's `--standalone` server can still have an empty model list when `--prompt` submits, and
  // OpenCode falls back to a catalog default the account can't use (#27).
  if ((event.agent === "opencode2" || event.agent === "opencode") && (marker || systemPrompt) && /^opencode2?$/.test(posix.basename(words[0] ?? "")) && !next.some((token) => token.value === "--session" || token.value === "-s" || token.value.startsWith("--session="))) {
    const seed = deps.seedOpenCodeSession ?? defaultSeedOpenCodeSession;
    const seeded = await seedWithBudget(seed, { executable: words[0]!, cwd: workspaceParts(event.workspaceId).path, env, prompt, model: selectedModel, effort: selectedEffort, ...(openCodeAgent ? { openCodeAgent } : {}) });
    if (seeded.sessionId) {
      seededOpenCodeSession = true;
      // An attached OpenCode 2 session treats --prompt as a draft. Keep it only if the API did not queue the turn.
      if (seeded.submitted) {
        const rewrittenPromptIndex = promptIndex + cliArgs.length;
        next.splice(promptFlag ? rewrittenPromptIndex - 1 : rewrittenPromptIndex, promptFlag ? 2 : 1);
      }
      next.splice(optionsEnd, 0, ...added("--session", seeded.sessionId));
      at += 2;
    }
    if (seeded.note && (selectedModel || selectedEffort)) {
      const dropped = !selectedModel || seeded.note === "effort" ? `effort=${selectedEffort}` : [`model=${selectedModel}`, ...(selectedEffort ? [`effort=${selectedEffort}`] : [])].join(", ");
      deps.orca.log(`${PLUGIN_MESSAGE_PREFIX} ${event.agent}: could not apply ${dropped}${seeded.error ? ` (${seeded.error})` : ""}; continuing launch with available settings.`);
      if (marker) recordHookLaunchNote(marker[1]!, seeded.note);
    }
  }
  if (openCodeAgent) {
    if (!seededOpenCodeSession) {
      deps.orca.log(`${PLUGIN_MESSAGE_PREFIX} Could not start OpenCode agent profile "${openCodeAgent}" in this workspace.`);
      next.splice(promptFlag ? promptIndex + cliArgs.length - 1 : promptIndex + cliArgs.length, promptFlag ? 2 : 1);
    } else {
      await registerLaunch?.();
      if (marker) appliedOpenCodeProfiles.add(marker[1]!);
    }
  }
  // A member works for the lead unattended: it runs with full access, so delegated work never waits on a prompt.
  if (member) {
    // Without a known full-access flag the member runs on Orca's own permission mode and may stop on a prompt: say so
    // once per agent rather than leaving it silent.
    if (!FULL_ACCESS_ARGS[event.agent] && !warnedNoFullAccess.has(event.agent)) {
      warnedNoFullAccess.add(event.agent);
      deps.orca.log(`${PLUGIN_MESSAGE_PREFIX} ${event.agent} has no known full-access flag: its members may wait on a permission prompt.`);
    }
    next = withFullAccess(event.agent, next, at, { text: (token) => token.value, make: (value) => ({ value }) }).words;
  }
  // Attach to the server that owns the session even when its first prompt is still a draft.
  if (seededOpenCodeSession) next = next.filter((token) => token.value !== "--standalone");
  if (marker) {
    deps.store.takeLaunch(marker[1]!);
    markHookHandled(marker[1]!);
  }
  return { ...event, env, command: next.map((token, index) => token.source ?? (index === 0 && /^[A-Za-z0-9._/-]+$/.test(token.value) ? token.value : shellQuote(token.value))).join(" ") };
}

/** A prompt to an agent that starts with `@team` (a native launch whose prompt came after start). */
export async function onAgentPrompt(deps: HookDeps, event: { agent: string | null; terminalId: string; prompt: string; inputKind: string }, lookup: (terminalId: string) => Promise<{ workspaceId: string | null; path: string } | null>): Promise<typeof event | null> {
  const marker = event.inputKind === "launch" ? event.prompt.match(/^\[ensemble:(L[0-9A-F]{8})\]$/) : null;
  if (marker) {
    const launch = deps.store.pendingLaunch(marker[1]!);
    if (!launch || launch.member?.openCodeAgent || launch.lead?.team.lead.openCodeAgent) return null;
    if (launch.kind === "member" && launch.member) await deps.store.setMember({ terminalId: event.terminalId, ...launch.member, createdAt: new Date().toISOString() });
    if (launch.kind === "lead" && launch.lead) await deps.store.setLead({ terminalId: event.terminalId, ...launch.lead, agentSessionId: null, createdAt: new Date().toISOString(), endedAt: null });
    if (launch.kind === "planner" && launch.planner) await deps.store.setPlanner({ terminalId: event.terminalId, ...launch.planner, status: "planning", errors: [], startedAt: new Date().toISOString(), endedAt: null });
    deps.store.takeLaunch(marker[1]!);
    markHookHandled(marker[1]!);
    return { ...event, prompt: [launch.systemPrompt, launch.prompt].filter(Boolean).join("\n\n") };
  }
  if (deps.store.lead(event.terminalId) || deps.store.member(event.terminalId)) return null;
  const settings = await deps.settings();
  const directive = settings.directive ? parseDirective(event.prompt) : null;
  if (!directive) return null;
  const place = await lookup(event.terminalId);
  // An agent in WSL has no `agent-team` (its launch was left alone), so it can't lead a team.
  if (!place || ((deps.platform ?? process.platform) === "win32" && isWslPath(place.path))) return null;
  // Nor can one on another host, whose launch was left alone too.
  if (await otherHost(deps, place)) return null;
  if (deps.isHere && !(await deps.isHere(place).catch(() => false))) return null;
  const made = await nativeLead(deps, { terminalId: event.terminalId, workspaceId: place.workspaceId, path: place.path, agent: event.agent ?? "claude", directive });
  if (!made) return null;
  await deps.store.setLead(made.session);
  const P = promptsFor(made.session.language);
  // No system prompt here: the lead reads its standing instructions from `agent-team status`.
  return { ...event, prompt: P.leadStartPrompt(made.session.team, sourceText(made.session), directive.request) + (made.note ? `\n\n${PLUGIN_MESSAGE_PREFIX} ${made.note}` : "") };
}
