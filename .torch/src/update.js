// Keeping a project's copy of the SDK current: what version it has, what is newest, what changed, and the
// update itself. Used by `torch-app update`; the pure parts are exported so they can be tested.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DEFAULT_API, DEFAULT_PORTAL } from './kit.js';

/** The first line of the browser file: how a copy of it inside a project is recognised. */
export const BROWSER_MARKER = '// The browser half of the SDK';

const parts = (version) => String(version || '0.0.0').split('-')[0].split('.').map((n) => Number.parseInt(n, 10) || 0);

/** -1, 0 or 1: is `a` older than, the same as, or newer than `b`. */
export function compareVersions(a, b) {
  const x = parts(a); const y = parts(b);
  for (let i = 0; i < 3; i += 1) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0) ? -1 : 1;
  }
  return 0;
}

/**
 * CHANGELOG.md -> [{ version, date, security, notes: [{ text, kind }] }], newest first. A "## 1.1.0 - 2026-11-13 [security]"
 * heading starts an entry; each "- " line is a note, and a note starting with "Action:" or "Security:" says so.
 */
export function parseChangelog(text) {
  const entries = [];
  for (const line of String(text || '').split('\n')) {
    const heading = line.match(/^##\s+(\d+\.\d+\.\d+)(?:\s+-\s+(\d{4}-\d{2}-\d{2}))?\s*(\[security\])?\s*$/);
    if (heading) { entries.push({ version: heading[1], date: heading[2] || '', security: !!heading[3], notes: [] }); continue; }
    const note = line.match(/^-\s+(.*\S)\s*$/);
    if (note && entries.length) {
      const kind = /^Action:/.test(note[1]) ? 'action' : /^Security:/.test(note[1]) ? 'security' : 'change';
      entries[entries.length - 1].notes.push({ kind, text: note[1].replace(/^(Action|Security):\s*/, '') });
    }
  }
  return entries.sort((a, b) => compareVersions(b.version, a.version));
}

/**
 * What the API needs to know about the build it ships: for `version`, is it a security release and what changed.
 * Read from that version's entry in the changelog (a "[security]" heading), so the flag is written down once.
 * Throws when the changelog has no entry for the version, so a release cannot go out undescribed.
 */
export function seedReleaseInfo(changelogText, version) {
  const entry = parseChangelog(changelogText).find((candidate) => candidate.version === version);
  if (!entry) throw new Error(`CHANGELOG.md has no entry for ${version}. Add one before syncing the seed.`);
  const notes = entry.notes.map((note) => (note.kind === 'security' ? 'Security: ' : note.kind === 'action' ? 'Action: ' : '') + note.text).join('\n').slice(0, 1900);
  return { version, security: entry.security, notes };
}

/** What a project has: the version recorded when its .torch was written ('0.0.0' for one from before that). */
export function installedInfo(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, '.torch', 'version.json'), 'utf8')); } catch { return { sdk: '0.0.0' }; }
}

export const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

