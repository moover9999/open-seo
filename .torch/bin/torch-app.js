#!/usr/bin/env node
// torch-app: the command line for building a plug-in app.
//
//   torch-app validate [torch.app.json]    check your manifest against the HR system's rules
//   torch-app mock [--serve dir] [--port n] [--withhold leave:read] run a local stand-in for the HR system
//   torch-app scopes [torch.app.json]      list the HR data your app can ask for, and what yours asks for
//   torch-app adopt --key k --title t --url u  add the SDK, agent rules and skill to an EXISTING project
//   torch-app verify [--serve dir] [--url u] [--mock-api u] run the same automated checks the HR system runs
//                                         (--serve: start a stand-in portal for this run, serve dir, check it, stop)
//   torch-app start --code tl_pair_...     connect to the portal with the one-time code from the Build an app page:
//                                          scaffold (new) or adopt (existing), register, keep the secret in .env.local
//   torch-app ship [torch.app.json]        the app is deployed: send final details, run the portal's checks, wait, report
//   torch-app register [torch.app.json]    register by hand instead of pairing (needs TORCH_EMAIL and TORCH_TOKEN)
//   torch-app update [--check [--security-only]] [--own-copy] [--dir .]   bring this project's copy of the SDK up to the newest version (--check only says whether it is behind: exit 3 when it is, or with --security-only only when the update has security fixes, for a build gate), and move plain pages to the hosted SDK that updates itself (--own-copy keeps the file in the project)
//   torch-app docs [--dir .] [--from f]    add or refresh the agent guides: a paired project fetches them, otherwise
//                                          pass the file downloaded from the Build an app page
//   torch-app status [torch.app.json]      where the app stands (paired projects ask the portal; others need TORCH_TOKEN)

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateManifest } from '../src/manifest.js';
import { startMockHrm } from '../src/mock.js';
import { APP_SCOPES } from '../src/scopes.js';
import { formatReport, verifyApp } from '../src/verify.js';
import { DEFAULT_API, DEFAULT_PORTAL, NO_GUIDES, agentVars, hasGuides, installGuides, vendorSdk, writeAgentFiles } from '../src/kit.js';
import { applyUpdate, installedInfo, moveToHosted, planUpdate } from '../src/update.js';
import { DEFAULT_API_URL, trimSlash } from '../src/shared.js';
import {
  ENV_FILE, appStateLabel, describeVerification, environmentFor, ensureIgnored, fillTemplate, mergeDraftIntoManifest, nextStep, pairingCall,
  readPairing, taskVars, upsertEnv, waitForVerification, writePairing
} from '../src/pairing.js';

const [command = 'help', ...rest] = process.argv.slice(2);

function flag(name, fallback) {
  const at = rest.indexOf(`--${name}`);
  return at === -1 ? fallback : rest[at + 1];
}

function positional() {
  const skip = new Set();
  rest.forEach((arg, i) => { if (arg.startsWith('--')) { skip.add(i); skip.add(i + 1); } });
  return rest.find((_arg, i) => !skip.has(i));
}

function readManifest(file) {
  const target = path.resolve(file || 'torch.app.json');
  if (!fs.existsSync(target)) { console.error(`No manifest at ${target}. Create one with "npx create-torch-app", or write torch.app.json by hand.`); process.exit(2); }
  try { return { target, manifest: JSON.parse(fs.readFileSync(target, 'utf8')) }; } catch (error) { console.error(`${target} is not valid JSON: ${error.message}`); process.exit(2); }
}

/** "employment:read (automatic), leave:read (an admin)": what a manifest asks for and who approves each. */
function describeScopes(scopes) {
  const words = { low: 'automatic', sensitive: 'an admin approves', super: 'a super admin approves' };
  return scopes.map((scope) => `${scope} (${words[(APP_SCOPES.find((entry) => entry.scope === scope) || {}).risk] || '?'})`).join(', ');
}

function check(manifest) {
  const result = validateManifest(manifest);
  if (!result.ok) {
    console.error('The manifest has problems:');
    result.errors.forEach((message) => console.error(`  - ${message}`));
    process.exit(1);
  }
  return result.value;
}

