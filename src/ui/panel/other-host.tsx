// The notice for a focused workspace (or bot) on another host. For a paired Orca server it names the server and offers
// Ensemble's own panel there: the button opens a terminal of that workspace on the server with the panel's link in it.
import { useEffect, useState, type CSSProperties } from "react";
import { hostLabel } from "../../shared/hosts";
import type { AppState } from "../../shared/views";
import type { ServerPanel } from "../../worker/servers";
import { t } from "../i18n";
import { Button, Spinner } from "../kit";
import { call } from "../orca";

const column = (tone: string) => ({ "--gap": "6px", "--tone": tone }) as CSSProperties;

export function OtherHostNotice({ focused }: { focused: NonNullable<AppState["focused"]> }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ServerPanel | null>(null);
  const [error, setError] = useState<string | null>(null);
  const server = focused.server ?? null;
  const place = `${server?.id ?? ""} ${server?.worktreeId ?? ""}`;
  // What an earlier workspace's button did says nothing about this one.
  useEffect(() => {
    setResult(null);
    setError(null);
  }, [place]);

  if (!server) return <div className="callout small" role="status" style={column("var(--warn)")}>{t("app.otherHost", { host: hostLabel(focused.hostId ?? "") })}</div>;

  const open = () => {
    setBusy(true);
    setResult(null);
    setError(null);
    void call("openOnServer", { environment: server.id, worktreeId: server.worktreeId! }, 120_000)
      .then(setResult, (reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
      .finally(() => setBusy(false));
  };
  const command = result?.command ?? server.command;
  return (
    <div className="callout small stack" role="status" style={column("var(--warn)")}>
      <span>{focused.bot ? t("app.server.bot", { bot: focused.bot.name, server: server.name }) : t("app.server.workspace", { name: focused.name, server: server.name })}</span>
      {server.worktreeId ? (
        <Button variant="primary" size="sm" disabled={busy} onClick={open}>
          {busy ? <Spinner /> : null}
          {t("app.server.open", { server: server.name })}
        </Button>
      ) : null}
      {result?.ok ? <span className="strong">{t(result.shown === "link" ? "app.server.link" : "app.server.there", { server: server.name })}</span> : null}
      {result && !result.ok ? <span className="bad">{t(`app.server.${result.reason}`, { server: server.name, error: result.detail })}</span> : null}
      {error ? <span className="bad">{error}</span> : null}
      <span className="tiny muted">{t(result && !result.ok && result.reason === "not-installed" ? "app.server.installHere" : "app.server.byHand", { server: server.name })}</span>
      <span className="mono tiny" style={{ userSelect: "all", overflowWrap: "anywhere" }}>{command}</span>
    </div>
  );
}
