// The server half of the SDK: turn a launch code into a signed-in person, check tokens, and guard
// routes by role. Works with Express, Connect, or plain Node http handlers.
//
//   import { createTorchApp } from '@torchlabs/app-sdk/server';
//   const torch = createTorchApp({ appKey: 'crm_lite', clientSecret: process.env.TORCH_CLIENT_SECRET });
//   app.use('/torch', torch.routes());                    // sign-in endpoints the browser SDK calls
//   app.get('/api/leads', torch.middleware(), torch.requireRole('approver'), handler);

import { SDK_VERSION } from './version.js';
import { DEFAULT_API_URL, TorchAuthError, trimSlash } from './shared.js';
import { createJwksClient, verifyJwt } from './jwt.js';

function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const at = part.indexOf('=');
    if (at <= 0) continue;
    // Any visitor can send any Cookie header, including one that is not valid percent-encoding (`x=%`).
    // decodeURIComponent throws on that, so a bad pair is skipped instead of failing the whole request.
    try { out[part.slice(0, at).trim()] = decodeURIComponent(part.slice(at + 1).trim()); } catch { /* not ours to read */ }
  }
  return out;
}

/** The media type of a request, lower-cased and without parameters ("application/json; charset=utf-8" -> "application/json"). */
function mediaTypeOf(req) {
  return String(req.headers?.['content-type'] || '').split(';')[0].trim().toLowerCase();
}

/**
 * Did a browser send this request from another site? The sign-in routes change state (they set or clear the
 * session cookie), and a cookie's SameSite=Lax does not stop a page on a sibling subdomain or a form post that
 * lands before the cookie matters. Browsers label every request with Sec-Fetch-Site, which a page cannot change;
 * older ones send Origin on POST. Requests with neither (curl, a server calling a server) are not browsers
 * being steered by another site, so they pass.
 */
function crossSiteRequest(req) {
  const site = String(req.headers?.['sec-fetch-site'] || '').toLowerCase();
  if (site) return site !== 'same-origin' && site !== 'none';
  const origin = String(req.headers?.origin || '');
  if (!origin) return false;
  let originHost = '';
  try { originHost = new URL(origin).host.toLowerCase(); } catch { return true; }
  const hosts = [req.headers?.host, String(req.headers?.['x-forwarded-host'] || '').split(',')[0]]
    .map((value) => String(value || '').trim().toLowerCase())
    .filter(Boolean);
  return !hosts.includes(originHost);
}

