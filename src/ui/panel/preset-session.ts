// The document session behind a preset opened in the team editor from the panel. The editor's document is the plugin's
// storage instead of a file: edits are written back after a pause, and `flush` writes now.
import type { Preset, Team } from "../../shared/team";
import { call } from "../orca";
import { toDraft, type Draft, type TeamDraft } from "../team/draft";
import type { DocSession } from "../team/doc";

/** How a preset is written: its id and the team to store. Rejects with the problems to show. */
export type PresetWriter = (id: string, team: TeamDraft) => Promise<void>;

const draftOf = (team: Team): Draft => ({ kind: "team", team: toDraft(team as unknown as Record<string, unknown>).team });

/** The writer the panel uses: the worker validates the team and keeps the preset's id. */
const writePreset: PresetWriter = async (id, team) => {
  const result = await call("updatePreset", { id, team });
  if (!result.ok) throw new Error(result.errors.join("; "));
};

/** A preset as an editor session. `write` and `delayMs` are for tests; the panel uses the worker and 500 ms. */
export function presetSession(preset: Preset, write: PresetWriter = writePreset, delayMs = 500): DocSession {
  // The origin stays with copies made from this preset, not with the preset itself.
  return teamSession(preset.team, ({ preset: _origin, ...team }) => write(preset.id, team), delayMs);
}

/** A team as an editor session that `write` stores: edits after a pause, `flush` now. */
export function teamSession(team: Team, write: (team: TeamDraft) => Promise<void>, delayMs = 500): DocSession {
  let value = draftOf(team);
  let saved = JSON.stringify(value);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let queue: Promise<void> = Promise.resolve();

  const save = (): Promise<void> => {
    const current = value;
    if (current.kind !== "team" || JSON.stringify(current) === saved) return Promise.resolve();
    const attempt = queue.then(async () => {
      await write(current.team);
      if (current === value) saved = JSON.stringify(current);
    });
    queue = attempt.catch(() => undefined);
    return attempt;
  };

  return {
    get value() {
      return value;
    },
    readOnly: false,
    change(next) {
      value = next;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void save().catch(() => undefined);
      }, delayMs);
    },
    async flush() {
      if (timer) clearTimeout(timer);
      timer = null;
      await save();
    },
    onReplace() {
      return { dispose() {} };
    },
  };
}
