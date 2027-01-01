// Windows: Orca ships its CLI there as `resources\bin\orca.exe` (a native launcher, not a shell script), Node serves
// local sockets as named pipes, PATH is split by `;` under a key of any case, and workspaces can be in WSL.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runOrca } from "../src/cli/orca-cli";
import { cliBeside, cliCommand, cliFromEnv, cliInResources, cliMissing, terminalGone, cliOnPath, listModelsCommand, OrcaAdapter, type OrcaWorker } from "../src/worker/adapter";
import { createApi } from "../src/worker/api";
import { onAgentLaunch, onAgentPrompt, shellQuote, shellWords, takeHookLaunchNote, windowsProgram, type HookDeps } from "../src/worker/hooks";
import { listenRetrying } from "../src/worker/listen";
import { Store } from "../src/worker/store";
import { baseName, commandLineTooLong, dataDir, isWslPath, orcaCliName, rootKey, socketPath } from "../src/shared/paths";
import type { AppState, ProjectView } from "../src/shared/views";
import { projectOfFocus } from "../src/ui/team/project";
import * as enPrompts from "../src/shared/prompt";
import * as zhPrompts from "../src/shared/prompt-zh";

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

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "oat-win-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("finding Orca's CLI", () => {
  // Deep enough that the five folders cliBeside walks up stay inside the test's own (no /bin/orca from the system).
  const install = () => join(root, "a", "b", "c", "d");
  const ship = (...parts: string[]) => {
    mkdirSync(join(install(), ...parts.slice(0, -1)), { recursive: true });
    writeFileSync(join(install(), ...parts), "");
    return join(install(), ...parts);
  };

  it("takes orca.exe beside Orca.exe on Windows", () => {
    const cli = ship("resources", "bin", "orca.exe");
    expect(cliBeside(join(install(), "Orca.exe"), "win32")).toBe(cli);
  });

  it("looks nowhere else on Windows: the folders above C:\\Program Files\\Orca include C:\\, where any user can add one", () => {
    ship("bin", "orca.exe");
    ship("resources", "bin", "orca.exe");
    expect(cliBeside(join(install(), "app", "Orca.exe"), "win32")).toBeNull();
  });

  // Orca runs a plugin's worker on the runtime in its resources folder, which is not beside Orca.exe (#60).
  it("takes orca.exe from the resources folder that holds the runtime the worker runs on, and from no other place that deep", () => {
    const cli = ship("resources", "bin", "orca.exe");
    expect(cliBeside(join(install(), "resources", "runtime", "bun-aot", "orca-runtime.exe"), "win32")).toBe(cli);
    expect(cliBeside(join(install(), "resources", "other", "bun-aot", "orca-runtime.exe"), "win32")).toBeNull();
    expect(cliBeside(join(install(), "resources", "runtime", "bun-aot", "1.4.321", "orca-runtime.exe"), "win32")).toBeNull();
  });

  it("takes the CLI in the resources folder Orca names, wherever the worker's runtime sits (#60)", () => {
    const resources = join(install(), "resources");
    expect(cliInResources({ ORCA_APP_RESOURCES_PATH: resources }, "win32")).toBeNull();
    const exe = ship("resources", "bin", "orca.exe");
    expect(cliInResources({ ORCA_APP_RESOURCES_PATH: resources }, "win32")).toBe(exe);
    expect(cliInResources({ ORCA_APP_RESOURCES_PATH: resources }, "darwin")).toBeNull();
    const launcher = ship("resources", "bin", "orca-ide");
    expect(cliInResources({ ORCA_APP_RESOURCES_PATH: resources }, "linux")).toBe(launcher);
    const script = ship("resources", "bin", "orca");
    expect(cliInResources({ ORCA_APP_RESOURCES_PATH: resources }, "linux")).toBe(script);
    expect(cliInResources({ ORCA_APP_RESOURCES_PATH: "resources" }, "linux")).toBeNull();
    expect(cliInResources({}, "win32")).toBeNull();
    vi.stubEnv("ORCA_APP_RESOURCES_PATH", resources);
    ship("resources", "bin", orcaCliName());
    expect(new OrcaAdapter(worker).cliPath).toBe(join(resources, "bin", orcaCliName()));
  });

  it("takes the orca script elsewhere, and never a launcher of the other platform", () => {
    const script = ship("resources", "bin", "orca");
    expect(cliBeside(join(install(), "orca"), "linux")).toBe(script);
    rmSync(script);
    ship("resources", "bin", "orca.exe");
    expect(cliBeside(join(install(), "orca"), "linux")).toBeNull();
  });

  it("takes the orca-ide launcher a Linux package ships, which Orca's own shim runs, only beside Orca on Linux", () => {
    const launcher = ship("resources", "bin", "orca-ide");
    expect(cliBeside(join(install(), "orca"), "linux")).toBe(launcher);
    expect(cliBeside(join(install(), "orca"), "darwin")).toBeNull();
    expect(cliBeside(join(install(), "app", "orca"), "linux")).toBeNull();
    const script = ship("resources", "bin", "orca");
    expect(cliBeside(join(install(), "orca"), "linux")).toBe(script);
  });

  it("says on Linux how to put Orca's shim on PATH when no CLI is found", () => {
    expect(cliMissing("linux")).toContain("linux-orca-cli-shim/orca ~/.local/bin/orca");
    expect(cliMissing("darwin")).not.toContain("linux-orca-cli-shim");
  });

  it("tells a closed terminal by what Orca shows of it, with or without a status", () => {
    expect(terminalGone({ orphaned: false, connected: true, writable: true } as never)).toBe(false);
    expect(terminalGone({ status: "running", connected: true })).toBe(false);
    expect(terminalGone({ status: "exited" })).toBe(true);
    expect(terminalGone({ orphaned: true, connected: false, exitCause: { kind: "operator_close" } })).toBe(true);
    expect(terminalGone({ connected: true, exitCause: { kind: "process_exit" } })).toBe(true);
    expect(terminalGone({ orphaned: true, connected: false })).toBe(true);
    expect(terminalGone({ orphaned: true, connected: true })).toBe(false);
    expect(terminalGone(null)).toBe(true);
  });

  it("names the launcher by platform", () => {
    expect(orcaCliName("win32")).toBe("orca.exe");
    expect(orcaCliName("darwin")).toBe("orca");
    expect(orcaCliName("linux")).toBe("orca");
  });

  it("finds the shim Orca names on Linux, where nothing sits beside the AppImage", () => {
    const shimDir = join(root, "linux-orca-cli-shim");
    mkdirSync(shimDir, { recursive: true });
    const shim = join(shimDir, "orca");
    writeFileSync(shim, "");
    expect(cliFromEnv({ ORCA_CLI_COMMAND: shim }, "linux")).toBe(shim);
    expect(cliFromEnv({ ORCA_CLI_BIN_DIR: shimDir }, "linux")).toBe(shim);
    expect(cliFromEnv({ ORCA_CLI_COMMAND: join(root, "gone"), ORCA_CLI_BIN_DIR: join(root, "gone") }, "linux")).toBeNull();
  });

  it("finds a headless Orca server's CLI launcher above its bundled Node", () => {
    const release = join(install(), "releases", "1.4.314");
    const node = join(release, "runtimes", "node-abc", "bin", "node");
    mkdirSync(join(release, "bin"), { recursive: true });
    mkdirSync(join(release, "orcad"), { recursive: true });
    mkdirSync(dirname(node), { recursive: true });
    expect(cliBeside(node, "linux")).toBeNull();
    writeFileSync(join(release, "bin", "orca-ide"), "#!/bin/sh\n");
    expect(cliBeside(node, "linux")).toBe(join(release, "bin", "orca-ide"));
    expect(cliBeside(node, "darwin")).toBeNull();
  });

  it("passes over GNOME's screen reader, also called orca, on PATH", () => {
    const reader = join(root, "usr-bin");
    const bin = join(root, "path-bin");
    mkdirSync(reader, { recursive: true });
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(reader, "orca"), "#!/usr/bin/python3\n#\n# Orca\n");
    expect(cliOnPath({ PATH: reader }, "linux")).toBeNull();
    writeFileSync(join(bin, "orca"), "#!/usr/bin/env sh\n");
    expect(cliOnPath({ PATH: `${reader}:${bin}` }, "linux")).toBe(join(bin, "orca"));
  });

  it("falls back to the orca on PATH, never on Windows", () => {
    const bin = join(root, "path-bin");
    mkdirSync(bin, { recursive: true });
    const cli = join(bin, "orca");
    writeFileSync(cli, "");
    // An earlier PATH folder without orca is passed over (not /usr/bin: Linux desktops ship GNOME's screen reader there as orca).
    const empty = join(root, "empty-bin");
    mkdirSync(empty, { recursive: true });
    expect(cliOnPath({ PATH: `${empty}:${bin}` }, "linux")).toBe(cli);
    expect(cliOnPath({ PATH: bin }, "win32")).toBeNull();
    expect(cliOnPath({ PATH: "/nonexistent-orca-path" }, "darwin")).toBeNull();
  });

  it("uses the CLI Orca names when none sits beside its executable", () => {
    const shimDir = join(root, "shim");
    mkdirSync(shimDir, { recursive: true });
    const shim = join(shimDir, "orca");
    writeFileSync(shim, "");
    vi.stubEnv("ORCA_CLI_COMMAND", shim);
    expect(new OrcaAdapter(worker).cliPath).toBe(shim);
  });
});

