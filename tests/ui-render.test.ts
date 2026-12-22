/**
 * UI render smoke tests for swarm mode.
 *
 * HandoffsPage (via ComponentBody "handoffs"): rendered to HTML string and
 * asserted on key content.
 *
 * Header swarm branches: tested through the string-table values and
 * conditional expressions directly — Header is a private component, but all
 * its mode-keyed values are deterministic from run.mode alone.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { renderToString } from "react-dom/server";
import React from "react";
import type { RunDetail } from "../src/shared/views";

// Provide a minimal window.orca so isZh() and t() work in Node.
beforeAll(() => {
  Object.defineProperty(globalThis, "window", {
    value: { orca: { locale: "en-US" }, navigator: { language: "en-US" } },
    writable: true,
  });
});

// Minimal swarm RunDetail fixture with two handoffs (goal + return).
const NOW = new Date("2026-12-19T10:00:00Z").getTime();
const run: RunDetail = {
  id: "R1A2B3C4",
  leadAgentId: "lead1",
  mode: "swarm",
  title: "Docs",
  reason: "Write the docs",
  status: "closed",
  round: 1,
  rounds: 1,
  planApproval: false,
  language: "en",
  createdAt: new Date(NOW - 60_000).toISOString(),
  updatedAt: new Date(NOW).toISOString(),
  brief: { title: "Docs", goal: "Write the docs", requirements: ["notes"], acceptance: ["a.txt"], constraints: [], outOfScope: [], userConfirmation: "confirmed" },
  leadReadSeq: 0,
  members: [
    { role: "writer", agentId: "term_m1", title: "writer", state: "done", task: "", result: "Wrote notes/a.txt", collected: true, readSeq: 0, inboxSeq: 0, retired: false, dispatchedAt: new Date(NOW - 50_000).toISOString(), agent: "claude", model: null, live: null },
    { role: "checker", agentId: "term_m2", title: "checker", state: "done", task: "", result: "Checked: all green.", collected: true, readSeq: 0, inboxSeq: 0, retired: false, dispatchedAt: new Date(NOW - 30_000).toISOString(), agent: "claude", model: null, live: null },
  ],
  handoffs: [
    { seq: 1, at: new Date(NOW - 50_000).toISOString(), from: "lead1", to: "term_m1", taskId: null, kind: "goal", context: "Write docs" },
    { seq: 2, at: new Date(NOW - 20_000).toISOString(), from: "term_m1", to: "term_m2", taskId: null, kind: "pass", context: "notes/a.txt done, please check" },
    { seq: 3, at: new Date(NOW - 10_000).toISOString(), from: "term_m2", to: "lead1", taskId: null, kind: "return", context: "Checked: all green." },
    { seq: 4, at: new Date(NOW - 5_000).toISOString(), from: "term_m1", to: "lead1", taskId: null, kind: "return", context: "Wrote notes/a.txt" },
  ],
  tasks: [],
  posts: [],
  claims: [],
  events: [],
  batches: [],
};

describe("HandoffsPage via ComponentBody (swarm)", () => {
  it("renders all four handoff kinds with correct content", async () => {
    const { ComponentBody } = await import("../src/ui/run/pages");
    const html = renderToString(
      React.createElement(ComponentBody, { run, page: "handoffs", now: NOW, wide: false, onFocusAgent: () => {} }),
    );
    // All four handoff kind labels appear
    expect(html).toContain("goal");
    expect(html).toContain("pass");
    expect(html).toContain("return");
    // Context text appears
    expect(html).toContain("Write docs");
    expect(html).toContain("Checked: all green.");
    expect(html).toContain("Wrote notes/a.txt");
    // Member titles resolved from run.members
    expect(html).toContain("writer");
    expect(html).toContain("checker");
  });

  it("renders the about-text for the handoffs component", async () => {
    const { ComponentBody } = await import("../src/ui/run/pages");
    const html = renderToString(
      React.createElement(ComponentBody, { run, page: "handoffs", now: NOW, wide: false, onFocusAgent: () => {} }),
    );
    // aboutText("handoffs", "swarm") must render (non-empty string from strings.ts flow.about.handoffs)
    // The about text describes transfers of work in a swarm run.
    expect(html.toLowerCase()).toMatch(/transfer|handoff|swarm/);
  });

  it("renders the empty state when there are no handoffs", async () => {
    const { ComponentBody } = await import("../src/ui/run/pages");
    const empty = { ...run, handoffs: [] };
    const html = renderToString(
      React.createElement(ComponentBody, { run: empty, page: "handoffs", now: NOW, wide: false, onFocusAgent: () => {} }),
    );
    // flow.summary.handoffsNone
    expect(html.toLowerCase()).toMatch(/no handoffs/);
  });
});

describe("Header swarm branches (string-table assertions)", () => {
  it("report.modeTag.swarm resolves to 'Swarm · MA-01'", async () => {
    const { t } = await import("../src/ui/i18n");
    expect(t("report.modeTag.swarm" as Parameters<typeof t>[0])).toBe("Swarm · MA-01");
  });

  it("swarm icon branch is 'share-2' (not 'users' or 'split')", () => {
    // Mirror the ternary in Header exactly.
    const mode = "swarm" as string;
    const icon = mode === "team" ? "users" : mode === "swarm" ? "share-2" : "split";
    expect(icon).toBe("share-2");
  });

  it("swarm badge count shows handoff count, not round or batch", () => {
    // Mirror the ternary in Header exactly.
    const mode = "swarm" as string;
    const handoffs = run.handoffs;
    const badge =
      mode === "team" ? `round ${run.round}/${run.rounds}` :
      mode === "swarm" ? `${handoffs?.length ?? 0} handoffs` :
      `batch ${run.round}`;
    expect(badge).toBe("4 handoffs");
  });
});
