// Sequence-diagram and tree-diagram models, plus their server-rendered views and switcher acceptance checks.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";
import React from "react";
import { activationSpans, sequenceOf, treeOf } from "../src/ui/run/diagrams";
import type { RunView } from "../src/shared/views";
import type { RunEvent } from "../src/shared/flow";

beforeAll(() => {
  Object.defineProperty(globalThis, "window", {
    value: { orca: { locale: "en-US" }, navigator: { language: "en-US" } },
    writable: true,
  });
});

afterEach(() => {
  Object.defineProperty(globalThis, "window", {
    value: { orca: { locale: "en-US" }, navigator: { language: "en-US" } },
    writable: true,
  });
  vi.restoreAllMocks();
});

const NOW = Date.parse("2026-12-24T10:00:00.000Z");
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();

function event(seq: number, partial: Partial<RunEvent>): RunEvent {
  return {
    seq,
    at: ago(60 - seq),
    component: "tasks",
    action: "add",
    direction: "in",
    from: "lead",
    to: [],
    subject: "",
    note: "",
    count: 1,
    ...partial,
  };
}

function baseRun(overrides: Partial<RunView> = {}): RunView {
  return {
    id: "R1",
    mode: "team",
    title: "Login form",
    status: "active",
    round: 1,
    rounds: 2,
    planApproval: false,
    language: "en",
    createdAt: ago(120),
    updatedAt: ago(1),
    brief: { title: "Login", goal: "Users sign in", acceptance: ["Works"] },
    members: [
      { role: "api", agentId: "m1", title: "api#1", state: "working", task: "", retired: false, agent: "claude", model: "opus" },
      { role: "ui", agentId: "m2", title: "ui#1", state: "done", task: "", retired: false, agent: "codex", model: null },
    ],
    tasks: [
      { id: "T1", title: "Endpoint", role: "api", state: "doing", owner: "m1", ownerTitle: "api#1", waitingOn: [], plan: null, sentBack: false },
      { id: "T2", title: "Form", role: "ui", state: "done", owner: "m2", ownerTitle: "ui#1", waitingOn: [], plan: null, sentBack: false },
      { id: "T3", title: "Review", role: null, state: "todo", owner: null, ownerTitle: null, waitingOn: [], plan: null, sentBack: false },
    ],
    posts: [],
    postCount: 0,
    claims: [],
    events: [],
    batches: [],
    handoffs: [],
    ...overrides,
  };
}