describe("running Orca's CLI", () => {
  const winCli = "C:\\Program Files\\Orca\\resources\\bin\\orca.exe";
  const profile = "C:\\Users\\me\\AppData\\Roaming\\orca";

  it("runs orca.exe itself on Windows, with no console window and a small environment aimed at the profile", () => {
    const env = { SystemRoot: "C:\\Windows", TEMP: "C:\\Temp", APPDATA: "C:\\Users\\me\\AppData\\Roaming", Path: "C:\\other", ELECTRON_RUN_AS_NODE: "1", ORCA_TERMINAL_HANDLE: "term_x" };
    const run = cliCommand(winCli, ["status", "--json"], profile, "win32", env);
    expect(run.file).toBe(winCli);
    expect(run.args).toEqual(["status", "--json"]);
    expect(run.options.windowsHide).toBe(true);
    expect(run.options.env).toEqual({
      SystemRoot: "C:\\Windows",
      TEMP: "C:\\Temp",
      APPDATA: "C:\\Users\\me\\AppData\\Roaming",
      PATH: "C:\\Program Files\\Orca\\resources\\bin;C:\\Windows\\System32;C:\\Windows",
      ORCA_USER_DATA_PATH: profile,
    });
  });

  it("finds Windows variables whatever their case", () => {
    const run = cliCommand(winCli, [], profile, "win32", { SYSTEMROOT: "D:\\Win", windir: "D:\\Win" });
    expect(run.options.env).toMatchObject({ SYSTEMROOT: "D:\\Win", windir: "D:\\Win", PATH: "C:\\Program Files\\Orca\\resources\\bin;D:\\Win\\System32;D:\\Win" });
  });

  it("runs the launcher directly on macOS and Linux, keeping the worker's PATH and leaving its other variables out", () => {
    const cli = "/Applications/Orca.app/Contents/Resources/bin/orca";
    const run = cliCommand(cli, ["status", "--json"], "/Users/me/orca", "darwin", { TMPDIR: "/var/t/", PATH: "/run/current-system/sw/bin:/usr/bin:/bin", ORCA_TERMINAL_HANDLE: "term_x" });
    expect(run.file).toBe(cli);
    expect(run.args).toEqual(["status", "--json"]);
    expect(run.options).toEqual({
      windowsHide: true,
      env: { HOME: expect.any(String), PATH: "/Applications/Orca.app/Contents/Resources/bin:/run/current-system/sw/bin:/usr/bin:/bin", TMPDIR: "/var/t/", ORCA_USER_DATA_PATH: "/Users/me/orca" },
    });

    const fallback = cliCommand(cli, [], "/Users/me/orca", "linux", { TMPDIR: "/tmp" });
    expect(fallback.options.env.PATH).toBe("/Applications/Orca.app/Contents/Resources/bin:/usr/bin:/bin:/usr/sbin:/sbin");
  });

  it.skipIf(process.platform === "win32")("executes a launcher script through its #!/usr/bin/env bash shebang with the worker's PATH and a small environment", () => {
    const dir = join(root, "launcher dir");
    mkdirSync(dir, { recursive: true });
    const cli = join(dir, "orca");
    writeFileSync(cli, '#!/usr/bin/env bash\nprintf \'%s\\n\' "$1" "$ORCA_USER_DATA_PATH" "$ORCA_TERMINAL_HANDLE"\n');
    chmodSync(cli, 0o755);
    const run = cliCommand(cli, ["status"], "/tmp/my profile", "linux", { PATH: process.env.PATH ?? "", ORCA_TERMINAL_HANDLE: "term_x" });
    expect(execFileSync(run.file, run.args, { ...run.options, encoding: "utf8" })).toBe("status\n/tmp/my profile\n\n");
  });

  it("asks for models with an existing SHELL, else zsh on macOS, bash from PATH on Linux, or /bin/sh", () => {
    const first = join(root, "first");
    const second = join(root, "second");
    mkdirSync(first);
    mkdirSync(second);
    const bash = join(second, "bash");
    writeFileSync(bash, "");
    const missing = join(root, "missing-shell");
    expect(listModelsCommand("pi", "linux", { SHELL: process.execPath, PATH: first })).toEqual({ file: process.execPath, args: ["-lc", "pi --list-models"] });
    expect(listModelsCommand("pi", "darwin", { SHELL: process.execPath, PATH: first })).toEqual({ file: process.execPath, args: ["-lc", "pi --list-models"] });
    expect(listModelsCommand("pi", "darwin", { SHELL: missing, PATH: first })).toEqual({ file: "/bin/zsh", args: ["-lc", "pi --list-models"] });
    expect(listModelsCommand("pi", "darwin", { PATH: first })).toEqual({ file: "/bin/zsh", args: ["-lc", "pi --list-models"] });
    expect(listModelsCommand("omp", "linux", { PATH: ["", first, second].join(delimiter) }, "omp models --json")).toEqual({ file: bash, args: ["-lc", "omp models --json"] });
    expect(listModelsCommand("pi", "linux", { SHELL: missing, PATH: second })).toEqual({ file: bash, args: ["-lc", "pi --list-models"] });
    expect(listModelsCommand("pi", "linux", { PATH: "" })).toEqual({ file: "/bin/sh", args: ["-lc", "pi --list-models"] });
    expect(listModelsCommand("pi", "linux", {})).toEqual({ file: "/bin/sh", args: ["-lc", "pi --list-models"] });
  });

  it("asks pi or omp for its models through cmd on Windows, and a login shell elsewhere", () => {
    expect(listModelsCommand("pi", "win32", { ComSpec: "C:\\Windows\\system32\\cmd.exe" })).toEqual({ file: "C:\\Windows\\system32\\cmd.exe", args: ["/d", "/s", "/c", "pi --list-models"] });
    expect(listModelsCommand("omp", "win32", {})).toEqual({ file: "cmd.exe", args: ["/d", "/s", "/c", "omp --list-models"] });
    expect(listModelsCommand("pi", "darwin", {})).toEqual({ file: "/bin/zsh", args: ["-lc", "pi --list-models"] });
  });

  it("names Windows' command-line limit only on Windows", () => {
    expect(commandLineTooLong({ code: "ENAMETOOLONG" }, "win32")).toMatch(/too long for a Windows command line/);
    expect(commandLineTooLong({ code: "ENAMETOOLONG" }, "linux")).toBeNull();
    expect(commandLineTooLong({ code: "E2BIG" }, "win32")).toBeNull();
    expect(commandLineTooLong(null, "win32")).toBeNull();
  });

  it("keeps the error Node throws before the call starts, other than Windows' length limit", async () => {
    const adapter = new OrcaAdapter(worker);
    Object.assign(adapter, { cli: process.execPath });
    await expect(adapter.runCli(["a\0b"])).rejects.toMatchObject({ name: "TypeError", code: "ERR_INVALID_ARG_VALUE" });
  });

  it("answers the plugin when agent-team's own call can't start, instead of crashing agent-team", async () => {
    vi.stubEnv("ORCA_CLI_COMMAND", process.execPath);
    await expect(runOrca(["a\0b"], 5_000)).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/null bytes/) });
  });
});

