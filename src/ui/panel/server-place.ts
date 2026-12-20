// On a headless Orca server nothing has the focus, so the panel (shown in a browser tab, or beside a bot's chat in a
// paired desktop's window) has the user pick the
// project that the Start and Teams tabs work on, in place of the focused workspace.
import type { AppState } from "../../shared/views";

/** The project to work on: the one picked, else the only one there is; null while the user has to pick. */
export function pickedProject(state: AppState, picked: string | null): AppState["projects"][number] | null {
  return state.projects.find((project) => project.path === picked) ?? (state.projects.length === 1 ? state.projects[0]! : null);
}

/** The state as if the picked project's checkout had the focus. Off a server, the state as it is. */
export function atProject(state: AppState, picked: string | null): AppState {
  if (!state.server) return state;
  // A paired desktop shows this panel and has one of the server's workspaces open: that one, with the editor there.
  if (state.viewer && state.focused) return { ...state, server: null };
  const project = pickedProject(state, picked);
  if (!project) return { ...state, focused: null };
  return {
    ...state,
    focused: { workspaceId: null, name: project.name, branch: "", path: project.path, projectId: project.id, projectPath: project.path, projectName: project.name, projectKind: project.kind, hostId: null, place: "workspace", bot: null, agents: [] },
  };
}
