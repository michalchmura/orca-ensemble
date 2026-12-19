#!/usr/bin/env node
// Marks this fork in everything Orca's UI shows of the plugin: its display name becomes "[MC] Ensemble" (the plugin id,
// and so the install key michalchmura.ensemble, stays). See docs/fork.md.
//
// The sync (scripts/upstream-sync.sh) runs this after every rebase, and the release commit it makes carries the result.
// Upstream's files are never patched by a fork commit, so their edits (a version bump next to "name", a new string
// beside ours) can't conflict with the brand: each release re-applies it to whatever upstream has now.
//
// Usage: node scripts/fork-brand.mjs [--check] [--root <dir>]
//   Applies the brand (idempotent). --check changes nothing and exits 1 when something is not branded yet.
//   Exits 2 when a place to brand is gone (upstream renamed or moved it): update RULES below.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PREFIX = "[MC] ";
export const NAME = "Ensemble";
export const DISPLAY_NAME = PREFIX + NAME;

/**
 * Text in the sources that Orca shows: each anchor is an exact piece of the file, and `name` the part of it that gets
 * the prefix. Anchors are exact so that a rename upstream is noticed (exit 2) instead of silently left unbranded.
 */
export const RULES = [
  // The panel's header, per language.
  { file: "src/ui/strings.ts", anchor: '"title": "Ensemble",', name: "Ensemble" },
  { file: "src/ui/strings.ts", anchor: '"title": "智能体团队",', name: "智能体团队" },
  { file: "src/ui/strings.ts", anchor: '"title": "代理團隊",', name: "代理團隊" },
  // The status bar item's tooltip (the worker sets it at run time, over the manifest's).
  { file: "src/worker/main.ts", anchor: '"Ensemble: open the panel"', name: "Ensemble" },
  { file: "src/worker/main.ts", anchor: '"智能体团队：打开面板"', name: "智能体团队" },
  { file: "src/worker/main.ts", anchor: '"代理團隊：開啟面板"', name: "代理團隊" },
  // Notification titles.
  { file: "src/worker/api.ts", anchor: 'adapter.notify("Ensemble",', name: "Ensemble" },
  { file: "src/worker/collab.ts", anchor: 'orca().notify("Ensemble",', name: "Ensemble" },
  // The tab of the quiet terminal that carries mail to chats.
  { file: "src/worker/adapter.ts", anchor: '"--title", "Ensemble",', name: "Ensemble" },
];

/** "Ensemble…" → "[MC] Ensemble…"; anything else (already branded, or another name) unchanged. */
export function brandTitle(title) {
  return typeof title === "string" && title.startsWith(NAME) ? PREFIX + title : title;
}

function brandManifest(text) {
  const manifest = JSON.parse(text);
  const missing = [];
  manifest.name = brandTitle(manifest.name);
  const c = manifest.contributes ?? {};
  const panel = (c.panels ?? []).find((p) => p.id === "dashboard");
  if (panel) panel.title = brandTitle(panel.title);
  else missing.push('the "dashboard" panel');
  const commands = (c.commands ?? []).filter((command) => command.title?.replace(PREFIX, "").startsWith(`${NAME}:`));
  if (!commands.length) missing.push('commands titled "Ensemble: …"');
  for (const command of commands) command.title = brandTitle(command.title);
  const items = (c.statusBarItems ?? []).filter((item) => item.tooltip?.replace(PREFIX, "").startsWith(NAME));
  if (!items.length) missing.push('a status bar item with an "Ensemble" tooltip');
  for (const item of items) item.tooltip = brandTitle(item.tooltip);
  if (manifest.name !== DISPLAY_NAME) missing.push(`name "${NAME}"`);
  return { text: JSON.stringify(manifest, null, 2) + "\n", missing };
}

function brandReadme(text) {
  const lines = text.split("\n");
  const i = lines.findIndex((line) => line.startsWith("# "));
  if (i < 0 || !lines[i].slice(2).replace(PREFIX, "").startsWith(NAME)) return { text, missing: ['a "# Ensemble …" title'] };
  lines[i] = "# " + brandTitle(lines[i].slice(2));
  return { text: lines.join("\n"), missing: [] };
}

/** Prefixes `name` inside every unbranded `anchor`, leaving branded ones alone. */
function brandAnchor(text, { anchor, name }) {
  const branded = anchor.replace(name, PREFIX + name);
  const pieces = text.split(branded);
  const found = pieces.length > 1 || pieces.some((piece) => piece.includes(anchor));
  return { text: pieces.map((piece) => piece.split(anchor).join(branded)).join(branded), found };
}

/** Brands the tree at `root`. Returns the files it changed (or would change) and the places it could not find. */
export function brand(root, { check = false } = {}) {
  const files = new Map();
  const read = (file) => files.get(file) ?? readFileSync(join(root, file), "utf8");
  const missing = [];
  const apply = (file, result) => {
    files.set(file, result.text);
    for (const what of result.missing ?? []) missing.push(`${file}: ${what}`);
  };
  apply("orca-plugin.json", brandManifest(read("orca-plugin.json")));
  apply("README.md", brandReadme(read("README.md")));
  for (const rule of RULES) {
    const result = brandAnchor(read(rule.file), rule);
    apply(rule.file, result);
    if (!result.found) missing.push(`${rule.file}: ${rule.anchor}`);
  }
  const changed = [];
  for (const [file, text] of files) {
    if (text === readFileSync(join(root, file), "utf8")) continue;
    changed.push(file);
    if (!check) writeFileSync(join(root, file), text);
  }
  return { changed, missing };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const at = args.indexOf("--root");
  const root = at >= 0 ? resolve(args[at + 1]) : resolve(fileURLToPath(new URL("..", import.meta.url)));
  const { changed, missing } = brand(root, { check });
  if (missing.length) {
    console.error(`fork-brand: can't find these places to mark as "${DISPLAY_NAME}" (upstream changed them; update RULES in scripts/fork-brand.mjs):`);
    for (const what of missing) console.error(`  - ${what}`);
    process.exit(2);
  }
  if (check && changed.length) {
    console.error(`fork-brand: not marked as "${DISPLAY_NAME}" yet: ${changed.join(", ")} (run node scripts/fork-brand.mjs)`);
    process.exit(1);
  }
  console.log(changed.length ? `fork-brand: ${check ? "would brand" : "branded"} ${changed.join(", ")}` : `fork-brand: already "${DISPLAY_NAME}"`);
}
