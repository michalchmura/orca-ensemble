// `orca-ensemble`: drives the Ensemble plugin in Orca from any shell, for other agents and people (see
// worker/client.ts for the commands). It sends one request to the plugin's worker over its socket and prints the answer.
//   orca-ensemble <command> [arguments] [--json]      orca-ensemble help
import { realpathSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { connectionDenied, deniedMessage, runningSocket, socketOwner, socketPath } from "../shared/paths";

function pluginRoot(): string | null {
  try {
    return realpathSync(join(dirname(realpathSync(process.argv[1] ?? __filename)), ".."));
  } catch {
    return null;
  }
}

/**
 * Where the worker may listen, in order: the socket named (--socket, $ORCA_ENSEMBLE_SOCKET), this plugin folder's, and
 * the one the running plugin wrote down.
 */
function socketsOf(named: string | undefined): string[] {
  const root = pluginRoot();
  const current = runningSocket();
  return [...new Set([named, process.env.ORCA_ENSEMBLE_SOCKET, root ? socketPath(root) : null, current].filter((path): path is string => !!path))];
}

/**
 * Sends the request to the first of `paths` that is this user's socket and answers (another user's may stand where the
 * plugin's was, see socketOwner); "unreachable" when none does, or `denied` when this shell may not connect to one.
 */
async function reach(paths: readonly string[], request: unknown, timeoutMs: number): Promise<Awaited<ReturnType<typeof send>>> {
  let denied: { denied: string } | null = null;
  for (const path of paths) {
    const owner = socketOwner(path);
    if (owner === "foreign") process.stderr.write(`orca-ensemble: ${path} belongs to another user; not using it.\n`);
    if (owner !== "own") continue;
    const answer = await send(path, request, timeoutMs);
    if (typeof answer === "object" && "denied" in answer) denied = answer;
    else if (answer !== "unreachable") return answer;
  }
  return denied ?? "unreachable";
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (text += chunk));
    process.stdin.on("end", () => resolve(text));
    process.stdin.on("error", () => resolve(text));
  });
}

function send(path: string, request: unknown, timeoutMs: number): Promise<{ text: string; isError: boolean; data?: unknown } | { denied: string } | "unreachable" | "dropped"> {
  return new Promise((resolve) => {
    const socket = connect(path);
    let buffer = "";
    let connected = false;
    let settled = false;
    const finish = (value: Awaited<ReturnType<typeof send>>) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setEncoding("utf8");
    socket.setTimeout(timeoutMs, () => finish("dropped"));
    socket.on("connect", () => {
      connected = true;
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      try {
        finish(JSON.parse(buffer.slice(0, end)));
      } catch {
        finish({ text: "The plugin sent an answer that is not JSON.", isError: true });
      }
    });
    socket.on("error", (error: NodeJS.ErrnoException) => finish(connected ? "dropped" : connectionDenied(error) ? { denied: String(error.code) } : "unreachable"));
    socket.on("close", () => finish(connected ? "dropped" : "unreachable"));
  });
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const json = argv.includes("--json");
  let named: string | undefined;
  const args: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]!;
    if (item === "--json") continue;
    if (item === "--socket" && index + 1 < argv.length) {
      named = argv[++index];
      continue;
    }
    if (item.startsWith("--socket=")) {
      named = item.slice("--socket=".length);
      continue;
    }
    args.push(item);
  }
  const command = args.shift() ?? "help";
  // `-` reads the rest (a long request or message) from stdin.
  const dash = args.indexOf("-");
  if (dash >= 0) args.splice(dash, 1, (await readStdin()).trim());
  const paths = socketsOf(named);
  // `wait` and `start --wait` may take as long as asked, and a little longer.
  const valueOf = (flag: string) => {
    const at = args.indexOf(flag);
    return at >= 0 ? Number(args[at + 1]) : Number.NaN;
  };
  const asked = Number.isFinite(valueOf("--timeout")) ? valueOf("--timeout") : valueOf("--wait");
  const timeoutMs = ((Number.isFinite(asked) && asked > 0 ? asked : 540) + 120) * 1000;
  const request = { command, input: { args }, terminalId: null, workspaceId: null, userDataPath: process.env.ORCA_USER_DATA_PATH ?? null, cwd: process.cwd(), client: true };
  const answer = await reach(paths, request, timeoutMs);
  if (answer === "unreachable") {
    const message = "orca-ensemble: Orca with the Ensemble plugin is not running (open Orca and enable the plugin in Settings → Plugins).";
    process.stderr.write(json ? `${JSON.stringify({ ok: false, error: message })}\n` : `${message}\n`);
    return 2;
  }
  if (typeof answer === "object" && "denied" in answer) {
    const message = deniedMessage("orca-ensemble", answer.denied);
    process.stderr.write(json ? `${JSON.stringify({ ok: false, error: message })}\n` : `${message}\n`);
    return 2;
  }
  if (answer === "dropped") {
    const message = `orca-ensemble: the plugin stopped answering during "${command}" (Orca may have reloaded it). Check with \`orca-ensemble sessions\` before trying again.`;
    process.stderr.write(json ? `${JSON.stringify({ ok: false, error: message })}\n` : `${message}\n`);
    return 3;
  }
  if (json) process.stdout.write(`${JSON.stringify({ ok: !answer.isError, ...((answer.data as object | undefined) ?? { text: answer.text }) }, null, 2)}\n`);
  else (answer.isError ? process.stderr : process.stdout).write(answer.text.endsWith("\n") ? answer.text : `${answer.text}\n`);
  return answer.isError ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    process.stderr.write(`orca-ensemble: ${String(error)}\n`);
    process.exit(1);
  },
);
