// A stand-in for the HR system, for building an app on your own machine.
//
// It speaks the same endpoints as the real one (/v1/apps/token, /session, /session/refresh,
// /jwks.json, /configuration), signs real Ed25519 tokens, and applies the same rules: codes work
// once, public apps are recognised by their origin, confidential apps by their secret. It also has
// a "who do you want to be?" page, so you can open your app as different people and roles.
//
//   npx torch-mock                 # reads ./torch.app.json, listens on :4010
//   npx torch-mock --serve public  # also serves your static app from the same origin
//
// It is a development tool. It has no database and trusts everyone who can reach it.

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateManifest } from './manifest.js';
import { SCOPE_NAMES, scopeInfo } from './scopes.js';

// `hr` is what the stand-in HR system answers for the HR data scopes (employment:read, org:read, schedule:read,
// leave:read). Give a person `withhold: ['leave:read']` to see how your app behaves when they said no or an admin has
// not approved it, or start the mock with --withhold leave:read to do that for everyone.
const DEFAULT_HR = {
  joinDate: '2024-03-04', employmentType: 'employee', probationEnd: null,
  department: 'Operations', jobTitle: 'Analyst', manager: { name: 'Grace Hopper' }, workProfile: 'Day shift',
  leave: { balances: [{ type: 'annual', entitled: 14, used: 3, adjusted: 0, remaining: 11 }, { type: 'casual', entitled: 7, used: 1, adjusted: 0, remaining: 6 }], requests: [{ type: 'annual', halfDay: false, from: '2026-10-01', to: '2026-10-02', days: 2, status: 'approved' }] }
};

export const DEFAULT_USERS = [
  { id: 'u-ada', email: 'ada@example.com', name: 'Ada Lovelace', appRole: 'staff', roles: ['user'],
    hr: { ...DEFAULT_HR, joinDate: new Date(Date.now() - 40 * 86_400_000).toISOString().slice(0, 10), employmentType: 'employee', probationEnd: new Date(Date.now() + 50 * 86_400_000).toISOString().slice(0, 10), jobTitle: 'Junior analyst' } },
  { id: 'u-grace', email: 'grace@example.com', name: 'Grace Hopper', appRole: 'finance', roles: ['user', '*'],
    hr: { ...DEFAULT_HR, joinDate: '2021-01-11', jobTitle: 'Head of finance', department: 'Finance', manager: null, reports: ['ada@example.com', 'alan@example.com'] } },
  { id: 'u-alan', email: 'alan@example.com', name: 'Alan Turing', appRole: 'operations', roles: ['user'], hr: { ...DEFAULT_HR, jobTitle: 'Operations lead' } }
];

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.map': 'application/json'
};

const b64 = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * @param {object} options
 * @param {object[]} options.apps manifests (as in torch.app.json)
 * @param {object[]} [options.users] { id, email, name, appRole, roles: [...] }. A role of "*" means every role the app declares.
 * @param {number} [options.port] 0 picks a free port
 * @param {string} [options.host]
 * @param {string} [options.serve] folder of static files to serve from the same origin
 * @param {Record<string,string>} [options.secrets] appKey -> client secret for confidential apps
 * @param {number} [options.tokenTtlSeconds]
 * @param {(line: string) => void} [options.log]
 */