describe("sequenceOf", () => {
  it("turns in-events into party→component messages and out-events into component→party messages", () => {
    const events: RunEvent[] = [
      event(1, { component: "brief", action: "confirm", direction: "in", from: "user", note: "go" }),
      event(2, { component: "tasks", action: "add", direction: "in", from: "lead", subject: "T1" }),
      event(3, { component: "tasks", action: "assign", direction: "out", from: "plugin", to: ["m1"], subject: "T1" }),
      event(4, { component: "brief", action: "deliver", direction: "out", from: "lead", to: ["m1", "m2"] }),
    ];
    const model = sequenceOf(baseRun({ events }), NOW);
    expect(model.lifelines.map((line) => line.id)).toEqual(["user", "lead", "m1", "m2", "brief", "tasks", "plans", "board", "claims"]);
    expect(model.rows.map((row) => row.messages)).toEqual([
      [{ from: "user", to: "brief" }],
      [{ from: "lead", to: "tasks" }],
      [{ from: "tasks", to: "m1" }],
      [{ from: "brief", to: "m1" }, { from: "brief", to: "m2" }],
    ]);
    // Live means within 30 seconds of `now`.
    expect(model.rows.map((row) => row.live)).toEqual([false, false, false, false]);
  });

  it("omits the user and plugin lifelines when nothing involves them and skips events with no resolvable arrow", () => {
    const events: RunEvent[] = [
      event(1, { direction: "out", from: "plugin", to: [] }),
      event(2, { component: "claims", action: "claim", direction: "in", from: "m1", subject: "src/api" }),
      event(3, { at: ago(5), component: "brief", action: "deliver", direction: "out", from: "lead", to: ["m1"], note: "claude" }),
    ];
    const model = sequenceOf(baseRun({ events }), NOW);
    expect(model.lifelines.map((line) => line.id)).toEqual(["lead", "m1", "m2", "brief", "tasks", "plans", "board", "claims"]);
    expect(model.rows.map((row) => row.event.seq)).toEqual([2, 3]);
    expect(model.rows[0]!.messages).toEqual([{ from: "m1", to: "claims" }]);
    expect(model.rows[1]!.live).toBe(true);
  });

  it("computes continuous activation bars (lifeline columns) per participant", () => {
    const events: RunEvent[] = [
      event(1, { component: "brief", action: "confirm", direction: "in", from: "user", note: "go" }),
      event(2, { component: "brief", action: "deliver", direction: "out", from: "lead", to: ["m1"] }),
      event(3, { component: "tasks", action: "add", direction: "in", from: "lead", subject: "T1" }),
      event(4, { component: "tasks", action: "assign", direction: "out", from: "plugin", to: ["m1"], subject: "T1" }),
    ];
    const { rows } = sequenceOf(baseRun({ events }), NOW);
    expect(activationSpans(rows, "brief")).toEqual([{ from: 0, to: 1 }]);
    expect(activationSpans(rows, "m1")).toEqual([{ from: 1, to: 1 }, { from: 3, to: 3 }]);
    expect(activationSpans(rows, "lead")).toEqual([{ from: 2, to: 2 }]);
    expect(activationSpans(rows, "user")).toEqual([{ from: 0, to: 0 }]);
  });

  it("respects the mode's components", () => {
    const delegation = sequenceOf(baseRun({ mode: "delegation" }), NOW);
    expect(delegation.lifelines.map((line) => line.id)).toEqual(["lead", "m1", "m2", "split", "contexts", "reports", "summary"]);
    const swarm = sequenceOf(baseRun({ mode: "swarm" }), NOW);
    expect(swarm.lifelines.map((line) => line.id)).toEqual(["lead", "m1", "m2", "brief", "handoffs", "board", "claims", "summary"]);
  });

  it("sorts events chronologically by seq, deduplicates repeated targets, and handles retired members and high volume", () => {
    const retiredIdle = { role: "qa", agentId: "m3", title: "qa#1", state: "done" as const, task: "", retired: true, agent: "claude", model: null };
    const retiredActive = { role: "ops", agentId: "m4", title: "ops#1", state: "done" as const, task: "", retired: true, agent: "codex", model: null };
    const many: RunEvent[] = [
      event(80, { at: ago(4), component: "brief", action: "deliver", direction: "out", from: "lead", to: ["m1", "m1", "m4"] }),
      event(1, { at: ago(100), component: "tasks", action: "add", direction: "in", from: "lead", subject: "T1" }),
      ...Array.from({ length: 78 }, (_, idx) =>
        event(idx + 2, { at: ago(99 - idx), component: "board", action: "post", direction: "in", from: idx % 2 === 0 ? "m1" : "m2", subject: `#${idx + 1}` }),
      ),
    ];
    const model = sequenceOf(baseRun({ members: [...baseRun().members, retiredIdle, retiredActive], events: many }), NOW);
    expect(model.rows).toHaveLength(80);
    expect(model.rows[0]!.event.seq).toBe(1);
    expect(model.rows.at(-1)!.event.seq).toBe(80);
    // Duplicate m1 in `to` is deduplicated.
    expect(model.rows.at(-1)!.messages).toEqual([{ from: "brief", to: "m1" }, { from: "brief", to: "m4" }]);
    // Retired member with events is included; retired member without events is omitted.
    expect(model.lifelines.map((line) => line.id)).toContain("m4");
    expect(model.lifelines.map((line) => line.id)).not.toContain("m3");
  });
});

