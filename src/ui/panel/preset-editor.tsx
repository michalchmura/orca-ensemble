// A preset opened in the team editor from the panel, with the panel's session over the plugin's storage.
import { useMemo } from "react";
import type { Preset } from "../../shared/team";
import { Editor } from "../team/Editor";
import { presetSession } from "./preset-session";

export function PresetEditor({ preset, projectPath, onClose }: { preset: Preset; projectPath?: string; onClose(): void }) {
  const session = useMemo(() => presetSession(preset), [preset.id]);
  return <Editor session={session} variant="preset" projectPath={projectPath} onBack={onClose} />;
}
