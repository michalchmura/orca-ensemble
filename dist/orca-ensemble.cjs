"use strict";

// src/cli/orca-ensemble.ts
var import_node_fs2 = require("node:fs");
var import_node_net = require("node:net");
var import_node_path2 = require("node:path");

// src/shared/paths.ts
var import_node_crypto = require("node:crypto");
var import_node_fs = require("node:fs");
var import_node_os = require("node:os");
var import_node_path = require("node:path");
function rootKey(pluginRoot2) {
  return (0, import_node_crypto.createHash)("sha256").update(pluginRoot2).digest("hex").slice(0, 12);
}
function folderKey(pluginRoot2, os) {
  return rootKey(os === "win32" ? pluginRoot2.toLowerCase() : pluginRoot2);
}
var SOCKET_MAX = 100;
function socketPath(pluginRoot2, os = process.platform, home = (0, import_node_os.homedir)(), uid = process.getuid?.()) {
  const key = folderKey(pluginRoot2, os);
  if (os === "win32") return `\\\\.\\pipe\\orca-ensemble-${key}`;
  const own = import_node_path.posix.join(home, ".orca-ensemble", `${key}.sock`);
  return Buffer.byteLength(own) <= SOCKET_MAX ? own : `/tmp/orca-ensemble-${uid ?? "user"}/${key}.sock`;
}
function socketOwner(path, uid = process.getuid?.()) {
  if (path.startsWith("\\\\")) return "own";
  try {
    const stat = (0, import_node_fs.lstatSync)(path);
    if (!stat.isSocket()) return "none";
    return uid === void 0 || stat.uid === uid ? "own" : "foreign";
  } catch {
    return "none";
  }
}
function connectionDenied(error) {
  return error?.code === "EPERM" || error?.code === "EACCES";
}
function deniedMessage(command, code) {
  return `${command}: this shell is not allowed to connect to the Ensemble plugin (${code} on its socket), so nothing was sent. The plugin itself may be running. The agent's sandbox is the likely cause: run this command outside the sandbox (ask the user to approve it), or start the agent with full access.`;
}
function currentFile(home = (0, import_node_os.homedir)()) {
  return (0, import_node_path.join)(home, ".orca-ensemble", "current.json");
}
function runningSocket(home = (0, import_node_os.homedir)()) {
  try {
    const written = JSON.parse((0, import_node_fs.readFileSync)(currentFile(home), "utf8"));
    return typeof written.socket === "string" ? written.socket : null;
  } catch {
    return null;
  }
}

// src/cli/orca-ensemble.ts
function pluginRoot() {
  try {
    return (0, import_node_fs2.realpathSync)((0, import_node_path2.join)((0, import_node_path2.dirname)((0, import_node_fs2.realpathSync)(process.argv[1] ?? __filename)), ".."));
  } catch {
    return null;
  }
}
function socketsOf(named) {
  const root = pluginRoot();
  const current = runningSocket();
  return [...new Set([named, process.env.ORCA_ENSEMBLE_SOCKET, root ? socketPath(root) : null, current].filter((path) => !!path))];
}
async function reach(paths, request, timeoutMs) {
  let denied = null;
  for (const path of paths) {
    const owner = socketOwner(path);
    if (owner === "foreign") process.stderr.write(`orca-ensemble: ${path} belongs to another user; not using it.
`);
    if (owner !== "own") continue;
    const answer = await send(path, request, timeoutMs);
    if (typeof answer === "object" && "denied" in answer) denied = answer;
    else if (answer !== "unreachable") return answer;
  }
  return denied ?? "unreachable";
}
function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => text += chunk);
    process.stdin.on("end", () => resolve(text));
    process.stdin.on("error", () => resolve(text));
  });
}
function send(path, request, timeoutMs) {
  return new Promise((resolve) => {
    const socket = (0, import_node_net.connect)(path);
    let buffer = "";
    let connected = false;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setEncoding("utf8");
    socket.setTimeout(timeoutMs, () => finish("dropped"));
    socket.on("connect", () => {
      connected = true;
      socket.write(`${JSON.stringify(request)}
`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      try {
        finish(JSON.parse(buffer.slice(0, end)));
      } catch {
        finish({ text: "The plugin sent an answer that is not JSON.", isError: true });
      }
    });
    socket.on("error", (error) => finish(connected ? "dropped" : connectionDenied(error) ? { denied: String(error.code) } : "unreachable"));
    socket.on("close", () => finish(connected ? "dropped" : "unreachable"));
  });
}
async function main() {
  const argv = process.argv.slice(2);
  const json = argv.includes("--json");
  let named;
  const args = [];
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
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
  const dash = args.indexOf("-");
  if (dash >= 0) args.splice(dash, 1, (await readStdin()).trim());
  const paths = socketsOf(named);
  const valueOf = (flag) => {
    const at = args.indexOf(flag);
    return at >= 0 ? Number(args[at + 1]) : Number.NaN;
  };
  const asked = Number.isFinite(valueOf("--timeout")) ? valueOf("--timeout") : valueOf("--wait");
  const timeoutMs = ((Number.isFinite(asked) && asked > 0 ? asked : 540) + 120) * 1e3;
  const request = { command, input: { args }, terminalId: null, workspaceId: null, userDataPath: process.env.ORCA_USER_DATA_PATH ?? null, cwd: process.cwd(), client: true };
  const answer = await reach(paths, request, timeoutMs);
  if (answer === "unreachable") {
    const message = "orca-ensemble: Orca with the Ensemble plugin is not running (open Orca and enable the plugin in Settings → Plugins).";
    process.stderr.write(json ? `${JSON.stringify({ ok: false, error: message })}
` : `${message}
`);
    return 2;
  }
  if (typeof answer === "object" && "denied" in answer) {
    const message = deniedMessage("orca-ensemble", answer.denied);
    process.stderr.write(json ? `${JSON.stringify({ ok: false, error: message })}
` : `${message}
`);
    return 2;
  }
  if (answer === "dropped") {
    const message = `orca-ensemble: the plugin stopped answering during "${command}" (Orca may have reloaded it). Check with \`orca-ensemble sessions\` before trying again.`;
    process.stderr.write(json ? `${JSON.stringify({ ok: false, error: message })}
` : `${message}
`);
    return 3;
  }
  if (json) process.stdout.write(`${JSON.stringify({ ok: !answer.isError, ...answer.data ?? { text: answer.text } }, null, 2)}
`);
  else (answer.isError ? process.stderr : process.stdout).write(answer.text.endsWith("\n") ? answer.text : `${answer.text}
`);
  return answer.isError ? 1 : 0;
}
main().then(
  (code) => process.exit(code),
  (error) => {
    process.stderr.write(`orca-ensemble: ${String(error)}
`);
    process.exit(1);
  }
);