describe("treeOf", () => {
  it("builds the team tree: request → lead → members → their tasks, with unowned tasks under the lead", () => {
    const tree = treeOf(baseRun());
    expect(tree.kind).toBe("root");
    expect(tree.label).toBe("Login form");
    const lead = tree.children[0]!;
    expect(lead.kind).toBe("lead");
    expect(lead.children.map((node) => node.label)).toEqual(["api#1", "ui#1", "T3 Review"]);
    const api = lead.children[0]!;
    expect(api.children.map((node) => node.label)).toEqual(["T1 Endpoint"]);
    expect(api.children[0]!.taskId).toBe("T1");
    expect(lead.children[1]!.children.map((node) => node.label)).toEqual(["T2 Form"]);
  });

  it("builds the delegation tree: lead → batches → packets → assigned member, plus the batch summary and loose packets", () => {
    const run = baseRun({
      mode: "delegation",
      batches: [
        { round: 1, title: "Two packets", packets: 2, taskIds: ["T1", "T2"], warnings: 0, followUp: false, summarized: true },
        { round: 2, title: "Follow-up", packets: 1, taskIds: ["T4"], warnings: 0, followUp: true, summarized: false },
      ],
      tasks: [
        { id: "T1", title: "Endpoint", role: "api", state: "done", owner: "m1", ownerTitle: "api#1", waitingOn: [], plan: null, sentBack: false },
        { id: "T2", title: "Form", role: "ui", state: "done", owner: null, ownerTitle: "ui#1", waitingOn: [], plan: null, sentBack: false },
        { id: "T3", title: "Unbatched packet", role: null, state: "todo", owner: null, ownerTitle: null, waitingOn: [], plan: null, sentBack: false },
        { id: "T4", title: "Retest", role: "api", state: "doing", owner: "m1", ownerTitle: "api#1", waitingOn: [], plan: null, sentBack: false },
      ],
    });
    const tree = treeOf(run);
    const lead = tree.children[0]!;
    const batch1 = lead.children[0]!;
    const batch2 = lead.children[1]!;
    const loose = lead.children[2]!;
    expect(batch1.kind).toBe("batch");
    expect(batch1.label).toBe("Batch 1");
    expect(batch1.children.map((node) => node.kind)).toEqual(["packet", "packet", "summary"]);
    expect(batch1.children[0]!.children[0]).toMatchObject({ kind: "member", memberId: "m1" });
    // Falls back to ownerTitle when owner is null.
    expect(batch1.children[1]!.children[0]).toMatchObject({ kind: "member", memberId: "m2" });
    expect(batch1.children[2]!.label).toBe("Summary");
    // Reused member in batch 2 gets a distinct node id.
    expect(batch2.children[0]!.children[0]!.id).not.toBe(batch1.children[0]!.children[0]!.id);
    // Loose task in delegation mode opens "split" (not nonexistent "tasks").
    expect(loose.component).toBe("split");
  });

  it("builds the swarm tree from the handoff sequence, resolving real leadAgentId values", () => {
    const run = baseRun({
      mode: "swarm",
      handoffs: [
        { seq: 2, at: ago(40), from: "m1", to: "m2", taskId: null, kind: "pass", context: "Check this" },
        { seq: 1, at: ago(50), from: "term_lead_1", to: "m1", taskId: null, kind: "goal", context: "Start here" },
        { seq: 3, at: ago(30), from: "m2", to: "term_lead_1", taskId: null, kind: "return", context: "Done" },
        { seq: 4, at: ago(20), from: "term_lead_1", to: "term_lead_1", taskId: null, kind: "summary", context: "All done" },
      ],
    });
    const tree = treeOf(run, "term_lead_1");
    const lead = tree.children[0]!;
    expect(lead.children.map((node) => node.label)).toEqual(["Goal → api#1", "Summary"]);
    const goal = lead.children[0]!;
    expect(goal.children.map((node) => node.label)).toEqual(["api#1 → ui#1"]);
    const pass = goal.children[0]!;
    expect(pass.children.map((node) => node.label)).toEqual(["ui#1 → Orchestrator"]);
  });

  it("leaves an empty tree with just the request and the lead when there is no work", () => {
    const tree = treeOf(baseRun({ members: [], tasks: [] }));
    expect(tree.children[0]!.kind).toBe("lead");
    expect(tree.children[0]!.children).toEqual([]);
  });
});

