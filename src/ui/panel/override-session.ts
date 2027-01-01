// Pure in-memory document session for editing a temporary team override from the Start tab.
// Edits never touch project team files or stored presets.
import type { Team } from "../../shared/team";
import type { StartInput } from "../../shared/views";
import type { DocSession } from "../team/doc";
import { toDraft, type Draft } from "../team/draft";

/** Recursively canonicalizes a value by sorting object keys and omitting undefined properties. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonicalize(entry);
    }
    return out;
  }
  return value;
}

/** Returns true when two team configs differ after normalizing key order and undefined fields. */
export function isTeamModified(base: Team, next: Team): boolean {
  return JSON.stringify(canonicalize(base)) !== JSON.stringify(canonicalize(next));
}

/** Resolves the team source passed to start/adopt: uses a cloned inline override when present. */
export function resolveStartTeamSource(source: StartInput["team"], override?: Team): StartInput["team"] {
  if (override) return { kind: "inline", team: structuredClone(override) };
  return source;
}

/** Creates an in-memory DocSession for temporary override editing without persisting anything. */
export function createOverrideSession(initial: Team): DocSession {
  const initialDraft: Draft = {
    kind: "team",
    team: toDraft(structuredClone(initial) as unknown as Record<string, unknown>).team,
  };
  let value: Draft = initialDraft;

  return {
    get value() {
      return value;
    },
    readOnly: false,
    change(next) {
      value = next;
    },
    async flush() {
      // No-op: temporary overrides live only in memory.
    },
    onReplace() {
      return { dispose() {} };
    },
  };
}
