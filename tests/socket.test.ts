// The agent-team socket lives in a folder of this user's alone, and the commands connect only to a socket this user
// owns: another local user can't stand in for the plugin (as they could at the /tmp path of versions before 0.5.9).
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connectionDenied, currentFile, rootKey, socketOwner, socketPath } from "../src/shared/paths";
import { privateSocketFolder } from "../src/worker/listen";

const uid = process.getuid?.();
let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "oe-sock-")));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const serve = (path: string, answer: (line: string) => string = () => '{"text":"pong","isError":false}'): Promise<Server> =>
  new Promise((resolve) => {
    const server = createServer((socket) => {
      socket.setEncoding("utf8");
      let buffer = "";
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        const end = buffer.indexOf("\n");
        if (end >= 0) socket.end(`${answer(buffer.slice(0, end))}\n`);
      });
    });
    server.listen(path, () => resolve(server));
  });

describe("where the socket is", () => {
  it("is in the user's ~/.orca-ensemble, or a folder of the user's in /tmp when that path is too long", () => {
    const key = rootKey("/plugins/ensemble");
    expect(socketPath("/plugins/ensemble", "linux", "/home/me", 501)).toBe(`/home/me/.orca-ensemble/${key}.sock`);
    expect(socketPath("/plugins/ensemble", "linux", `/home/${"x".repeat(90)}`, 501)).toBe(`/tmp/orca-ensemble-501/${key}.sock`);
    expect(socketPath("/plugins/ensemble", "win32", "C:\\Users\\me")).toBe(`\\\\.\\pipe\\orca-ensemble-${key}`);
  });
});

describe("a refused connection", () => {
  it("is EPERM or EACCES, not a socket nobody serves", () => {
    expect(["EPERM", "EACCES", "ENOENT", "ECONNREFUSED", undefined].map((code) => connectionDenied({ code }))).toEqual([true, true, false, false, false]);
  });
});

describe.skipIf(uid === undefined)("whose socket it is", () => {
  it("is this user's own socket, another user's, or nothing", async () => {
    const path = join(base, "s.sock");
    expect(socketOwner(path)).toBe("none");
    const server = await serve(path);
    try {
      expect(socketOwner(path)).toBe("own");
      expect(socketOwner(path, uid! + 1)).toBe("foreign");
    } finally {
      server.close();
    }
    writeFileSync(join(base, "file"), "");
    expect(socketOwner(join(base, "file"))).toBe("none");
    expect(socketOwner("\\\\.\\pipe\\orca-ensemble-x")).toBe("own");
  });

  it("is served only from a folder of this user's alone", () => {
    const home = join(base, "home");
    mkdirSync(home);
    // Made private, or tightened when it already exists.
    expect(privateSocketFolder(join(home, ".orca-ensemble", "k.sock"), uid, home)).toBeNull();
    expect(statSync(join(home, ".orca-ensemble")).mode & 0o777).toBe(0o700);
    chmodSync(join(home, ".orca-ensemble"), 0o755);
    expect(privateSocketFolder(join(home, ".orca-ensemble", "k.sock"), uid, home)).toBeNull();
    expect(statSync(join(home, ".orca-ensemble")).mode & 0o777).toBe(0o700);
    // Outside the home folder: a link, or someone else's folder, is refused.
    mkdirSync(join(base, "theirs"));
    symlinkSync(join(base, "theirs"), join(base, "link"));
    expect(privateSocketFolder(join(base, "link", "k.sock"), uid, home)).toContain("is not a folder");
    expect(privateSocketFolder(join(base, "theirs", "k.sock"), uid! + 1, home)).toContain("belongs to another user");
  });
});

