// Orca execution hosts. Orca names where a project or workspace runs relative to the Orca process that serves the plugin:
// `local` is that machine, `ssh:<target>` an SSH host it reaches, `runtime:<environment>` a remote Orca server. The plugin
// worker runs beside that Orca process, so it can read a workspace's files, write its team files and be reached by its
// agents only when the workspace is `local`. On a desktop that is the desktop's own folders; when a headless Orca server
// hosts the plugin (stablyai/orca#54680), it is the server's folders, which that server also calls `local`.

export const LOCAL_HOST = "local";

/** Whether a host id names the machine the plugin runs on. No host id (Orca's older rows) is taken as local. */
export function isOwnHost(hostId: string | null | undefined): boolean {
  const id = hostId?.trim();
  return !id || id === LOCAL_HOST;
}

/** A host id for people: `ssh:box` is "the SSH host box", `runtime:env` "the remote Orca server env". */
export function hostLabel(hostId: string): string {
  const at = hostId.indexOf(":");
  const kind = at < 0 ? hostId : hostId.slice(0, at);
  const name = at < 0 ? "" : hostId.slice(at + 1);
  if (kind === "ssh") return name ? `the SSH host ${name}` : "an SSH host";
  if (kind === "runtime") return name ? `the remote Orca server ${name}` : "a remote Orca server";
  return `the host ${hostId}`;
}

/** An argument as a POSIX shell takes it, for commands shown to people. */
export const shellQuote = (value: string): string => (/^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`);

/** Why the plugin won't run a team in a workspace on another host; `server` is the paired server's name, when known. */
export function otherHostMessage(hostId: string, server?: string | null): string {
  const where = server ? `the paired Orca server ${server}` : hostLabel(hostId);
  const next = hostId.startsWith("runtime:")
    ? `Use the Ensemble on that server instead: run \`orca plugin open michalchmura.ensemble\` in a terminal of this workspace and Cmd/Ctrl-click the link it prints.`
    : "Open a local workspace, or run Ensemble on that host itself (an Orca server that hosts plugins).";
  return `Ensemble runs teams only in workspaces on the machine it runs on, and this workspace is on ${where}. From here the plugin can't write its team files or reach its agents there. ${next}`;
}

/** The error the panel and the CLI get for a workspace on another host. */
export class OtherHostError extends Error {
  constructor(readonly hostId: string, server?: string | null) {
    super(otherHostMessage(hostId, server));
    this.name = "OtherHostError";
  }
}

/** The error for a workspace that nothing shows to be on the plugin's own machine; nothing is made or written there. */
export class UnknownHostError extends Error {
  constructor(path: string | null | undefined, silent: readonly string[] = []) {
    const why = silent.length
      ? `Orca doesn't list it as a workspace of this computer, and ${silent.map((name) => `the paired Orca server ${name}`).join(" and ")} didn't answer, so it may be there. Try again when the server is reachable.`
      : "that folder is not on this computer. It may be on another computer Orca is paired with, or it was moved or deleted.";
    super(`Ensemble can't tell that ${path || "this workspace"} is on the machine it runs on, so it wrote nothing: ${why}`);
    this.name = "UnknownHostError";
  }
}
