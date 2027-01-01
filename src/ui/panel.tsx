// The Ensemble panel in Orca's right sidebar: the focused workspace's team session (mode, brief to confirm, members,
// the run's data flow and its components), starting a session, and the project's teams and presets.
import { createRoot } from "react-dom/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppState } from "../shared/views";
import { FocusNotice } from "./focus";
import { t } from "./i18n";
import { Button, Icon, Segmented, Spinner } from "./kit";
import { call, onChanged, orca } from "./orca";
import { SessionTab } from "./panel/session";
import { StartTab, type OverrideTarget } from "./panel/start";
import { FileEditor, type EditedFile } from "./panel/file-editor";
import { OtherHostNotice } from "./panel/other-host";
import { PresetEditor } from "./panel/preset-editor";
import { OverrideEditor } from "./panel/override-editor";
import { atProject, pickedProject } from "./panel/server-place";
import { TeamsTab } from "./panel/teams";
import { reloadTeamFiles } from "./panel/team-files";
import type { Preset, Team } from "../shared/team";

type Tab = "session" | "start" | "teams";

/** The app state from the worker, refreshed on its change posts, on focus moves and every few seconds. */
function useAppState(): { state: AppState | null; error: string | null; refresh(): void } {
  const [state, setState] = useState<AppState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  const again = useRef(false);
  const refresh = useCallback(() => {
    if (busy.current) {
      again.current = true;
      return;
    }
    busy.current = true;
    call("state", {} as never, 30_000)
      .then((next) => {
        setState(next);
        setError(null);
      })
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
      .finally(() => {
        busy.current = false;
        if (again.current) {
          again.current = false;
          refresh();
        }
      });
  }, []);
  useEffect(() => {
    refresh();
    const off = onChanged(() => refresh());
    const timer = setInterval(refresh, 5000);
    const focus = (() => {
      try {
        return orca().on("workspace.changed", () => refresh());
      } catch {
        return null;
      }
    })();
    return () => {
      off();
      clearInterval(timer);
      focus?.dispose();
    };
  }, [refresh]);
  return { state, error, refresh };
}

