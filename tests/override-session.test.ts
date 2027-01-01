// Tests for temporary Start-tab team overrides: in-memory session, diffing, source resolution, and UI rendering.
import React from "react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { checkTeam, type Team } from "../src/shared/team";
import type { AppState, StartInput } from "../src/shared/views";
import {
  createOverrideSession,
  isTeamModified,
  resolveStartTeamSource,
} from "../src/ui/panel/override-session";
import { OverrideEditor } from "../src/ui/panel/override-editor";
import { StartTab, teamChoiceKey } from "../src/ui/panel/start";
import { Editor } from "../src/ui/team/Editor";
import { toDraft, type Draft } from "../src/ui/team/draft";
import type { TeamFileEntry } from "../src/ui/panel/team-files";

let mockedTeamFiles: TeamFileEntry[] | null = [];

vi.mock("../src/ui/panel/team-files", () => ({
  useTeamFiles: () => ({ files: mockedTeamFiles, reload: () => {} }),
  reloadTeamFiles: () => {},
}));

const parseTeam = (raw: unknown): Team => {
  const checked = checkTeam(raw);
  if (!checked.ok) throw new Error(checked.errors.join("; "));
  return checked.team;
};

const baseTeam = parseTeam({
  version: 1,
  name: "default-team",
  goal: "Ship features safely",
  mode: "auto",
  lead: { agent: "claude", model: "sonnet", effort: "medium" },
  roles: [
    {
      name: "coder",
      agent: "codex",
      model: "gpt-5.5",
      effort: "high",
      folders: ["src/"],
      instructions: "Implement features cleanly.",
    },
  ],
  candidates: [
    { name: "reviewer", agent: "claude", model: "opus", notes: "Review diffs" },
  ],
  autoApprove: false,
  maxMembers: 4,
});

const draftFrom = (team: Team): Draft => ({
  kind: "team",
  team: toDraft(structuredClone(team) as unknown as Record<string, unknown>).team,
});

const setLocale = (locale: string) => {
  Object.defineProperty(globalThis, "window", {
    value: { orca: { locale }, navigator: { language: locale } },
    writable: true,
    configurable: true,
  });
};

const makeAppState = (overrides: Partial<AppState> = {}): AppState =>
  ({
    focused: {
      workspaceId: "w1",
      name: "app",
      branch: "main",
      path: "/code/app",
      hostId: "local",
      projectId: "p1",
      projectPath: "/code/app",
      projectName: "app",
      projectKind: "git",
      agents: [],
    },
    leads: [],
    planners: [],
    projects: [],
    presets: [
      {
        id: "preset-1",
        team: baseTeam,
        updatedAt: "2026-12-27T00:00:00Z",
      },
    ],
    settings: {
      language: "auto",
      directive: true,
      defaultTeam: "",
      plannerAgent: "claude",
      plannerModel: "",
      runTitleInTabs: false,
    },
    locale: "zh-CN",
    pluginReady: { cli: true, problems: [] },
    ...overrides,
  }) as unknown as AppState;

beforeAll(() => {
  setLocale("zh-CN");
});

