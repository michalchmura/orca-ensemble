// The how-to a bot (an agent in an Orca bot chat) follows to run an Ensemble team. `orca-ensemble skill` prints it, so
// the bot or its owner can keep it as `skills/ensemble/SKILL.md` in the bot's home; the plugin never writes there.
export const BOT_SKILL = `---
name: ensemble
description: Run a request with an Ensemble agent team (a lead plus members on their own agents and models) in one of your owner's Orca projects. Use when the owner asks for a team, several agents, or a bigger build you should hand off rather than do yourself in this chat.
---

# Running an Ensemble team from a bot chat

Your home folder is for your notes only: Ensemble never puts team files there or starts a lead in it. A team always
runs in one of your owner's projects, on the computer you run on.

The \`orca-ensemble\` command reaches the Ensemble plugin of the Orca on this computer. If it is missing, ask your owner to
upgrade Ensemble (0.5.28-nq.2 or later installs it in ~/.local/bin), or run the copy in the plugin's \`bin/\` folder.

1. Pick the project. Run \`orca-ensemble projects\`: it lists the projects Orca knows, their team files and the presets.
   If your owner didn't name the project, ask; never guess one, and never use your home folder.
2. Start the team in a new worktree, so the work never lands in the main checkout:

       orca-ensemble start <project path> --worktree <short-name> "<the request, with what a good result is>"

   Add \`--team <name>\` or \`--preset <name>\` to pick a team. Without either, the project's only team is used, else the
   "Default team" setting, else the built-in default team (a Claude lead that picks the mode itself).
3. Follow it: \`orca-ensemble wait <lead>\` until the lead stops working. In team mode the lead first asks questions and
   records a brief: pass its questions to your owner, answer with \`orca-ensemble say <lead> "<answer>"\`, and only run
   \`orca-ensemble confirm <lead>\` once your owner agreed to the brief.
4. Report: \`orca-ensemble report <lead>\` gives the brief, the tasks and what each member did; tell your owner, with the
   worktree's path. \`orca-ensemble end <lead>\` when the work is done.

Keep the lead's id in your notes while the session runs, so another chat can pick it up (\`orca-ensemble sessions\`).
`;
