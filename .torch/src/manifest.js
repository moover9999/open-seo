// Check a torch.app.json before you register it. These are the same rules the HR system applies
// (backend/src/lib/platform-apps.js); a test in the HR repo keeps the two identical, so a manifest
// that passes here is accepted there.

import { cleanScopeList } from './scopes.js';

/** How the launcher tile can look. The HR system holds the same lists; a test keeps them equal. */
export const APP_ICON_KEYS = ['app', 'chart', 'server', 'users', 'clock', 'calendar', 'wallet', 'tag', 'chat', 'shield', 'box', 'code'];
export const APP_COLOR_KEYS = ['default', 'core', 'sales', 'marketing', 'finance', 'operations', 'hr', 'customer'];

/** How an app proves it is the app: a client secret / its origin, or a one-time verifier (PKCE, no secret). */
export const SIGN_IN_MODES = ['secret', 'pkce'];

/** Everyone who may open an app holds this role. */
const DEFAULT_APP_ROLE = 'user';
const APP_KEY_RE = /^[a-z][a-z0-9_]{2,39}$/;
const ROLE_KEY_RE = /^[a-z][a-z0-9_]{1,29}$/;
const LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\]|.+\.localhost|.+\.test)$/i;

/** Keys of the apps that ship inside the HR portal. A plug-in app cannot reuse them. */
export const BUILT_IN_APP_KEYS = [
  'attendance', 'leave', 'training', 'asset_tracker', 'jira_ticket_creator', 'clickup_ticket_creator',
  'supplier_escalations', 'api_reference', 'developer_console', 'brand_assets', 'campaign_calendar',
  'content_requests', 'crm', 'proposals', 'pricing_calculator', 'sales_reports',
  'commission_tracker', 'crypto_payment_tracker', 'expense_claims', 'invoices', 'payroll_docs',
  'team_roster', 'shift_handover', 'policy_library', 'employee_forms'
];

function parseUrl(raw) {
  try { return new URL(String(raw ?? '').trim()); } catch { return null; }
}

function urlProblem(url, label) {
  if (!url) return `${label} must be a full web address such as https://my-app.example.com`;
  if (url.username || url.password) return `${label} must not contain a username or password`;
  const local = LOCAL_HOST_RE.test(url.hostname);
  if (url.protocol === 'https:') return '';
  if (url.protocol === 'http:' && local) return '';
  return `${label} must use https (http is only allowed for localhost)`;
}

/**
 * @param {object} input the parsed torch.app.json
 * @returns {{ok: true, value: object} | {ok: false, errors: string[]}}
 */
