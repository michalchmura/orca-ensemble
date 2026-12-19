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

/** Why the plugin won't run a team in a workspace on another host. */
export function otherHostMessage(hostId: string): string {
  return `Ensemble runs teams only in workspaces on the machine it runs on, and this workspace is on ${hostLabel(hostId)}. From here the plugin can't write its team files or reach its agents there. Open a local workspace, or run Ensemble on that host itself (an Orca server that hosts plugins).`;
}

/** The error the panel and the CLI get for a workspace on another host. */
export class OtherHostError extends Error {
  constructor(readonly hostId: string) {
    super(otherHostMessage(hostId));
    this.name = "OtherHostError";
  }
}