function App() {
  const { state: raw, error, refresh } = useAppState();
  // On an Orca server, the project picked stands in for the focused workspace.
  const [project, setProject] = useState<string | null>(null);
  const state = useMemo(() => (raw ? atProject(raw, project) : null), [raw, project]);
  const [tab, setTab] = useState<Tab>("session");
  const [selected, setSelected] = useState<string | null>(null);
  const [editingPreset, setEditingPreset] = useState<Preset | null>(null);
  const [editingFile, setEditingFile] = useState<EditedFile | null>(null);
  const [overrides, setOverrides] = useState<Record<string, Team>>({});
  const [editingOverride, setEditingOverride] = useState<OverrideTarget | null>(null);
  const focusedPath = state?.focused?.path ?? null;
  // A workspace on another host (SSH, a remote Orca server): teams can't start or be edited there from this plugin.
  const remote = state?.focused?.hostId ?? null;
  // A bot's chat (its home holds notes only) or a workspace whose folder Orca doesn't tell the plugin: no teams here either.
  const place = state?.focused ? (state.focused.place ?? "workspace") : "workspace";
  const blocked = !!remote || place !== "workspace";
  const shown: Tab = blocked ? "session" : tab;
  const here = useMemo(() => (state?.leads ?? []).filter((lead) => lead.path === focusedPath), [state, focusedPath]);
  // A workspace without a session opens on Start.
  const opened = useRef(false);
  useEffect(() => {
    if (!state || opened.current) return;
    opened.current = true;
    if (!here.length && !state.leads.some((lead) => !lead.ended) && !state.focused?.hostId && (state.focused?.place ?? "workspace") === "workspace") setTab("start");
  }, [state, here]);

  const resetOverride = useCallback((key: string) => {
    setOverrides((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const applyOverride = useCallback((key: string, next: Team | null) => {
    setOverrides((prev) => {
      if (next === null) {
        if (!(key in prev)) return prev;
        const copy = { ...prev };
        delete copy[key];
        return copy;
      }
      return { ...prev, [key]: next };
    });
    setEditingOverride(null);
  }, []);

  if (!state) {
    return (
      <div className="pad row">
        {error ? (
          <div className="stack">
            <span className="bad">{t("app.error", { error })}</span>
            <Button icon="refresh" onClick={refresh}>{t("app.retry")}</Button>
          </div>
        ) : (
          <>
            <Spinner />
            <span className="muted">{t("app.loading")}</span>
          </>
        )}
      </div>
    );
  }

  // A preset fills the panel while it is edited; leaving returns to the Teams tab with the saved list.
  if (editingPreset) {
    return <PresetEditor preset={editingPreset} projectPath={state.server ? state.focused?.path ?? undefined : undefined} onClose={() => { setEditingPreset(null); refresh(); }} />;
  }

  if (editingFile) {
    return <FileEditor edited={editingFile} onClose={() => { setEditingFile(null); refresh(); reloadTeamFiles(); }} />;
  }

  return (
    <>
      <FocusNotice />
      {editingOverride ? (
        <OverrideEditor
          baseTeam={editingOverride.baseTeam}
          initialTeam={editingOverride.initialTeam}
          templateLabel={editingOverride.label}
          onApply={(next) => applyOverride(editingOverride.key, next)}
          onCancel={() => setEditingOverride(null)}
        />
      ) : null}
      <div className="stack" style={{ "--gap": "0px", minHeight: "100vh", display: editingOverride ? "none" : undefined } as React.CSSProperties}>
      <div className="stick pad stack" style={{ "--gap": "10px", paddingBottom: 8, borderBottom: "1px solid var(--border)" } as React.CSSProperties}>
        <div className="row between">
          <div className="row">
            <span className="tile" style={{ "--tone": "var(--primary)" } as React.CSSProperties}><Icon name="users" /></span>
            <div className="stack" style={{ "--gap": "0px" } as React.CSSProperties}>
              <span className="h2">{t("app.title")}</span>
              {state.focused ? <span className="tiny muted ellipsis">{state.focused.projectName ? `${state.focused.projectName} · ` : ""}{state.focused.name}{state.focused.branch ? ` · ${state.focused.branch}` : ""}</span> : null}
            </div>
          </div>
          <Button icon="refresh" variant="ghost" size="sm" title={t("app.retry")} onClick={() => { refresh(); reloadTeamFiles(); }} />
        </div>
        {state.server ? (
          <label className="stack" style={{ "--gap": "4px" } as React.CSSProperties}>
            <span className="label">{t("app.server.project", { server: state.server })}</span>
            <select className="select" value={pickedProject(state, project)?.path ?? ""} onChange={(event) => setProject(event.target.value || null)}>
              <option value="">{t(state.projects.length ? "app.server.pick" : "app.server.noProjects")}</option>
              {state.projects.map((entry) => <option key={entry.id} value={entry.path}>{entry.name} · {entry.path}</option>)}
            </select>
          </label>
        ) : null}
        <Segmented<Tab>
          stretch
          value={shown}
          onChange={setTab}
          options={[
            { value: "session", label: <span className="row" style={{ "--gap": "5px", justifyContent: "center" } as React.CSSProperties}>{t("app.tabs.session")}{state.leads.some((lead) => lead.pendingBrief && !lead.pendingBrief.confirmed && !lead.ended) ? <span className="dot live" style={{ "--tone": "var(--c-brief)" } as React.CSSProperties} /> : null}</span> },
            ...(blocked ? [] : [{ value: "start" as const, label: t("app.tabs.start") }, { value: "teams" as const, label: t("app.tabs.teams") }]),
          ]}
        />
        {remote ? (
          <OtherHostNotice focused={state.focused!} />
        ) : place === "bot" ? (
          <div className="callout small stack" role="status" style={{ "--gap": "4px", "--tone": "var(--warn)" } as React.CSSProperties}>
            <span>{state.focused?.bot?.on ? t("app.botChatOn", { bot: state.focused.bot.name, on: state.focused.bot.on }) : t("app.botChat", { bot: state.focused?.bot?.name ?? state.focused?.name ?? "" })}</span>
            <span className="mono tiny">orca-ensemble start &lt;project&gt; --worktree &lt;name&gt; "&lt;request&gt;"</span>
          </div>
        ) : place === "unknown" ? (
          <div className="callout small" role="status" style={{ "--tone": "var(--warn)" } as React.CSSProperties}>
            {state.focused?.silent?.length ? t("app.server.silent", { name: state.focused.name, server: state.focused.silent.join(", ") }) : t("app.unknownPlace", { name: state.focused?.name ?? "" })}
          </div>
        ) : null}
        {state.pluginReady.problems.length ? (
          <div className="callout small" style={{ "--tone": "var(--bad)" } as React.CSSProperties}>
            <div className="strong">{t("app.problems")}</div>
            {state.pluginReady.problems.map((problem) => <div key={problem}>{problem}</div>)}
          </div>
        ) : null}
      </div>
      <div className="pad">
        {shown === "session" ? <SessionTab state={state} selected={selected} onSelect={setSelected} onStart={blocked ? null : () => setTab("start")} refresh={refresh} /> : null}
        {shown === "start" ? (
          <StartTab
            state={state}
            overrides={overrides}
            onEditOverride={setEditingOverride}
            onResetOverride={resetOverride}
            onStarted={(terminalId) => { setSelected(terminalId); setTab("session"); refresh(); }}
          />
        ) : null}
        {shown === "teams" ? <TeamsTab state={state} refresh={refresh} onEditPreset={setEditingPreset} onEditFile={setEditingFile} /> : null}
      </div>
      </div>
    </>
  );
}

const theme = () => {
  try {
    orca().on("theme", ({ colorScheme }: { colorScheme: string }) => {
      document.documentElement.classList.toggle("light", colorScheme === "light");
      document.documentElement.classList.toggle("dark", colorScheme !== "light");
    });
  } catch {
    // Older frames set the class themselves.
  }
};
theme();
createRoot(document.getElementById("root")!).render(<App />);
