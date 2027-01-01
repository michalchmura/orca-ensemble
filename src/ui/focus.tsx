// Showing an agent in Orca from the panel or the run report, and what to tell the user when Orca can't bring it up.
import { useEffect, useSyncExternalStore } from "react";
import { t } from "./i18n";
import { Icon } from "./kit";
import { call } from "./orca";

interface Notice {
  text: string;
  bad: boolean;
}

let notice: Notice | null = null;
const listeners = new Set<() => void>();
const show = (next: Notice | null) => {
  notice = next;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** Shows the agent's terminal in Orca. For a chat Orca only opens its workspace, and the notice says so (#90). */
export function focusAgent(terminalId: string): void {
  show(null);
  call("focus", { terminalId }).then(
    (result) => {
      if (!result.ok) show({ text: t("app.focusFailed", { error: result.error ?? "" }), bad: true });
      else if (result.shown === "workspace") show({ text: result.title ? t("app.focusChat", { name: result.title }) : t("app.focusChatUnnamed"), bad: false });
    },
    (reason: unknown) => show({ text: t("app.focusFailed", { error: reason instanceof Error ? reason.message : String(reason) }), bad: true }),
  );
}

/** The last focus notice, for a few seconds; one per frame. */
export function FocusNotice() {
  const current = useSyncExternalStore(subscribe, () => notice, () => notice);
  useEffect(() => {
    if (!current) return;
    const timer = setTimeout(() => show(null), 8000);
    return () => clearTimeout(timer);
  }, [current]);
  if (!current) return null;
  return (
    <div className="te-toasts" aria-live="polite">
      <div className={`te-toast ${current.bad ? "bad" : "info"}`}>
        <Icon name={current.bad ? "alert" : "info"} size={14} />
        <span className="grow small">{current.text}</span>
        <button type="button" className="te-toast-close" aria-label={t("report.close")} onClick={() => show(null)}><Icon name="x" size={12} /></button>
      </div>
    </div>
  );
}
