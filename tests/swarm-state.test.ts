// Tests for the swarm-mode state machine in src/shared/collab.ts.
// All functions are pure; no network, no filesystem.
import { describe, expect, it } from "vitest";
import {
  addHandoff,
  createRun,
  finishMember,
  markHandoffDelivered,
  markCollected,
  MAX_REMINDERS,
  nextStep,
  normalizeRun,
  openHandoffs,
  owingMembers,
  returnToLead,
  runFinished,
  stalledHandoffs,
  summarizeSwarm,
  undeliveredHandoffs,
  updateMember,
  upsertMember,
  type Run,
} from "../src/shared/collab";

const T0 = "2026-11-14T10:00:00.000Z";
const at = (s: number) => new Date(Date.parse(T0) + s * 1000).toISOString();

function swarmRun(id = "RS1"): Run {
  return createRun({ id, leadAgentId: "lead1", workspaceId: "w", mode: "swarm", title: "Docs", now: T0 });
}

function withMember(run: Run, agentId: string, role: string, state: "working" | "done" = "working"): Run {
  let next = upsertMember(run, { role, agentId, title: role, task: "" }, T0);
  if (state === "done") next = { ...next, members: next.members.map((m) => (m.agentId === agentId ? { ...m, state: "done" } : m)) };
  return next;
}

describe("swarm run creation", () => {
  it("initialises with mode swarm, one round, no plan approval, empty handoffs", () => {
    const run = swarmRun();
    expect(run.mode).toBe("swarm");
    expect(run.rounds).toBe(1);
    expect(run.planApproval).toBe(false);
    expect(run.handoffs).toEqual([]);
  });
});

describe("addHandoff", () => {
  it("appends a goal handoff and marks its receiver as owing it", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    const { run: next, handoff } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "Write docs." }, T0);
    expect(next.handoffs).toHaveLength(1);
    expect(handoff.seq).toBe(1);
    expect(handoff.kind).toBe("goal");
    expect(handoff.deliveredAt).toBeNull();
    expect(undeliveredHandoffs(next).map((entry) => entry.seq)).toEqual([1]);
  });

  it("appends a pass handoff and marks the new receiver as owing it", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    run = withMember(run, "m2", "checker");
    const { run: withGoal } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "Write." }, T0);
    const { run: next, handoff } = addHandoff(withGoal, { at: at(5), from: "m1", to: "m2", taskId: null, kind: "pass", context: "Written; check it." }, at(5));
    expect(next.handoffs).toHaveLength(2);
    expect(handoff.kind).toBe("pass");
    expect(handoff.seq).toBe(2);
    expect(handoff.deliveredAt).toBeNull();
    expect(undeliveredHandoffs(next).map((entry) => entry.seq)).toEqual([1, 2]);
  });

  it("keeps return and summary handoffs out of undeliveredHandoffs (the lead does not owe them)", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    const { run: withGoal } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "Write." }, T0);
    const { run: withReturn } = addHandoff(withGoal, { at: at(5), from: "m1", to: "lead1", taskId: null, kind: "return", context: "Done." }, at(5));
    // A return is not owed to anyone: only the goal still waits to be delivered.
    expect(undeliveredHandoffs(withReturn).map((entry) => entry.kind)).toEqual(["goal"]);
    expect(withReturn.handoffs.at(-1)!.kind).toBe("return");
  });

  it("auto-increments seq across multiple handoffs", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    run = withMember(run, "m2", "checker");
    const { run: r1 } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    const { run: r2, handoff: h2 } = addHandoff(r1, { at: at(1), from: "m1", to: "m2", taskId: null, kind: "pass", context: "p" }, at(1));
    const { handoff: h3 } = addHandoff(r2, { at: at(2), from: "m2", to: "lead1", taskId: null, kind: "return", context: "r" }, at(2));
    expect(h2.seq).toBe(2);
    expect(h3.seq).toBe(3);
  });
});