describe.runIf(process.platform === "win32")("running Orca's CLI on Windows", () => {
  it("says when a prompt is too long for a Windows command line (about 32,000 characters)", async () => {
    const adapter = new OrcaAdapter(worker);
    Object.assign(adapter, { cli: process.execPath });
    await expect(adapter.runCli(["agent", "launch", "--prompt", "x".repeat(40_000)])).rejects.toThrow(/too long for a Windows command line/);
  });

  it("says so too for a launch agent-team makes as the lead", async () => {
    vi.stubEnv("ORCA_CLI_COMMAND", process.execPath);
    await expect(runOrca(["agent", "launch", "--prompt", "x".repeat(40_000)], 5_000)).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/too long for a Windows command line/) });
  });
});

describe("the Orca profile the worker aims at", () => {
  it("is the one Orca names in the worker's environment, and an agent can't change it", () => {
    vi.stubEnv("ORCA_USER_DATA_PATH", join(root, "profile-b"));
    const adapter = new OrcaAdapter(worker);
    expect(adapter.profilePath).toBe(join(root, "profile-b"));
    adapter.learnProfile(join(root, "elsewhere"));
    expect(adapter.profilePath).toBe(join(root, "profile-b"));
  });

  it("is learned from an agent when Orca names none", () => {
    vi.stubEnv("ORCA_USER_DATA_PATH", "");
    const adapter = new OrcaAdapter(worker);
    adapter.learnProfile(join(root, "reported"));
    expect(adapter.profilePath).toBe(join(root, "reported"));
  });
});