async function api(pathname, { method = 'GET', body } = {}) {
  const email = process.env.TORCH_EMAIL;
  const token = process.env.TORCH_TOKEN;
  if (!email || !token) {
    console.error('Set TORCH_EMAIL (your work email) and TORCH_TOKEN (your portal session token) to talk to the HR system.');
    process.exit(2);
  }
  const base = trimSlash(process.env.TORCH_API_URL || DEFAULT_API_URL);
  const response = await fetch(`${base}/v1/apps${pathname}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Employee-Email': email },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

const here = path.dirname(fileURLToPath(import.meta.url));
const sleepSeconds = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

function stop(message, details = []) {
  console.error(message);
  details.forEach((line) => console.error(`  - ${line}`));
  process.exit(1);
}

/** `torch-app start`: use the one-time code, set the project up, register the app, keep the secret safe. */
async function startPairing() {
  const code = flag('code', process.env.TORCH_PAIR_CODE || '');
  if (!code) stop('Pass the pairing code from the Build an app page: torch-app start --code tl_pair_...');
  const api = trimSlash(flag('api', process.env.TORCH_API_URL || DEFAULT_API_URL));

  // Look first, without using the code up, so a failed scaffold leaves the code usable.
  let peek;
  try { peek = await pairingCall(api, '/draft', { token: code }); } catch (error) { stop(error.message); }
  const { draft, kind } = peek;
  const portal = trimSlash(peek.portal || flag('portal', ''));
  const server = draft.clientType === 'confidential';
  const target = kind === 'new' ? path.resolve(draft.key) : process.cwd();

  console.log(`Setting up "${draft.title}" (${draft.key}) as a ${kind} app in ${target}`);
  const common = ['--quiet', '--key', draft.key, '--title', draft.title, '--url', draft.url, '--sign-in', draft.signIn === 'pkce' ? 'pkce' : 'secret', ...(portal ? ['--portal', portal] : []), '--api', api];
  const scaffold = kind === 'new'
    ? [path.join(here, 'create-torch-app.js'), target, '--template', server ? 'express' : 'static', ...common]
    : [fileURLToPath(import.meta.url), 'adopt', '--dir', target, '--type', draft.clientType, ...common];
  if (!fs.existsSync(scaffold[0])) stop('This copy of torch-app cannot scaffold. Run start from the downloaded kit (/tmp/torch-kit/sdk/bin/torch-app.js), not the copy inside a project.');
  const built = spawnSync(process.execPath, scaffold, { stdio: 'inherit' });
  if (built.status !== 0) stop('Setting up the project failed (see above). The pairing code was not used up; fix the problem and run start again.');

  let result;
  try { result = await pairingCall(api, '/connect', { method: 'POST', token: code }); } catch (error) { stop(error.message); }

  writePairing(target, { api, portal, appKey: draft.key, kind, credential: result.credential, credentialExpiresAt: result.credentialExpiresAt });
  // A pkce app has no secret, and the SDK already points at production, so there is usually nothing to
  // write. A secret app (or one talking to another portal) gets the values it needs.
  const env = environmentFor({ key: draft.key, api, secret: result.clientSecret, signIn: draft.signIn });
  if (Object.keys(env).length) upsertEnv(path.join(target, ENV_FILE), env);
  ensureIgnored(target);

  const manifestPath = path.join(target, 'torch.app.json');
  if (fs.existsSync(manifestPath)) {
    const merged = mergeDraftIntoManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')), result.manifest);
    fs.writeFileSync(manifestPath, JSON.stringify(merged, null, 2) + '\n');
  }

  console.log(`\nConnected. "${draft.title}" is registered with the portal (not live yet: nobody can open it until it passes the checks and an admin approves it).`);
  if (draft.signIn === 'pkce') console.log('This app signs in without a secret, so there is nothing to copy to the server and no environment to set up.');
  else if (result.clientSecret) console.log(`The client secret was saved to ${path.join(target, ENV_FILE)} (git-ignored). It was NOT printed: never print it, commit it or paste it into chat. Whoever deploys the app copies it into TORCH_CLIENT_SECRET on the server.`);
  else if (result.alreadyRegistered) console.log('This app was already registered, so its secret is unchanged. If it is lost, rotate it in the Developer Console.');
  else console.log('This app runs in the browser, so it needs no secret.');
  console.log(`Pairing details were saved to ${path.join(target, '.torch-pairing.json')} (git-ignored; they can only act on this one app).\n`);

  // The guides come from the portal, for this paired project; the public download has none.
  const templateName = `prompts/paired-${kind}-app.md`;
  const templateFile = path.join(here, '..', 'agent-kit', templateName);
  let template = fs.existsSync(templateFile) ? fs.readFileSync(templateFile, 'utf8') : null;
  try {
    const { files } = await pairingCall(api, '/docs', { token: result.credential });
    const vars = agentVars({ key: draft.key, title: draft.title, url: draft.url, clientType: draft.clientType, portal, api });
    installGuides(target, files, vars).forEach((line) => console.log(line));
    template = files[templateName] || template;
  } catch (error) {
    console.log(`The agent guides could not be fetched (${error.message}). Run: node .torch/bin/torch-app.js docs --dir ${target}`);
  }
  if (template) {
    console.log('==================== YOUR TASK ====================');
    console.log(fillTemplate(template, taskVars({ draft, api, portal, deployNotes: peek.deployNotes })));
    console.log('===================================================');
  } else console.log(`Next: cd ${target} and follow AGENTS.md and .claude/skills/torch-app-builder/SKILL.md.`);
}

/** The agent guides for a project: from a downloaded file, or from the portal for a paired one. */
async function refreshGuides(dir, from) {
  let manifest = {};
  try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'torch.app.json'), 'utf8')); } catch { manifest = {}; }
  const installed = installedInfo(dir);
  const pairing = readPairing(dir);
  let bundle;
  if (from) {
    try { bundle = JSON.parse(fs.readFileSync(path.resolve(from), 'utf8')); } catch (error) { throw new Error(`Could not read ${from}: ${error.message}`); }
  } else if (pairing) {
    bundle = await pairingCall(pairing.api, '/docs', { token: pairing.credential });
  } else {
    throw new Error(`The agent guides need a sign-in. Open ${installed.portal || DEFAULT_PORTAL}/build-an-app.html, download "All the agent guides in one file", then run: node .torch/bin/torch-app.js docs --from <that file>`);
  }
  const vars = agentVars({ key: manifest.key, title: manifest.title, url: manifest.launchUrl, clientType: manifest.clientType, portal: installed.portal || bundle.portal, api: installed.api || bundle.api });
  return installGuides(dir, bundle.files, vars);
}

/** `torch-app ship`: the app is deployed. Save the final details, run the portal's checks, wait for the result. */
async function shipPairing() {
  const { target, manifest } = readManifest(positional());
  const pairing = readPairing(path.dirname(target));
  if (!pairing) stop('This project is not paired. Get a pairing code from the Build an app page and run torch-app start, or register by hand with torch-app register.');
  const value = check(manifest);
  console.log(`Shipping "${value.title}" to ${pairing.api} ...`);

  let run;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let answer;
    try { answer = await pairingCall(pairing.api, '/ship', { method: 'POST', token: pairing.credential, body: { manifest: value } }); } catch (error) {
      stop(error.message, Array.isArray(error.details) ? error.details : []);
    }
    run = answer.verification;
    if (run.status !== 'too_soon') break;
    console.log(`The portal just ran its checks; waiting ${run.retryAfterSeconds} seconds before the next run.`);
    await sleepSeconds(run.retryAfterSeconds + 1);
  }
  if (run.status === 'too_soon') stop('The portal is still cooling down between runs. Wait a minute and run ship again.');

  console.log('Saved. The portal is checking the live app (this takes under a minute) ...');
  const { state, timedOut } = await waitForVerification(pairing.api, pairing.credential, { verificationId: run.id });
  if (timedOut) {
    console.log('The checks are still running. Look again in a minute with: torch-app status');
    process.exitCode = 2;
    return;
  }
  describeVerification(state.verification).forEach((line) => console.log(line));
  const passed = state.verification.status === 'passed';
  if (passed && state.app.status === 'pending') {
    try { await pairingCall(pairing.api, '/remind-admin', { method: 'POST', token: pairing.credential }); console.log('An admin has been told it is ready for approval.'); } catch (error) {
      if (error.status !== 429) console.log(`(Could not tell an admin automatically: ${error.message})`);
    }
  }
  console.log(`\n${state.app.title || state.app.key}: ${appStateLabel(state.app, state.verification)}. ${nextStep(state)}`);
  if (pairing.portal) console.log(`Follow it here: ${pairing.portal}/build-an-app.html`);
  process.exitCode = passed ? 0 : 1;
}

/** After a local `verify`, tell the portal how it went, so the Build an app page can tick it by itself. Never fails the command. */
async function reportLocalVerify(dir, report, mode) {
  const pairing = readPairing(dir);
  if (!pairing || rest.includes('--no-report')) return;
  const count = (status) => (report.checks || []).filter((entry) => entry.status === status).length;
  try {
    await pairingCall(pairing.api, '/report', { method: 'POST', token: pairing.credential, body: { verdict: report.verdict, passed: count('pass'), failed: count('fail'), warnings: count('warn'), mode } });
    console.log('(Reported to the portal, so the Build an app page shows it.)');
  } catch { /* the report is a courtesy; the local result stands */ }
}

if (command === 'validate') {
  const { target, manifest } = readManifest(positional());
  const value = check(manifest);
  console.log(`OK  ${target}\n    ${value.key} · ${value.title} · ${value.clientType} app · roles: user${value.roles.map((r) => `, ${r.key}`).join('')}`);
  if (value.scopes.length) console.log(`    HR data: ${describeScopes(value.scopes)}`);
} else if (command === 'scopes') {
  // What an app can ask to read from the HR system, and who approves each. With a manifest, what yours asks for.
  let asked = [];
  if (fs.existsSync(path.resolve(positional() || 'torch.app.json'))) asked = check(readManifest(positional()).manifest).scopes;
  console.log('HR data an app can ask for (put the names in "scopes" in torch.app.json):\n');
  for (const entry of APP_SCOPES) {
    const who = entry.risk === 'low' ? 'approved automatically' : entry.risk === 'super' ? 'needs a super admin' : 'needs an admin';
    console.log(`  ${asked.includes(entry.scope) ? '[x]' : '[ ]'} ${entry.scope.padEnd(16)} ${who.padEnd(24)} ${entry.plain}`);
  }
  console.log('\nEvery person is also asked to agree before the app receives anything, and the app keeps working without a scope it was not given: check Torch.hasScope("...") first.');
} else if (command === 'mock') {
  const { manifest } = readManifest(flag('manifest'));
  const value = check(manifest);
  const port = Number(flag('port', process.env.PORT || 4010));
  const serve = flag('serve');
  const app = { ...value };
  if (serve) { app.launchUrl = `http://127.0.0.1:${port}/`; app.allowedOrigins = [...new Set([...value.allowedOrigins, `http://127.0.0.1:${port}`])]; }
  const usersFile = flag('users');
  const users = usersFile ? JSON.parse(fs.readFileSync(path.resolve(usersFile), 'utf8')) : undefined;
  const withhold = String(flag('withhold', '')).split(',').map((name) => name.trim()).filter(Boolean);
  const mock = await startMockHrm({ apps: [app], users, port, serve, withhold, log: (line) => console.log(`  ${line}`) }).catch((error) => {
    if (error.code === 'EADDRINUSE') stop(`Port ${port} is already in use, probably by another npm run dev. Stop that one, or pass --port <another port>.`);
    throw error;
  });
  console.log(`Mock HR system running at ${mock.origin}`);
  console.log(`  Open ${app.title} as someone:  ${mock.origin}/mock/launch?app=${app.key}`);
  console.log(`  Point your app at it:          Torch.init({ appKey: '${app.key}', apiUrl: '${mock.origin}' })   (server: TORCH_API_URL=${mock.origin})`);
  if (app.clientType === 'confidential') console.log(`  Client secret for local use:   ${mock.secrets[app.key]}   (TORCH_CLIENT_SECRET)`);
  if (app.scopes.length) console.log(`  HR data it asks for:           ${app.scopes.join(', ')}   (the mock approves them all${withhold.length ? `, except ${withhold.join(', ')} which are withheld` : ''}; try --withhold ${app.scopes[app.scopes.length - 1]} to see your app without one)`);
  if (serve) console.log(`  Serving ${path.resolve(serve)} at ${mock.origin}/`);
} else if (command === 'adopt') {
  // For a project that already exists: vendor the SDK into .torch/, add the agent rules and the
  // builder skill, and start a torch.app.json if there is none. Never overwrites the project's files.
  const dir = path.resolve(flag('dir', '.'));
  const key = String(flag('key', '')).toLowerCase();
  const title = flag('title', '');
  const url = flag('url', '');
  const clientType = flag('type', 'confidential');
  if (!fs.existsSync(dir)) { console.error(`${dir} does not exist.`); process.exit(2); }
  const manifestPath = path.join(dir, 'torch.app.json');
  const existing = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : null;
  const draft = existing || { key, title, description: flag('description', ''), category: flag('category', 'Internal'), launchUrl: url, clientType, signIn: flag('sign-in', 'pkce'), roles: [], verification: {} };
  const checked = validateManifest(draft);
  if (!checked.ok) {
    console.error('Cannot adopt yet: ' + (existing ? 'torch.app.json has problems' : 'these need a value (use --key, --title, --url, --type)') + ':');
    checked.errors.forEach((message) => console.error(`  - ${message}`));
    process.exit(1);
  }
  vendorSdk(dir, { portal: flag('portal'), api: flag('api') });
  const done = writeAgentFiles(dir, agentVars({ key: checked.value.key, title: checked.value.title, url: checked.value.launchUrl, clientType: checked.value.clientType, portal: flag('portal'), api: flag('api') }));
  if (!existing) { fs.writeFileSync(manifestPath, JSON.stringify(checked.value, null, 2) + '\n'); done.push('created torch.app.json (fill in roles and verification)'); }
  done.unshift('vendored the SDK into .torch/');
  console.log(`Adopted ${checked.value.title} (${checked.value.key}) in ${dir}`);
  done.filter((line) => line !== NO_GUIDES).forEach((line) => console.log(`  ${line}`));
  if (rest.includes('--quiet')) process.exit(0);
  if (!hasGuides()) {
    const portal = String(flag('portal', process.env.TORCH_PORTAL_URL || DEFAULT_PORTAL)).replace(/\/+$/, '');
    console.log('\nFirst, give your agent the guides (they need a sign-in, so they are not in the download):');
    console.log(`  1. Open ${portal}/build-an-app.html and download "All the agent guides in one file".`);
    console.log('  2. Run: node .torch/bin/torch-app.js docs --from <that file>');
  }
  console.log('\nNext: have your agent read AGENTS.md and .claude/skills/torch-app-builder/SKILL.md (Step 2: retrofit an existing app).');
} else if (command === 'verify') {
  // The HR system runs these same checks when an app is registered, edited and every night, and
  // rejects an app that fails them. Running them here first means no surprises.
  const { manifest } = readManifest(positional());
  const value = check(manifest);
  // --serve <dir>: one command, no second terminal. A stand-in portal starts on a free port for this run only, serves
  // the folder as the app, the checks run against it, and it stops again. Without it, point at a running `npm run dev`.
  const serveDir = flag('serve');
  let ownMock = null;
  if (serveDir) {
    if (!fs.existsSync(path.resolve(serveDir))) stop(`${serveDir} does not exist. Pass the folder your page is in, for example --serve public.`);
    const app = { ...value };
    ownMock = await startMockHrm({ apps: [app], port: 0, serve: serveDir, log: () => {} });
    // The port is known only now: register the app again at the address it is really served from.
    ownMock.registerApp({ ...app, launchUrl: `${ownMock.origin}/`, allowedOrigins: [...new Set([...value.allowedOrigins, ownMock.origin])] });
  }
  const mockApi = ownMock ? ownMock.origin : flag('mock-api', process.env.TORCH_MOCK_API || '');
  const url = ownMock ? `${ownMock.origin}/` : flag('url');
  const mint = mockApi
    ? async (kind, { roles } = {}) => {
      const response = await fetch(`${mockApi.replace(/\/+$/, '')}/mock/mint?app=${encodeURIComponent(value.key)}&kind=${kind}&roles=${(roles || ['user']).join(',')}`);
      return response.ok ? (await response.json()).token : null;
    }
    : undefined;
  const report = await verifyApp({ manifest: value, mint, urlOverride: url, options: { allowPrivate: true } });
  if (rest.includes('--json')) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(formatReport(report));
    if (!mint && (value.verification.protectedPaths.length || value.verification.roleRoutes.length)) {
      console.log('\nThe token checks were skipped. Start `torch-mock` (or `npm run dev`) and pass --mock-api http://127.0.0.1:4010 to run them.');
    }
  }
  if (ownMock) await ownMock.close();
  await reportLocalVerify(path.dirname(path.resolve(positional() || 'torch.app.json')), report, mockApi ? 'mock' : 'live');
  // exitCode, not exit(): a long report written to a pipe must be flushed before the process ends.
  process.exitCode = report.verdict === 'passed' ? 0 : 1;
} else if (command === 'update') {
  // Updates only the Torch Labs parts of the project: .torch/, the agent files' Torch block, the builder skill and
  // any copy of torch.js. `--check` changes nothing: exit 0 when current, 3 when an update is available (with `--security-only`,
  // 3 only when that update includes security fixes, which is what a build gate asks).
  const dir = path.resolve(flag('dir', '.'));
  const installed = installedInfo(dir);
  const portal = String(flag('portal', installed.portal || process.env.TORCH_PORTAL_URL || DEFAULT_PORTAL)).replace(/\/+$/, '');
  const apiBase = String(flag('api', installed.api || process.env.TORCH_API_URL || DEFAULT_API)).replace(/\/+$/, '');
  try {
    const plan = await planUpdate({ dir, portal });
    const show = (entry) => {
      console.log(`  ${entry.version}${entry.date ? ` (${entry.date})` : ''}${entry.security ? '  SECURITY' : ''}`);
      entry.notes.forEach((note) => console.log(`    ${note.kind === 'action' ? 'ACTION NEEDED: ' : note.kind === 'security' ? 'SECURITY: ' : ''}${note.text}`));
    };
    if (rest.includes('--check')) {
      if (!plan.behind) { console.log(`SDK ${plan.installed} is the newest version.`); process.exit(0); }
      // `--security-only` is for a build or CI gate: only an update with security fixes in it is a reason to stop, so a new
      // feature release never blocks a deploy. (Exit 3 is still the only "stop" answer; a network failure exits 1, which a gate lets through.)
      if (rest.includes('--security-only') && !plan.security) {
        console.log(`SDK ${plan.installed} -> ${plan.latest} is available. It has no security fixes, so it is not required. Update when convenient: node .torch/bin/torch-app.js update`);
        process.exit(0);
      }
      console.log(`SDK ${plan.installed === '0.0.0' ? '(older than 1.1.0)' : plan.installed} -> ${plan.latest} is available${plan.security ? ' and includes security fixes' : ''}. What changed:`);
      plan.changes.forEach(show);
      console.log('\nUpdate with: node .torch/bin/torch-app.js update');
      if (rest.includes('--security-only')) console.log('This build is stopped until the SDK is updated: the update above includes security fixes.');
      process.exit(3);
    }
    const result = await applyUpdate({ dir, portal, api: apiBase, force: rest.includes('--force') });
    // Plain pages move to the portal's hosted SDK so they update themselves from now on. `--own-copy` keeps the file in the project.
    const hostedReport = () => {
      if (rest.includes('--own-copy')) return;
      const moved = moveToHosted({ dir, portal });
      if (moved.changed.length || moved.removed.length) {
        console.log(`\nNow loading the SDK from ${moved.hosted}, which updates itself (no more copies to keep current):`);
        moved.changed.forEach((file) => console.log(`  page changed: ${file}`));
        moved.removed.forEach((file) => console.log(`  copy deleted: ${file}`));
      }
      moved.kept.forEach((entry) => console.log(`  ${entry.file} is kept because ${entry.usedBy.join(', ')} still names it. Switch that to ${moved.hosted} and delete the copy.`));
      moved.notes.forEach((note) => console.log(`  NOTE: ${note}`));
    };
    if (!result.updated) { console.log(`Already up to date: SDK ${result.installed}. Nothing was changed. (--force reinstalls it.)`); hostedReport(); process.exit(0); }
    console.log(`Updated the SDK ${result.installed === '0.0.0' ? '(was older than 1.1.0)' : result.installed} -> ${result.latest}${result.security ? '  (includes security fixes)' : ''}\n\nWhat changed:`);
    result.changes.forEach(show);
    console.log('\nFiles refreshed:');
    result.files.forEach((file) => console.log(`  ${file}`));
    // The agent guides are not in the kit. A paired project can fetch the newest; others keep what they have.
    if (readPairing(dir)) {
      try { (await refreshGuides(dir)).forEach((line) => console.log(`  ${line}`)); }
      catch (error) { console.log(`  The agent guides were left as they were (${error.message}).`); }
    } else console.log('  The agent guides were left as they were. For the newest, see `torch-app docs` (they need a sign-in).');
    hostedReport();
    if (result.actions.length) {
      console.log('\nACTION NEEDED in your own code:');
      result.actions.forEach((action) => console.log(`  - ${action.text}  (${action.version})`));
    }
    const checked = spawnSync(process.execPath, [path.join(dir, '.torch', 'bin', 'torch-app.js'), 'validate'], { cwd: dir, encoding: 'utf8' });
    console.log(`\nManifest check: ${checked.status === 0 ? 'torch.app.json is valid.' : `problems found:\n${(checked.stdout + checked.stderr).trim()}`}`);
    console.log('\nNext: do the ACTION NEEDED items above, run your tests and `torch-app verify`, commit, deploy, then `torch-app ship`.');
  } catch (error) {
    stop(error.message);
  }
} else if (command === 'docs') {
  const dir = path.resolve(flag('dir', '.'));
  try { (await refreshGuides(dir, flag('from'))).forEach((line) => console.log(line)); } catch (error) { stop(error.message); }
} else if (command === 'start') {
  await startPairing();
} else if (command === 'ship') {
  await shipPairing();
} else if (command === 'register') {
  const { manifest } = readManifest(positional());
  const value = check(manifest);
  const result = await api('', { method: 'POST', body: { manifest: value } });
  if (result.status !== 201) { console.error(`Not registered (${result.status}): ${result.body.error || 'unknown error'}`); (result.body.details || []).forEach((d) => console.error(`  - ${d}`)); process.exit(1); }
  console.log(`Registered "${result.body.app.key}": ${appStateLabel(result.body.app)}. The portal checks it once it is online; what happens after it passes depends on your portal's approval setting (torch-app status shows it).`);
  if (result.body.clientSecret) console.log(`Client secret (shown once, keep it on your server):\n  ${result.body.clientSecret}`);
} else if (command === 'status') {
  const { target, manifest } = readManifest(positional());
  const pairing = readPairing(path.dirname(target));
  if (pairing) {
    let state;
    try { state = await pairingCall(pairing.api, '/status', { token: pairing.credential }); } catch (error) { stop(error.message); }
    console.log(`${state.app.key}: ${appStateLabel(state.app, state.verification)}${state.app.reviewNote ? ` (${state.app.reviewNote})` : ''}`);
    if (state.verifying) console.log('The portal is checking it now.');
    else describeVerification(state.verification).forEach((line) => console.log(line));
    console.log(nextStep(state));
    process.exit(0);
  }
  const result = await api('/mine');
  if (result.status !== 200) { console.error(`Could not read your apps (${result.status}): ${result.body.error || 'unknown error'}`); process.exit(1); }
  const app = (result.body.apps || []).find((candidate) => candidate.key === String(manifest.key).toLowerCase());
  console.log(app ? `${app.key}: ${appStateLabel(app)}${app.reviewNote ? ` (${app.reviewNote})` : ''}` : `${manifest.key} is not registered yet. Run: torch-app register`);
} else {
  const help = fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 18).map((line) => line.replace(/^\/\/ ?/, '')).join('\n');
  if (['help', '--help', '-h'].includes(command)) console.log(help);
  else {
    // A typo must not read as success to an agent: say so, show the commands, exit 2.
    console.error(`Unknown command "${command}".\n`);
    console.error(help);
    process.exitCode = 2;
  }
}
