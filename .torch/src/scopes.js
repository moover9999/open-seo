// The HR data an app may ask for, as the portal knows it. This is the same list as
// backend/src/lib/app-scopes.js (labels, wording and risk); a test in the HR repo keeps the two equal.
//
// An app asks for scopes in torch.app.json ("scopes": ["employment:read"]). A scope reaches the app only when it is
// asked for, approved (low-risk ones automatically, the rest by an admin) AND agreed to by the person signing in.

export const SCOPE_RISK = { LOW: 'low', SENSITIVE: 'sensitive', SUPER: 'super' };

export const APP_SCOPES = [
  { scope: 'employment:read', label: 'Employment', plain: 'When you joined, how long you have been here, your employment type and whether you are on probation.', risk: 'low', delivery: 'claims' },
  { scope: 'org:read', label: 'Team and job', plain: 'Your department, job title, your manager\'s name and your work profile.', risk: 'low', delivery: 'claims' },
  { scope: 'schedule:read', label: 'Your schedule', plain: 'Your shifts, your day off, and whether you are working, on leave or off today.', risk: 'sensitive', delivery: 'api' },
  { scope: 'leave:read', label: 'Your leave', plain: 'Your leave balances and your leave history.', risk: 'sensitive', delivery: 'api' },
  { scope: 'directory:read', label: 'Staff directory', plain: 'The name, email, department and job title of other active staff.', risk: 'super', delivery: 'api' },
  { scope: 'team:read', label: 'Your team', plain: 'For managers: the employment details and today\'s status of the people who report to you.', risk: 'super', delivery: 'api' }
];

export const MAX_SCOPES_PER_APP = 8;
export const SCOPE_NAMES = APP_SCOPES.map((entry) => entry.scope);
export const isKnownScope = (scope) => SCOPE_NAMES.includes(String(scope || ''));
export const scopeInfo = (scope) => APP_SCOPES.find((entry) => entry.scope === String(scope || '')) || null;

/** Check a list a manifest asks for: { scopes } (de-duplicated, registry order) or { errors }. */
export function cleanScopeList(input) {
  if (input === undefined || input === null) return { scopes: [] };
  if (!Array.isArray(input)) return { errors: ['scopes must be a list'] };
  const errors = [];
  const seen = new Set();
  for (const raw of input) {
    const scope = String(raw ?? '').trim().toLowerCase();
    if (scope === 'profile') { errors.push('"profile" (id, name, email, role) is always included; do not list it in scopes'); continue; }
    if (!isKnownScope(scope)) { errors.push(`scope "${scope}" does not exist. Choose from: ${SCOPE_NAMES.join(', ')}`); continue; }
    seen.add(scope);
  }
  if (seen.size > MAX_SCOPES_PER_APP) errors.push(`an app can request at most ${MAX_SCOPES_PER_APP} scopes`);
  if (errors.length) return { errors };
  return { scopes: SCOPE_NAMES.filter((name) => seen.has(name)) };
}

/** What a prompt for an agent says about the HR data the app may read: { scopes, scopesStep }. */
export function scopesPromptVars(scopes) {
  const list = (Array.isArray(scopes) ? scopes : []).filter(isKnownScope);
  return {
    scopes: list.length ? list.join(', ') : 'none',
    scopesStep: list.length
      ? '- Request exactly the HR data listed above in torch.app.json "scopes", and nothing more. employment:read and org:read arrive with the sign-in (Torch.user.employment, Torch.user.org); everything else is read with Torch.me() in the browser or req.torch.me() on the server. A scope can be missing (an admin has not approved it yet, or the person said no): check Torch.hasScope("<scope>") and keep the app working without that data. Do not store HR data longer than the feature needs.'
      : '- The app asks for no HR data. Do not add "scopes" to torch.app.json unless the human asks for it.'
  };
}
