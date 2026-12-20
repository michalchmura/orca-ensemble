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

**Nothing is written unless the workspace is shown to be here.** Everything that writes to a workspace or starts agents in
it (`start`, `adopt`, `planTeam`, `createTeam`, `saveTeam`, `openReport`) first asks `OrcaAdapter.placeOf`:

| What is known | Answer |
| --- | --- |
| Orca lists the workspace (or its project) as `local`, and its folder is on this disk | `own`: goes on, no server is asked |
| Orca lists it on `ssh:…` or `runtime:…` | `other`: refused, naming the host |
| Orca's lists don't have it, and a paired server does | `other`: refused, naming the server |
| Orca's lists don't have it, its folder is here, and every paired server answered that it isn't theirs (or there is none) | `own`: a local workspace the lists briefly miss |
| Anything else: no such folder here, or a server that didn't answer | `unknown`: refused, saying why |

The writers themselves (`makeInside` in `src/worker/teams.ts`) also never make a workspace's own folder, only folders
inside one that exists. The same path can be a workspace here and one on a server: a lookup that carries the workspace id
(`adopt`, the focus, the hooks) tells them apart; by path alone, the local one is meant.

The launch hook leaves an agent's launch alone when the lists name another host (as for WSL). It writes nothing and has
two seconds, so it asks no server. `@team` makes an agent a lead only where the workspace's folder is on this disk.

**Why a paired server's workspace slipped through before (nq.1, nq.2).** In Orca 1.4.315:

- `workspace.readContext` describes a focused workspace of a paired server from the rows the desktop holds of that server
  (`resolveRemoteWorkspaceContext`, `MobileRelayHostCatalog.workspaceContext`). It gives the id and path the workspace
  has *there*, `<repoId>::/home/me/repo` (or `folder:<id>`, without a path, for a bot's home), and no host.
- `workspace.list` and `project.list` read the desktop's own catalog (`worktree.list`, `repo.list`), which doesn't have
  that server's workspaces.

So the guard found no row, and "not listed" counted as "local": the Mac ran `mkdir /home/…` itself.

**Which servers there are** comes from Orca's CLI: `orca environment list`, then `orca worktree ps --environment <id>` for
each (`src/worker/servers.ts`). `worktree ps` without `--environment` is no substitute: its `omittedHostIds` can be empty
although a server is paired.

## The server's Ensemble in Orca's window

With the fork's Orca app on the Mac and the fork's server (both with
[patch 0006](https://github.com/michalchmura/orca#server-plugin-panels-in-the-window)) and Ensemble on both, the
[MC] Ensemble tab shows the server's own Ensemble while one of the server's workspaces or bots has the focus. There is no
terminal tab, link or browser.

- Session, Start and Teams work on the focused workspace and its project. Beside a bot's chat, whose home holds notes
  only, a **Project** menu picks one, and team files are edited in the panel.
- Team files and full run reports open as tabs in the main area, for the workspace that is open there. Starting a team in
  that workspace, or clicking its lead or a member, brings up its tab. A start in a new worktree leaves you where you are.
- Everything runs in the server's worker with the permissions approved on the server.

How it works: the frames carry `<meta name="orca-paired-server" content="1">` (`build.mjs`). Orca then loads them from the
server and puts the workspace that window shows in each request's `panel.viewer`, which `state` uses as the focus
(`src/worker/api.ts`). The worker has no window, so it answers with `show`, and the panel passes that to Orca
(`call` in `src/ui/orca.ts`).

When the server can't supply its panel, Orca says why above the Mac's own panel, which then works as described next.

## A paired server's workspace in the panel

This is what the official Orca app shows, and the fork's app for a server without patch 0006. On the Mac, the panel names
the server and offers **Open Ensemble on &lt;server&gt;**. The button:

1. checks that the server has Ensemble and can show its panel (`orca plugin list` and `orca plugin open`, with
   `--environment`), and otherwise says what is missing and which command installs it;
2. opens a terminal tab in that workspace on the server that runs `orca plugin open michalchmura.ensemble`, which prints a
   single-use link.

Cmd/Ctrl-click the link within 2 minutes and press **Open panel**. The notice also shows the command, to run by hand.

**Why the button doesn't open the browser itself.** The link is to the server's loopback address
(`http://127.0.0.1:<port>`). Orca's window forwards that port to the Mac when the link is clicked in a terminal of that
server. Neither Orca's CLI nor its plugin API can forward a port, so the plugin would open a link that leads nowhere.

The Mac can run the official Orca app. The server needs the `orca-server` build from
[michalchmura/orca](https://github.com/michalchmura/orca/releases), v1.4.314-nq.3 or later: plugins on a headless server
(stablyai/orca#54680) and the panel link are that fork's patches 0001 and 0003.

## Ensemble on a server

A headless Orca server (`orca serve`, orcad) hosts the plugin itself. Its worker runs next to the server's workspaces and
agents, and the server reports those as `local` (host ids are relative to the serving Orca), so the guard lets them
through with no special case.

A server has no window, so nothing has the focus and there are no editors. There the panel instead:

- has a **Project** menu; Start and Teams work on the project picked, in its main checkout or a new worktree;
- opens team files in its own team editor, which writes the file when you edit;
- leaves out "Make a running agent the lead" and "Open full report" (the Session tab shows the run).

Shown in a paired desktop's window, it follows that window's workspace instead (above).

## What still does not work

- **Plain SSH workspaces stay refused.** An `ssh:` workspace is driven by the desktop over SSH, with no Orca server and
  no plugin host on the remote machine. To run teams there, run `orca serve` on that machine with the build above,
  install Ensemble on it, and pair the desktop with it.
- **Presets are per machine.** They live in each plugin's own storage, so the desktop's are not on the server.
- **While a paired server doesn't answer**, a local workspace that Orca's lists miss at that moment is refused too, since
  it can't be told from the server's. Listed local workspaces are not affected.
- A team file with errors can't be repaired in the server's panel; it shows the first error.
- `editor.open`, status bar items and notifications have no window on a server.

## Verification status

- Unit tests (`tests/remote-host.test.ts`): the guard on every write path with the response shapes of Orca 1.4.315, the
  panel's state, the button's steps and the hooks.
- Two headless servers on one Linux box, one paired with the other: refusal, the server not answering, the terminal with
  the link, and the server's panel driven in a browser (pick a project, create and edit a team).
- The fork's Electron app on Linux, paired with a throwaway fork server: the panel, the team editor and the run report in
  the window, a delegation run on Claude Haiku from start to report, a bot's chat, a dropped connection, and a server with
  another version, without the plugin, with an older plugin, and with Orca 1.4.315-nq.2 (where the button still works).
- Only a Mac can show: that Orca brings the server's new terminal tab to the front, and that Cmd-clicking the link
  forwards the port.