export function validateManifest(input = {}, { requireKey = true } = {}) {
  const errors = [];
  const source = input && typeof input === 'object' ? input : {};
  const value = {};

  const key = String(source.key ?? '').trim().toLowerCase();
  if (requireKey || key) {
    if (!APP_KEY_RE.test(key)) errors.push('key must be 3-40 characters: lowercase letters, numbers and underscores, starting with a letter');
    else if (BUILT_IN_APP_KEYS.includes(key)) errors.push(`key "${key}" is used by a built-in app; choose another`);
    value.key = key;
  }

  const title = String(source.title ?? '').trim();
  if (!title || title.length > 60) errors.push('title is required and must be at most 60 characters');
  value.title = title;

  const description = String(source.description ?? '').trim();
  if (description.length > 200) errors.push('description must be at most 200 characters');
  value.description = description;

  const tagline = String(source.tagline ?? '').trim();
  if (tagline.length > 80) errors.push('tagline must be at most 80 characters');
  value.tagline = tagline;

  const category = String(source.category ?? 'Internal').trim() || 'Internal';
  if (category.length > 40) errors.push('category must be at most 40 characters');
  value.category = category;

  const icon = String(source.icon ?? '').trim().toLowerCase();
  if (icon && !APP_ICON_KEYS.includes(icon)) errors.push(`icon must be one of: ${APP_ICON_KEYS.join(', ')}`);
  value.icon = icon;

  const color = String(source.color ?? '').trim().toLowerCase();
  if (color && !APP_COLOR_KEYS.includes(color)) errors.push(`color must be one of: ${APP_COLOR_KEYS.join(', ')}`);
  value.color = color;

  const launch = parseUrl(source.launchUrl);
  const launchProblem = urlProblem(launch, 'launchUrl');
  if (launchProblem) errors.push(launchProblem);
  else if (launch.hash) errors.push('launchUrl must not contain a #fragment (the launch code is delivered there)');
  value.launchUrl = launch && !launchProblem ? launch.toString() : String(source.launchUrl ?? '').trim();

  const origins = [];
  for (const raw of Array.isArray(source.allowedOrigins) ? source.allowedOrigins : []) {
    const url = parseUrl(raw);
    const problem = urlProblem(url, `allowedOrigins entry "${raw}"`);
    if (problem) { errors.push(problem); continue; }
    if (!origins.includes(url.origin)) origins.push(url.origin);
  }
  if (launch && !launchProblem && !origins.includes(launch.origin)) origins.unshift(launch.origin);
  if (origins.length > 10) errors.push('allowedOrigins can list at most 10 origins');
  value.allowedOrigins = origins;

  const clientType = String(source.clientType ?? 'public').trim().toLowerCase();
  if (!['public', 'confidential'].includes(clientType)) errors.push('clientType must be "public" (runs in a browser) or "confidential" (has a server that keeps a secret)');
  value.clientType = clientType;

  const signIn = String(source.signIn ?? 'secret').trim().toLowerCase() || 'secret';
  if (!SIGN_IN_MODES.includes(signIn)) errors.push('signIn must be "secret" (a server\'s client secret, or a browser page\'s origin) or "pkce" (no secret: the app keeps a one-time verifier)');
  value.signIn = signIn;

  const roles = [];
  const rawRoles = source.roles === undefined || source.roles === null ? [] : source.roles;
  if (!Array.isArray(rawRoles)) {
    errors.push('roles must be a list');
  } else {
    for (const entry of rawRoles) {
      const roleKey = String((typeof entry === 'string' ? entry : entry?.key) ?? '').trim().toLowerCase();
      if (!ROLE_KEY_RE.test(roleKey)) { errors.push(`role key "${roleKey}" must be 2-30 characters: lowercase letters, numbers and underscores`); continue; }
      if (roleKey === 'user') { errors.push('"user" is the built-in baseline role; do not declare it'); continue; }
      if (roles.some((role) => role.key === roleKey)) { errors.push(`role "${roleKey}" is declared twice`); continue; }
      const label = String((typeof entry === 'object' && entry?.label) || roleKey).trim().slice(0, 60);
      const roleDescription = String((typeof entry === 'object' && entry?.description) || '').trim().slice(0, 200);
      roles.push({ key: roleKey, label, description: roleDescription });
    }
    if (roles.length > 20) errors.push('an app can declare at most 20 roles');
  }
  value.roles = roles;

  // What the builder would like to happen once an admin agrees: who should be able to open the app. It
  // grants nothing. Lines are "everyone" or "a functional role" (an admin checks the role exists), each
  // with `user` or one of the roles declared above.
  const access = [];
  const rawAccess = source.access === undefined || source.access === null ? [] : source.access;
  if (!Array.isArray(rawAccess)) {
    errors.push('access must be a list');
  } else {
    for (const entry of rawAccess) {
      const subjectType = String(entry?.subjectType ?? '').trim();
      const appRole = String(entry?.appRole ?? DEFAULT_APP_ROLE).trim().toLowerCase() || DEFAULT_APP_ROLE;
      let subject = String(entry?.subject ?? '').trim().toLowerCase();
      if (!['everyone', 'role'].includes(subjectType)) { errors.push('access lines must be for "everyone" or for a "role" (individual people are chosen by an admin)'); continue; }
      if (subjectType === 'everyone') subject = '';
      else if (!ROLE_KEY_RE.test(subject)) { errors.push(`access role "${subject}" must be a role key such as finance`); continue; }
      if (appRole !== DEFAULT_APP_ROLE && !roles.some((declared) => declared.key === appRole)) { errors.push(`access asks for the role "${appRole}", which the manifest does not declare`); continue; }
      if (!access.some((line) => line.subjectType === subjectType && line.subject === subject && line.appRole === appRole)) access.push({ subjectType, subject, appRole });
    }
    if (access.length > 5) errors.push('access can list at most 5 lines');
  }
  value.access = access;

  // The HR data the app would like to read. Low-risk scopes are granted at once; the rest wait for an admin.
  const scopeCheck = cleanScopeList(source.scopes);
  if (scopeCheck.errors) errors.push(...scopeCheck.errors);
  value.scopes = scopeCheck.scopes || [];

  const verification = {};
  const rawVerification = source.verification === undefined || source.verification === null ? {} : source.verification;
  if (typeof rawVerification !== 'object' || Array.isArray(rawVerification)) {
    errors.push('verification must be an object');
  } else {
    const cleanPath = (entry) => typeof entry === 'string' && /^\/(?!\/)[^\s#]*$/.test(entry) && entry.length <= 200;
    const protectedPaths = [];
    const rawProtected = rawVerification.protectedPaths === undefined ? [] : rawVerification.protectedPaths;
    if (!Array.isArray(rawProtected)) errors.push('verification.protectedPaths must be a list');
    else {
      for (const entry of rawProtected) {
        if (!cleanPath(entry)) errors.push(`verification.protectedPaths entry "${entry}" must be a path starting with "/" (no host, no spaces, no #)`);
        else if (!protectedPaths.includes(entry)) protectedPaths.push(entry);
      }
      if (protectedPaths.length > 10) errors.push('verification.protectedPaths can list at most 10 paths');
    }
    verification.protectedPaths = protectedPaths;
    const roleRoutes = [];
    const rawRoleRoutes = rawVerification.roleRoutes === undefined ? [] : rawVerification.roleRoutes;
    if (!Array.isArray(rawRoleRoutes)) errors.push('verification.roleRoutes must be a list');
    else {
      for (const entry of rawRoleRoutes) {
        const path = entry && entry.path;
        const role = String((entry && entry.role) ?? '').trim().toLowerCase();
        if (!cleanPath(path)) errors.push(`verification.roleRoutes path "${path}" must be a path starting with "/"`);
        else if (!roles.some((declared) => declared.key === role)) errors.push(`verification.roleRoutes role "${role}" must be one of the roles the manifest declares`);
        else roleRoutes.push({ path, role });
      }
      if (roleRoutes.length > 5) errors.push('verification.roleRoutes can list at most 5 routes');
    }
    verification.roleRoutes = roleRoutes;
    if (rawVerification.healthPath !== undefined && rawVerification.healthPath !== null && rawVerification.healthPath !== '') {
      if (!cleanPath(rawVerification.healthPath)) errors.push(`verification.healthPath "${rawVerification.healthPath}" must be a path starting with "/"`);
      else verification.healthPath = rawVerification.healthPath;
    }
  }
  value.verification = verification;

  return errors.length ? { ok: false, errors } : { ok: true, value };
}
