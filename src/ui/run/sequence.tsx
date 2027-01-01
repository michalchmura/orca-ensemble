// The sequence diagram, in the usual UML form: participant boxes across the top, a dashed lifeline under each one,
// activation bars on the lifelines wherever a participant sends or receives, and the flows as labelled arrows in time
// order from top to bottom.
import { useEffect, useMemo, useRef, type CSSProperties } from "react";
import type { RunView } from "../../shared/views";
import { t } from "../i18n";
import { AgentAvatar, Icon, TONE } from "../kit";
import { agoText, componentColor, componentName, COMPONENT_ICON, describeEvent, memberTone, partyName, tint, useWidth, type ComponentPage } from "./common";
import { activationSpans, sequenceOf, type SequenceLifeline } from "./diagrams";

const PAD = 14;
const TOP = 18;
const STEP = 20;
const GUTTER = 56;
const BAR = 10;

const partyIcon = (party: string) => (party === "user" ? "user" : party === "lead" ? "crown" : party === "plugin" ? "plug" : "bot");

const clipText = (text: string, max = 22) => {
  const value = (text ?? "").replace(/\s+/g, " ").trim();
  return value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`;
};

export interface SequenceDiagramProps {
  run: RunView;
  now: number;
  hint?: boolean;
  live?: Record<string, string | null>;
  leadId?: string | null;
  onOpen?(page: ComponentPage): void;
  onFocusAgent?(terminalId: string): void;
}

export function SequenceDiagram({ run, now, hint = true, live, leadId, onOpen, onFocusAgent }: SequenceDiagramProps) {
  const outer = useRef<HTMLDivElement>(null);
  const outerWidth = useWidth(outer);
  const narrow = outerWidth > 0 && outerWidth < 520;
  const col = narrow ? 136 : 168;
  const labelMax = narrow ? 15 : 22;

  const model = useMemo(() => sequenceOf(run, now), [run, now]);
  const scroller = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const { lifelines, rows } = model;
  const indexOf = new Map(lifelines.map((line, index) => [line.id, index]));
  const width = lifelines.length * col;
  const canvasWidth = width + PAD * 2;
  const lastKey = rows.at(-1)?.key ?? "";
  const spans = useMemo(() => new Map(lifelines.map((line) => [line.id, activationSpans(rows, line.id)])), [lifelines, rows]);

  useEffect(() => {
    const node = scroller.current;
    if (node && stuck.current) node.scrollTop = node.scrollHeight;
  }, [rows.length, lastKey]);

  const focusId = (line: SequenceLifeline): string | null => {
    if (line.kind !== "party") return null;
    if (line.id === "lead") return leadId ?? null;
    return run.members.some((member) => member.agentId === line.id) ? line.id : null;
  };

  const lifelineLabel = (line: SequenceLifeline) => {
    if (line.kind === "component") return componentName(line.id as never, run.mode);
    return partyName(line.id, run.members);
  };

  const headerCell = (line: SequenceLifeline, index: number) => {
    const member = line.kind === "party" ? run.members.find((entry) => entry.agentId === line.id) : undefined;
    const state = member ? memberTone(member, live?.[member.agentId]) : null;
    const id = focusId(line);
    const clickable = line.kind === "component" ? !!onOpen : !!id && !!onFocusAgent;
    const sub = member ? (member.retired ? `${member.role} · ${t("session.retired")}` : member.role) : null;
    const inner = (
      <>
        {member ? (
          <AgentAvatar agent={member.agent ?? "unknown"} model={member.model} size={22} title={`${member.agent ?? ""}${member.model ? ` · ${member.model}` : ""}`} />
        ) : line.kind === "component" ? (
          <span className="r-ctile tiny" style={tint(componentColor(line.id as never))}><Icon name={COMPONENT_ICON[line.id as never]} size={11} /></span>
        ) : (
          <span className="r-seq-icon" style={{ "--tone": line.id === "lead" ? "var(--lead)" : TONE.idle } as CSSProperties}><Icon name={partyIcon(line.id)} size={13} /></span>
        )}
        <span className="r-seq-life-text">
          <span className="r-seq-life-name ellipsis" title={lifelineLabel(line)}>{lifelineLabel(line)}</span>
          {member ? <span className="r-seq-life-sub ellipsis" title={sub ?? undefined}><span className={`dot${state?.pulse ? " live" : ""}`} style={{ "--tone": state?.tone ?? TONE.idle } as CSSProperties} />{sub}</span> : null}
        </span>
      </>
    );
    return (
      <div
        key={line.id}
        className={`r-seq-life${line.kind === "component" ? " comp" : ""}${member?.retired ? " retired" : ""}`}
        style={{ left: PAD + index * col, width: col, ...(line.kind === "component" ? tint(componentColor(line.id as never)) : {}) }}
      >
        {clickable ? (
          <button
            type="button"
            className="r-seq-life-btn"
            title={line.kind === "component" ? t("flow.details") : t("report.focus")}
            onClick={() => {
              if (line.kind === "component") onOpen?.(line.id as ComponentPage);
              else if (id) onFocusAgent?.(id);
            }}
          >
            {inner}
          </button>
        ) : (
          <div className="r-seq-life-btn">{inner}</div>
        )}
      </div>
    );
  };

  const spanAt = (lineId: string, rowIndex: number) => (spans.get(lineId) ?? []).find((span) => rowIndex >= span.from && rowIndex <= span.to);

  return (
    <div ref={outer} className="r-diagram r-sequence">
      <div className="r-diagram-head">
        <span className="label">{t("flow.sequence.title")}</span>
        {rows.some((row) => row.live) ? <span className="r-live-pill"><span className="r-live-dot" />{t("flow.live")}</span> : null}
      </div>
      {hint ? <div className="r-diagram-hint">{t("flow.sequence.hint")}</div> : null}
      {!rows.length ? (
        <div className="r-empty-line">{t("flow.sequence.none")}</div>
      ) : (
        <div
          ref={scroller}
          className="r-seq-scroll"
          onScroll={(event) => {
            const node = event.currentTarget;
            stuck.current = node.scrollHeight - node.scrollTop - node.clientHeight < 40;
          }}
        >
          <div className="r-seq" style={{ width: GUTTER + canvasWidth }}>
            <div className="r-seq-row r-seq-head" style={{ gridTemplateColumns: `${GUTTER}px ${canvasWidth}px` }}>
              <div className="r-seq-corner" />
              <div className="r-seq-canvas" style={{ width: canvasWidth }}>
                {lifelines.map((line, index) => (
                  <div key={`stem:${line.id}`} className="r-seq-stem" style={{ left: PAD + index * col + col / 2 }} />
                ))}
                {lifelines.map((line, index) => headerCell(line, index))}
              </div>
            </div>
            {rows.map(({ key, event, messages, live: isLive }, rowIndex) => {
              const height = Math.max(44, TOP + messages.length * STEP + 6);
              const label = clipText(event.subject || event.note, labelMax);
              const fullText = describeEvent(event, run.members);
              return (
                <div
                  key={key}
                  className={`r-seq-row${isLive ? " live" : ""}`}
                  style={{ gridTemplateColumns: `${GUTTER}px ${canvasWidth}px` }}
                  title={fullText}
                  aria-label={fullText}
                >
                  <div className="r-seq-gutter">
                    <span className="r-seq-ago" title={new Date(event.at).toLocaleString()}>
                      {isLive ? <span className="r-live-dot small" /> : null}
                      {agoText(event.at, now)}
                    </span>
                    {event.count > 1 ? <span className="r-seq-count">{`×${event.count}`}</span> : null}
                  </div>
                  <div className="r-seq-canvas" style={{ width: canvasWidth, height }}>
                    <span className="r-seq-sr">{fullText}</span>
                    <svg className="r-seq-svg" width={canvasWidth} height={height} style={tint(componentColor(event.component))} aria-hidden>
                      {lifelines.map((line, index) => {
                        const x = PAD + index * col + col / 2;
                        return <line key={line.id} x1={x} x2={x} y1={0} y2="100%" className="r-seq-line" />;
                      })}
                      {messages.map((message, index) => {
                        const fromIndex = indexOf.get(message.from);
                        const toIndex = indexOf.get(message.to);
                        if (fromIndex === undefined || toIndex === undefined) return null;
                        const cx1 = PAD + fromIndex * col + col / 2;
                        const cx2 = PAD + toIndex * col + col / 2;
                        const y = TOP + index * STEP;
                        if (fromIndex === toIndex) {
                          const loop = 18;
                          const d = `M${cx1 + BAR / 2},${y} C${cx1 + BAR / 2 + loop},${y} ${cx1 + BAR / 2 + loop},${y + 12} ${cx1 + BAR / 2},${y + 12}`;
                          return (
                            <g key={`${message.from}>${message.to}>${index}`} className="r-seq-msg">
                              <path d={d} className="r-seq-arrow" fill="none" />
                              <path d={`M${cx1 + BAR / 2},${y + 12} L${cx1 + BAR / 2 - 4},${y + 7} L${cx1 + BAR / 2 + 4},${y + 7} Z`} className="r-seq-arrowhead" />
                              {index === 0 && label ? <text x={cx1 + loop + 10} y={y + 3} className="r-seq-label" textAnchor="start">{label}</text> : null}
                            </g>
                          );
                        }
                        const right = cx2 > cx1;
                        const dir = right ? 1 : -1;
                        const x1 = cx1 + (BAR / 2) * dir;
                        const tip = cx2 - (BAR / 2) * dir;
                        const shaft = tip - 8 * dir;
                        const mid = (cx1 + cx2) / 2;
                        return (
                          <g key={`${message.from}>${message.to}>${index}`} className="r-seq-msg">
                            <line x1={x1} y1={y} x2={shaft} y2={y} className="r-seq-arrow" />
                            <path d={`M${tip},${y} L${tip - 8 * dir},${y - 4} L${tip - 8 * dir},${y + 4} Z`} className="r-seq-arrowhead" />
                            {index === 0 && label ? (
                              <text x={mid} y={y - 6} textAnchor="middle" className="r-seq-label">
                                <tspan className="r-seq-label-bg">{label}</tspan>
                                {event.count > 1 ? <tspan className="r-seq-label-count">{` ×${event.count}`}</tspan> : null}
                              </text>
                            ) : null}
                          </g>
                        );
                      })}
                    </svg>
                    {lifelines.map((line, index) => {
                      const span = spanAt(line.id, rowIndex);
                      if (!span) return null;
                      const start = span.from === rowIndex;
                      const end = span.to === rowIndex;
                      return (
                        <div
                          key={`bar:${line.id}`}
                          className={`r-seq-bar${start ? " start" : ""}${end ? " end" : ""}`}
                          style={{ left: PAD + index * col + col / 2 - BAR / 2, width: BAR, ...(line.kind === "component" ? tint(componentColor(line.id as never)) : {}) }}
                        />
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