async function getJson(fetchImpl, url) {
  const response = await fetchImpl(url, { headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error(`Could not read ${url} (${response.status})`);
  return response.json();
}

/** Compare the project with the newest published version. Nothing is changed. */
export async function planUpdate({ dir, portal = DEFAULT_PORTAL, fetchImpl = globalThis.fetch }) {
  const installed = installedInfo(dir);
  const latest = await getJson(fetchImpl, `${portal.replace(/\/+$/, '')}/sdk/version.json`);
  const behind = compareVersions(installed.sdk, latest.sdk) < 0;
  const changes = (latest.changelog || []).filter((entry) => compareVersions(entry.version, installed.sdk) > 0);
  return {
    installed: installed.sdk, latest: latest.sdk, behind, changes, latestInfo: latest,
    security: changes.some((entry) => entry.security || entry.notes.some((note) => note.kind === 'security')),
    actions: changes.flatMap((entry) => entry.notes.filter((note) => note.kind === 'action').map((note) => ({ version: entry.version, text: note.text })))
  };
}

/** Browser-SDK copies a project keeps (public/torch.js and the like): found by the first line of the file. */
export function findBrowserCopies(dir, { maxDepth = 4 } = {}) {
  const found = [];
  const walk = (current, depth) => {
    if (depth > maxDepth) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (['node_modules', '.git', '.torch', '.next', 'coverage'].includes(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.name === 'torch.js') {
        const head = fs.readFileSync(full, 'utf8').slice(0, 200);
        if (head.startsWith(BROWSER_MARKER)) found.push(full);
      }
    }
  };
  walk(dir, 0);
  return found;
}

/**
 * Update a project to the newest SDK: download the published kit, check it is the file the portal said it
 * published, and let the NEW kit's own code refresh .torch/, the agent files and the project's copies of
 * torch.js. Nothing else in the project is touched.
 */
export async function applyUpdate({ dir, portal = DEFAULT_PORTAL, api = DEFAULT_API, fetchImpl = globalThis.fetch, force = false }) {
  const plan = await planUpdate({ dir, portal, fetchImpl });
  if (!plan.behind && !force) return { ...plan, updated: false, files: [] };

  const base = portal.replace(/\/+$/, '');
  const response = await fetchImpl(`${base}/sdk/${plan.latestInfo.kit.file}`);
  if (!response.ok) throw new Error(`Could not download the kit (${response.status})`);
  const archive = Buffer.from(await response.arrayBuffer());
  if (plan.latestInfo.kit.sha256 && sha256(archive) !== plan.latestInfo.kit.sha256) {
    throw new Error('The downloaded kit is not the file the portal published (its checksum is different). Nothing was changed. Try again, and tell an admin if it keeps happening.');
  }

  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'torch-update-'));
  try {
    fs.writeFileSync(path.join(stage, 'kit.tar.gz'), archive);
    const unpacked = spawnSync('tar', ['-xzf', path.join(stage, 'kit.tar.gz'), '-C', stage], { encoding: 'utf8' });
    if (unpacked.status !== 0) throw new Error(`Could not unpack the kit: ${unpacked.stderr}`);
    const kitRoot = path.join(stage, 'sdk');
    const fresh = await import(pathToFileURL(path.join(kitRoot, 'src', 'kit.js')).href);
    const { SDK_VERSION } = await import(pathToFileURL(path.join(kitRoot, 'src', 'version.js')).href);
    if (SDK_VERSION !== plan.latestInfo.sdk) throw new Error(`The kit says it is ${SDK_VERSION} but the portal published ${plan.latestInfo.sdk}. Nothing was changed.`);

    const files = [];
    fresh.vendorSdk(dir, { portal: base, api });
    files.push('.torch/ (the SDK, the CLI and the mock portal)');
    let manifest = {};
    try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'torch.app.json'), 'utf8')); } catch { manifest = {}; }
    const written = fresh.writeAgentFiles(dir, fresh.agentVars({ key: manifest.key, title: manifest.title, url: manifest.launchUrl, clientType: manifest.clientType, portal: base, api }));
    // The published kit carries no guides; only say they changed when they did.
    if (!written.includes(fresh.NO_GUIDES)) files.push('AGENTS.md, CLAUDE.md and .claude/skills/torch-app-builder (only the Torch Labs part)');
    const browserFile = fs.readFileSync(path.join(kitRoot, 'src', 'browser.js'));
    for (const copy of findBrowserCopies(dir)) {
      fs.writeFileSync(copy, browserFile);
      files.push(path.relative(dir, copy));
    }
    return { ...plan, updated: true, files };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

