// A team file opened in the team editor from the panel, where Orca has no editor to open it in (an Orca server).
import { useMemo } from "react";
import type { Team } from "../../shared/team";
import { call } from "../orca";
import { Editor } from "../team/Editor";
import { teamSession } from "./preset-session";

export interface EditedFile {
  root: string;
  file: string;
  team: Team;
}

export function FileEditor({ edited, onClose }: { edited: EditedFile; onClose(): void }) {
  const { root, file } = edited;
  const session = useMemo(() => teamSession(edited.team, async (team) => void (await call("saveTeam", { root, file, team: team as unknown as Team }))), [root, file]);
  return <Editor session={session} projectPath={root} onBack={onClose} />;
}
