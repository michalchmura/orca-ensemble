// Wrapper around the team Editor for making a one-off, in-memory team override from the Start tab.
import { useMemo } from "react";
import type { Team } from "../../shared/team";
import { Editor } from "../team/Editor";
import { createOverrideSession, isTeamModified } from "./override-session";

export interface OverrideEditorProps {
  baseTeam: Team;
  initialTeam: Team;
  templateLabel: string;
  onApply(next: Team | null): void;
  onCancel(): void;
}

export function OverrideEditor({ baseTeam, initialTeam, templateLabel, onApply, onCancel }: OverrideEditorProps) {
  const session = useMemo(() => createOverrideSession(initialTeam), [initialTeam]);
  return (
    <Editor
      session={session}
      variant="override"
      overrideLabel={templateLabel}
      onBack={onCancel}
      onReset={() => onApply(null)}
      onApply={(validTeam) => onApply(isTeamModified(baseTeam, validTeam) ? validTeam : null)}
    />
  );
}
