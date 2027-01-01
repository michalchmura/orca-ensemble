// Models for the run's other two diagrams: the sequence diagram (every flow in time order) and the tree diagram
// (how the run branches from the request to the lead, its members and the work each one holds).
import { componentsOf, type RunComponent, type RunEvent } from "../../shared/flow";
import type { RunView } from "../../shared/views";
import { t } from "../i18n";

/** A flow this recent is drawn as live. */
export const LIVE_MS = 30_000;

export type DiagramKind = "flow" | "sequence" | "tree";
export const DIAGRAM_KINDS: readonly DiagramKind[] = ["flow", "sequence", "tree"];

export interface SequenceLifeline {
  id: string;
  kind: "party" | "component";
}

export interface SequenceMessage {
  from: string;
  to: string;
}

export interface SequenceRow {
  key: string;
  event: RunEvent;
  messages: SequenceMessage[];
  live: boolean;
}

export interface SequenceModel {
  lifelines: SequenceLifeline[];
  rows: SequenceRow[];
}

/** Every event as arrows between lifelines: a write goes party → component; what a component hands out goes component → each receiver. */
export function sequenceOf(run: Pick<RunView, "mode" | "events" | "members">, now: number): SequenceModel {
  const components = componentsOf(run.mode);
  const known = new Set<string>(["user", "lead", "plugin", ...run.members.map((member) => member.agentId), ...components]);
  const componentSet = new Set<string>(components);
  const parties = new Set<string>(["lead"]);
  const rows: SequenceRow[] = [];
  const ordered = [...run.events].sort((a, b) => a.seq - b.seq);
  for (const event of ordered) {
    const messages: SequenceMessage[] = [];
    const seen = new Set<string>();
    const add = (from: string, to: string) => {
      if (!known.has(from) || !known.has(to)) return;
      const edge = `${from}\u0000${to}`;
      if (seen.has(edge)) return;
      seen.add(edge);
      messages.push({ from, to });
      if (!componentSet.has(from)) parties.add(from);
      if (!componentSet.has(to)) parties.add(to);
    };
    if (event.direction === "in") add(event.from, event.component);
    else if (componentSet.has(event.component)) for (const target of event.to) add(event.component, target);
    if (!messages.length) continue;
    rows.push({ key: `e${event.seq}`, event, messages, live: now - Date.parse(event.at) < LIVE_MS });
  }
  const lifelines: SequenceLifeline[] = [
    ...(parties.has("user") ? [{ id: "user", kind: "party" as const }] : []),
    { id: "lead", kind: "party" as const },
    ...run.members
      .filter((member) => !member.retired || parties.has(member.agentId))
      .map((member) => ({ id: member.agentId, kind: "party" as const })),
    ...(parties.has("plugin") ? [{ id: "plugin", kind: "party" as const }] : []),
    ...components.map((component) => ({ id: component, kind: "component" as const })),
  ];
  return { lifelines, rows };
}

export interface ActivationSpan {
  /** First and last row indices (inclusive) of a continuous active span. */
  from: number;
  to: number;
}

/** Continuous spans of rows where a lifeline sends or receives a message: the activation bars of a sequence diagram. */
export function activationSpans(rows: readonly SequenceRow[], lifelineId: string): ActivationSpan[] {
  const spans: ActivationSpan[] = [];
  let start: number | null = null;
  rows.forEach((row, index) => {
    const active = row.messages.some((message) => message.from === lifelineId || message.to === lifelineId);
    if (active && start === null) start = index;
    if (!active && start !== null) {
      spans.push({ from: start, to: index - 1 });
      start = null;
    }
  });
  if (start !== null) spans.push({ from: start, to: rows.length - 1 });
  return spans;
}

export type TreeNodeKind = "root" | "lead" | "member" | "task" | "batch" | "packet" | "summary" | "handoff";

export interface TreeNode {
  id: string;
  kind: TreeNodeKind;
  label: string;
  sub?: string;
  component?: RunComponent;
  memberId?: string;
  taskId?: string;
  state?: string;
  children: TreeNode[];
}