describe("undeliveredHandoffs", () => {
  it("returns handoffs not yet marked delivered", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    const { run: withGoal } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    expect(undeliveredHandoffs(withGoal)).toHaveLength(1);
    expect(undeliveredHandoffs(withGoal)[0]!.kind).toBe("goal");
  });

  it("returns nothing once the handoff is marked delivered", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    const { run: withGoal, handoff } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    const delivered = markHandoffDelivered(withGoal, handoff.seq, at(1));
    expect(undeliveredHandoffs(delivered)).toHaveLength(0);
    expect(delivered.handoffs[0]!.deliveredAt).toBe(at(1));
  });

  it("tracks two pending handoffs independently", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    run = withMember(run, "m2", "checker");
    const { run: r1, handoff: h1 } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    const { run: r2 } = addHandoff(r1, { at: at(1), from: "m1", to: "m2", taskId: null, kind: "pass", context: "p" }, at(1));
    const afterFirst = markHandoffDelivered(r2, h1.seq, at(2));
    expect(undeliveredHandoffs(afterFirst)).toHaveLength(1);
    expect(undeliveredHandoffs(afterFirst)[0]!.kind).toBe("pass");
  });

  it("keeps two handoffs to the same busy receiver when the first is delivered", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    run = withMember(run, "m2", "checker");
    run = withMember(run, "m3", "reviewer");
    const { run: r1 } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    const { run: r2, handoff: h2 } = addHandoff(r1, { at: at(1), from: "m1", to: "m3", taskId: null, kind: "pass", context: "first" }, at(1));
    const { run: r3, handoff: h3 } = addHandoff(r2, { at: at(2), from: "m2", to: "m3", taskId: null, kind: "pass", context: "second" }, at(2));
    // Both passes target m3 while it is busy: neither overwrites the other.
    expect(undeliveredHandoffs(r3).map((entry) => entry.seq)).toEqual([1, h2.seq, h3.seq]);
    const afterFirst = markHandoffDelivered(r3, h2.seq, at(3));
    expect(undeliveredHandoffs(afterFirst).map((entry) => entry.seq)).toEqual([1, h3.seq]);
    const afterSecond = markHandoffDelivered(afterFirst, h3.seq, at(4));
    expect(undeliveredHandoffs(afterSecond).map((entry) => entry.seq)).toEqual([1]);
  });

  it("migrates a run written before delivery was tracked per handoff", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    const { run: r1, handoff: h1 } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    const { run: r2, handoff: h2 } = addHandoff(r1, { at: at(1), from: "m1", to: "m2", taskId: null, kind: "pass", context: "p" }, at(1));
    // An old file: no deliveredAt on handoffs, and only m2's owed seq kept on its member.
    const legacy = {
      ...r2,
      handoffs: r2.handoffs.map(({ deliveredAt: _drop, ...handoff }) => handoff),
      members: r2.members.map((member) => ({ ...member, handoffOwed: member.agentId === "m2" ? h2.seq : 0 })),
    } as unknown as Run;
    const migrated = normalizeRun(legacy);
    expect(migrated.handoffs.find((handoff) => handoff.seq === h1.seq)!.deliveredAt).toBe(T0);
    expect(migrated.handoffs.find((handoff) => handoff.seq === h2.seq)!.deliveredAt).toBeNull();
    expect(undeliveredHandoffs(migrated).map((handoff) => handoff.seq)).toEqual([h2.seq]);
    expect("handoffOwed" in migrated.members[0]!).toBe(false);
  });
});