export async function startMockHrm(options = {}) {
  const log = options.log || (() => {});
  const users = options.users || DEFAULT_USERS;
  const tokenTtl = options.tokenTtlSeconds ?? 600;
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' });
  const kid = crypto.createHash('sha256').update(jwk.x).digest('base64url').slice(0, 16);
  const codes = new Map();
  const apps = new Map();
  const secrets = { ...(options.secrets || {}) };
  let origin = '';

  const registerApp = (manifest) => {
    const checked = validateManifest(manifest);
    if (!checked.ok) throw new Error(`Invalid manifest for "${manifest?.key}": ${checked.errors.join('; ')}`);
    const value = { ...checked.value };
    // A pkce app has no secret: the verifier its browser keeps is what proves the app.
    if (value.clientType === 'confidential' && value.signIn !== 'pkce' && !secrets[value.key]) secrets[value.key] = `tl_app_mock_${crypto.randomBytes(12).toString('hex')}`;
    apps.set(value.key, value);
    return value;
  };
  (options.apps || []).forEach(registerApp);

  const sign = (claims, ttl = tokenTtl) => {
    const iat = Math.floor(Date.now() / 1000);
    const payload = { iat, exp: iat + ttl, jti: crypto.randomUUID(), ...claims };
    const input = `${b64({ alg: 'EdDSA', typ: 'JWT', kid })}.${b64(payload)}`;
    return `${input}.${crypto.sign(null, Buffer.from(input), privateKey).toString('base64url')}`;
  };

  const verify = (token) => {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return { ok: false, reason: 'malformed' };
    try {
      if (!crypto.verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), publicKey, Buffer.from(parts[2], 'base64url'))) return { ok: false, reason: 'bad_signature' };
      const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      if (claims.exp * 1000 <= Date.now()) return { ok: false, reason: 'expired' };
      return { ok: true, claims };
    } catch { return { ok: false, reason: 'malformed' }; }
  };

  const rolesFor = (user, app) => {
    const declared = ['user', ...app.roles.map((role) => role.key)];
    if (user.noAccess || (user.apps && !user.apps.includes(app.key))) return [];
    // A Set: '*' (every declared role) already includes 'user', which would otherwise appear twice.
    return [...new Set((user.roles || ['user']).flatMap((role) => (role === '*' ? declared : [role])).filter((role) => declared.includes(role)))];
  };

  // The stand-in approves every scope an app asks for (the real portal makes an admin approve the sensitive ones) and
  // lets each person agree to all of them. `withhold` (here or per person) models a scope that is missing.
  const withheld = new Set(options.withhold || []);
  const scopesFor = (app, user) => (app.scopes || []).filter((scope) => !withheld.has(scope) && !(user.withhold || []).includes(scope));
  const hrOf = (user) => ({ ...DEFAULT_HR, ...(user.hr || {}) });
  const DAY = 86_400_000;
  const employmentOf = (user) => {
    const hr = hrOf(user);
    const today = Math.floor(Date.now() / DAY);
    const end = hr.probationEnd ? Math.floor(Date.parse(`${hr.probationEnd}T00:00:00Z`) / DAY) : null;
    return {
      joinDate: hr.joinDate,
      tenureDays: Math.max(0, today - Math.floor(Date.parse(`${hr.joinDate}T00:00:00Z`) / DAY)),
      employmentType: hr.employmentType,
      probation: end === null ? { status: 'none', endDate: null, daysLeft: null } : end >= today ? { status: 'on_probation', endDate: hr.probationEnd, daysLeft: end - today } : { status: 'completed', endDate: hr.probationEnd, daysLeft: 0 }
    };
  };
  const orgOf = (user) => { const hr = hrOf(user); return { department: hr.department, jobTitle: hr.jobTitle, manager: hr.manager || null, workProfile: hr.workProfile }; };
  const scopeClaims = (app, user) => {
    const scopes = scopesFor(app, user);
    return {
      ...(scopes.length ? { scp: scopes } : {}),
      ...(scopes.includes('employment:read') ? { employment: employmentOf(user) } : {}),
      ...(scopes.includes('org:read') ? { org: orgOf(user) } : {})
    };
  };
  const userShape = (user, claims) => ({
    id: user.id, email: user.email, name: user.name, appRole: user.appRole || 'staff',
    ...(claims.scp ? { scopes: claims.scp } : {}), ...(claims.employment ? { employment: claims.employment } : {}), ...(claims.org ? { org: claims.org } : {})
  });

  // Each sign-in is a chain of tokens that share a `cid`; signing out in one browser ends that chain only, and a person
  // signed out "everywhere" ends every chain they have to the app (the real portal's two ways of signing out).
  const revokedChains = new Set();
  const signedOutEverywhere = new Map();
  const claimsFor = (app, user, roles, authTime, cid = crypto.randomBytes(16).toString('hex'), gen = signedOutEverywhere.get(`${app.key}|${user.email}`) || 0) => ({
    iss: origin, aud: app.key, sub: user.id, email: user.email, name: user.name, appRole: user.appRole || 'staff', roles, auth_time: authTime, gen, cid,
    ...scopeClaims(app, user)
  });
  const signedOut = (claims) => revokedChains.has(`${claims.aud}|${claims.cid}`) || (signedOutEverywhere.get(`${claims.aud}|${claims.email}`) || 0) !== (Number(claims.gen) || 0);

  // Test tokens for `torch-app verify`: one correct kind and the ways a token can be wrong.
  const other = crypto.generateKeyPairSync('ed25519');
  const mintToken = (kind, { appKey, roles = ['user'] }) => {
    const base = { iss: origin, aud: appKey, sub: 'verification', email: 'verification@platform.invalid', name: 'Automated verification', appRole: 'staff', roles, auth_time: Math.floor(Date.now() / 1000), verification: true };
    const iat = Math.floor(Date.now() / 1000);
    const claims = { iat, exp: iat + 120, jti: crypto.randomUUID(), ...base };
    switch (kind) {
      case 'valid': return sign(base, 120);
      case 'wrong_audience': return sign({ ...base, aud: 'verification_other_app' }, 120);
      case 'wrong_issuer': return sign({ ...base, iss: 'https://verification.invalid' }, 120);
      case 'expired': {
        const input = `${b64({ alg: 'EdDSA', typ: 'JWT', kid })}.${b64({ ...claims, iat: iat - 3600, exp: iat - 3000 })}`;
        return `${input}.${crypto.sign(null, Buffer.from(input), privateKey).toString('base64url')}`;
      }
      case 'forged': {
        const input = `${b64({ alg: 'EdDSA', typ: 'JWT', kid })}.${b64(claims)}`;
        return `${input}.${crypto.sign(null, Buffer.from(input), other.privateKey).toString('base64url')}`;
      }
      case 'alg_none': return `${b64({ alg: 'none', typ: 'JWT' })}.${b64(claims)}.`;
      default: return null;
    }
  };

  const challengeOf = (verifier) => crypto.createHash('sha256').update(String(verifier || ''), 'ascii').digest('base64url');
  const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
  const VERIFIER = /^[A-Za-z0-9_.~-]{43,128}$/;
  // Who was last chosen for each app, so a pkce app's second trip through the launcher (the app starts
  // the sign-in itself) does not ask again.
  const lastUser = new Map();

  // A pkce app is opened at its own address with no code; it begins the sign-in and comes back with a challenge.
  const mintLaunchUrl = (app, user, { challenge = '', test = false } = {}) => {
    lastUser.set(app.key, user.id);
    if (app.signIn === 'pkce' && !challenge) {
      const plain = new URL(app.launchUrl);
      plain.hash = new URLSearchParams({ torch_api: origin, ...(test ? { torch_test: '1' } : {}) }).toString();
      return plain.toString();
    }
    const code = `tlc_${crypto.randomBytes(24).toString('base64url')}`;
    codes.set(code, { appKey: app.key, email: user.email, expires: Date.now() + 60_000, used: false, challenge: CHALLENGE.test(challenge) ? challenge : '' });
    const url = new URL(app.launchUrl);
    url.hash = new URLSearchParams({ torch_code: code, torch_api: origin }).toString();
    return url.toString();
  };

  const allowedOrigin = (app, requestOrigin) => !!requestOrigin && (app.allowedOrigins.includes(requestOrigin) || requestOrigin === origin);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://mock');
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...cors(), ...headers });
      res.end(JSON.stringify(body));
    };
    const cors = () => {
      const requestOrigin = req.headers.origin;
      return requestOrigin
        ? { 'Access-Control-Allow-Origin': requestOrigin, 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', Vary: 'Origin' }
        : {};
    };
    const readBody = async () => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
    };
    const bearer = () => String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();

    if (req.method === 'OPTIONS') { res.writeHead(204, cors()); return res.end(); }

    try {
      if (url.pathname === '/v1/apps/configuration') {
        return send(200, {
          success: true, issuer: origin, jwksUri: `${origin}/v1/apps/jwks.json`, tokenEndpoint: `${origin}/v1/apps/token`,
          sessionEndpoint: `${origin}/v1/apps/session`, refreshEndpoint: `${origin}/v1/apps/session/refresh`,
          launcherUrl: `${origin}/internal-apps.html`, launchCodeTtlSeconds: 60, tokenTtlSeconds: tokenTtl, algorithm: 'EdDSA', codeChallengeMethods: ['S256']
        });
      }
      if (url.pathname === '/v1/apps/jwks.json') return send(200, { keys: [{ kty: jwk.kty, crv: jwk.crv, x: jwk.x, kid, use: 'sig', alg: 'EdDSA' }] });

      if (req.method === 'POST' && url.pathname === '/v1/apps/token') {
        const body = await readBody();
        const app = apps.get(String(body.clientId || '').toLowerCase());
        if (!app) return send(401, { success: false, error: 'Unknown app or wrong credentials', code: 'invalid_client' });
        if (app.signIn === 'pkce') {
          // No secret and no origin check: the code is tied to the browser that began the sign-in.
        } else if (app.clientType === 'confidential') {
          if (!body.clientSecret || body.clientSecret !== secrets[app.key]) return send(401, { success: false, error: 'Missing or wrong client secret for this app', code: 'client_secret_invalid' });
        } else if (!req.headers.origin) {
          return send(401, { success: false, error: 'Public apps must call from a browser origin listed in the manifest', code: 'origin_required' });
        } else if (!allowedOrigin(app, req.headers.origin)) {
          return send(401, { success: false, error: `Origin ${req.headers.origin} is not listed for this app`, code: 'origin_not_allowed' });
        }
        const entry = codes.get(String(body.code || ''));
        if (!entry || entry.used || entry.expires < Date.now() || entry.appKey !== app.key) {
          return send(400, { success: false, error: 'That launch code is invalid, already used, or expired. Open the app from the launcher again.', code: 'invalid_code' });
        }
        entry.used = true;
        if (entry.challenge) {
          if (!VERIFIER.test(String(body.codeVerifier || '')) || challengeOf(body.codeVerifier) !== entry.challenge) {
            return send(400, { success: false, error: 'This sign-in was not started by this browser, so the code cannot be used. Open the app from the launcher again.', code: 'pkce_verifier_invalid' });
          }
        } else if (app.signIn === 'pkce') {
          return send(400, { success: false, error: 'This app signs in with PKCE: the sign-in has to be started by the app, which sends a challenge.', code: 'pkce_required' });
        }
        const user = users.find((candidate) => candidate.email === entry.email);
        const roles = user ? rolesFor(user, app) : [];
        if (!roles.length) return send(403, { success: false, error: 'You have not been given access to this app.', code: 'no_access' });
        const claims = claimsFor(app, user, roles, Math.floor(Date.now() / 1000));
        log(`token  ${user.email} -> ${app.key} [${roles.join(', ')}]`);
        return send(200, { success: true, token: sign(claims), tokenType: 'Bearer', expiresIn: tokenTtl, user: userShape(user, claims), roles });
      }

      if (req.method === 'POST' && url.pathname === '/v1/apps/session/logout') {
        const checked = verify(bearer());
        if (!checked.ok) return send(401, { success: false, error: `App token rejected (${checked.reason})`, code: `app_token_${checked.reason}` });
        const claims = checked.claims;
        if (claims.verification) return send(200, { success: true, scope: 'none' });
        const body = await readBody();
        const everywhere = body.everywhere === true || !claims.cid;
        if (everywhere) signedOutEverywhere.set(`${claims.aud}|${claims.email}`, (signedOutEverywhere.get(`${claims.aud}|${claims.email}`) || 0) + 1);
        else revokedChains.add(`${claims.aud}|${claims.cid}`);
        log(`logout ${claims.email} <- ${claims.aud} (${everywhere ? 'everywhere' : 'this browser'})`);
        return send(200, { success: true, scope: everywhere ? 'everywhere' : 'this_browser' });
      }

      if (url.pathname === '/v1/apps/session' || url.pathname === '/v1/apps/session/refresh') {
        const checked = verify(bearer());
        if (!checked.ok) return send(401, { success: false, error: `App token rejected (${checked.reason})`, code: `app_token_${checked.reason}` });
        const claims = checked.claims;
        if (signedOut(claims)) return send(401, { success: false, error: 'This sign-in was ended. Open the app from the launcher to sign in again.', code: 'session_revoked' });
        const app = apps.get(claims.aud);
        const user = users.find((candidate) => candidate.email === claims.email);
        const roles = app && user ? rolesFor(user, app) : [];
        if (!roles.length) return send(403, { success: false, error: 'You have not been given access to this app.', code: 'no_access' });
        if (url.pathname.endsWith('/refresh')) {
          if (Date.now() / 1000 - claims.auth_time > 8 * 3600) return send(401, { success: false, error: 'This sign-in is too old to refresh.', code: 'session_too_old' });
          const fresh = claimsFor(app, user, roles, claims.auth_time, claims.cid, Number(claims.gen) || 0);
          return send(200, { success: true, token: sign(fresh), tokenType: 'Bearer', expiresIn: tokenTtl, user: userShape(user, fresh), roles });
        }
        return send(200, { success: true, active: true, user: userShape(user, scopeClaims(app, user)), roles, expiresAt: new Date(claims.exp * 1000).toISOString() });
      }

      // HR data for the scopes the app asked for, answered exactly like the portal (same paths, same error codes).
      const dataPaths = { '/v1/apps/me': null, '/v1/apps/me/schedule': 'schedule:read', '/v1/apps/me/leave': 'leave:read', '/v1/apps/directory': 'directory:read', '/v1/apps/team': 'team:read' };
      if (req.method === 'GET' && url.pathname in dataPaths) {
        const checked = verify(bearer());
        if (!checked.ok) return send(401, { success: false, error: `App token rejected (${checked.reason})`, code: `app_token_${checked.reason}` });
        const claims = checked.claims;
        if (signedOut(claims)) return send(401, { success: false, error: 'This sign-in was ended. Open the app from the launcher to sign in again.', code: 'session_revoked' });
        const app = apps.get(claims.aud);
        const user = users.find((candidate) => candidate.email === claims.email);
        const roles = app && user ? rolesFor(user, app) : [];
        if (!roles.length) return send(403, { success: false, error: 'You have not been given access to this app.', code: 'no_access' });
        const needed = dataPaths[url.pathname];
        const held = scopesFor(app, user);
        if (needed && !held.includes(needed)) {
          const code = !(app.scopes || []).includes(needed) ? 'scope_not_requested' : 'scope_not_consented';
          return send(403, { success: false, error: code === 'scope_not_requested' ? `This app did not ask for ${needed}. Add it to scopes in torch.app.json.` : `${needed} is withheld in the mock (the person said no, or an admin has not approved it).`, code, scope: needed });
        }
        const hr = hrOf(user);
        if (!needed) {
          const blocks = scopeClaims(app, user);
          return send(200, { success: true, user: userShape(user, blocks), roles, scopes: held, ...(blocks.employment ? { employment: blocks.employment } : {}), ...(blocks.org ? { org: blocks.org } : {}) });
        }
        if (needed === 'schedule:read') {
          const week = Array.from({ length: 7 }, (_, i) => {
            const date = new Date(Date.now() + i * DAY); const weekend = [0, 6].includes(date.getUTCDay());
            return { date: date.toISOString().slice(0, 10), status: weekend ? 'day_off' : 'working', shifts: weekend ? [] : [{ start: '09:00', end: '17:30' }], holiday: null };
          });
          return send(200, { success: true, scope: needed, today: week[0], week });
        }
        if (needed === 'leave:read') return send(200, { success: true, scope: needed, year: new Date().getUTCFullYear(), ...hr.leave });
        if (needed === 'directory:read') {
          const q = String(url.searchParams.get('q') || '').toLowerCase();
          const people = users.filter((person) => !q || `${person.name} ${person.email} ${hrOf(person).department}`.toLowerCase().includes(q)).map((person) => ({ name: person.name, email: person.email, department: hrOf(person).department || null, jobTitle: hrOf(person).jobTitle || null }));
          return send(200, { success: true, scope: needed, people, limit: 50, offset: 0 });
        }
        const reports = users.filter((person) => (hr.reports || []).includes(person.email)).map((person) => ({ name: person.name, email: person.email, department: hrOf(person).department || null, ...employmentOf(person), onLeaveToday: false }));
        return send(200, { success: true, scope: needed, reports });
      }

      // Pick who to be, then land in the app exactly as the real launcher would send you.
      if (req.method === 'GET' && (url.pathname === '/internal-apps.html' || url.pathname === '/mock/launch')) {
        const wanted = url.searchParams.get('launch') || url.searchParams.get('app') || '';
        const app = apps.get(wanted) || (apps.size === 1 ? [...apps.values()][0] : null);
        const challenge = CHALLENGE.test(url.searchParams.get('challenge') || '') ? url.searchParams.get('challenge') : '';
        const carry = `${challenge ? `&challenge=${challenge}` : ''}${url.searchParams.get('test') === '1' ? '&test=1' : ''}`;
        // The app started this sign-in and the person already picked who to be: carry on without asking again.
        if (app && challenge && lastUser.has(app.key) && url.searchParams.get('pick') !== '1') {
          res.writeHead(302, { Location: `/mock/go?app=${encodeURIComponent(app.key)}&user=${encodeURIComponent(lastUser.get(app.key))}${carry}` });
          return res.end();
        }
        const items = app
          ? users.map((user) => `<li><a href="/mock/go?app=${encodeURIComponent(app.key)}&user=${encodeURIComponent(user.id)}${carry}"><strong>${escapeHtml(user.name)}</strong> <small>${escapeHtml(user.email)} · roles: ${escapeHtml(rolesFor(user, app).join(', ') || 'no access')}</small></a></li>`).join('')
          : [...apps.values()].map((candidate) => `<li><a href="/mock/launch?app=${encodeURIComponent(candidate.key)}">${escapeHtml(candidate.title)}</a></li>`).join('');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Mock HR launcher</title>
<style>body{font:16px/1.5 system-ui;max-width:560px;margin:48px auto;padding:0 16px}li{list-style:none;margin:8px 0}a{display:block;padding:12px 14px;border:1px solid #ccc;border-radius:8px;text-decoration:none;color:inherit}a:hover{border-color:#333}small{color:#666;display:block}</style>
<h1>Mock HR launcher</h1><p>${app ? `Open <strong>${escapeHtml(app.title)}</strong> as:` : 'Choose an app:'}</p><ul>${items}</ul>
<p><small>This is the local stand-in for the HR portal. Nothing here is real.</small></p>`);
      }
      if (req.method === 'GET' && url.pathname === '/mock/go') {
        const app = apps.get(url.searchParams.get('app') || '');
        const user = users.find((candidate) => candidate.id === url.searchParams.get('user'));
        if (!app || !user) return send(404, { success: false, error: 'Unknown app or user' });
        const challenge = url.searchParams.get('challenge') || '';
        res.writeHead(302, { Location: mintLaunchUrl(app, user, { challenge, test: url.searchParams.get('test') === '1' }) });
        return res.end();
      }
      if (req.method === 'GET' && url.pathname === '/mock/mint') {
        const appKey = url.searchParams.get('app') || '';
        if (!apps.has(appKey)) return send(404, { success: false, error: 'Unknown app' });
        const roles = (url.searchParams.get('roles') || 'user').split(',').filter(Boolean);
        const token = mintToken(url.searchParams.get('kind') || 'valid', { appKey, roles });
        return token ? send(200, { success: true, token }) : send(400, { success: false, error: 'Unknown token kind' });
      }
      // Same call the real launcher makes; here the person is named in the body instead of a session.
      const launchMatch = url.pathname.match(/^\/v1\/apps\/([a-z0-9_]+)\/launch$/);
      if (req.method === 'POST' && launchMatch) {
        const body = await readBody();
        const app = apps.get(launchMatch[1]);
        const user = users.find((candidate) => candidate.email === String(body.email || '').toLowerCase());
        if (!app) return send(404, { success: false, error: 'No app with that key', code: 'app_not_found' });
        if (!user || !rolesFor(user, app).length) return send(403, { success: false, error: 'You have not been given access to this app.', code: 'no_access' });
        return send(200, { success: true, url: mintLaunchUrl(app, user, { challenge: String(body.challenge || '') }), expiresIn: 60 });
      }

      if (options.serve && (req.method === 'GET' || req.method === 'HEAD')) {
        const root = path.resolve(options.serve);
        let file = path.join(root, decodeURIComponent(url.pathname));
        if (!file.startsWith(root)) return send(403, { success: false, error: 'Forbidden' });
        if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
        if (fs.existsSync(file) && fs.statSync(file).isFile()) {
          res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
          return res.end(req.method === 'HEAD' ? undefined : fs.readFileSync(file));
        }
      }
      return send(404, { success: false, error: `Not found: ${req.method} ${url.pathname}` });
    } catch (error) {
      log(`error  ${error.stack || error}`);
      return send(500, { success: false, error: 'Mock server error' });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 4010, options.host || '127.0.0.1', resolve);
  });
  const address = server.address();
  origin = `http://${options.host || '127.0.0.1'}:${address.port}`;

  return {
    origin,
    port: address.port,
    apps,
    secrets,
    users,
    launchUrl: (appKey, email, options) => mintLaunchUrl(apps.get(appKey), users.find((user) => user.email === email), options),
    mintToken,
    registerApp,
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); })
  };
}