describe.skipIf(uid === undefined)("the commands", () => {
  /** Builds a command into a plugin folder of its own, and runs it there with this home. */
  const command = async (name: "agent-team" | "orca-ensemble", root: string) => {
    const file = join(root, "dist", `${name}.cjs`);
    await build({ entryPoints: [join(__dirname, "..", "src", "cli", `${name}.ts`)], bundle: true, platform: "node", format: "cjs", outfile: file, logLevel: "silent" });
    return (args: string[], env: Record<string, string>) =>
      new Promise<{ code: number; out: string; err: string }>((resolve) =>
        execFile(process.execPath, [file, ...args], { env: { PATH: process.env.PATH ?? "", ...env } }, (error, stdout, stderr) => resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, out: String(stdout), err: String(stderr) })),
      );
  };

  it("agent-team falls back from an old socket to the plugin's own, and never uses another user's", async () => {
    const root = join(base, "plugin");
    const home = join(base, "home");
    mkdirSync(home);
    const run = await command("agent-team", root);
    const own = socketPath(root, process.platform, home);
    expect(privateSocketFolder(own, uid, home)).toBeNull();
    const server = await serve(own);
    try {
      // An agent started by an older version names the /tmp socket, which is gone now.
      const old = await run(["status", "{}"], { HOME: home, ORCA_TERMINAL_HANDLE: "term_x", AGENT_TEAM_SOCKET: join(base, "gone.sock") });
      expect(old).toMatchObject({ code: 0, out: "pong\n" });
      // The named socket answers first when it is there.
      const named = join(base, "named.sock");
      const other = await serve(named, () => '{"text":"named","isError":false}');
      try {
        expect((await run(["status", "{}"], { HOME: home, ORCA_TERMINAL_HANDLE: "term_x", AGENT_TEAM_SOCKET: named })).out).toBe("named\n");
      } finally {
        other.close();
      }
    } finally {
      server.close();
    }
    const none = await run(["status", "{}"], { HOME: home, ORCA_TERMINAL_HANDLE: "term_x", AGENT_TEAM_SOCKET: join(base, "gone.sock") });
    expect(none.code).toBe(2);
    expect(none.err).toContain("not running in Orca");
  }, 60_000);

  // A sandbox (Codex's, on macOS) answers a connection with EPERM; a socket without write permission gives EACCES (#62).
  it.skipIf(uid === 0)("say that the shell may not connect, not that the plugin isn't running", async () => {
    const root = join(base, "plugin");
    const home = join(base, "home");
    mkdirSync(home);
    const team = await command("agent-team", root);
    const client = await command("orca-ensemble", root);
    const own = socketPath(root, process.platform, home);
    expect(privateSocketFolder(own, uid, home)).toBeNull();
    const server = await serve(own);
    try {
      chmodSync(own, 0);
      // `status` is tried again when the plugin is away; a refusal is not.
      const started = Date.now();
      const status = await team(["status", "{}"], { HOME: home, ORCA_TERMINAL_HANDLE: "term_x", AGENT_TEAM_SOCKET: join(base, "gone.sock") });
      expect(Date.now() - started).toBeLessThan(5000);
      expect(status.code).toBe(2);
      expect(status.err).toContain("not allowed to connect to the Ensemble plugin (EACCES");
      expect(status.err).not.toContain("not running");
      const sessions = await client(["sessions", "--json"], { HOME: home });
      expect(sessions.code).toBe(2);
      expect(JSON.parse(sessions.err)).toEqual({ ok: false, error: expect.stringContaining("orca-ensemble: this shell is not allowed to connect") });
      // Another socket that answers still wins.
      const named = join(base, "named.sock");
      const other = await serve(named);
      mkdirSync(join(home, ".orca-ensemble"), { recursive: true });
      writeFileSync(currentFile(home), JSON.stringify({ socket: named }));
      try {
        expect(await team(["status", "{}"], { HOME: home, ORCA_TERMINAL_HANDLE: "term_x" })).toMatchObject({ code: 0, out: "pong\n" });
      } finally {
        other.close();
      }
    } finally {
      server.close();
    }
  }, 60_000);

  it("agent-team reaches the running plugin when an update moved it to another folder", async () => {
    const root = join(base, "plugin");
    const home = join(base, "home");
    mkdirSync(home);
    const run = await command("agent-team", root);
    // The running version serves a socket of its own folder's, and writes it down.
    const running = socketPath(join(base, "newer"), process.platform, home);
    expect(privateSocketFolder(running, uid, home)).toBeNull();
    mkdirSync(join(home, ".orca-ensemble"), { recursive: true });
    writeFileSync(currentFile(home), JSON.stringify({ socket: running }));
    const server = await serve(running, () => '{"text":"newer","isError":false}');
    try {
      const moved = await run(["status", "{}"], { HOME: home, ORCA_TERMINAL_HANDLE: "term_x", AGENT_TEAM_SOCKET: socketPath(root, process.platform, home) });
      expect(moved).toMatchObject({ code: 0, out: "newer\n" });
    } finally {
      server.close();
    }
  }, 60_000);

  it("orca-ensemble falls back from a stale socket to the plugin's own", async () => {
    const root = join(base, "plugin");
    const home = join(base, "home");
    mkdirSync(home);
    const run = await command("orca-ensemble", root);
    const own = socketPath(root, process.platform, home);
    expect(privateSocketFolder(own, uid, home)).toBeNull();
    const server = await serve(own, () => '{"text":"sessions here","isError":false}');
    try {
      expect(await run(["sessions"], { HOME: home, ORCA_ENSEMBLE_SOCKET: join(base, "stale.sock") })).toMatchObject({ code: 0, out: "sessions here\n" });
    } finally {
      server.close();
    }
  }, 60_000);
});