const SOURCE_FILES = /\.(html?|[cm]?[jt]sx?|vue|svelte)$/i;
const SKIP_DIRS = new Set(['node_modules', '.git', '.torch', '.next', '.nuxt', '.svelte-kit', 'dist', 'build', 'coverage', 'out']);
const BUNDLERS = ['vite', 'webpack', 'parcel', 'rollup', 'esbuild', 'next', 'nuxt', 'astro', 'react-scripts', '@sveltejs/kit', 'svelte', '@remix-run/dev', 'gatsby', '@vue/cli-service', 'snowpack'];
// Only forms that load the file as an ES module are moved: the hosted file is a module, a classic <script src> cannot use it.
const LOCAL_IMPORT = /(\bfrom\s*|\bimport\s*\(\s*|<script\b[^>]*\btype\s*=\s*["']module["'][^>]*\bsrc\s*=\s*)(["'])((?:\.{0,2}\/)?[^"'\s]*torch\.js)(?:\?[^"']*)?\2/gi;

function sourceFiles(dir, maxDepth = 5) {
  const found = [];
  const walk = (current, depth) => {
    if (depth > maxDepth) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (SOURCE_FILES.test(entry.name)) found.push(full);
    }
  };
  walk(dir, 0);
  return found;
}

/** Does this project build its pages with a bundler? Then the SDK is part of its build and is left where it is. */
export function usesBundler(dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    return BUNDLERS.find((name) => names.includes(name)) || '';
  } catch { return ''; }
}

/**
 * Make plain pages load the SDK from the portal's hosted address, which updates itself, instead of keeping their own copy:
 * rewrite each page's import of the project's copy of torch.js, then delete the copy once nothing refers to it.
 * Nothing changes for projects with a bundler, copies a classic <script src> still needs, or any file this cannot
 * recognise; those are reported so a person (or their agent) can decide.
 */
export function moveToHosted({ dir, portal = DEFAULT_PORTAL }) {
  const hosted = `${String(portal).replace(/\/+$/, '')}/sdk/v1/torch.js`;
  const result = { hosted, changed: [], removed: [], kept: [], skipped: '', notes: [] };
  const copies = findBrowserCopies(dir);
  if (!copies.length) return { ...result, skipped: 'no_copy' };
  const bundler = usesBundler(dir);
  if (bundler) return { ...result, skipped: 'bundler', notes: [`This project uses ${bundler}, which builds the SDK into the app, so the copy stays where it is.`] };

  const copySet = new Set(copies.map((file) => path.resolve(file)));
  const pointsAtCopy = (file, spec) => {
    const resolved = spec.startsWith('/') ? null : path.resolve(path.dirname(file), spec);
    if (resolved) return copySet.has(resolved);
    // "/torch.js" is relative to the site's public folder, which is wherever the copy sits.
    return [...copySet].some((copy) => copy.split(path.sep).join('/').endsWith(spec));
  };
  for (const file of sourceFiles(dir)) {
    if (copySet.has(path.resolve(file))) continue;
    const before = fs.readFileSync(file, 'utf8');
    let touched = false;
    const after = before.replace(LOCAL_IMPORT, (whole, lead, quote, spec) => {
      if (!pointsAtCopy(file, spec)) return whole;
      touched = true;
      return `${lead}${quote}${hosted}${quote}`;
    });
    if (touched) { fs.writeFileSync(file, after); result.changed.push(path.relative(dir, file)); }
  }
  // A copy goes only when no file still names it (a classic <script src>, a service worker cache list, a server route).
  const left = sourceFiles(dir);
  for (const copy of copies) {
    const name = path.basename(copy);
    const users = left.filter((file) => path.resolve(file) !== path.resolve(copy) && new RegExp(name.replace('.', '\\.')).test(fs.readFileSync(file, 'utf8').replace(/https?:\/\/[^\s"'`)]*\/sdk\/[^\s"'`)]*torch\.js/g, '')));
    if (users.length) { result.kept.push({ file: path.relative(dir, copy), usedBy: users.map((f) => path.relative(dir, f)) }); continue; }
    fs.rmSync(copy);
    result.removed.push(path.relative(dir, copy));
  }
  if (result.changed.length) result.notes.push(`If this project sets a Content-Security-Policy, allow ${String(portal).replace(/\/+$/, '')} in script-src (and the API address in connect-src).`);
  return result;
}