beforeEach(() => {
  setLocale("zh-CN");
  mockedTeamFiles = [];
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createOverrideSession", () => {
  it("deep-clones initial team so mutating the session does not pollute baseTeam", () => {
    const original = structuredClone(baseTeam);
    const snapshot = structuredClone(baseTeam);
    const session = createOverrideSession(original);

    expect(session.readOnly).toBe(false);
    expect(session.value.kind).toBe("team");
    if (session.value.kind !== "team") throw new Error("expected team draft");

    // Mutate nested fields directly on the session draft value.
    session.value.team.name = "mutated";
    session.value.team.lead.agent = "gemini";
    session.value.team.roles[0]!.folders.push("tests/");
    session.value.team.roles[0]!.instructions = "mutated instructions";
    session.value.team.candidates[0]!.notes = "mutated notes";

    expect(original).toEqual(snapshot);
  });

  it("updates only in-memory value on change()", () => {
    const session = createOverrideSession(baseTeam);
    const next = draftFrom({ ...baseTeam, name: "temp-override" });
    session.change(next);

    expect(session.value).toBe(next);
    expect(session.value.kind === "team" && session.value.team.name).toBe("temp-override");
    expect(baseTeam.name).toBe("default-team");
  });

  it("resolves flush() immediately with zero external IO or storage calls", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const session = createOverrideSession(baseTeam);
    session.change(draftFrom({ ...baseTeam, goal: "Temporary goal" }));

    await expect(session.flush()).resolves.toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("returns a disposable from onReplace", () => {
    const session = createOverrideSession(baseTeam);
    const listener = vi.fn();
    const disposable = session.onReplace(listener);

    expect(disposable).toBeDefined();
    expect(typeof disposable.dispose).toBe("function");
    expect(() => disposable.dispose()).not.toThrow();
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("isTeamModified", () => {
  it("returns false for identical teams and ignores key order / undefined fields", () => {
    const reordered = {
      maxMembers: baseTeam.maxMembers,
      autoApprove: baseTeam.autoApprove,
      candidates: baseTeam.candidates.map((c) => ({ ...c, effort: undefined })),
      roles: baseTeam.roles.map((r) => ({ ...r, openCodeAgent: undefined })),
      lead: { effort: baseTeam.lead.effort, model: baseTeam.lead.model, agent: baseTeam.lead.agent },
      mode: baseTeam.mode,
      goal: baseTeam.goal,
      name: baseTeam.name,
      version: baseTeam.version,
      language: undefined,
    } as unknown as Team;

    expect(isTeamModified(baseTeam, structuredClone(baseTeam))).toBe(false);
    expect(isTeamModified(baseTeam, reordered)).toBe(false);
  });

  it("detects modifications to lead, roles, candidates, goal, mode, autoApprove, and maxMembers", () => {
    const cases: Array<[string, Team]> = [
      ["lead.agent", { ...baseTeam, lead: { ...baseTeam.lead, agent: "codex" } }],
      ["lead.model", { ...baseTeam, lead: { ...baseTeam.lead, model: "opus" } }],
      ["lead.effort", { ...baseTeam, lead: { ...baseTeam.lead, effort: "high" } }],
      ["role added", { ...baseTeam, roles: [...baseTeam.roles, { name: "qa", agent: "claude", model: undefined, effort: undefined, folders: [], instructions: "Test" }] }],
      ["role removed", { ...baseTeam, roles: [] }],
      ["role instructions changed", { ...baseTeam, roles: [{ ...baseTeam.roles[0]!, instructions: "Updated instructions." }] }],
      ["candidates changed", { ...baseTeam, candidates: [{ name: "alt", agent: "gemini", model: undefined, effort: undefined, notes: "Fast" }] }],
      ["goal changed", { ...baseTeam, goal: "Different goal" }],
      ["mode changed", { ...baseTeam, mode: "swarm" }],
      ["autoApprove changed", { ...baseTeam, autoApprove: true }],
      ["maxMembers changed", { ...baseTeam, maxMembers: 6 }],
    ];

    for (const [label, modified] of cases) {
      expect(isTeamModified(baseTeam, modified), label).toBe(true);
    }
  });

  it("returns false after reverting modified fields back to original values", () => {
    const modified: Team = {
      ...baseTeam,
      goal: "Temporary goal",
      mode: "team",
      autoApprove: true,
      maxMembers: 8,
      lead: { ...baseTeam.lead, model: "opus" },
    };
    expect(isTeamModified(baseTeam, modified)).toBe(true);

    const reverted: Team = {
      ...modified,
      goal: baseTeam.goal,
      mode: baseTeam.mode,
      autoApprove: baseTeam.autoApprove,
      maxMembers: baseTeam.maxMembers,
      lead: { ...modified.lead, model: baseTeam.lead.model },
    };
    expect(isTeamModified(baseTeam, reverted)).toBe(false);
  });
});

describe("resolveStartTeamSource", () => {
  it("returns original file and preset sources untouched when override is absent", () => {
    const fileSource: StartInput["team"] = { kind: "file", file: "team.json", root: "/code/app" };
    const presetSource: StartInput["team"] = { kind: "preset", presetId: "preset-1" };

    expect(resolveStartTeamSource(fileSource)).toBe(fileSource);
    expect(resolveStartTeamSource(presetSource, undefined)).toBe(presetSource);
  });

  it("returns an inline deep-cloned snapshot that is isolated from the override object", () => {
    const fileSource: StartInput["team"] = { kind: "file", file: "team.json", root: "/code/app" };
    const overrideTeam = structuredClone({ ...baseTeam, goal: "One-off goal" });
    const originalSnapshot = structuredClone(overrideTeam);

    const resolved = resolveStartTeamSource(fileSource, overrideTeam);
    expect(resolved.kind).toBe("inline");
    if (resolved.kind !== "inline") throw new Error("expected inline source");
    expect(resolved.team).toEqual(originalSnapshot);
    expect(resolved.team).not.toBe(overrideTeam);

    // Mutating the resolved snapshot must not pollute the original override object.
    resolved.team.lead.agent = "mutated-lead";
    resolved.team.roles[0]!.instructions = "mutated role";
    expect(overrideTeam).toEqual(originalSnapshot);

    // Mutating the original override object must not affect the already resolved snapshot.
    overrideTeam.lead.model = "changed-later";
    overrideTeam.roles[0]!.folders.push("other/");
    expect(resolved.team.lead.model).toBe(originalSnapshot.lead.model);
    expect(resolved.team.roles[0]!.folders).toEqual(originalSnapshot.roles[0]!.folders);
  });
});

describe("teamChoiceKey", () => {
  it("scopes file keys by workspace root so same-named files do not collide", () => {
    const repoA = teamChoiceKey({ kind: "file", root: "/repo-a", file: ".agents/teams/dev.team.json" });
    const repoB = teamChoiceKey({ kind: "file", root: "/repo-b", file: ".agents/teams/dev.team.json" });

    expect(repoA).toBe("file:/repo-a:.agents/teams/dev.team.json");
    expect(repoB).toBe("file:/repo-b:.agents/teams/dev.team.json");
    expect(repoA).not.toBe(repoB);
  });

  it("returns preset:<id> for preset sources and inline for inline sources", () => {
    expect(teamChoiceKey({ kind: "preset", presetId: "p-42" })).toBe("preset:p-42");
    expect(teamChoiceKey({ kind: "inline", team: baseTeam })).toBe("inline");
  });
});

describe("Editor and OverrideEditor rendering", () => {
  it("renders Editor variant='override' with session-only hint, Apply/Reset buttons, and no Save/Start/SavePreset buttons", () => {
    const session = createOverrideSession(baseTeam);
    const html = renderToString(
      React.createElement(Editor, {
        session,
        variant: "override",
        overrideLabel: "默认模板",
        onBack: () => {},
        onApply: () => {},
        onReset: () => {},
      }),
    );

    expect(html).toContain("仅本次生效");
    expect(html).toContain("不修改原模板或预设");
    expect(html).toContain("应用并返回");
    expect(html).toContain("还原默认");
    expect(html).not.toContain("另存为预设");
    expect(html).not.toContain("启动会话");
    expect(html).not.toContain("⌘S");
  });

  it("renders OverrideEditor wrapper with template label and session-only banner", () => {
    const html = renderToString(
      React.createElement(OverrideEditor, {
        baseTeam,
        initialTeam: { ...baseTeam, goal: "Temp override goal" },
        templateLabel: "研发团队模板",
        onApply: () => {},
        onCancel: () => {},
      }),
    );

    expect(html).toContain("研发团队模板");
    expect(html).toContain("仅本次生效");
    expect(html).toContain("应用并返回");
    expect(html).toContain("还原默认");
  });

  it("disables the Apply button and shows error banner when draft is invalid (no roles and no candidates)", () => {
    const invalidTeam: Team = {
      ...baseTeam,
      roles: [],
      candidates: [],
    };
    const session = createOverrideSession(invalidTeam);
    const html = renderToString(
      React.createElement(Editor, {
        session,
        variant: "override",
        overrideLabel: "无效草稿",
        onBack: () => {},
        onApply: () => {},
        onReset: () => {},
      }),
    );

    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*应用并返回<\/button>/);
    expect(html).toContain("请先修正后再应用");
  });

  it("keeps Editor variant='file' and variant='preset' rendering normally", () => {
    const fileHtml = renderToString(
      React.createElement(Editor, {
        session: createOverrideSession(baseTeam),
        variant: "file",
      }),
    );
    expect(fileHtml).toContain("另存为预设");
    expect(fileHtml).toContain("⌘S");
    expect(fileHtml).not.toContain("仅本次生效");
    expect(fileHtml).not.toContain("应用并返回");

    const presetHtml = renderToString(
      React.createElement(Editor, {
        session: createOverrideSession(baseTeam),
        variant: "preset",
        onBack: () => {},
      }),
    );
    expect(presetHtml).not.toContain("另存为预设");
    expect(presetHtml).toContain("⌘S");
    expect(presetHtml).not.toContain("仅本次生效");
    expect(presetHtml).not.toContain("应用并返回");
  });
});

describe("StartTab override rendering", () => {
  it("shows the customize button when the selected template has no override", () => {
    const state = makeAppState();
    const html = renderToString(
      React.createElement(StartTab, {
        state,
        overrides: {},
        onEditOverride: () => {},
        onResetOverride: () => {},
        onStarted: () => {},
      }),
    );

    expect(html).toContain("临时修改本次配置");
    expect(html).not.toContain("已临时修改");
    expect(html).not.toContain("还原默认");
  });

  it("shows modified badge, reset button, overridden summary, and mode hint when override is present", () => {
    const overrideTeam = parseTeam({
      version: 1,
      name: "override-team",
      goal: "Run as swarm",
      mode: "swarm",
      lead: { agent: "gemini", model: "pro", effort: "high" },
      roles: [
        { name: "arch", agent: "claude", folders: [], instructions: "Design" },
        { name: "dev", agent: "codex", folders: [], instructions: "Build" },
      ],
      candidates: [
        { name: "qa", agent: "claude", notes: "Verify" },
        { name: "sec", agent: "gemini", notes: "Audit" },
        { name: "doc", agent: "codex", notes: "Write" },
      ],
    });
    const state = makeAppState();
    const html = renderToString(
      React.createElement(StartTab, {
        state,
        overrides: { "preset:preset-1": overrideTeam },
        onEditOverride: () => {},
        onResetOverride: () => {},
        onStarted: () => {},
      }),
    );

    expect(html).toContain("已临时修改");
    expect(html).toContain("已临时修改 · 仅本次生效");
    expect(html).toContain("还原默认");
    expect(html).toContain("gemini");
    expect(html).toContain("2 个角色");
    expect(html).toContain("3 个候选成员");
    // Swarm mode hint from STRINGS.zh.mode.swarmHint
    expect(html).toContain("蜂群");
  });

  it("matches file overrides using the workspace-scoped teamChoiceKey without cross-repo collision", () => {
    mockedTeamFiles = [
      { file: ".agents/teams/dev.team.json", title: "Dev Team", team: baseTeam, errors: [] },
    ];
    const otherRepoKey = teamChoiceKey({ kind: "file", root: "/other-repo", file: ".agents/teams/dev.team.json" });
    const overrideTeam = parseTeam({
      ...baseTeam,
      lead: { agent: "gemini", model: "pro", effort: "high" },
    });
    const state = makeAppState({ presets: [] });

    const unmatchedHtml = renderToString(
      React.createElement(StartTab, {
        state,
        overrides: { [otherRepoKey]: overrideTeam },
        onEditOverride: () => {},
        onResetOverride: () => {},
        onStarted: () => {},
      }),
    );
    expect(unmatchedHtml).toContain("临时修改本次配置");
    expect(unmatchedHtml).not.toContain("已临时修改");

    const currentRepoKey = teamChoiceKey({ kind: "file", root: "/code/app", file: ".agents/teams/dev.team.json" });
    const matchedHtml = renderToString(
      React.createElement(StartTab, {
        state,
        overrides: { [currentRepoKey]: overrideTeam },
        onEditOverride: () => {},
        onResetOverride: () => {},
        onStarted: () => {},
      }),
    );
    expect(matchedHtml).toContain("已临时修改 · 仅本次生效");
    expect(matchedHtml).toContain("gemini");
  });
});
