// The tree diagram: how a run branches from the request to the orchestrator, its members and the work each one holds.
// Team: members and their tasks (unowned tasks under the lead). Delegation: batches → packets → member. Swarm: the
// handoff tree.
import { useMemo, type CSSProperties } from "react";
import type { RunView } from "../../shared/views";
import { t } from "../i18n";
import { AgentAvatar, Icon, TONE } from "../kit";
import { memberTone, tint, type ComponentPage } from "./common";
import { treeOf, type TreeNode, type TreeNodeKind } from "./diagrams";

const NODE_ICON: Record<TreeNodeKind, string> = {
  root: "file-text",
  lead: "crown",
  member: "bot",
  task: "kanban",
  batch: "split",
  packet: "boxes",
  summary: "merge",
  handoff: "send",
};

const NODE_TONE: Record<TreeNodeKind, string> = {
  root: "var(--flow)",
  lead: "var(--lead)",
  member: TONE.idle,
  task: "var(--c-tasks)",
  batch: "var(--c-split)",
  packet: "var(--c-split)",
  summary: "var(--c-summary)",
  handoff: "var(--c-handoffs)",
};

export interface TreeDiagramProps {
  run: RunView;
  hint?: boolean;
  live?: Record<string, string | null>;
  leadId?: string | null;
  onOpen?(page: ComponentPage): void;
  onFocusAgent?(terminalId: string): void;
}

interface ItemProps {
  node: TreeNode;
  run: RunView;
  live?: Record<string, string | null>;
  leadId?: string | null;
  onOpen?(page: ComponentPage): void;
  onFocusAgent?(terminalId: string): void;
}

function TreeItem({ node, run, live, leadId, onOpen, onFocusAgent }: ItemProps) {
  const member = node.memberId ? run.members.find((entry) => entry.agentId === node.memberId) : undefined;
  const state = member ? memberTone(member, live?.[member.agentId]) : null;
  const focus = node.memberId && onFocusAgent ? node.memberId : node.kind === "lead" && leadId && onFocusAgent ? leadId : null;
  const press = focus ? () => onFocusAgent?.(focus) : node.component && onOpen ? () => onOpen?.(node.component!) : null;
  const tone = node.kind === "member" && state ? state.tone : NODE_TONE[node.kind];
  const nodeClass = `r-tree-node ${node.kind}${member?.retired ? " retired" : ""}`;
  const inner = (
    <>
      {member ? (
        <AgentAvatar agent={member.agent ?? "unknown"} model={member.model} size={22} title={`${member.agent ?? ""}${member.model ? ` · ${member.model}` : ""}`} />
      ) : (
        <span className="r-tree-tile" style={tint(tone)}><Icon name={NODE_ICON[node.kind]} size={13} /></span>
      )}
      <span className="r-tree-text">
        <span className="r-tree-label ellipsis" title={node.label}>{node.label}</span>
        {node.sub ? <span className="r-tree-sub ellipsis" title={node.sub}>{node.sub}</span> : null}
      </span>
      {state ? <span className={`dot${state.pulse ? " live" : ""}`} style={{ "--tone": state.tone } as CSSProperties} /> : null}
    </>
  );
  return (
    <li className="r-tree-item">
      {press ? (
        <button type="button" className={nodeClass} style={tint(tone)} onClick={press} title={focus ? t("report.focus") : t("flow.details")}>
          {inner}
        </button>
      ) : (
        <div className={nodeClass} style={tint(tone)}>{inner}</div>
      )}
      {node.children.length ? (
        <ul className="r-tree-branch">
          {node.children.map((child) => (
            <TreeItem key={child.id} node={child} run={run} live={live} leadId={leadId} onOpen={onOpen} onFocusAgent={onFocusAgent} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

export function TreeDiagram({ run, hint = true, live, leadId, onOpen, onFocusAgent }: TreeDiagramProps) {
  const root = useMemo(() => treeOf(run, leadId), [run, leadId]);
  const lead = root.children[0];
  return (
    <div className="r-diagram r-tree-diagram">
      <div className="r-diagram-head">
        <span className="label">{t("flow.tree.title")}</span>
      </div>
      {hint ? <div className="r-diagram-hint">{t("flow.tree.hint")}</div> : null}
      <div className="r-tree-scroll">
        <ul className="r-tree">
          <TreeItem node={root} run={run} live={live} leadId={leadId} onOpen={onOpen} onFocusAgent={onFocusAgent} />
        </ul>
      </div>
      {lead && !lead.children.length ? <div className="r-empty-line">{t("flow.tree.none")}</div> : null}
    </div>
  );
}
