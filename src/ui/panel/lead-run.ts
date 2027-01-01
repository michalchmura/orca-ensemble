// A session's run for the Session tab. The state listing carries only active runs, and those only while they fit in Orca's
// reply cap (#58), so any other run is read with `session` when its session is shown.
import { useEffect, useRef, useState } from "react";
import type { LeadRow, RunView } from "../../shared/views";
import { call } from "../orca";

/** The read a listed session needs: null when its run came with the listing, or it has none. Changes when the run does. */
export function runToRead(lead: LeadRow | null): string | null {
  return lead?.latestRun && !lead.run ? `${lead.latestRun.id}@${lead.latestRun.updatedAt}` : null;
}

/** The shown session's run: as listed, else as last read. Null until it is read, or when the session has none. */
export function useLeadRun(lead: LeadRow | null): RunView | null {
  const [last, setLast] = useState<RunView | null>(null);
  const asked = useRef<string | null>(null);
  const listed = lead?.run ?? null;
  const wanted = runToRead(lead);
  const terminalId = lead?.terminalId;
  // Kept, so a run that just closed stays on screen while its final state is read.
  useEffect(() => {
    if (listed) setLast(listed);
  }, [listed]);
  // `lead` is new on every state refresh, so a read that failed is tried again then.
  useEffect(() => {
    if (!wanted || !terminalId) {
      asked.current = null;
      return;
    }
    if (asked.current === wanted) return;
    asked.current = wanted;
    const current = () => asked.current === wanted;
    call("session", { terminalId }).then(
      (view) => { if (current() && view?.run) setLast(view.run); },
      () => { if (current()) asked.current = null; },
    );
  }, [wanted, terminalId, lead]);
  return listed ?? (last && last.id === lead?.latestRun?.id ? last : null);
}