const clip = (text: string, max = 72) => {
  const value = (text ?? "").replace(/\s+/g, " ").trim();
  return value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`;
};

const memberName = (run: Pick<RunView, "members" | "mode">, id: string, leadAgentId?: string | null): string => {
  if (id === "lead" || (leadAgentId && id === leadAgentId)) return t("flow.lead");
  if (id === "user") return t("flow.user");
  if (id === "plugin") return t("flow.plugin");
  return run.members.find((member) => member.agentId === id)?.title ?? id;
};

const taskNode = (task: RunView["tasks"][number], component: RunComponent = "tasks"): TreeNode => ({
  id: `task:${task.id}`,
  kind: "task",
  label: `${task.id} ${clip(task.title, 48)}`,
  sub: t(`session.taskState.${task.state}`),
  component,
  taskId: task.id,
  state: task.state,
  children: [],
});

/** The run as a tree: request → lead → (team) members → their tasks; (delegation) batches → packets → members; (swarm) the handoff tree. */
export function treeOf(run: Pick<RunView, "mode" | "title" | "members" | "tasks" | "batches" | "handoffs"> & { leadAgentId?: string | null }, leadId?: string | null): TreeNode {
  const leadAgentId = leadId ?? run.leadAgentId ?? null;
  const lead: TreeNode = { id: "lead", kind: "lead", label: t("flow.lead"), component: undefined, children: [] };
  const root: TreeNode = { id: "root", kind: "root", label: run.title || t("report.title"), children: [lead] };
  const taskComponent: RunComponent = run.mode === "delegation" ? "split" : "tasks";
  const taskOwner = (task: RunView["tasks"][number]): string | null =>
    task.owner ?? run.members.find((member) => member.title === task.ownerTitle)?.agentId ?? null;

  if (run.mode === "delegation" && run.batches.length) {
    const inBatch = new Set<string>();
    const memberNode = (member: RunView["members"][number], keyPrefix: string): TreeNode => ({
      id: `${keyPrefix}:member:${member.agentId}`,
      kind: "member",
      label: member.title,
      sub: member.retired ? `${member.role} · ${t("session.retired")}` : member.role,
      memberId: member.agentId,
      state: member.state,
      children: [],
    });
    run.batches.forEach((batch, batchIndex) => {
      const tasks = batch.taskIds
        .map((id) => run.tasks.find((task) => task.id === id))
        .filter((task): task is RunView["tasks"][number] => !!task);
      for (const task of tasks) inBatch.add(task.id);
      const batchKey = `batch:${batchIndex}:${batch.round}`;
      const node: TreeNode = {
        id: batchKey,
        kind: "batch",
        label: t("flow.split.batch", { round: batch.round }),
        sub: clip(batch.title, 60),
        component: "split",
        children: tasks.map((task) => {
          const packet = taskNode(task, "split");
          packet.id = `${batchKey}:packet:${task.id}`;
          packet.kind = "packet";
          const ownerId = taskOwner(task);
          const member = ownerId ? run.members.find((entry) => entry.agentId === ownerId) : undefined;
          if (member) packet.children.push(memberNode(member, `${batchKey}:${task.id}`));
          return packet;
        }),
      };
      if (batch.summarized) node.children.push({ id: `summary:${batchIndex}:${batch.round}`, kind: "summary", label: t("flow.component.summary"), component: "summary", children: [] });
      lead.children.push(node);
    });
    for (const task of run.tasks.filter((entry) => !inBatch.has(entry.id))) lead.children.push(taskNode(task, taskComponent));
    return root;
  }

  if (run.mode === "swarm" && run.handoffs?.length) {
    const isLead = (id: string) => id === "lead" || (!!leadAgentId && id === leadAgentId);
    const current = new Map<string, TreeNode>();
    const ordered = [...run.handoffs].sort((a, b) => a.seq - b.seq);
    for (const handoff of ordered) {
      const from = memberName(run, handoff.from, leadAgentId);
      const to = memberName(run, handoff.to, leadAgentId);
      const parent = isLead(handoff.from) ? lead : current.get(handoff.from) ?? lead;
      let label: string;
      if (handoff.kind === "goal") label = t("flow.tree.goal", { to });
      else if (handoff.kind === "summary") label = t("flow.tree.summary");
      else if (handoff.kind === "return") label = t("flow.tree.return", { from, to });
      else label = t("flow.tree.pass", { from, to });
      const node: TreeNode = {
        id: `handoff:${handoff.seq}`,
        kind: handoff.kind === "summary" ? "summary" : "handoff",
        label,
        sub: clip(handoff.context, 64),
        component: handoff.kind === "summary" ? "summary" : "handoffs",
        taskId: handoff.taskId ?? undefined,
        children: [],
      };
      parent.children.push(node);
      if (!isLead(handoff.to)) current.set(handoff.to, node);
    }
    return root;
  }

  const byOwner = new Map<string, TreeNode[]>();
  const loose: TreeNode[] = [];
  for (const task of run.tasks) {
    const owner = taskOwner(task);
    if (owner && owner !== "lead" && (!leadAgentId || owner !== leadAgentId) && run.members.some((member) => member.agentId === owner)) {
      byOwner.set(owner, [...(byOwner.get(owner) ?? []), taskNode(task, taskComponent)]);
    } else {
      loose.push(taskNode(task, taskComponent));
    }
  }
  for (const member of run.members) {
    lead.children.push({
      id: `member:${member.agentId}`,
      kind: "member",
      label: member.title,
      sub: member.retired ? `${member.role} · ${t("session.retired")}` : member.role,
      memberId: member.agentId,
      state: member.state,
      children: byOwner.get(member.agentId) ?? [],
    });
  }
  lead.children.push(...loose);
  return root;
}