describe("openHandoffs", () => {
  it("returns nothing for a non-swarm run", () => {
    const teamRun = createRun({ id: "RT", leadAgentId: "lead1", workspaceId: "w", mode: "team", title: "T", now: T0 });
    expect(openHandoffs(teamRun)).toEqual([]);
  });

  it("counts goal and pass as open, return and summary as not", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    const { run: r1 } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    expect(openHandoffs(r1)).toHaveLength(1);
    const { run: r2 } = addHandoff(r1, { at: at(5), from: "m1", to: "lead1", taskId: null, kind: "return", context: "done" }, at(5));
    expect(openHandoffs(r2)).toHaveLength(0);
  });

  it("keeps the other branches of a fan-out open when one branch returns", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "lead-role");
    run = withMember(run, "m2", "checker");
    run = withMember(run, "m3", "reviewer");
    // lead → m1 goal; m1 passes to m2 and to m3; m2 returns while m3 is still working.
    const { run: r1, handoff: goal } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    const { run: r2, handoff: toM2 } = addHandoff(r1, { at: at(1), from: "m1", to: "m2", taskId: null, kind: "pass", context: "to checker" }, at(1));
    const { run: r3, handoff: toM3 } = addHandoff(r2, { at: at(2), from: "m1", to: "m3", taskId: null, kind: "pass", context: "to reviewer" }, at(2));
    const { run: r4 } = addHandoff(r3, { at: at(3), from: "m2", to: "lead1", taskId: null, kind: "return", context: "checked" }, at(3));
    const delivered = [goal.seq, toM2.seq, toM3.seq].reduce((current, seq) => markHandoffDelivered(current, seq, at(4)), r4);
    // The goal and the pass to m2 closed on their own; the pass to m3 is still open.
    expect(openHandoffs(r4).map((handoff) => handoff.seq)).toEqual([toM3.seq]);
    let done = finishMember(delivered, "m1", "completed", "done", at(5));
    done = finishMember(done, "m2", "completed", "checked", at(5));
    done = finishMember(done, "m3", "completed", "looked", at(5));
    // Every member is done, but the pass to m3 was never returned: the run is not finished.
    expect(runFinished(done)).toBe(false);
    const { run: r5 } = addHandoff(done, { at: at(6), from: "m3", to: "lead1", taskId: null, kind: "return", context: "reviewed" }, at(6));
    expect(openHandoffs(r5)).toEqual([]);
    expect(runFinished(r5)).toBe(true);
  });

  it("keeps a run unfinished while a handoff has not been delivered", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    run = withMember(run, "m2", "checker");
    const { run: r1, handoff: goal } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    // A pass to m2 that never went in, while m2 returns on its own (it closed the pass in openHandoffs, not in delivery).
    const { run: r2 } = addHandoff(markHandoffDelivered(r1, goal.seq, at(1)), { at: at(1), from: "m1", to: "m2", taskId: null, kind: "pass", context: "p" }, at(1));
    const { run: r3 } = addHandoff(r2, { at: at(2), from: "m2", to: "lead1", taskId: null, kind: "return", context: "r" }, at(2));
    let done = finishMember(r3, "m1", "completed", "done", at(3));
    done = finishMember(done, "m2", "completed", "done", at(3));
    expect(openHandoffs(done)).toEqual([]);
    expect(undeliveredHandoffs(done).map((handoff) => handoff.kind)).toEqual(["pass"]);
    expect(runFinished(done)).toBe(false);
  });
});

describe("returnToLead", () => {
  it("adds a return handoff from the member to the lead", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    const after = returnToLead(run, "m1", "All written.", T0);
    expect(after.handoffs).toHaveLength(1);
    expect(after.handoffs[0]).toMatchObject({ kind: "return", from: "m1", to: "lead1", context: "All written." });
  });
});

describe("summarizeSwarm", () => {
  it("adds a summary handoff from the lead when there are returns", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    const withReturn = returnToLead(run, "m1", "done", T0);
    const withSummary = summarizeSwarm(withReturn, "Great work.", at(1));
    expect(withSummary.handoffs.at(-1)).toMatchObject({ kind: "summary", from: "lead1", to: "lead1", context: "Great work." });
  });

  it("is a no-op for non-swarm runs", () => {
    const teamRun = createRun({ id: "RT", leadAgentId: "lead1", workspaceId: "w", mode: "team", title: "T", now: T0 });
    expect(summarizeSwarm(teamRun, "hi", T0)).toBe(teamRun);
  });

  it("is a no-op if a summary already exists", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    run = returnToLead(run, "m1", "d", T0);
    const once = summarizeSwarm(run, "first", at(1));
    const twice = summarizeSwarm(once, "second", at(2));
    expect(twice.handoffs.filter((h) => h.kind === "summary")).toHaveLength(1);
    expect(twice.handoffs.find((h) => h.kind === "summary")!.context).toBe("first");
  });
});

describe("runFinished (swarm)", () => {
  it("is false while a goal handoff is in flight", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    const { run: withGoal } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    expect(runFinished(withGoal)).toBe(false);
  });

  it("is true once the member has returned and there are no open handoffs", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    const { run: withGoal, handoff: goal } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    const delivered = markHandoffDelivered(withGoal, goal.seq, at(1));
    const done = returnToLead(delivered, "m1", "result", at(5));
    // No open handoffs (goal→return pair)
    expect(openHandoffs(done)).toHaveLength(0);
    // Simulate member finishing
    const finished = finishMember(done, "m1", "completed", "result", at(5));
    expect(runFinished(finished)).toBe(true);
  });

  it("is false while a pass handoff is still in flight (receiver hasn't returned)", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    run = withMember(run, "m2", "checker");
    const { run: r1 } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    // m1 passes to m2 but m2 hasn't returned yet
    const { run: r2 } = addHandoff(r1, { at: at(5), from: "m1", to: "m2", taskId: null, kind: "pass", context: "p" }, at(5));
    expect(runFinished(r2)).toBe(false);
  });
});

