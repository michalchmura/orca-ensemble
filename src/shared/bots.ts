// Orca bots. A bot's chat runs in its home folder (`~/.orca/bots/<folder>`, a folder workspace in Orca's hidden Bots
// group): SOUL.md, MEMORY.md and memory/, its notes and nothing else. Ensemble never writes team files or run links
// there and never starts a lead there; a bot runs a team in a project's workspace instead (`orca-ensemble start`).

/** Whether a path is inside an Orca bots root (`…/.orca/bots`, or a profile's `…/bots` beside it). */
export function isBotHomePath(path: string | null | undefined): boolean {
  if (!path) return false;
  return /(^|[\\/])\.orca[\\/]bots([\\/]|$)/.test(path);
}

/** Why the plugin won't put a team in a bot's home. */
export const BOT_HOME_MESSAGE =
  "This folder is an Orca bot's home: it holds the bot's notes only, so Ensemble doesn't put team files there or start a lead in it. Run the team in a project instead: `orca-ensemble start <project path> --worktree <name> \"<request>\"` (`orca-ensemble projects` lists them).";

export class BotHomeError extends Error {
  constructor() {
    super(BOT_HOME_MESSAGE);
    this.name = "BotHomeError";
  }
}

/** A bot as `orca bot list --json` lists it: `on` names the paired computer it runs on, null for this one. */
export interface BotListing {
  id: string;
  name: string;
  on: string | null;
}

/** The bots of an `orca bot list --json` result: this Orca's own, then those of paired computers (`clients`, servers). */
export function botListings(result: unknown): BotListing[] {
  const out: BotListing[] = [];
  const take = (rows: unknown, on: string | null) => {
    if (!Array.isArray(rows)) return;
    for (const row of rows as { id?: unknown; name?: unknown }[]) {
      if (row && typeof row.id === "string" && typeof row.name === "string") out.push({ id: row.id, name: row.name, on });
    }
  };
  if (!result || typeof result !== "object") return out;
  const record = result as Record<string, unknown>;
  take(record.bots, null);
  for (const [key, value] of Object.entries(record)) {
    if (key === "bots" || !Array.isArray(value)) continue;
    for (const entry of value as { name?: unknown; bots?: unknown }[]) {
      if (entry && Array.isArray(entry.bots)) take(entry.bots, typeof entry.name === "string" ? entry.name : "another computer");
    }
  }
  return out;
}
