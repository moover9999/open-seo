// What `create-torch-app` and `torch-app adopt` put into a project so that both people and AI agents
// can work on it: the SDK itself (vendored, no npm needed), the agent rules (AGENTS.md / CLAUDE.md)
// and the builder skill.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SDK_VERSION } from './version.js';

export const SDK_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const KIT_ROOT = path.join(SDK_ROOT, 'agent-kit');

export const DEFAULT_PORTAL = 'https://hrm.trytorchlabs.com';
export const DEFAULT_API = 'https://hr.trytorchlabs.com';

const MARK_START = '<!-- torch-app:start -->';
const MARK_END = '<!-- torch-app:end -->';

/** Replace {{name}} with vars[name]; a placeholder with no value is left as it is. */
export function fill(text, vars) {
  return String(text).replace(/\{\{(\w+)\}\}/g, (whole, name) => (vars[name] === undefined ? whole : String(vars[name])));
}

function copyDir(from, to, { skip = () => false } = {}) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (skip(entry.name, from)) continue;
    const source = path.join(from, entry.name);
    const destination = path.join(to, entry.name);
    if (entry.isDirectory()) copyDir(source, destination, { skip });
    else fs.copyFileSync(source, destination);
  }
}

/**
 * Copy the SDK into <target>/.torch so the project has everything and needs no package install:
 * src/ (browser client, server middleware, mock portal, verifier), bin/ (the CLI) and go/torchapp.
 */
export function vendorSdk(target, { portal = process.env.TORCH_PORTAL_URL || DEFAULT_PORTAL, api = process.env.TORCH_API_URL || DEFAULT_API } = {}) {
  const dir = path.join(target, '.torch');
  fs.rmSync(dir, { recursive: true, force: true });
  copyDir(path.join(SDK_ROOT, 'src'), path.join(dir, 'src'));
  copyDir(path.join(SDK_ROOT, 'bin'), path.join(dir, 'bin'), { skip: (name) => name === 'create-torch-app.js' });
  if (fs.existsSync(path.join(SDK_ROOT, 'go', 'torchapp'))) copyDir(path.join(SDK_ROOT, 'go', 'torchapp'), path.join(dir, 'go', 'torchapp'));
  // Its own package.json, so the files stay ES modules inside a CommonJS project.
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'torch-app-sdk', private: true, type: 'module', description: 'Vendored Torch Labs app SDK. Do not edit; refresh with torch-app update.' }, null, 2) + '\n');
  // What this project has and where it came from, so `torch-app update` knows what to compare with and fetch.
  fs.writeFileSync(path.join(dir, 'version.json'), JSON.stringify({ sdk: SDK_VERSION, portal, api, installedAt: new Date().toISOString() }, null, 2) + '\n');
  return dir;
}

/** Put our block into a markdown file: replace a previous block, or append, or create the file. */
export function mergeMarked(existing, section) {
  if (existing === null || existing === undefined || existing.trim() === '') return section;
  const start = existing.indexOf(MARK_START);
  const end = existing.indexOf(MARK_END);
  if (start !== -1 && end > start) return existing.slice(0, start) + section.trim() + existing.slice(end + MARK_END.length);
  return `${existing.replace(/\s+$/, '')}\n\n${section}`;
}

/**
 * The published kit holds code only: the guides need a sign-in, so a copy of the SDK may have none. A project then
 * gets them with `torch-app docs`.
 */
export function hasGuides(kitRoot = KIT_ROOT) {
  return fs.existsSync(path.join(kitRoot, 'AGENTS.md'));
}

export const NO_GUIDES = 'left the agent guides as they were (they are not in the public kit; `torch-app docs` adds or refreshes them)';

/**
 * Write AGENTS.md, CLAUDE.md and the builder skill from guides fetched from the portal: { path: text }, as the
 * API and the "All the agent guides" download give them.
 */
export function installGuides(target, files, vars) {
  const safe = (name) => name.split('/').every((part) => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part));
  const entries = Object.entries(files || {});
  if (!entries.some(([name]) => name === 'AGENTS.md') || !entries.every(([name, text]) => safe(name) && typeof text === 'string')) {
    throw new Error('Those are not the agent guides. Download them again from the Build an app page.');
  }
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'torch-guides-'));
  try {
    for (const [name, text] of entries) {
      fs.mkdirSync(path.dirname(path.join(stage, name)), { recursive: true });
      fs.writeFileSync(path.join(stage, name), text);
    }
    return writeAgentFiles(target, vars, { kitRoot: stage });
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * Write AGENTS.md, CLAUDE.md and the builder skill. Existing AGENTS.md / CLAUDE.md keep their own
 * content: only our marked block is added or refreshed. Returns what was done, for the caller to print.
 */
export function writeAgentFiles(target, vars, { kitRoot = KIT_ROOT } = {}) {
  // Nothing to write from: what the project already has stays (never delete its skill for an empty one).
  if (!hasGuides(kitRoot)) return [NO_GUIDES];
  const done = [];
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    const file = path.join(target, name);
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    const section = fill(fs.readFileSync(path.join(kitRoot, name), 'utf8'), vars).trim() + '\n';
    const after = mergeMarked(before, section);
    if (after !== before) { fs.writeFileSync(file, after); done.push(`${before === null ? 'created' : 'updated'} ${name}`); }
  }
  const skillTarget = path.join(target, '.claude', 'skills', 'torch-app-builder');
  fs.rmSync(skillTarget, { recursive: true, force: true });
  copyDir(path.join(kitRoot, 'skill', 'torch-app-builder'), skillTarget);
  done.push('installed .claude/skills/torch-app-builder');
  return done;
}

export function agentVars({ key, title, url, clientType, portal, api }) {
  return { key, title, url, clientType, portal: portal || process.env.TORCH_PORTAL_URL || DEFAULT_PORTAL, api: api || process.env.TORCH_API_URL || DEFAULT_API };
}