async function readJson(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw new TorchAuthError('Request body too large', { code: 'body_too_large', status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
}

function sendJson(res, status, body, headers = {}) {
  if (typeof res.status === 'function' && typeof res.json === 'function') {
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
    return res.status(status).json(body);
  }
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  return res.end(JSON.stringify(body));
}

/**
 * @param {object} options
 * @param {string} options.appKey the key you registered
 * @param {string} [options.clientSecret] only for an app registered with signIn "secret"; keep it on the server. A "pkce" app has none.
 * @param {string} [options.apiUrl] the HR system's address (default: production)
 * @param {string} [options.issuer] token issuer to require; defaults to apiUrl
 * @param {string} [options.cookieName] cookie holding the session token (default torch_session)
 * @param {boolean|'auto'} [options.secureCookies] 'auto' sets Secure unless the app is on localhost
 * @param {typeof fetch} [options.fetch]
 */
export function createTorchApp(options = {}) {
  const appKey = String(options.appKey || '').trim();
  if (!appKey) throw new Error('createTorchApp needs an appKey');
  const apiUrl = trimSlash(options.apiUrl || process.env.TORCH_API_URL || DEFAULT_API_URL);
  const issuer = trimSlash(options.issuer || apiUrl);
  const clientSecret = options.clientSecret || process.env.TORCH_CLIENT_SECRET || '';
  const fetchImpl = options.fetch || globalThis.fetch;
  const cookieName = options.cookieName || 'torch_session';
  const jwks = createJwksClient({ jwksUri: `${apiUrl}/v1/apps/jwks.json`, fetch: fetchImpl, now: options.now });

  async function call(path, { method = 'GET', body, token } = {}) {
    const headers = { Accept: 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    let response;
    try {
      response = await fetchImpl(`${apiUrl}/v1/apps${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    } catch (error) {
      throw new TorchAuthError(`Could not reach the HR system at ${apiUrl}: ${error.message}`, { code: 'hr_unreachable', status: 503 });
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.success === false) {
      throw new TorchAuthError(data.error || `HR system answered ${response.status}`, { code: data.code || 'hr_error', status: response.status === 401 ? 401 : response.status === 403 ? 403 : response.status >= 500 ? 502 : 400 });
    }
    return data;
  }

  const verify = (token) => verifyJwt(token, { getKey: jwks.getKey, audience: appKey, issuer, now: options.now ? options.now() : undefined });

  /**
   * Trade the one-time code from the launcher for a signed token. `verifier` is the one the browser
   * kept when it began the sign-in (sent by the browser SDK). An app that signs in without a client
   * secret (signIn "pkce") needs no secret: the code only works together with that verifier.
   */
  async function exchangeCode(code, verifier = '') {
    if (!code) throw new TorchAuthError('A launch code is required', { code: 'code_required', status: 400 });
    const data = await call('/token', { method: 'POST', body: { clientId: appKey, code, sdk: 'node/' + SDK_VERSION, ...(verifier ? { codeVerifier: verifier } : {}), ...(clientSecret ? { clientSecret } : {}) } });
    return { token: data.token, expiresIn: data.expiresIn, user: data.user, roles: data.roles };
  }

  /** Ask the HR system whether the token is still good right now (catches suspended apps and locked accounts). */
  async function session(token) {
    const data = await call('/session', { token });
    return { user: data.user, roles: data.roles, expiresAt: data.expiresAt };
  }

  /**
   * End this browser's sign-in on the HR system, so a copy of the token someone else took stops renewing too. With
   * `everywhere: true` every sign-in the person has to this app ends. Never throws: the answer says whether the HR
   * system was told (when it could not be, the token still expires within its ten minutes).
   */
  async function logout(token, { everywhere = false } = {}) {
    if (!token) return { signedOutOnServer: false };
    try {
      await call('/session/logout', { method: 'POST', body: everywhere ? { everywhere: true } : {}, token });
      return { signedOutOnServer: true };
    } catch {
      return { signedOutOnServer: false };
    }
  }

  async function refresh(token) {
    const data = await call('/session/refresh', { method: 'POST', body: {}, token });
    return { token: data.token, expiresIn: data.expiresIn, user: data.user, roles: data.roles };
  }

  function tokenFrom(req) {
    const header = String(req.headers?.authorization || '');
    if (/^Bearer\s+/i.test(header)) return header.replace(/^Bearer\s+/i, '').trim();
    return parseCookies(req.headers?.cookie)[cookieName] || '';
  }

  /**
   * HR data the app may read for this person (see the scopes in torch.app.json). Each call asks the HR system
   * right now, so an answer is never older than the request. A scope that is missing (not approved yet, or the
   * person said no) answers with an error whose `.code` is scope_not_granted / scope_not_consented.
   */
  function hrData(token) {
    const query = (params = {}) => {
      const entries = Object.entries(params).filter(([, value]) => value !== undefined && value !== null && value !== '');
      return entries.length ? `?${new URLSearchParams(entries.map(([key, value]) => [key, String(value)]))}` : '';
    };
    return {
      me: () => call('/me', { token }),
      schedule: () => call('/me/schedule', { token }),
      leave: () => call('/me/leave', { token }),
      directory: (params) => call(`/directory${query(params)}`, { token }),
      team: () => call('/team', { token })
    };
  }

  function shapeContext(claims, token) {
    const roles = Array.isArray(claims.roles) ? claims.roles : [];
    const scopes = Array.isArray(claims.scp) ? claims.scp : [];
    return {
      user: {
        id: claims.sub, email: claims.email, name: claims.name, appRole: claims.appRole,
        // Only present when the app asked for it, an admin approved it and the person agreed.
        ...(scopes.length ? { scopes } : {}),
        ...(claims.employment ? { employment: claims.employment } : {}),
        ...(claims.org ? { org: claims.org } : {})
      },
      roles,
      can: (role) => roles.includes(role),
      scopes,
      hasScope: (scope) => scopes.includes(scope),
      ...hrData(token),
      token,
      claims
    };
  }

  /** Verify the caller and attach `req.torch`. Reads `Authorization: Bearer` or the session cookie. */
  function middleware({ optional = false, checkSession = false } = {}) {
    return async function torchAuth(req, res, next) {
      try {
        const token = tokenFrom(req);
        if (!token) {
          if (optional) return next();
          return sendJson(res, 401, { success: false, error: 'Sign in through the HR launcher to use this app', code: 'sign_in_required' });
        }
        const claims = await verify(token);
        let context = shapeContext(claims, token);
        // With checkSession the HR system is asked on every request, so removing someone's access
        // takes effect at once instead of when their short-lived token ends.
        if (checkSession) {
          const live = await session(token);
          context = { ...context, roles: live.roles, can: (role) => live.roles.includes(role), user: { ...context.user, ...live.user } };
        }
        req.torch = context;
        return next();
      } catch (error) {
        if (optional && error instanceof TorchAuthError && error.status === 401) return next();
        if (error instanceof TorchAuthError) return sendJson(res, error.status, { success: false, error: error.message, code: error.code });
        return next(error);
      }
    };
  }

  /** Allow the request through only if the person holds at least one of these roles. */
  function requireRole(...roles) {
    return function torchRole(req, res, next) {
      if (!req.torch) return sendJson(res, 401, { success: false, error: 'Sign in through the HR launcher to use this app', code: 'sign_in_required' });
      if (roles.some((role) => req.torch.can(role))) return next();
      return sendJson(res, 403, { success: false, error: `This needs one of the roles: ${roles.join(', ')}`, code: 'role_required' });
    };
  }

  /** Allow the request through only if the person has given the app every one of these HR data scopes. */
  function requireScope(...scopes) {
    return function torchScope(req, res, next) {
      if (!req.torch) return sendJson(res, 401, { success: false, error: 'Sign in through the HR launcher to use this app', code: 'sign_in_required' });
      if (scopes.every((scope) => req.torch.hasScope(scope))) return next();
      return sendJson(res, 403, { success: false, error: `This needs HR data the person has not shared: ${scopes.filter((scope) => !req.torch.hasScope(scope)).join(', ')}`, code: 'scope_required' });
    };
  }

  function cookieHeader(value, maxAgeSeconds, req) {
    const forwarded = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim();
    const host = String(req.headers?.host || '');
    const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
    const secure = options.secureCookies === true || (options.secureCookies !== false && (forwarded === 'https' || !local));
    return `${cookieName}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
  }

  /**
   * The few endpoints the browser SDK uses in server mode (mount them anywhere, e.g. at /torch):
   *   POST /session  {code, verifier?}  -> exchanges the code, sets the session cookie
   *   GET  /session          -> who is signed in right now
   *   POST /refresh          -> a fresh token, same cookie
   *   POST /logout           -> ends this sign-in on the HR system, then clears the cookie
   *   GET  /me, /me/schedule, /me/leave, /directory, /team  -> HR data for the browser SDK (needs the scope)
   *   GET  /config           -> which HR system this server is wired to
   */
  function routes() {
    return async function torchRoutes(req, res, next) {
      const path = (req.path ?? new URL(req.url, 'http://local').pathname).replace(/\/+$/, '') || '/';
      try {
        // The three routes that set or clear the session cookie only answer the app's own pages.
        if (req.method === 'POST' && ['/session', '/refresh', '/logout'].includes(path) && crossSiteRequest(req)) {
          return sendJson(res, 403, { success: false, error: 'Sign-in requests have to come from this app\'s own pages', code: 'cross_site_blocked' });
        }
        if (req.method === 'POST' && path === '/session') {
          // A web form cannot send JSON, so asking for it means another site cannot post a code here for the visitor.
          if (mediaTypeOf(req) !== 'application/json') {
            return sendJson(res, 415, { success: false, error: 'Send the code as JSON (Content-Type: application/json)', code: 'json_required' });
          }
          const body = await readJson(req);
          const result = await exchangeCode(String(body.code || ''), String(body.verifier || ''));
          return sendJson(res, 200, { success: true, user: result.user, roles: result.roles, expiresIn: result.expiresIn },
            { 'Set-Cookie': cookieHeader(result.token, result.expiresIn, req), 'Cache-Control': 'no-store' });
        }
        if (req.method === 'GET' && path === '/session') {
          const token = tokenFrom(req);
          if (!token) return sendJson(res, 401, { success: false, error: 'Not signed in', code: 'sign_in_required' });
          const claims = await verify(token);
          const live = await session(token);
          return sendJson(res, 200, { success: true, user: live.user, roles: live.roles, expiresIn: Math.max(0, claims.exp - Math.floor(Date.now() / 1000)) }, { 'Cache-Control': 'no-store' });
        }
        if (req.method === 'POST' && path === '/refresh') {
          const token = tokenFrom(req);
          if (!token) return sendJson(res, 401, { success: false, error: 'Not signed in', code: 'sign_in_required' });
          const result = await refresh(token);
          return sendJson(res, 200, { success: true, user: result.user, roles: result.roles, expiresIn: result.expiresIn },
            { 'Set-Cookie': cookieHeader(result.token, result.expiresIn, req), 'Cache-Control': 'no-store' });
        }
        // HR data for the browser SDK's Torch.me() / schedule() / leave() / directory() / team() in server mode.
        const dataRoutes = { '/me': 'me', '/me/schedule': 'schedule', '/me/leave': 'leave', '/directory': 'directory', '/team': 'team' };
        if (req.method === 'GET' && dataRoutes[path]) {
          const token = tokenFrom(req);
          if (!token) return sendJson(res, 401, { success: false, error: 'Not signed in', code: 'sign_in_required' });
          const params = Object.fromEntries(new URL(req.url, 'http://local').searchParams);
          const data = await hrData(token)[dataRoutes[path]](path === '/directory' ? params : undefined);
          return sendJson(res, 200, data, { 'Cache-Control': 'no-store' });
        }
        // Lets the browser SDK find the HR system this server talks to (it differs on a laptop).
        if (req.method === 'GET' && path === '/config') {
          return sendJson(res, 200, { success: true, apiUrl, appKey });
        }
        if (req.method === 'POST' && path === '/logout') {
          // Tell the HR system first (it ends this sign-in for anyone holding a copy), then clear the cookie whatever it said.
          const body = await readJson(req).catch(() => ({}));
          const ended = await logout(tokenFrom(req), { everywhere: body && body.everywhere === true });
          return sendJson(res, 200, { success: true, ...ended }, { 'Set-Cookie': cookieHeader('', 0, req), 'Cache-Control': 'no-store' });
        }
        return typeof next === 'function' ? next() : sendJson(res, 404, { success: false, error: 'Not found' });
      } catch (error) {
        if (error instanceof TorchAuthError) return sendJson(res, error.status, { success: false, error: error.message, code: error.code });
        if (typeof next === 'function') return next(error);
        return sendJson(res, 500, { success: false, error: 'Server error' });
      }
    };
  }

  return { appKey, apiUrl, issuer, exchangeCode, verify, session, refresh, logout, middleware, requireRole, requireScope, routes };
}