describe("markCollected (swarm)", () => {
  it("records when the lead collected, so the summary is taken from the reply after that", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer", "done");
    const collected = markCollected(run, at(9), 0);
    expect(collected.leadCollectedAt).toBe(at(9));
    expect(collected.members[0]!.collected).toBe(true);
  });
});

describe("swarm reminders and stalled handoffs", () => {
  /** m1 handed work to m2 (delivered), then both stopped; m2 still holds the open pass handoff. */
  function stalledRun(reminders = 0): Run {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    run = withMember(run, "m2", "checker");
    const { run: r1, handoff: goal } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    const { run: r2, handoff: pass } = addHandoff(markHandoffDelivered(r1, goal.seq, at(1)), { at: at(1), from: "m1", to: "m2", taskId: null, kind: "pass", context: "p" }, at(1));
    const delivered = markHandoffDelivered(r2, pass.seq, at(2));
    let done = finishMember(delivered, "m1", "completed", "done", at(3));
    done = finishMember(done, "m2", "completed", "stopped", at(3));
    return reminders ? updateMember(done, "m2", { reminders }, at(4)) : done;
  }

  it("owes the handoff a done member still holds, until reminders are used up", () => {
    const fresh = stalledRun();
    expect(owingMembers(fresh)).toEqual(["m2"]);
    expect(stalledHandoffs(fresh)).toEqual([]);
    const used = stalledRun(MAX_REMINDERS);
    expect(owingMembers(used)).toEqual([]);
    expect(stalledHandoffs(used).map((handoff) => handoff.seq)).toEqual([2]);
  });

  it("reminds the member before telling the lead anything", () => {
    expect(nextStep(stalledRun())).toEqual({ kind: "remind", agentIds: ["m2"] });
  });

  it("tells the lead the run is not finished once the reminders are used up", () => {
    const run = stalledRun(MAX_REMINDERS);
    expect(runFinished(run)).toBe(false);
    expect(nextStep(run)).toEqual({ kind: "notify-lead" });
  });

  it("tells the lead all results are back only once every handoff is closed and uncollected", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    const { run: r1, handoff: goal } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    run = returnToLead(markHandoffDelivered(r1, goal.seq, at(1)), "m1", "result", at(2));
    run = finishMember(run, "m1", "completed", "result", at(2));
    expect(runFinished(run)).toBe(true);
    expect(nextStep(run)).toEqual({ kind: "notify-lead" });
    expect(nextStep(markCollected(run, at(3), 0))).toEqual({ kind: "none" });
  });
});

describe("nextStep (swarm)", () => {
  it("returns deliver-handoff when there is an undelivered handoff", () => {
    let run = swarmRun();
    run = { ...run, status: "active" };
    run = withMember(run, "m1", "writer");
    const { run: withGoal, handoff } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    const step = nextStep(withGoal);
    expect(step.kind).toBe("deliver-handoff");
    expect((step as { kind: "deliver-handoff"; handoffSeqs: number[] }).handoffSeqs).toContain(handoff.seq);
  });

  it("returns none when all handoffs are delivered and member is working", () => {
    let run = swarmRun();
    run = { ...run, status: "active" };
    run = withMember(run, "m1", "writer");
    const { run: withGoal, handoff } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    const delivered = markHandoffDelivered(withGoal, handoff.seq, at(1));
    const step = nextStep(delivered);
    expect(step.kind).toBe("none");
  });

  it("returns tell-lead when a member has returned (lead not yet told)", () => {
    let run = swarmRun();
    run = { ...run, status: "active" };
    run = withMember(run, "m1", "writer");
    // Record goal, deliver it, then m1 returns
    const { run: r1, handoff: h1 } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    const r2 = markHandoffDelivered(r1, h1.seq, at(1));
    const r3 = returnToLead(r2, "m1", "result", at(5));
    const r4 = finishMember(r3, "m1", "completed", "result", at(5));
    // runFinished → true; notifiedRound still 0
    const step = nextStep(r4);
    // Should trigger tell-lead or notify-lead (not none, not deliver-handoff)
    expect(["tell-lead", "notify-lead"]).toContain(step.kind);
  });
});

describe("finishMember (swarm)", () => {
  it("marks the member done on a swarm run without touching the round", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    const after = finishMember(run, "m1", "completed", "wrote it", T0);
    const member = after.members.find((m) => m.agentId === "m1")!;
    expect(member.state).toBe("done");
    expect(member.result).toBe("wrote it");
    // round stays at 1 — swarm has no review rounds
    expect(after.round).toBe(1);
  });
});
