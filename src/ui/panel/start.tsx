// The Start tab: start a lead on a team (a team file of this checkout, or a preset), here or in a new worktree, with the
// user's request; or make an agent already running here the lead; or use @team in Orca's own new-agent box.
import { useMemo, useState, type CSSProperties } from "react";
import { useTeamFiles } from "./team-files";
import { resolveStartTeamSource } from "./override-session";
import { PROMPT_LANGUAGES, TEAM_MODES, type PromptLanguage, type TeamMode } from "../../shared/modes";
import { runtimeLabel, teamTitle, type Team } from "../../shared/team";
import type { AppState, StartInput } from "../../shared/views";
import { t } from "../i18n";
import { AutoText, Badge, Button, Empty, Field, Icon, Segmented, Spinner } from "../kit";
import { call } from "../orca";
import { LANGUAGE_NAMES } from "../team/controls";

type Choice = { key: string; label: string; team: Team; source: StartInput["team"]; kind: "file" | "preset" };
export type OverrideTarget = { key: string; label: string; baseTeam: Team; initialTeam: Team };

/** Stable override key for a team template; includes the workspace path for file teams to avoid cross-workspace collisions. */
export function teamChoiceKey(source: StartInput["team"]): string {
  if (source.kind === "file") return `file:${source.root}:${source.file}`;
  if (source.kind === "preset") return `preset:${source.presetId}`;
  return "inline";
}

function TeamOption({ choice, displayTeam, modified, on, onPick }: { choice: Choice; displayTeam: Team; modified: boolean; on: boolean; onPick(): void }) {
  return (
    <button type="button" className="card click stack" onClick={onPick} style={{ "--gap": "3px", textAlign: "left", borderColor: on ? "var(--primary)" : undefined, background: on ? "color-mix(in srgb, var(--primary) 9%, var(--card))" : undefined } as CSSProperties}>
      <div className="row between">
        <span className="row" style={{ "--gap": "6px" } as CSSProperties}>
          <Icon name={choice.kind === "file" ? "file-text" : "star"} size={13} style={{ color: choice.kind === "file" ? "var(--c-tasks)" : "var(--c-plans)" }} />
          <span className="strong ellipsis">{choice.label}</span>
          {modified ? <Badge tone="var(--warn)">{t("app.start.overrideTag")}</Badge> : null}
        </span>
        <Badge tone="var(--primary)">{t(`mode.${displayTeam.mode}`)}</Badge>
      </div>
      <span className="tiny muted ellipsis">
        {t("app.lead")} {runtimeLabel(displayTeam.lead)}
        {displayTeam.roles.length ? ` · ${t("app.teams.roles", { count: displayTeam.roles.length })}` : ""}
        {displayTeam.candidates.length ? ` · ${t("app.teams.candidates", { count: displayTeam.candidates.length })}` : ""}
      </span>
    </button>
  );
}