describe("the agent-team socket", () => {
  it("is a named pipe on Windows and a Unix socket in the user's ~/.orca-ensemble elsewhere", () => {
    const key = rootKey("/plugins/ensemble");
    expect(socketPath("/plugins/ensemble", "win32")).toBe(`\\\\.\\pipe\\orca-ensemble-${key}`);
    expect(socketPath("/plugins/ensemble", "darwin", "/Users/me")).toBe(`/Users/me/.orca-ensemble/${key}.sock`);
  });

  it("names the same pipe however the plugin folder's path is cased on Windows, where paths ignore case", () => {
    expect(socketPath("C:\\Users\\Me\\Plugins\\Ensemble", "win32")).toBe(socketPath("c:\\users\\me\\plugins\\ensemble", "win32"));
    expect(socketPath("/Users/Me/plugins", "darwin")).not.toBe(socketPath("/users/me/plugins", "darwin"));
  });

  const testPath = () => (process.platform === "win32" ? `\\\\.\\pipe\\ensemble-test-${randomUUID()}` : join(root, `${randomUUID().slice(0, 8)}.sock`));
  const held = async (path: string): Promise<Server> => {
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen(path, resolve));
    return holder;
  };

  it("is waited for while another worker holds it (Orca can start a new worker before the old one lets go)", async () => {
    const path = testPath();
    const old = await held(path);
    const next = createServer();
    const logs: string[] = [];
    const listening = new Promise<void>((resolve) => next.once("listening", resolve));
    listenRetrying(next, path, (message) => logs.push(message), 40, 50);
    setTimeout(() => old.close(), 300);
    await listening;
    expect(logs).toEqual([]);
    next.close();
  });

  it("says once when it is still taken after the tries, and still takes it when it is let go", async () => {
    const path = testPath();
    const holder = await held(path);
    const next = createServer();
    const listen = vi.spyOn(next, "listen");
    const logs: string[] = [];
    await new Promise<void>((resolve) => listenRetrying(next, path, (message) => (logs.push(message), resolve()), 3, 20));
    expect(listen).toHaveBeenCalledTimes(3);
    expect(logs).toEqual([expect.stringContaining("still trying")]);
    const listening = new Promise<void>((resolve) => next.once("listening", resolve));
    holder.close();
    await listening;
    expect(logs).toHaveLength(1);
    next.close();
  });

  it("is not taken by a worker that closed while it waited", async () => {
    const path = testPath();
    const holder = await held(path);
    const next = createServer();
    listenRetrying(next, path, () => undefined, 40, 30);
    await new Promise((resolve) => setTimeout(resolve, 80));
    next.close();
    await new Promise<void>((resolve) => holder.close(() => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(next.listening).toBe(false);
    const after = createServer();
    await new Promise<void>((resolve, reject) => {
      after.once("error", reject);
      after.listen(path, resolve);
    });
    after.close();
  });
});

describe("the plugin's state folder", () => {
  it("is one folder however the plugin folder's path is cased on Windows, as the pipe is", () => {
    expect(dataDir("C:\\Users\\Me\\Plugins\\Ensemble", "win32")).toBe(dataDir("c:\\users\\me\\plugins\\ensemble", "win32"));
    expect(dataDir("/Users/Me/plugins", "darwin")).not.toBe(dataDir("/users/me/plugins", "darwin"));
  });
});

describe("project names", () => {
  it("are the last folder of a Windows path with either separator", () => {
    expect(baseName("C:\\Users\\me\\web", "win32")).toBe("web");
    expect(baseName("C:/Users/me/web", "win32")).toBe("web");
    expect(baseName("C:\\Users\\me\\web\\", "win32")).toBe("web");
    expect(baseName("C:\\", "win32")).toBe("C:");
  });

  it("split at / only on macOS and Linux, as before, where \\ is part of a name", () => {
    expect(baseName("/srv/qa\\release", "linux")).toBe("qa\\release");
    expect(baseName("/home/me/web", "darwin")).toBe("web");
    expect(baseName("/home/me/web/", "darwin")).toBe("");
  });
});

describe("starting a team from the panel on Windows", () => {
  it("refuses a WSL workspace, whose agents can't reach the plugin", async () => {
    const api = createApi({ adapter: new OrcaAdapter(worker), store: new Store(join(root, ".data")), settings: async () => ({ language: "auto", directive: true, defaultTeam: "", plannerAgent: "", plannerModel: "", runTitleInTabs: false }), locale: () => "en", problems: () => [], platform: "win32" } as never);
    await expect(api.start({ workspacePath: "\\\\wsl.localhost\\Ubuntu\\repo", team: { preset: "any" }, request: "go" } as never)).rejects.toThrow(/WSL/);
    await expect(api.start({ projectPath: "//wsl$/Ubuntu/repo", newWorkspace: { name: "w" }, team: { preset: "any" }, request: "go" } as never)).rejects.toThrow(/WSL/);
    await expect(api.adopt({ terminalId: "t", workspaceId: null, path: "\\\\wsl$\\Ubuntu\\repo", team: { preset: "any" } } as never)).rejects.toThrow(/WSL/);
    // A new worktree is made in the project, whatever workspace is named beside it; else the lead runs in the workspace.
    await expect(api.start({ workspacePath: "C:\\repo", projectPath: "\\\\wsl$\\Ubuntu\\repo", newWorkspace: { name: "w" }, team: { preset: "any" }, request: "go" } as never)).rejects.toThrow(/WSL/);
    await expect(api.start({ workspacePath: "\\\\wsl$\\Ubuntu\\repo", projectPath: "C:\\repo", team: { preset: "any" }, request: "go" } as never)).rejects.toThrow(/WSL/);
    // The planner checks the team file it writes with agent-team.
    await expect(api.planTeam({ root: "\\\\wsl.localhost\\Ubuntu\\repo", goal: "a team", name: "team" })).rejects.toThrow(/WSL/);
  });
});

describe("the project the start dialog picks", () => {
  const project = (id: string, path: string): ProjectView => ({ id, name: id.toLowerCase(), path, kind: "git", hostId: "local", teams: [] });
  const focus = (path: string, projectId: string | null): AppState["focused"] => ({ workspaceId: null, name: "feature", branch: "feature", path, hostId: "local", projectId, projectPath: null, projectName: null, projectKind: "git", agents: [] });
  const a = project("A", "C:\\src\\a");
  const b = project("B", "C:\\src\\b");

  it("is the focused workspace's own project, wherever its worktree is", () => {
    expect(projectOfFocus([a, b], focus("D:\\worktrees\\feature", "B"))).toBe(b);
    expect(projectOfFocus([a, b], focus("C:\\src\\a\\.worktrees\\feature", "B"))).toBe(b);
  });

  it("contains the focused worktree, in a Windows path with either separator", () => {
    expect(projectOfFocus([a, b], focus("C:\\src\\b\\.worktrees\\feature", null))).toBe(b);
    expect(projectOfFocus([a, b], focus("C:/src/b/.worktrees/feature", null))).toBe(b);
    expect(projectOfFocus([project("A", "/src/a"), project("B", "/src/b")], focus("/src/b/.worktrees/feature", null))?.id).toBe("B");
  });

  it("compares Windows paths in any case, with or without a trailing separator", () => {
    expect(projectOfFocus([a, project("B", "C:\\Src\\B")], focus("c:/src/b/.worktrees/feature", null))?.id).toBe("B");
    expect(projectOfFocus([a, project("B", "C:\\src\\b\\")], focus("C:\\src\\b\\.worktrees\\feature", null))?.id).toBe("B");
    expect(projectOfFocus([a, project("B", "C:\\src\\b\\")], focus("C:\\src\\b", null))?.id).toBe("B");
    expect(projectOfFocus([a, project("D", "D:\\")], focus("D:\\feature", null))?.id).toBe("D");
    // git on Windows prints a share's worktree with /.
    expect(projectOfFocus([a, project("N", "\\\\NAS\\Code\\Repo")], focus("//NAS/Code/Repo/.worktrees/feature", null))?.id).toBe("N");
  });

  it("compares macOS and Linux paths as before: \\ and case are part of a name, and / holds only itself", () => {
    const posixA = project("A", "/src/a");
    expect(projectOfFocus([posixA, project("B", "/src/a\\b")], focus("/src/a\\b/feature", null))?.id).toBe("B");
    expect(projectOfFocus([posixA, project("B", "/Src/B")], focus("/src/b/feature", null))?.id).toBe("A");
    expect(projectOfFocus([project("R", "/"), project("B", "/src/b")], focus("/src/b/feature", null))?.id).toBe("B");
  });
});

describe("the launch hook on Windows", () => {
  let store: Store;
  beforeEach(async () => {
    store = new Store(join(root, ".data"));
    await store.load();
  });
  const deps = (): HookDeps => ({ orca: worker, store, pluginRoot: "C:\\plugins\\ensemble", socket: "\\\\.\\pipe\\orca-ensemble-x", nodeBin: "C:\\Orca\\Orca.exe", platform: "win32", settings: async () => ({ directive: true, defaultTeam: "", language: "auto" }), locale: () => "en" });

  it("puts agent-team first on PATH with Windows' separator", async () => {
    const event = await onAgentLaunch(deps(), { agent: "codex", workspaceId: "p::C:\\repo", terminalId: "t1", command: "codex", env: {} });
    expect(event.env.PATH?.startsWith("C:\\plugins\\ensemble\\bin;")).toBe(true);
    expect(event.env.AGENT_TEAM_SOCKET).toBe("\\\\.\\pipe\\orca-ensemble-x");
    expect(event.env.ORCA_AGENT_TEAMS_SHIM_DIR).toBeUndefined();
  });

  it("keeps one path key, whatever its case, and what an earlier hook put on it", async () => {
    const event = await onAgentLaunch(deps(), { agent: "codex", workspaceId: "p::C:\\repo", terminalId: "t1", command: "codex", env: { Path: "C:\\tools" } });
    expect(Object.keys(event.env).filter((key) => key.toLowerCase() === "path")).toEqual(["Path"]);
    expect(event.env.Path).toBe("C:\\plugins\\ensemble\\bin;C:\\tools");
  });

  it("sends one path key when earlier hooks set it twice, in different case", async () => {
    const launch = (env: Record<string, string>) => onAgentLaunch(deps(), { agent: "codex", workspaceId: "p::C:\\repo", terminalId: "t1", command: "codex", env });
    const upper = await launch({ PATH: "C:\\b", Path: "C:\\a" });
    expect(Object.keys(upper.env).filter((key) => key.toLowerCase() === "path")).toEqual(["PATH"]);
    expect(upper.env.PATH).toBe("C:\\plugins\\ensemble\\bin;C:\\b");
    const mixed = await launch({ Path: "C:\\a", PATH: "C:\\b" });
    expect(Object.keys(mixed.env).filter((key) => key.toLowerCase() === "path")).toEqual(["Path"]);
    expect(mixed.env.Path).toBe("C:\\plugins\\ensemble\\bin;C:\\a");
  });

  it("doesn't make a WSL agent a lead when its prompt starts with @team after start, as the launch doesn't", async () => {
    const event = { agent: "claude", terminalId: "t3", prompt: "@team\nfix the bug", inputKind: "user" };
    expect(await onAgentPrompt(deps(), event, async () => ({ workspaceId: "p::\\\\wsl$\\Ubuntu\\repo", path: "\\\\wsl$\\Ubuntu\\repo" }))).toBeNull();
    expect(store.lead("t3")).toBeFalsy();
  });

  it("knows WSL paths only on Windows: on macOS and Linux a // path is a local one", async () => {
    const event = await onAgentLaunch({ ...deps(), platform: "linux", pluginRoot: "/plugins/ensemble" }, { agent: "codex", workspaceId: "p:://wsl.localhost/project", terminalId: "t1", command: "codex", env: {} });
    expect(event.env.PATH?.startsWith("/plugins/ensemble/bin:")).toBe(true);
  });

  it("leaves a WSL launch exactly as it was: the desktop's paths, pipe and command rewrites mean nothing there", async () => {
    await store.addLaunch({ id: "L0000AAAA", kind: "member", prompt: "the task", systemPrompt: "You are writer", member: { leadTerminalId: "lead1", role: "writer", agent: "claude", model: "haiku", title: "writer#1" }, createdAt: new Date().toISOString() });
    const devicePaths = ["\\\\?\\UNC\\wsl.localhost\\Ubuntu\\repo", "\\\\?\\UNC\\wsl$\\Ubuntu\\repo", "\\\\.\\UNC\\wsl$\\Ubuntu\\repo", "//?/UNC/wsl.localhost/Ubuntu/repo", "//./UNC/wsl.localhost/Ubuntu/repo", "\\\\?\\UNC/wsl$/Ubuntu/repo"];
    for (const path of ["\\\\wsl.localhost\\Ubuntu\\home\\me\\repo", "\\\\WSL$\\Ubuntu\\repo", "//wsl.localhost/Ubuntu/repo", "//wsl$/Ubuntu/repo", "\\\\wsl$/Ubuntu/repo", ...devicePaths]) {
      expect(isWslPath(path)).toBe(true);
      const launch = { agent: "claude", workspaceId: `p::${path}`, terminalId: "t2", command: `claude '[ensemble:L0000AAAA]\nthe task'`, env: {} };
      expect(await onAgentLaunch(deps(), { ...launch, env: {} })).toEqual(launch);
    }
    expect(store.launch("L0000AAAA")).toBeDefined();
    expect(store.member("t2")).toBeFalsy();
    for (const path of ["C:\\repo", "\\\\server\\wsl$\\repo", "\\\\wslhost\\share", "\\\\?\\C:\\wsl$\\repo", "\\\\.\\pipe\\wsl$\\x"]) expect(isWslPath(path)).toBe(false);
    expect(isWslPath(null)).toBe(false);
  });

  // #27: OpenCode 2's `--standalone` server can start with no models; a `--prompt` that submits at once then fails with
  // "Model unavailable" on a catalog default. The session is prepared on the background server, as on macOS and Linux.
  it("prepares an OpenCode 2 session before the terminal attaches, as on macOS and Linux", async () => {
    const seedOpenCodeSession = vi.fn(async () => ({ sessionId: "ses_win", submitted: true }));
    await store.addLaunch({ id: "L0000AC27", kind: "member", prompt: "the task", systemPrompt: "", member: { leadTerminalId: "lead1", role: "writer", agent: "opencode2", title: "writer#1" }, model: "opencode-go/deepseek-v4.1-flash", createdAt: new Date().toISOString() });
    const event = await onAgentLaunch({ ...deps(), seedOpenCodeSession }, {
      agent: "opencode2", workspaceId: "p::C:\\repo", terminalId: "t_oc2", command: `opencode2 --standalone --auto --prompt ${shellQuote("[ensemble:L0000AC27]\nthe task")}`, env: {},
    });
    expect(seedOpenCodeSession).toHaveBeenCalledWith(expect.objectContaining({ executable: "opencode2", cwd: "C:\\repo", model: "opencode-go/deepseek-v4.1-flash", prompt: "the task" }));
    expect(shellWords(event.command)).toEqual(["opencode2", "--auto", "--session", "ses_win"]);
    expect(takeHookLaunchNote("L0000AC27")).toBeNull();
  });
});

describe("the program an OpenCode command runs on Windows", () => {
  const files = (entries: Record<string, string>) => ({
    exists: (path: string) => Object.keys(entries).some((file) => file.toLowerCase() === path.toLowerCase()),
    read: (path: string) => {
      const file = Object.keys(entries).find((entry) => entry.toLowerCase() === path.toLowerCase());
      if (file === undefined) throw new Error(`ENOENT ${path}`);
      return entries[file]!;
    },
  });
  const npmShim = (target: string) => `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\${target}"   %*\r\n`;

  it("runs the .exe an npm shim starts, as `npm install --prefix` puts opencode2.cmd on PATH", () => {
    const bin = "C:\\tools\\orca-opencode2\\node_modules\\.bin";
    const fs = files({ [`${bin}\\opencode2.cmd`]: npmShim("..\\@opencode\\cli\\bin\\opencode.exe"), "C:\\tools\\orca-opencode2\\node_modules\\@opencode\\cli\\bin\\opencode.exe": "" });
    expect(windowsProgram("opencode2", { Path: `C:\\Windows;"${bin}"`, PATHEXT: ".COM;.EXE;.BAT;.CMD" }, fs)).toBe("C:\\tools\\orca-opencode2\\node_modules\\@opencode\\cli\\bin\\opencode.exe");
    // A global install's shim, in an older `%~dp0` form.
    const global = files({ "C:\\Users\\me\\AppData\\Roaming\\npm\\opencode2.cmd": `@"%~dp0\\node_modules\\@opencode\\cli\\bin\\opencode.exe"   %*\r\n`, "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@opencode\\cli\\bin\\opencode.exe": "" });
    expect(windowsProgram("opencode2", { PATH: "C:\\Users\\me\\AppData\\Roaming\\npm" }, global)).toBe("C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@opencode\\cli\\bin\\opencode.exe");
  });

  it("takes the first match on PATH, an .exe as it is", () => {
    const fs = files({ "C:\\scoop\\shims\\opencode2.exe": "", "C:\\later\\opencode2.cmd": npmShim("opencode.exe"), "C:\\later\\opencode.exe": "" });
    expect(windowsProgram("opencode2", { PATH: "C:\\scoop\\shims;C:\\later" }, fs)).toBe("C:\\scoop\\shims\\opencode2.exe");
    expect(windowsProgram("C:\\scoop\\shims\\opencode2", {}, fs)).toBe("C:\\scoop\\shims\\opencode2.exe");
  });

  it("reads the PATH key Node's spawn would keep when two differ in case", () => {
    const fs = files({ "C:\\b\\opencode2.exe": "", "C:\\a\\opencode2.exe": "" });
    expect(windowsProgram("opencode2", { Path: "C:\\a", PATH: "C:\\b" }, fs)).toBe("C:\\b\\opencode2.exe");
  });

  it("gives null rather than cmd.exe for a script it can't map to an .exe, or a command that isn't there", () => {
    const fs = files({ "C:\\bin\\opencode2.cmd": "@node \"%~dp0\\opencode.js\" %*\r\n", "C:\\gone\\opencode2.cmd": npmShim("missing\\opencode.exe") });
    expect(windowsProgram("opencode2", { PATH: "C:\\bin" }, fs)).toBeNull();
    expect(windowsProgram("opencode2", { PATH: "C:\\gone" }, fs)).toBeNull();
    expect(windowsProgram("opencode2", { PATH: "C:\\nowhere" }, fs)).toBeNull();
  });
});

// #31: PowerShell and cmd can't run the extensionless `bin/agent-team` script; PowerShell hands it to Windows, which asks
// "How do you want to open this file?". A `.cmd` beside it is what those shells find for `agent-team` (PATHEXT).
describe("agent-team in PowerShell and cmd", () => {
  const pluginRoot = join(__dirname, "..");
  const script = () => readFileSync(join(pluginRoot, "bin", "agent-team.cmd"), "utf8");

  it("ships bin\\agent-team.cmd beside the shell script, for PATHEXT to find", () => {
    const pathext = ".COM;.EXE;.BAT;.CMD".split(";").map((ext) => `agent-team${ext.toLowerCase()}`);
    expect(readdirSync(join(pluginRoot, "bin")).filter((name) => pathext.includes(name.toLowerCase()))).toEqual(["agent-team.cmd"]);
  });

  it("runs the same command as the shell script: dist/agent-team.cjs on Node, else on Orca's runtime as Node", () => {
    const text = script();
    expect(text).toContain('set "AGENT_TEAM_SCRIPT=%~dp0..\\dist\\agent-team.cjs"');
    expect(text).toContain('node "%AGENT_TEAM_SCRIPT%" %*');
    expect(text).toContain('set "ELECTRON_RUN_AS_NODE=1"');
    expect(text).toContain('"%AGENT_TEAM_NODE%" "%AGENT_TEAM_SCRIPT%" %*');
    expect(text).toMatch(/no Node\.js found to run the command\. 1>&2\r\nexit \/b 2\r\n$/);
    // Every run passes its exit code on, so an agent sees a failed call fail.
    expect(text.match(/%\*\r\nexit \/b %errorlevel%\r\n/g)).toHaveLength(3);
    // Orca's compiled runtime (orca-runtime.exe, or orca-runtime-<hash>.exe where Orca copied it) is no Node.
    expect(text).toContain('if /i "%AGENT_TEAM_NODE_NAME:~0,12%"=="orca-runtime" goto runtime\r\n');
    expect(text).toContain(':runtime\r\n"%AGENT_TEAM_NODE%" --orca-internal-child run-script "%AGENT_TEAM_SCRIPT%" %*\r\n');
  });

  it.skipIf(process.platform === "win32")("runs without Node on what Orca gives: its Electron as Node, its compiled runtime through run-script", () => {
    // Stands in for either program: prints how it was called.
    const program = (name: string) => {
      const file = join(root, name);
      writeFileSync(file, '#!/bin/sh\necho "${ELECTRON_RUN_AS_NODE:-0}|$*"\n', { mode: 0o755 });
      return file;
    };
    // `dirname` is all the scripts need from PATH; no node on it.
    const path = join(root, "bin");
    mkdirSync(path);
    writeFileSync(join(path, "dirname"), '#!/bin/sh\necho "${1%/*}"\n', { mode: 0o755 });
    for (const command of ["agent-team", "orca-ensemble"]) {
      const run = (node: string) => execFileSync(join(pluginRoot, "bin", command), ["status", "{}"], { env: { PATH: path, AGENT_TEAM_NODE: node }, encoding: "utf8" });
      const script = `${join(pluginRoot, "bin")}/../dist/${command}.cjs`;
      expect(run(program("Orca"))).toBe(`1|${script} status {}\n`);
      for (const name of ["orca-runtime", "orca-runtime-0123456789abcdef.exe"]) expect(run(program(name))).toBe(`0|--orca-internal-child run-script ${script} status {}\n`);
    }
  });

  it("has Windows line endings, which cmd needs to find its labels, and git keeps them", () => {
    const text = script();
    expect(text.split("\r\n").length).toBe(text.split("\n").length);
    expect(text.endsWith("\r\n")).toBe(true);
    expect(readFileSync(join(pluginRoot, ".gitattributes"), "utf8")).toMatch(/^bin\/\*\.cmd -text$/m);
  });

  it("is what a chat on Windows is told to run from PowerShell or cmd", () => {
    const bin = "C:\\Users\\me\\AppData\\Roaming\\orca\\plugins\\duegin.ensemble\\abc\\bin\\agent-team";
    for (const note of [enPrompts.chatNote(bin), zhPrompts.chatNote(bin)]) {
      expect(note).toContain(`'${bin}' status`);
      expect(note).toContain(`& '${bin}.cmd' status`);
      expect(note).toContain(`"${bin}.cmd" status`);
    }
    // macOS and Linux chats keep the one form.
    for (const note of [enPrompts.chatNote("/plugins/ensemble/bin/agent-team"), zhPrompts.chatNote("/plugins/ensemble/bin/agent-team")]) expect(note).not.toContain(".cmd");
  });
});
