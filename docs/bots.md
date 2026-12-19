# Ensemble and Orca bots

## What the panel showed, and why

A bot's chat focuses the bot's home: a folder workspace (`folder:<id>`) in Orca's hidden Bots group, at
`~/.orca/bots/<folder>` on the computer the bot runs on. Orca leaves that group out of `workspace.list` and
`project.list`, so for a bot chat `workspace.readContext` gave the plugin a workspace id and the bot's name, but no
folder. The worker then had `path: null`, and `hostOf` (which counts an unlisted workspace as local) said nothing, so the
panel kept Start and Teams and drew the Teams tab's heading ("Teams in <bot>") with no list, no Create and no Plan.
When the bot runs on a paired server, the desktop's plugin also can't reach its files at all.

## What the plugin does now

- **Explicit state.** `state.focused.place` is `workspace`, `bot` or `unknown`. `bot` when the focused folder is under a
  bots root (`…/.orca/bots/…`), or when no folder comes back and `orca bot list` has a bot of that name (with the paired
  computer it runs on, when it lists one). `unknown` when no folder comes back and no bot matches (a paired server's
  workspace, a hidden folder). For both the panel hides Start and Teams and says why; for a bot it shows the command the
  bot runs.
- **No teams in a bot's home.** `start`, `adopt`, `planTeam`, `createTeam` and `saveTeam` refuse any path under a bots
  root before touching it. A bot's home is for notes; repo files (`.agents/teams`, run links) never go there.
- **Bots start teams with `orca-ensemble`**, on the computer the bot runs on, served by that computer's Ensemble:
  `orca-ensemble start <project path> --worktree <name> "<request>"`. The project is one Orca knows (`orca-ensemble
  projects`); `--worktree` keeps the work off the main checkout. With no team file, no preset and no "Default team"
  setting, `start` runs the built-in default team (a Claude lead that picks the mode) instead of failing, and writes
  no team file.
- **The command is there for bots.** The worker installs `~/.local/bin/orca-ensemble` when it starts (unless another
  program owns that path), as it already did for `agent-team`: a headless server has no command palette to run
  "Install the orca-ensemble command". It also takes `~/.orca-ensemble/current.json` and the `agent-team` shim back
  when they name a plugin process that is gone (another copy run from a test folder left them pointing at a dead socket).
- **A skill for bots.** `orca-ensemble skill` prints [skills/ensemble/SKILL.md](../skills/ensemble/SKILL.md). Put it in the
  bot's own skills folder; the plugin never writes into bot homes.

## Steps for the owner

On the computer the bot runs on (for "Dev setup & random", the Orca server it lives on):

1. Have Ensemble 0.5.28-nq.2 or later installed and enabled there (`orca plugin list`).
2. Give the bot the skill once, from its chat or a shell:
   `mkdir -p ~/.orca/bots/<folder>/skills/ensemble && orca-ensemble skill > ~/.orca/bots/<folder>/skills/ensemble/SKILL.md`
3. Ask the bot in its chat, naming the project: "Run an Ensemble team in <project> to <request>". It runs
   `orca-ensemble start <project> --worktree <name> "<request>"`, relays the lead's questions, confirms the brief once you
   agree, and reports with `orca-ensemble report <lead>`.
4. To watch the team, focus the new worktree in Orca: the Ensemble panel there shows the session (on a desktop whose
   plugin runs beside that workspace; a server-hosted copy has no panel yet).

## Not done

- The panel can't start a team for a bot on another computer: the desktop's copy can't reach that computer's files or
  agents. Ask the bot instead.
- The browser-tab panel route (`orca plugin open` on an Orca server build that serves panels) is not used: a server's
  `workspace.readContext` has no focused workspace, so that panel can't tell which bot is asking.
