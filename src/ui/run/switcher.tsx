// The switcher between the run's three diagrams: data flow, sequence and tree.
import { t } from "../i18n";
import { DIAGRAM_KINDS, type DiagramKind } from "./diagrams";

const LABEL: Record<DiagramKind, string> = {
  flow: "flow.view.flow",
  sequence: "flow.view.sequence",
  tree: "flow.view.tree",
};

export function DiagramSwitcher({ value, onChange }: { value: DiagramKind; onChange(next: DiagramKind): void }) {
  return (
    <div className="r-diagram-switch" role="tablist" aria-label={t("flow.view.label")}>
      {DIAGRAM_KINDS.map((kind) => (
        <button key={kind} type="button" role="tab" aria-selected={value === kind} className={value === kind ? "on" : ""} onClick={() => onChange(kind)}>
          {t(LABEL[kind])}
        </button>
      ))}
    </div>
  );
}