describe("diagram views and switcher acceptance", () => {
  it("renders the sequence diagram with aligned lifelines, live badge, folded count, multi-target arrows and clickable headers", async () => {
    const { SequenceDiagram } = await import("../src/ui/run/sequence");
    const run = baseRun({
      members: [
        ...baseRun().members,
        { role: "qa", agentId: "m3", title: "qa#1", state: "done", task: "", retired: true, agent: "claude", model: null },
      ],
      events: [
        event(1, { component: "brief", action: "confirm", direction: "in", from: "user", note: "go" }),
        event(2, { component: "tasks", action: "add", direction: "in", from: "lead", subject: "T1" }),
        event(3, { at: ago(5), component: "brief", action: "deliver", direction: "out", from: "lead", to: ["m1", "m3"], subject: "T1", count: 3 }),
      ],
    });
    const html = renderToString(
      React.createElement(SequenceDiagram, {
        run,
        now: NOW,
        leadId: "term_lead_1",
        onOpen: () => {},
        onFocusAgent: () => {},
      }),
    );
    expect(html).toContain("Sequence diagram");
    expect(html).toContain("r-live-pill");
    expect(html).toContain("live");
    expect(html).toContain("api#1");
    expect(html).toContain("qa#1");
    expect(html).toContain("r-seq-life retired");
    expect(html).toContain("replaced");
    expect(html).toContain("Task board");
    expect(html).toContain("T1");
    expect(html).toContain("×3");
    expect(html).toContain("r-seq-arrow");
    // Standard UML lifelines and activation bars (columns) under the participant boxes.
    expect(html).toContain("r-seq-line");
    expect(html).toContain("r-seq-bar");
    expect(html).toContain("r-seq-stem");
    // Lifelines stretch to row height and headers align with PAD = 14.
    expect(html).toContain('y2="100%"');
    expect(html).toContain("left:14px");
    // Clickable headers render buttons for lead/members/components, and div for user.
    expect(html).toContain('<button type="button" class="r-seq-life-btn" title="Show its terminal in Orca">');
    expect(html).toContain('<button type="button" class="r-seq-life-btn" title="Details">');
    expect(html).toContain('<div class="r-seq-life-btn">');
  });

  it("renders the empty sequence state when there are no events", async () => {
    const { SequenceDiagram } = await import("../src/ui/run/sequence");
    const html = renderToString(React.createElement(SequenceDiagram, { run: baseRun(), now: NOW }));
    expect(html).toContain("No events yet.");
  });

  it("renders the tree diagram across team, delegation, swarm and empty states with focus/open buttons", async () => {
    const { TreeDiagram } = await import("../src/ui/run/tree");
    const teamHtml = renderToString(
      React.createElement(TreeDiagram, {
        run: baseRun({
          title: "Very long request title ".repeat(6),
          members: [
            ...baseRun().members,
            { role: "qa", agentId: "m3", title: "qa#1", state: "done", task: "", retired: true, agent: "claude", model: null },
          ],
        }),
        leadId: "term_lead_1",
        onOpen: () => {},
        onFocusAgent: () => {},
      }),
    );
    expect(teamHtml).toContain("Tree diagram");
    expect(teamHtml).toContain("api#1");
    expect(teamHtml).toContain("r-tree-node member retired");
    expect(teamHtml).toContain("replaced");
    expect(teamHtml).toContain("T1");
    expect(teamHtml).toContain("r-tree-node");
    expect(teamHtml).toContain("r-tree-branch");
    expect(teamHtml).toContain('title="Show its terminal in Orca"');
    expect(teamHtml).toContain('title="Details"');

    const swarmHtml = renderToString(
      React.createElement(TreeDiagram, {
        run: baseRun({
          mode: "swarm",
          handoffs: [
            { seq: 1, at: ago(40), from: "term_lead_1", to: "m1", taskId: null, kind: "goal", context: "Investigate" },
            { seq: 2, at: ago(20), from: "m1", to: "term_lead_1", taskId: null, kind: "return", context: "Fixed" },
          ],
        }),
        leadId: "term_lead_1",
        onOpen: () => {},
        onFocusAgent: () => {},
      }),
    );
    expect(swarmHtml).toContain("Goal → api#1");
    expect(swarmHtml).toContain("api#1 → Orchestrator");
    expect(swarmHtml).not.toContain("term_lead_1");

    const emptyHtml = renderToString(React.createElement(TreeDiagram, { run: baseRun({ members: [], tasks: [] }) }));
    expect(emptyHtml).toContain("No members or work yet.");
  });

  it("renders the diagram switcher and sidebar RunOverview in en, zh and zh-Hant", async () => {
    const { DiagramSwitcher } = await import("../src/ui/run/switcher");
    const { RunOverview } = await import("../src/ui/run/index");

    const cases = [
      { locale: "en-US", tabs: ["Data flow", "Sequence", "Tree"], aria: "Diagram view" },
      { locale: "zh-CN", tabs: ["数据流", "时序图", "树状图"], aria: "图示视图" },
      { locale: "zh-TW", tabs: ["資料流", "時序圖", "樹狀圖"], aria: "圖示檢視" },
    ] as const;

    for (const entry of cases) {
      Object.defineProperty(globalThis, "window", {
        value: { orca: { locale: entry.locale }, navigator: { language: entry.locale } },
        writable: true,
      });
      const switcherHtml = renderToString(React.createElement(DiagramSwitcher, { value: "sequence", onChange: () => {} }));
      expect(switcherHtml).toContain(`aria-label="${entry.aria}"`);
      for (const label of entry.tabs) expect(switcherHtml).toContain(label);
      expect(switcherHtml).toContain('aria-selected="true"');

      const overviewHtml = renderToString(
        React.createElement(RunOverview, {
          run: baseRun({ events: [event(1, { component: "tasks", action: "add", direction: "in", from: "lead", subject: "T1" })] }),
          pending: null,
          leadId: "term_lead_1",
          onOpen: () => {},
          onFocusAgent: () => {},
        }),
      );
      expect(overviewHtml).toContain("r-diagram-switch");
      for (const label of entry.tabs) expect(overviewHtml).toContain(label);
    }
  });
});
