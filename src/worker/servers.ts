// The Orca servers paired with the Orca this plugin runs in. The host API's lists read only Orca's own catalog, so a
// paired server's workspace is in neither of them, though `workspace.readContext` names it when it has the focus (by the
// id and path it has on the server). Orca's CLI can ask the servers: `environment list` names them, and
// `worktree ps --environment` lists one's workspaces, its bots' homes included.
// (`worktree ps` without it can leave a paired server out of its `omittedHostIds`, so that is not read here.)
import { shellQuote } from "../shared/hosts";

type Run = <T = any>(args: string[], timeoutMs?: number) => Promise<T>;

export interface PairedServer {
  /** Orca's id of the pairing, which `--environment` takes; the server's workspaces are on `runtime:<id>`. */
  id: string;
  name: string;
}

/** A workspace found on a paired server. */
export interface ServerWorkspace {
  server: PairedServer;
  /** The workspace's id on the server (`<repoId>::<path>` or `folder:<id>`). */
  worktreeId: string;
  path: string;
  /** The bot whose home it is, when it is one. */
  bot: string | null;
}

type PsRow = { worktreeId?: string; path?: string; botHome?: boolean; bot?: string; displayName?: string };
type Listing = { at: number; rows: Promise<PsRow[] | null> };

const LIST_MS = 60_000;
const ROWS_MS = 15_000;
const ASK_MS = 8_000;

export class PairedServers {
  private servers: { at: number; read: Promise<PairedServer[]> } | null = null;
  private readonly rows = new Map<string, Listing>();

  constructor(private readonly run: Run) {}

  /** The paired servers; none when the CLI can't tell. */
  list(): Promise<PairedServer[]> {
    if (!this.servers || Date.now() - this.servers.at > LIST_MS) {
      const read = this.run<{ environments?: { id?: unknown; name?: unknown }[] }>(["environment", "list"], ASK_MS)
        .then((result) => (result.environments ?? []).flatMap((entry) => (typeof entry.id === "string" ? [{ id: entry.id, name: typeof entry.name === "string" && entry.name ? entry.name : entry.id }] : [])))
        .catch(() => []);
      this.servers = { at: Date.now(), read };
    }
    return this.servers.read;
  }

  /** A server's workspaces, read at most every 15 s; null when it doesn't answer. */
  private workspaces(server: PairedServer): Promise<PsRow[] | null> {
    const known = this.rows.get(server.id);
    if (known && Date.now() - known.at < ROWS_MS) return known.rows;
    const rows = this.run<{ worktrees?: PsRow[] }>(["worktree", "ps", "--environment", server.id, "--limit", "10000"], ASK_MS).then((result) => result.worktrees ?? [], () => null);
    this.rows.set(server.id, { at: Date.now(), rows });
    return rows;
  }

  /**
   * The paired server that has a workspace, by the workspace's id there, or by path when no id is known; `silent` are the
   * servers that did not answer, which may have it too.
   */
  async find(where: { workspaceId?: string | null; path?: string | null }): Promise<{ found: ServerWorkspace | null; silent: PairedServer[] }> {
    const servers = await this.list();
    const answers = await Promise.all(servers.map(async (server) => ({ server, rows: await this.workspaces(server) })));
    const silent = answers.filter((answer) => !answer.rows).map((answer) => answer.server);
    for (const { server, rows } of answers) {
      const row = rows?.find((entry) => (where.workspaceId ? entry.worktreeId === where.workspaceId : !!where.path && entry.path === where.path));
      if (row?.worktreeId) return { found: { server, worktreeId: row.worktreeId, path: row.path ?? "", bot: row.botHome ? row.bot ?? row.displayName ?? null : null }, silent };
    }
    return { found: null, silent };
  }
}

/** What came of opening Ensemble's panel on a paired server. */
export type ServerPanel =
  /** A terminal on the server shows the panel's link, to Cmd/Ctrl-click. */
  | { ok: true; shown: "link"; server: string; command: string }
  /** The server is a desktop Orca: its own window shows the panel. */
  | { ok: true; shown: "there"; server: string; command: string }
  /** Why not, and the command that helps. */
  | { ok: false; reason: "gone" | "unreachable" | "no-plugins" | "not-installed" | "no-link" | "no-terminal"; server: string; command: string | null; detail: string };

const PLUGIN = "michalchmura.ensemble";
export const openCommand = (key = PLUGIN) => `orca plugin open ${key}`;

/** Opens Ensemble's panel on paired servers; keeps the terminal it opened on each, to close when it opens another. */
export class ServerPanels {
  private readonly terminals = new Map<string, string>();

  constructor(private readonly run: Run, private readonly servers: PairedServers) {}

  /**
   * Shows the link to the server's own Ensemble panel in a terminal of the workspace `worktreeId` there. The link is to
   * the server's loopback address: Orca's window forwards that port when the link is clicked in a terminal of that
   * server, and neither the CLI nor the plugin API can, so the plugin can't open the browser itself.
   */
  async open(input: { environment: string; worktreeId: string }): Promise<ServerPanel> {
    const server = (await this.servers.list()).find((entry) => entry.id === input.environment);
    if (!server) return { ok: false, reason: "gone", server: input.environment, command: null, detail: "" };
    const at = ["--environment", server.id];
    const fail = (reason: Extract<ServerPanel, { ok: false }>["reason"], error: unknown, command: string | null = null): ServerPanel => ({ ok: false, reason, server: server.name, command, detail: error instanceof Error ? error.message : String(error ?? "") });

    let key: string;
    try {
      const { plugins } = await this.run<{ plugins?: { pluginKey?: string }[] }>(["plugin", "list", ...at], 20_000);
      const keys = (plugins ?? []).map((entry) => entry.pluginKey ?? "").filter((entry) => entry.endsWith(".ensemble"));
      if (!keys.length) return fail("not-installed", "", `orca plugin install michalchmura/orca-ensemble --environment ${shellQuote(server.name)}`);
      key = keys.includes(PLUGIN) ? PLUGIN : keys[0]!;
    } catch (error) {
      return fail(/plugin service is not available/i.test((error as Error).message) ? "no-plugins" : "unreachable", error);
    }
    const command = openCommand(key);
    try {
      // Asked first for whether this server can give a link at all; that link is left to expire (2 minutes).
      const reply = await this.run<{ kind?: string }>(["plugin", "open", key, ...at], 30_000);
      if (reply.kind !== "link") return { ok: true, shown: "there", server: server.name, command };
    } catch (error) {
      return fail("no-link", error, command);
    }
    const earlier = this.terminals.get(server.id);
    if (earlier) await this.run(["terminal", "close", "--terminal", earlier, ...at], 15_000).catch(() => undefined);
    this.terminals.delete(server.id);
    try {
      const selector = input.worktreeId.startsWith("folder:") ? input.worktreeId : `id:${input.worktreeId}`;
      const made = await this.run<{ terminal: { handle: string } }>(["terminal", "create", ...at, "--worktree", selector, "--title", "[MC] Ensemble", "--command", command, "--focus"], 30_000);
      this.terminals.set(server.id, made.terminal.handle);
      return { ok: true, shown: "link", server: server.name, command };
    } catch (error) {
      return fail("no-terminal", error, command);
    }
  }
}