export function StartTab({
  state,
  overrides,
  onEditOverride,
  onResetOverride,
  onStarted,
}: {
  state: AppState;
  overrides: Record<string, Team>;
  onEditOverride(target: OverrideTarget): void;
  onResetOverride(key: string): void;
  onStarted(terminalId: string): void;
}) {
  const focused = state.focused;
  const remote = !!focused?.hostId && focused.hostId !== "local";
  const { files } = useTeamFiles(remote ? null : focused?.path);
  const [picked, setPicked] = useState<string | null>(null);
  const [where, setWhere] = useState<"here" | "new">("here");
  const [name, setName] = useState("");
  const [mode, setMode] = useState<TeamMode | "team-default">("team-default");
  const [language, setLanguage] = useState<PromptLanguage | "auto">("auto");
  const [request, setRequest] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const choices = useMemo<Choice[]>(() => {
    const root = focused?.path ?? "";
    return [
      ...(files ?? []).filter((file) => file.team).map((file) => {
        const source = { kind: "file" as const, file: file.file, root };
        return { key: teamChoiceKey(source), label: file.title, team: file.team!, kind: "file" as const, source };
      }),
      ...state.presets.map((preset) => {
        const source = { kind: "preset" as const, presetId: preset.id };
        return { key: teamChoiceKey(source), label: teamTitle(preset.team), team: preset.team, kind: "preset" as const, source };
      }),
    ];
  }, [files, state.presets, focused?.path]);
  const choice = choices.find((entry) => entry.key === picked) ?? choices[0] ?? null;
  const overrideTeam = choice ? overrides[choice.key] : undefined;
  const activeTeam = overrideTeam ?? choice?.team ?? null;
  const canNew = focused?.projectKind === "git" && !!focused.projectPath;
  const suggestedName = (request.trim().split("\n")[0] ?? "").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 36).toLowerCase() || "team-task";

  if (!focused) return <Empty icon="folder">{t(state.server ? "app.server.pickFirst" : "app.start.noWorkspace")}</Empty>;
  if (remote) return <Empty icon="folder">{t("app.localOnly")}</Empty>;

  const start = () => {
    if (!choice || !focused.path) return;
    const key = choice.key;
    setBusy("start");
    setError(null);
    const input: StartInput = {
      team: resolveStartTeamSource(choice.source, overrideTeam),
      request,
      ...(mode === "team-default" ? {} : { mode }),
      ...(language === "auto" ? {} : { language }),
      ...(where === "new" && canNew ? { projectPath: focused.projectPath!, newWorkspace: { name: name.trim() || suggestedName } } : { workspacePath: focused.path, workspaceId: focused.workspaceId }),
    };
    void call("start", input, 200_000)
      .then((result) => {
        if (overrideTeam) onResetOverride(key);
        onStarted(result.terminalId);
      })
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
      .finally(() => setBusy(null));
  };

  const loose = focused.agents.filter((agent) => agent.role === null);
  return (
    <div className="stack" style={{ "--gap": "14px" } as CSSProperties}>
      <div className="stack" style={{ "--gap": "6px" } as CSSProperties}>
        <span className="label">{t("app.start.team")}</span>
        {files === null ? <Spinner /> : choices.length ? (
          <div className="stack" style={{ "--gap": "6px" } as CSSProperties}>
            {choices.map((entry) => {
              const entryOverride = overrides[entry.key];
              return (
                <TeamOption
                  key={entry.key}
                  choice={entry}
                  displayTeam={entryOverride ?? entry.team}
                  modified={!!entryOverride}
                  on={entry.key === choice?.key}
                  onPick={() => setPicked(entry.key)}
                />
              );
            })}
            {choice ? (
              overrideTeam ? (
                <div className="card row between" style={{ padding: "6px 8px", borderColor: "color-mix(in srgb, var(--warn) 45%, var(--border))", background: "color-mix(in srgb, var(--warn) 8%, var(--card))" }}>
                  <span className="row" style={{ "--gap": "6px", minWidth: 0 } as CSSProperties}>
                    <Icon name="info" size={13} style={{ color: "var(--warn)" }} />
                    <span className="tiny strong ellipsis">{t("app.start.overrideActive")}</span>
                  </span>
                  <span className="row" style={{ "--gap": "4px", flex: "none" } as CSSProperties}>
                    <Button size="sm" icon="edit" onClick={() => onEditOverride({ key: choice.key, label: choice.label, baseTeam: choice.team, initialTeam: overrideTeam })}>
                      {t("app.start.overrideEdit")}
                    </Button>
                    <Button size="sm" variant="ghost" icon="refresh" onClick={() => onResetOverride(choice.key)}>
                      {t("app.start.overrideReset")}
                    </Button>
                  </span>
                </div>
              ) : (
                <div className="row" style={{ justifyContent: "flex-end" }}>
                  <Button size="sm" variant="ghost" icon="edit" onClick={() => onEditOverride({ key: choice.key, label: choice.label, baseTeam: choice.team, initialTeam: choice.team })}>
                    {t("app.start.overrideCustomize")}
                  </Button>
                </div>
              )
            ) : null}
          </div>
        ) : (
          <span className="small muted">{t("app.start.noTeams")}</span>
        )}
      </div>

      <Field label={t("app.start.request")} hint={t("app.start.requestHint")}>
        <AutoText value={request} onChange={setRequest} rows={4} />
      </Field>

      <div className="stack" style={{ "--gap": "6px" } as CSSProperties}>
        <span className="label">{t("app.start.where")}</span>
        <Segmented<"here" | "new"> stretch value={where} onChange={setWhere} options={[{ value: "here", label: t(state.server ? "app.server.checkout" : "app.start.here") }, ...(canNew ? [{ value: "new" as const, label: t("app.start.newWorktree") }] : [])]} />
        {where === "new" && canNew ? (
          <Field label={t("app.start.worktreeName")} hint={t("app.start.worktreeHint", { project: focused.projectName ?? "" })}>
            <input className="input" value={name} placeholder={suggestedName} onChange={(event) => setName(event.target.value)} />
          </Field>
        ) : (
          <span className="tiny muted">{focused.name}{focused.branch ? ` · ${focused.branch}` : ""}</span>
        )}
      </div>

      <div className="stack" style={{ "--gap": "6px" } as CSSProperties}>
        <span className="label">{t("app.start.mode")}</span>
        <Segmented<TeamMode | "team-default"> stretch value={mode} onChange={setMode} options={[{ value: "team-default", label: t("mode.followConfig"), title: activeTeam ? `${t("mode.fromFile")} ${t(`mode.${activeTeam.mode}`)}` : t("mode.fromFile") }, ...TEAM_MODES.map((entry) => ({ value: entry, label: t(`mode.${entry}`), title: t(`mode.${entry}Hint`) }))]} />
        <span className="tiny muted">{t(`mode.${mode === "team-default" ? activeTeam?.mode ?? "auto" : mode}Hint`)}</span>
      </div>

      <div className="stack" style={{ "--gap": "6px" } as CSSProperties}>
        <span className="label">{t("app.start.language")}</span>
        <Segmented<PromptLanguage | "auto"> stretch value={language} onChange={setLanguage} options={[{ value: "auto", label: t("app.start.languageAuto") }, ...PROMPT_LANGUAGES.map((value) => ({ value, label: LANGUAGE_NAMES[value] }))]} />
      </div>

      {error ? <div className="callout small" style={{ "--tone": "var(--bad)" } as CSSProperties}>{error}</div> : null}
      <Button variant="primary" size="lg" icon="play" block disabled={!choice || busy !== null} onClick={start}>
        {busy === "start" ? t("app.start.starting") : t("app.start.go")}
      </Button>

      <div className="sep" />
      {state.server ? null : <div className="stack" style={{ "--gap": "6px" } as CSSProperties}>
        <span className="h3">{t("app.start.adoptTitle")}</span>
        <span className="tiny muted">{t("app.start.adoptHint")}</span>
        {loose.length ? loose.map((agent) => (
          <div key={agent.terminalId} className="card row" style={{ padding: "6px 8px" }}>
            <span className="grow stack" style={{ "--gap": "0px" } as CSSProperties}>
              <span className="small strong ellipsis">{agent.title ?? agent.agent ?? agent.terminalId}</span>
              <span className="tiny muted">{agent.agent ?? ""} · {t(`app.state.${agent.state === "working" ? "working" : agent.state === "blocked" ? "blocked" : "done"}`)}</span>
            </span>
            <Button size="sm" disabled={!choice || busy !== null || !focused.path} onClick={() => {
              if (!choice || !focused.path) return;
              const key = choice.key;
              setBusy(agent.terminalId);
              setError(null);
              void call("adopt", { terminalId: agent.terminalId, workspaceId: focused.workspaceId, path: focused.path, team: resolveStartTeamSource(choice.source, overrideTeam), ...(mode === "team-default" ? {} : { mode }), ...(language === "auto" ? {} : { language }) })
                .then(() => {
                  if (overrideTeam) onResetOverride(key);
                  onStarted(agent.terminalId);
                })
                .catch((reason: unknown) => setError(String(reason)))
                .finally(() => setBusy(null));
            }}>{t("app.start.adopt")}</Button>
          </div>
        )) : <span className="small muted">{t("app.start.noAgents")}</span>}
      </div>}

      <div className="stack" style={{ "--gap": "6px" } as CSSProperties}>
        <span className="h3">{t("app.start.nativeTitle")}</span>
        <span className="tiny muted">{t("app.start.nativeHint")}</span>
        <pre className="card inset mono small">{t("app.start.nativeExample")}</pre>
      </div>
    </div>
  );
}
