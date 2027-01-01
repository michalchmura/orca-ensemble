// The Teams tab: the team files of the focused checkout (open one in the team editor, or create one) and the presets.
import { useEffect, useState, type CSSProperties } from "react";
import { runtimeLabel, teamTitle, type Preset, type Team } from "../../shared/team";
import type { AppState } from "../../shared/views";
import { focusAgent } from "../focus";
import { t } from "../i18n";
import { Badge, Button, Empty, Icon, Spinner } from "../kit";
import { call } from "../orca";
import { AgentModelPicker } from "../team/controls";
import type { EditedFile } from "./file-editor";
import { useTeamFiles, type TeamFileEntry } from "./team-files";

function Summary({ team }: { team: Team }) {
  return (
    <span className="tiny muted ellipsis">
      {t(`mode.${team.mode}`)} · {t("app.lead")} {runtimeLabel(team.lead)}
      {team.roles.length ? ` · ${t("app.teams.roles", { count: team.roles.length })}` : ""}
      {team.candidates.length ? ` · ${t("app.teams.candidates", { count: team.candidates.length })}` : ""}
    </span>
  );
}

export function TeamsTab({ state, refresh, onEditPreset, onEditFile }: { state: AppState; refresh(): void; onEditPreset(preset: Preset): void; onEditFile(edited: EditedFile): void }) {
  const focused = state.focused;
  const remote = !!focused?.hostId && focused.hostId !== "local";
  const root = remote ? null : focused?.path ?? null;
  const { files, reload: load } = useTeamFiles(root);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [goal, setGoal] = useState("");
  const [planName, setPlanName] = useState("");
  const [planAgent, setPlanAgent] = useState(state.settings.plannerAgent);
  const [planModel, setPlanModel] = useState(state.settings.plannerModel);
  const [planning, setPlanning] = useState(false);
  const [renaming, setRenaming] = useState<{ id: string; name: string; error: string | null } | null>(null);
  useEffect(load, [state.presets.length]);
  const rename = (id: string, value: string) => {
    void call("renamePreset", { id, name: value }).then((result) => {
      if (result.ok) {
        setRenaming(null);
        refresh();
      } else setRenaming({ id, name: value, error: result.error === "taken" ? t("app.teams.renameTaken", { name: value.trim() }) : t("app.teams.renameEmpty") });
    }, (reason: unknown) => setRenaming({ id, name: value, error: String(reason) }));
  };

  const open = (file: string, entries: TeamFileEntry[] = files ?? []) => {
    if (!root) return;
    // An Orca server has no editor: the panel edits the file itself.
    if (state.server) {
      const entry = entries.find((item) => item.file === file);
      if (entry?.team) onEditFile({ root, file, team: entry.team });
      else setError(entry?.errors[0] ?? null);
      return;
    }
    void call("openTeamFile", { root, file }).then((result) => setError(result.ok ? null : result.error ?? null));
  };
  const create = (presetId?: string, title?: string) => {
    if (!root) return;
    setBusy(true);
    void call("createTeam", { root, name: title ?? name, ...(presetId ? { presetId } : {}) })
      .then((result) => {
        setName("");
        setError(result.opened ? null : result.error ?? null);
        load();
        if (state.server) return call("teamFiles", { root }).then((entries) => open(result.file, entries));
      })
      .catch((reason: unknown) => setError(String(reason)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="stack" style={{ "--gap": "16px" } as CSSProperties}>
      <div className="stack" style={{ "--gap": "8px" } as CSSProperties}>
        <span className="h3">{state.focused?.name ? t("app.teams.projectTeams", { project: state.focused.projectName ?? state.focused.name }) : t(state.server ? "app.server.pickFirst" : "app.teams.noProject")}</span>
        {remote ? <div className="callout small" style={{ "--tone": "var(--bad)" } as CSSProperties}>{t("app.localOnly")}</div> : null}
        {remote || !root ? null : files === null ? <Spinner /> : files.length ? (
          <div className="stack" style={{ "--gap": "6px" } as CSSProperties}>
            {files.map((entry) => (
              <button key={entry.file} type="button" className="card click stack" style={{ "--gap": "3px", textAlign: "left" } as CSSProperties} onClick={() => open(entry.file)}>
                <div className="row between">
                  <span className="row" style={{ "--gap": "6px" } as CSSProperties}>
                    <Icon name="file-text" size={13} style={{ color: "var(--c-tasks)" }} />
                    <span className="strong ellipsis">{entry.title}</span>
                  </span>
                  {entry.errors.length ? <Badge tone="var(--bad)">{t("app.teams.invalid")}</Badge> : <Icon name="external" size={12} style={{ color: "var(--muted-fg)" }} />}
                </div>
                {entry.team ? <Summary team={entry.team} /> : <span className="tiny bad clamp2">{entry.errors[0]}</span>}
                <span className="tiny muted mono ellipsis">{entry.file}</span>
              </button>
            ))}
          </div>
        ) : (
          <Empty icon="file-text">{t("app.teams.none")}</Empty>
        )}
        {root ? (
          <div className="row">
            <input className="input" value={name} placeholder={t("app.teams.newName")} onChange={(event) => setName(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && name.trim()) create(); }} />
            <Button icon="plus" variant="primary" disabled={!name.trim() || busy} onClick={() => create()}>{t("app.teams.create")}</Button>
          </div>
        ) : null}
        {error ? <span className="tiny bad">{error}</span> : null}
      </div>

      {root ? (
        <div className="card inset stack" style={{ "--gap": "8px" } as CSSProperties}>
          <div className="row" style={{ "--gap": "6px" } as CSSProperties}>
            <span className="tile" style={{ "--tone": "var(--c-summary)" } as CSSProperties}><Icon name="sparkles" /></span>
            <span className="h3">{t("app.teams.plan")}</span>
          </div>
          <span className="tiny muted">{t("app.teams.planHint")}</span>
          <textarea className="textarea" rows={2} value={goal} placeholder={t("app.teams.planGoalHint")} onChange={(event) => setGoal(event.target.value)} />
          <AgentModelPicker agent={planAgent} model={planModel} onChange={(nextAgent, nextModel) => { setPlanAgent(nextAgent); setPlanModel(nextModel); }} />
          <div className="row">
            <input className="input" value={planName} placeholder={t("app.teams.newName")} onChange={(event) => setPlanName(event.target.value)} />
            <Button icon="sparkles" disabled={planning} onClick={() => {
              setPlanning(true);
              const agent = planAgent.trim();
              const model = planModel.trim();
              void call("planTeam", { root, workspaceId: state.focused?.workspaceId ?? undefined, goal, name: planName.trim() || "team", ...(agent ? { agent } : {}), ...(model ? { model } : {}) }).then(() => { setGoal(""); refresh(); }, (reason: unknown) => setError(String(reason))).finally(() => setPlanning(false));
            }}>{t("app.teams.planGo")}</Button>
          </div>
          {state.planners.map((job) => (
            <div key={job.terminalId} className="row small" style={{ "--gap": "6px" } as CSSProperties}>
              {job.status === "planning" ? <Spinner /> : <Icon name={job.status === "done" ? "check" : "alert"} style={{ color: job.status === "done" ? "var(--ok)" : "var(--bad)" }} />}
              <span className="grow ellipsis">{t(job.status === "planning" ? "app.teams.planning" : job.status === "done" ? "app.teams.planned" : "app.teams.planFailed", { file: job.file.split("/").pop() ?? job.file })}</span>
              {job.status === "done" ? <Button size="sm" variant="ghost" icon="external" onClick={() => open(job.file)} /> : null}
              {job.status === "planning" ? <Button size="sm" variant="ghost" icon="terminal" title={t("app.focus")} onClick={() => focusAgent(job.terminalId)} /> : null}
              <Button size="sm" variant="ghost" icon="x" title={t("app.teams.dismiss")} onClick={() => void call("dismissPlanner", { terminalId: job.terminalId }).then(() => refresh())} />
            </div>
          ))}
        </div>
      ) : null}

      <div className="sep" />
      <div className="stack" style={{ "--gap": "8px" } as CSSProperties}>
        <div className="stack" style={{ "--gap": "2px" } as CSSProperties}>
          <span className="h3">{t("app.teams.presets")}</span>
          <span className="tiny muted">{t("app.teams.presetsHint")}</span>
        </div>
        {state.presets.length ? state.presets.map((preset) => (
          <div key={preset.id} className="card stack" style={{ "--gap": "6px" } as CSSProperties}>
            <div className="row between">
              <span className="row" style={{ "--gap": "6px" } as CSSProperties}>
                <Icon name="star" size={13} style={{ color: "var(--c-plans)" }} />
                <span className="strong ellipsis">{teamTitle(preset.team)}</span>
              </span>
              <Badge tone="var(--primary)">{t(`mode.${preset.team.mode}`)}</Badge>
            </div>
            <Summary team={preset.team} />
            {renaming?.id === preset.id ? (
              <div className="stack" style={{ "--gap": "4px" } as CSSProperties}>
                <div className="row">
                  <input
                    className="input"
                    autoFocus
                    value={renaming.name}
                    placeholder={t("app.teams.renameHint")}
                    onChange={(event) => setRenaming({ id: preset.id, name: event.target.value, error: null })}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") rename(preset.id, renaming.name);
                      if (event.key === "Escape") setRenaming(null);
                    }}
                  />
                  <Button size="sm" variant="primary" icon="check" disabled={!renaming.name.trim()} onClick={() => rename(preset.id, renaming.name)} />
                  <Button size="sm" variant="ghost" icon="x" onClick={() => setRenaming(null)} />
                </div>
                {renaming.error ? <span className="tiny bad">{renaming.error}</span> : null}
              </div>
            ) : confirming === preset.id ? (
              <div className="row wrap">
                <span className="small">{t("app.teams.deleteConfirm", { name: teamTitle(preset.team) })}</span>
                <Button size="sm" variant="danger" onClick={() => void call("deletePreset", { id: preset.id }).then(() => { setConfirming(null); refresh(); })}>{t("app.teams.delete")}</Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirming(null)}>×</Button>
              </div>
            ) : (
              <div className="row wrap" style={{ "--gap": "6px" } as CSSProperties}>
                <Button size="sm" icon="edit" onClick={() => onEditPreset(preset)}>{t("app.teams.edit")}</Button>
                {root ? <Button size="sm" icon="copy" disabled={busy} onClick={() => create(preset.id, teamTitle(preset.team))}>{t("app.teams.saveToProject")}</Button> : null}
                <Button size="sm" variant="ghost" icon="type" title={t("app.teams.rename")} onClick={() => setRenaming({ id: preset.id, name: teamTitle(preset.team), error: null })} />
                <Button size="sm" variant="ghost" icon="trash" title={t("app.teams.delete")} onClick={() => setConfirming(preset.id)} />
              </div>
            )}
          </div>
        )) : <span className="small muted">{t("app.teams.noPresets")}</span>}
      </div>
    </div>
  );
}
