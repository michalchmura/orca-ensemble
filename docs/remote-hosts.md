# Ensemble and remote hosts

Upstream issue: [DueGin/orca-ensemble#50](https://github.com/DueGin/orca-ensemble/issues/50).

## Why remote workspaces failed

Ensemble is a `trusted-worker` plugin. Its worker is a Node process that runs beside the Orca process that loaded it,
and it works with the file system and sockets of that machine:

- It writes team files (`.agents/teams/*.team.json`), run report links and `.agents/.gitignore` into the workspace
  folder with `fs.mkdir`/`fs.writeFile` (`src/worker/teams.ts`, `src/worker/api.ts`).
- Agents reach it through the `agent-team` command, which talks to a Unix socket (a named pipe on Windows) the worker
  listens on (`src/worker/listen.ts`). The launch hook puts the plugin's `bin/` folder on the agent's `PATH` and the
  socket path in its environment.

Orca names where each project and workspace runs, relative to the Orca process that serves the plugin: `local`,
`ssh:<target>` or `runtime:<environment>`. On a desktop, an SSH workspace's path (for example `/home/me/repo`) is a
path on the remote machine. The desktop worker tried to create `/home/me/repo/.agents/teams` on the desktop's own disk:
on macOS `/home` is an autofs mount point, so `mkdir` failed with `ENOTSUP`. Had it got that far, the launch hook would
also have given the remote agent a desktop `PATH` entry and a desktop socket path, neither of which exists there.

## What this fork does

**Host guard.** Every entry that writes to a workspace or starts agents in it (`start`, `adopt`, `planTeam`,
`createTeam`, `saveTeam`) first asks Orca which host the workspace is on (`OrcaAdapter.hostOf`: the workspace row's
`hostId` from `workspace.list`, else its project's from `project.list`). On a host other than `local` it throws
`OtherHostError` with a message that names the host, instead of reaching the file system. The panel shows that message
for a focused remote workspace and hides the Start and Teams tabs there; remote projects are left off its project list.
The launch hooks leave a remote agent's launch exactly as it is (as they already did for WSL), and `@team` in a remote
agent is not taken as a team start.

When the same path is both a local workspace and one on an SSH host (two Linux machines with `/home/me/repo`), a
lookup by path alone counts it as local; lookups that carry the workspace id (`adopt`, the hooks) tell them apart.
A failed or empty lookup counts as local, so nothing changes for local workspaces or for Orca builds that don't report
hosts.

**Remote support where the plugin runs on the workspace's host.** With
[stablyai/orca#54680](https://github.com/stablyai/orca/pull/54680), a headless Orca server (`orca serve`, orcad) hosts
plugins itself. Its worker runs on the server, next to the server's workspaces and agents, and the server reports those
workspaces as `local` (host ids are relative to the serving Orca). So the same guard lets them through with no special
case: team files are written on the server's disk, the socket is on the server, and the agents the server launches get
`agent-team` from the server's copy of the plugin. `tests/remote-host.test.ts` covers both sides: an `ssh:`/`runtime:`
workspace is refused before any folder is made, and a `local` (or host-less) one works as before.

## What still does not work

- **No panel or editors for a server-hosted plugin.** Orca draws panels and custom editors only for the desktop's own
  plugins (#54680 says so under "Not in this PR"; stablyai/orca#52269 tracks it). On a server, Ensemble runs without its
  dashboard, team editor and run report. What works there: `@team` as the first prompt of a terminal agent, `agent-team`
  inside the team's agents, and the `orca-ensemble` command on the server.
- **Team files have to be written by hand** (or by the planner agent, through `@team`) on a server, since the team
  editor is a desktop custom editor. Presets live in the server plugin's own storage, separate from the desktop's.
- **Plain SSH workspaces stay refused.** An `ssh:` workspace is driven by the desktop over SSH, with no Orca server and
  no plugin host on the remote machine. To run teams there, run `orca serve` on that machine with a build that includes
  #54680, install Ensemble on it, and open the workspace through that server (a `runtime:` environment on the desktop,
  `local` on the server).
- **Desktop-only calls degrade on a server:** `workspace.readContext` has no focused workspace, `editor.open` has no
  editor (opening a run report returns "Orca could not open the run report."), and status bar items and notifications
  have no window. All of these are already caught and ignored.
- **`Ensemble: Install the orca-ensemble command`** is a command-palette command; on a server it has to be run through
  Orca's CLI plugin commands, if the server exposes them, or the shim written by hand.

## Verification status

- Unit tests: the guard, the panel state and the hooks (`tests/remote-host.test.ts`).
- Not verified end to end: a real SSH workspace from a macOS desktop, and a headless orcad built with #54680 hosting
  this plugin. The box this was written on runs a stock Orca whose `orca plugin list` answers
  `Plugin service is not available on this runtime`.
