// scripts/fork-brand.mjs: marks the fork as "[MC] Ensemble" wherever Orca shows the plugin's name, on a copy of this
// repository's own files, so a rename upstream (or here) that the brand no longer finds fails here first.
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repo = resolve(__dirname, "..");
const script = join(repo, "scripts", "fork-brand.mjs");
const FILES = ["orca-plugin.json", "README.md", "src/ui/strings.ts", "src/worker/main.ts", "src/worker/api.ts", "src/worker/collab.ts", "src/worker/adapter.ts"];

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "fork-brand-"));
  for (const file of FILES) cpSync(join(repo, file), join(root, file));
  // Start from upstream's names even when this checkout is a branded release.
  for (const file of FILES) writeFileSync(join(root, file), readFileSync(join(root, file), "utf8").split("[MC] ").join(""));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const run = (...args: string[]) => spawnSync(process.execPath, [script, "--root", root, ...args], { encoding: "utf8" });
const read = (file: string) => readFileSync(join(root, file), "utf8");
const manifest = () => JSON.parse(read("orca-plugin.json"));

describe("fork-brand", () => {
  it("names the plugin [MC] Ensemble in the manifest, keeping its id", () => {
    expect(run().status).toBe(0);
    const m = manifest();
    expect(m.id).toBe("ensemble");
    expect(m.name).toBe("[MC] Ensemble");
    expect(m.contributes.panels.find((p: { id: string }) => p.id === "dashboard").title).toBe("[MC] Ensemble");
    expect(m.contributes.commands.length).toBeGreaterThan(0);
    for (const command of m.contributes.commands) expect(command.title).toMatch(/^\[MC\] Ensemble: /);
    expect(m.contributes.statusBarItems.find((i: { id: string }) => i.id === "teams").tooltip).toBe("[MC] Ensemble");
  });

  it("changes nothing else in the manifest", () => {
    const before = read("orca-plugin.json");
    run();
    const after = read("orca-plugin.json");
    const removed = before.split("\n").filter((line, i) => line !== after.split("\n")[i]);
    expect(removed.length).toBe(6);
    for (const line of removed) expect(line).toMatch(/"(name|title|tooltip)": "Ensemble/);
    expect(after.split("[MC] ").join("")).toBe(before);
  });

  it("brands the README title, the panel header, the status tooltip, notifications and the mail terminal", () => {
    run();
    expect(read("README.md").split("\n").find((line) => line.startsWith("# "))).toMatch(/^# \[MC\] Ensemble for Orca/);
    const strings = read("src/ui/strings.ts");
    for (const title of ["[MC] Ensemble", "[MC] 智能体团队", "[MC] 代理團隊"]) expect(strings).toContain(`"title": "${title}",`);
    expect(read("src/worker/main.ts")).toContain('inLanguage(lang, "[MC] Ensemble: open the panel", "[MC] 智能体团队：打开面板", "[MC] 代理團隊：開啟面板")');
    expect(read("src/worker/api.ts")).toContain('adapter.notify("[MC] Ensemble",');
    expect(read("src/worker/collab.ts")).toContain('orca().notify("[MC] Ensemble",');
    expect(read("src/worker/adapter.ts")).toContain('"--title", "[MC] Ensemble",');
  });

  it("is idempotent, and --check tells branded from unbranded", () => {
    const unbranded = run("--check");
    expect(unbranded.status).toBe(1);
    expect(read("orca-plugin.json")).not.toContain("[MC]");
    expect(run().status).toBe(0);
    const once = FILES.map(read);
    const again = run();
    expect(again.status).toBe(0);
    expect(again.stdout).toContain("already");
    expect(FILES.map(read)).toEqual(once);
    expect(once.join("\n")).not.toContain("[MC] [MC]");
    expect(run("--check").status).toBe(0);
  });

  it("fails with exit 2, naming the place, when upstream renamed something it brands", () => {
    writeFileSync(join(root, "src/worker/api.ts"), read("src/worker/api.ts").replace('adapter.notify("Ensemble",', 'adapter.notify(PLUGIN_TITLE,'));
    const result = run();
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('src/worker/api.ts: adapter.notify("Ensemble",');
  });

  it("is run by the upstream sync before the checks, and the release commit stages what it changed", () => {
    const sync = readFileSync(join(repo, "scripts", "upstream-sync.sh"), "utf8");
    const brandAt = sync.indexOf("$(node scripts/fork-brand.mjs");
    expect(brandAt).toBeGreaterThan(sync.indexOf("output merged"));
    expect(brandAt).toBeLessThan(sync.indexOf('bash -c "$CHECK_CMD"'));
    expect(sync).toContain("git add -u\n");
  });
});
