// The browser half of the SDK: one file, no dependencies, no build step.
//
//   <script type="module">
//     import { Torch } from 'https://hrm.trytorchlabs.com/sdk/v1/torch.js';
//     const me = await Torch.init({ appKey: '<your app key>' });
//     document.body.append(`Hello ${me.user.name}`);
//     if (Torch.can('<a role from torch.app.json>')) showButtons();
//     const leads = await (await Torch.fetch('/api/leads')).json();
//   </script>
//
// Two ways to run, chosen by one option:
//   direct (default)      the page trades the launch code itself and calls your API with a Bearer
//                         token. For static sites with no server of their own.
//   server (serverUrl)    your server (see @torchlabs/app-sdk/server) trades the code and keeps the
//                         session in an HttpOnly cookie. The page never holds a token.

// Keep equal to src/version.js (a test checks); the file stays one piece with no imports.
export const SDK_VERSION = '1.4.1';
const DEFAULT_API_URL = 'https://hr.trytorchlabs.com';
const STORE_KEY = 'torch_app_session';
// Sign-in without a client secret (PKCE): before going to the launcher this browser makes a random
// verifier, keeps it here, and sends the launcher only its SHA-256 hash (the challenge). The launch code
// that comes back can only be traded for a token together with the verifier, so a leaked code is useless.
const PKCE_KEY = 'torch_pkce';
// Long enough for someone who has to sign in at the portal first, including setting up an authenticator.
const PKCE_MAX_AGE_MS = 30 * 60 * 1000;
// A page that keeps failing to sign in must not bounce between the app and the launcher forever.
const ATTEMPTS_KEY = 'torch_signin_attempts';
// Someone who chose "sign out" stays signed out: the page shows a sign-in button instead of sending them
// straight back through the launcher. Kept in localStorage, so it holds in every tab until they sign in.
const SIGNED_OUT_KEY = 'torch_signed_out';
// How long logout() waits for the HR system to confirm before it gives up (the sign-in is cleared here either way).
const LOGOUT_WAIT_MS = 3000;
const MAX_ATTEMPTS = 3;
const ATTEMPT_WINDOW_MS = 60 * 1000;

const trimSlash = (value) => String(value || '').replace(/\/+$/, '');
// The site this file was loaded from, reported when someone signs in so the portal can tell an app that loads the
// SDK from the hosted address (which updates by itself) from one that keeps its own copy (which has to be updated).
const SCRIPT_ORIGIN = (() => { try { const origin = new URL(import.meta.url).origin; return /^https?:/.test(origin) ? origin : ''; } catch { return ''; } })();
// How long the portal's sign-in page address is remembered, so a sign-in does not ask for it every time.
const LAUNCHER_TTL_MS = 24 * 60 * 60 * 1000;
const LAUNCHER_KEY = 'torch_launcher';
const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\]|::1)$/;

/** The origin (scheme, host and port) of an address, or '' when it is not an address. */
function originOf(url) {
  try { return new URL(String(url)).origin; } catch { return ''; }
}

function toBase64url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 32 random bytes as 43 URL-safe characters (RFC 7636 asks for 43 to 128). */
export function makeVerifier(cryptoImpl = globalThis.crypto) {
  return toBase64url(cryptoImpl.getRandomValues(new Uint8Array(32)));
}

/** The challenge for a verifier: base64url of its SHA-256 (method S256). */
export async function challengeFor(verifier, cryptoImpl = globalThis.crypto) {
  return toBase64url(new Uint8Array(await cryptoImpl.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
}

function defaultEnv() {
  return {
    location: globalThis.location,
    history: globalThis.history,
    storage: (() => { try { return globalThis.sessionStorage; } catch { return null; } })(),
    local: (() => { try { return globalThis.localStorage; } catch { return null; } })(),
    document: globalThis.document,
    fetch: (...args) => globalThis.fetch(...args),
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (...args) => globalThis.clearTimeout(...args),
    now: () => Date.now(),
    crypto: globalThis.crypto
  };
}

export class TorchClient {
  /**
   * @param {object} options
   * @param {string} options.appKey the key you registered
   * @param {string} [options.apiUrl] HR system address (default: the one that launched the page, else production)
   * @param {string} [options.serverUrl] mount path of your server's torch.routes(), e.g. "/torch" (server mode)
   * @param {string[]} [options.apiOrigins] the other origins your page calls with Torch.fetch. When this is given
   *   (even as []), Torch.fetch sends the token only to this page's own origin and to these ('*' allows any).
   *   Without it, the token goes to any address you pass (kept so existing apps keep working), and the first
   *   time that is somewhere else the console says so. Version 2 will make the restricted behaviour the default.
   * @param {string} [options.launcherUrl] where to send people who are not signed in (default: asked from the HR system)
   * @param {boolean} [options.autoLogin] send signed-out visitors to the launcher (default true)
   * @param {() => void} [options.onExpired] called instead of redirecting when the sign-in cannot be renewed
   * @param {number} [options.refreshMarginSeconds] renew this long before expiry (default 60)
   * @param {object} [env] browser pieces, replaceable in tests
   */
  constructor(options = {}, env = defaultEnv()) {
    if (!options.appKey) throw new Error('Torch.init needs an appKey');
    this.options = options;
    this.env = env;
    this.appKey = options.appKey;
    this.serverUrl = options.serverUrl ? trimSlash(options.serverUrl) : '';
    this.apiUrl = trimSlash(options.apiUrl || '');
    this.user = null;
    this.roles = [];
    this.token = '';
    this.expiresAt = 0;
    this._timer = null;
    this._test = null;
    this._listeners = new Set();
    this._launcherUrl = options.launcherUrl || '';
    /** Set when sign-in could not even start (for example the HR system is unreachable). */
    this.error = null;
  }

  /** True when the visitor chose to sign out of this app and has not signed in since. */
  get signedOut() { return !this.user && this._choseSignedOut(); }

  /**
   * Tell the page where sign-in stands, as  <html data-torch="loading|signed-in|signed-out|error">.
   * A page hides what is private with CSS alone, so nothing flashes before the answer is known:
   *   html:not([data-torch="signed-in"]) [data-torch-private] { display: none }
   */
  _state(value) {
    try { this.env.document?.documentElement?.setAttribute('data-torch', value); } catch { /* a page without a document has nothing to mark */ }
  }

  _signedOutStore() { return this.env.local || this.env.storage || null; }

  _choseSignedOut() {
    try { return !!this._signedOutStore()?.getItem(SIGNED_OUT_KEY + ':' + this.appKey); } catch { return false; }
  }

  _chooseSignedOut(on) {
    try {
      const store = this._signedOutStore();
      if (!store) return;
      if (on) store.setItem(SIGNED_OUT_KEY + ':' + this.appKey, String(this.env.now()));
      else store.removeItem(SIGNED_OUT_KEY + ':' + this.appKey);
    } catch { /* without storage the choice only lasts until the page reloads */ }
  }

  /** True when a person is signed in. */
  get signedIn() { return !!this.user; }

  can(role) { return this.roles.includes(role); }

  /** HR data scopes this person has given the app right now (asked for, approved by an admin, agreed to). */
  get scopes() { return (this.user && Array.isArray(this.user.scopes)) ? this.user.scopes : []; }

  /** True when the app may read this HR data for the signed-in person. Check it before showing anything that needs it. */
  hasScope(scope) { return this.scopes.includes(scope); }

  /**
   * Read HR data. `path` is one of /me, /me/schedule, /me/leave, /directory, /team. A scope that is missing makes this
   * throw an Error with `.code` (scope_not_requested, scope_not_granted or scope_not_consented) and `.status`; the page
   * should catch it and carry on without that data. A token that has just expired is renewed once.
   */
  async _hr(path) {
    const send = () => this.serverUrl
      ? this._json(this.serverUrl + path, { credentials: 'include' })
      : this._json((this.apiUrl || DEFAULT_API_URL) + '/v1/apps' + path, { headers: { Authorization: 'Bearer ' + this.token } });
    let result = await send();
    if (result.status === 401 && (this.token || this.serverUrl) && await this.refresh()) result = await send();
    if (!result.ok) {
      const error = new Error(result.body.error || 'The HR system could not answer that.');
      error.code = result.body.code || 'hr_error';
      error.status = result.status;
      throw error;
    }
    return result.body;
  }

  /** What the granted scopes allow, fresh from the HR system: { user, roles, scopes, employment?, org? }. */
  me() { return this._hr('/me'); }
  /** schedule:read. Today and the next seven days. */
  schedule() { return this._hr('/me/schedule'); }
  /** leave:read. This year's balances and recent requests. */
  leave() { return this._hr('/me/leave'); }
  /** directory:read. Other active staff: name, email, department, job title. `params`: { q, limit, offset }. */
  directory(params = {}) {
    const entries = Object.entries(params).filter(([, value]) => value !== undefined && value !== null && value !== '');
    return this._hr('/directory' + (entries.length ? '?' + new URLSearchParams(entries.map(([key, value]) => [key, String(value)])) : ''));
  }
  /** team:read. The people who report to the signed-in manager. */
  team() { return this._hr('/team'); }

  onChange(listener) {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _emit() { this._listeners.forEach((listener) => { try { listener(this); } catch { /* a listener must not break sign-in */ } }); }

  _remember() {
    const { storage } = this.env;
    if (!storage) return;
    try {
      storage.setItem(STORE_KEY + ':' + this.appKey, JSON.stringify({
        apiUrl: this.apiUrl, token: this.token, user: this.user, roles: this.roles, expiresAt: this.expiresAt
      }));
    } catch { /* private mode: the session simply will not survive a reload */ }
  }

  _forget() {
    try { this.env.storage?.removeItem(STORE_KEY + ':' + this.appKey); } catch { /* nothing to forget */ }
  }

  _recall() {
    try {
      const raw = this.env.storage?.getItem(STORE_KEY + ':' + this.appKey);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  /**
   * Read and remove what the launcher (or the portal's Test open) put after the # in the address:
   * the launch code, the HR system's address, and the owner's test hints.
   */
  _takeLaunchParams() {
    const { location, history } = this.env;
    const hash = String(location?.hash || '').replace(/^#/, '');
    if (!/(^|&)torch_(code|api|test|role)=/.test(hash)) return null;
    const params = new URLSearchParams(hash);
    const found = {
      code: params.get('torch_code') || '',
      api: params.get('torch_api') || '',
      test: params.get('torch_test') === '1',
      role: params.get('torch_role') || ''
    };
    for (const name of ['torch_code', 'torch_api', 'torch_test', 'torch_role']) params.delete(name);
    const rest = params.toString();
    try {
      history?.replaceState(history.state, '', location.pathname + location.search + (rest ? '#' + rest : ''));
    } catch { /* the address bar keeps the code; it is already single-use and short-lived */ }
    return found;
  }

  /**
   * Is this a portal address the page may talk to? The address in a link is written by whoever sent the
   * link, so it is never taken on trust: it has to be the one the app configured (apiUrl), or the
   * production portal, or - on a laptop only - another address on this same machine. Anything else is
   * ignored, so a crafted link cannot make the page send its sign-in to someone else's server.
   * @returns {string} the address to use, or '' when it is not allowed
   */
  _trustedApi(candidate) {
    const wanted = originOf(candidate);
    if (!wanted) return '';
    if (this.options.apiUrl) return wanted === originOf(this.options.apiUrl) ? trimSlash(this.options.apiUrl) : '';
    if (wanted === originOf(DEFAULT_API_URL)) return wanted;
    let host = '';
    try { host = new URL(wanted).hostname; } catch { host = ''; }
    const here = String(this.env.location?.hostname || '');
    return LOOPBACK.test(host) && LOOPBACK.test(here) ? wanted : '';
  }

  /**
   * May Torch.fetch put the token on a request to this address? Always for this page's own origin. For
   * others, only those listed in `apiOrigins` when that option is given; without it the old behaviour
   * stays (any address), with a one-time console warning the first time the token leaves the page.
   */
  _mayCarryToken(input) {
    const here = this.env.location;
    let target = null;
    try { target = new URL(typeof input === 'string' ? input : (input && input.url) || String(input), here?.href || 'http://localhost/'); } catch { target = null; }
    // An address that cannot be read is no page of ours: with the restriction on, it gets no token.
    if (!target) return !Array.isArray(this.options.apiOrigins);
    if (target.origin === (here?.origin || target.origin)) return true;
    const listed = this.options.apiOrigins;
    if (Array.isArray(listed)) return listed.includes('*') || listed.some((origin) => originOf(origin) === target.origin);
    if (!this._warnedAboutOrigin) {
      this._warnedAboutOrigin = true;
      try { globalThis.console?.warn?.(`Torch.fetch is sending the sign-in token to ${target.origin}. Pass apiOrigins to Torch.init to say which other origins may receive it.`); } catch { /* nothing to warn with */ }
    }
    return true;
  }

  _storageGet(name) {
    try { return this.env.storage?.getItem(name + ':' + this.appKey) ?? null; } catch { return null; }
  }

  _storageSet(name, value) {
    try { this.env.storage?.setItem(name + ':' + this.appKey, value); return true; } catch { return false; }
  }

  _storageDrop(name) {
    try { this.env.storage?.removeItem(name + ':' + this.appKey); } catch { /* nothing to drop */ }
  }

  /** The verifier this browser kept before going to the launcher, used once. */
  _takeVerifier() {
    const raw = this._storageGet(PKCE_KEY);
    this._storageDrop(PKCE_KEY);
    try {
      const saved = raw ? JSON.parse(raw) : null;
      return saved && saved.verifier && this.env.now() - saved.at < PKCE_MAX_AGE_MS ? String(saved.verifier) : '';
    } catch { return ''; }
  }

  /** Make and keep a verifier, and return its challenge ('' when this browser cannot keep one). */
  async _beginChallenge() {
    const cryptoImpl = this.env.crypto || globalThis.crypto;
    if (!cryptoImpl || !cryptoImpl.subtle || !cryptoImpl.getRandomValues || !this.env.storage) return '';
    const verifier = makeVerifier(cryptoImpl);
    if (!this._storageSet(PKCE_KEY, JSON.stringify({ verifier, at: this.env.now() }))) return '';
    return challengeFor(verifier, cryptoImpl);
  }

  /** Count sign-in redirects; refuse the fourth in a minute so a broken setup cannot loop. */
  _launcherStore() { return this.env.local || this.env.storage || null; }

  _rememberedLauncher(portal) {
    try {
      const saved = JSON.parse(this._launcherStore()?.getItem(LAUNCHER_KEY + ':' + portal) || 'null');
      return saved && /^https?:\/\//.test(saved.url) && this.env.now() - saved.at < LAUNCHER_TTL_MS ? saved.url : '';
    } catch { return ''; }
  }

  _rememberLauncher(portal, url) {
    try { this._launcherStore()?.setItem(LAUNCHER_KEY + ':' + portal, JSON.stringify({ url, at: this.env.now() })); } catch { /* looked up again next time */ }
  }

  _forgetLauncher() {
    try { this._launcherStore()?.removeItem(LAUNCHER_KEY + ':' + (this.apiUrl || DEFAULT_API_URL)); } catch { /* nothing to forget */ }
  }

  _noteAttempt() {
    const now = this.env.now();
    let recent = [];
    try { recent = JSON.parse(this._storageGet(ATTEMPTS_KEY) || '[]').filter((at) => now - at < ATTEMPT_WINDOW_MS); } catch { recent = []; }
    if (recent.length >= MAX_ATTEMPTS) {
      // A remembered address that no longer works would loop here: forget it, so the next try looks it up again.
      this._forgetLauncher();
      throw new Error('Signing in keeps failing: the launcher sent you back but the app could not finish the sign-in. Ask the person who built this app to check its settings (the Developer Console shows the reason under "Problems").');
    }
    recent.push(now);
    this._storageSet(ATTEMPTS_KEY, JSON.stringify(recent));
  }

  async _json(url, init) {
    const response = await this.env.fetch(url, init);
    const body = await response.json().catch(() => ({}));
    return { ok: response.ok && body.success !== false, status: response.status, body };
  }

  _apply({ token, user, roles, expiresIn }) {
    this.token = token || '';
    this.user = user || null;
    this.roles = roles || [];
    this.expiresAt = this.env.now() + (Number(expiresIn) || 0) * 1000;
    this._storageDrop(ATTEMPTS_KEY);
    this._chooseSignedOut(false);
    this._remember();
    this._schedule();
    this._state('signed-in');
    this._emit();
  }

  _clear() {
    this.token = '';
    this.user = null;
    this.roles = [];
    this.expiresAt = 0;
    if (this._timer) this.env.clearTimeout(this._timer);
    this._timer = null;
    this._forget();
    this._state('signed-out');
    this._emit();
  }

  _schedule() {
    if (this._timer) this.env.clearTimeout(this._timer);
    if (!this.expiresAt) return;
    const margin = (this.options.refreshMarginSeconds ?? 60) * 1000;
    const wait = Math.max(1000, this.expiresAt - this.env.now() - margin);
    this._timer = this.env.setTimeout(() => { this.refresh().catch(() => {}); }, wait);
    if (this._timer && typeof this._timer.unref === 'function') this._timer.unref();
  }

  /**
   * Work out who is here. Resolves with the client when someone is signed in, or null when the
   * visitor has been sent to the launcher to sign in.
   */
  async init() {
    this._state('loading');
    const launch = this._takeLaunchParams();
    if (launch && launch.api) {
      const trusted = this._trustedApi(launch.api);
      if (trusted) this.apiUrl = trusted;
      else this.ignoredApiUrl = launch.api;
    }
    // The owner's Test open asks the launcher for a test sign-in; keep that across the bounce.
    if (launch && launch.test) this._test = { role: launch.role };
    if (launch && launch.code) {
      const signedIn = await this._exchange(launch.code);
      if (signedIn) return this;
    } else {
      const saved = this._recall();
      if (saved && !this.apiUrl) this.apiUrl = this._trustedApi(saved.apiUrl || '');
      if (this.serverUrl) {
        if (await this._restoreFromServer()) return this;
      } else if (saved && saved.token && saved.expiresAt > this.env.now() + 5000) {
        this.token = saved.token;
        this.user = saved.user;
        this.roles = saved.roles || [];
        this.expiresAt = saved.expiresAt;
        this._schedule();
        this._state('signed-in');
        this._emit();
        return this;
      }
    }
    // Nobody is signed in. Someone who signed out on purpose is not sent back through the launcher:
    // the page shows its sign-in button, and Torch.login() starts it when they press it.
    if (this.options.autoLogin === false || this._choseSignedOut()) {
      this._state('signed-out');
      return null;
    }
    try {
      await this.login();
    } catch (error) {
      // Not being able to find the launcher must not leave the page stuck on "Signing in…":
      // the page can read client.error and say what is wrong.
      this.error = error;
      this._state('error');
      this._emit();
    }
    return null;
  }

  async _exchange(code) {
    // The verifier this browser kept before it went to the launcher. Without one, only an app that
    // still signs in with a client secret (or its origin) can finish.
    const verifier = this._takeVerifier();
    if (this.serverUrl) {
      const result = await this._json(this.serverUrl + '/session', {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, ...(verifier ? { verifier } : {}) })
      });
      if (!result.ok) return false;
      this._apply({ token: '', user: result.body.user, roles: result.body.roles, expiresIn: result.body.expiresIn });
      return true;
    }
    const apiUrl = this.apiUrl || DEFAULT_API_URL;
    this.apiUrl = apiUrl;
    const result = await this._json(apiUrl + '/v1/apps/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: this.appKey, code, sdk: 'browser/' + SDK_VERSION, ...(SCRIPT_ORIGIN ? { sdkSrc: SCRIPT_ORIGIN } : {}), ...(verifier ? { codeVerifier: verifier } : {}) })
    });
    if (!result.ok) return false;
    this._apply(result.body);
    return true;
  }

  async _restoreFromServer() {
    const result = await this._json(this.serverUrl + '/session', { credentials: 'include' }).catch(() => ({ ok: false }));
    if (!result.ok) return false;
    this._apply({ token: '', user: result.body.user, roles: result.body.roles, expiresIn: result.body.expiresIn });
    return true;
  }

  /** Renew the sign-in without sending the person anywhere. Falls back to the launcher if it cannot. */
  async refresh() {
    let result;
    if (this.serverUrl) {
      result = await this._json(this.serverUrl + '/refresh', { method: 'POST', credentials: 'include' });
    } else {
      if (!this.token) return this._expired();
      result = await this._json((this.apiUrl || DEFAULT_API_URL) + '/v1/apps/session/refresh', {
        method: 'POST', headers: { Authorization: 'Bearer ' + this.token, 'Content-Type': 'application/json' }, body: '{}'
      });
    }
    if (!result.ok) return this._expired();
    this._apply(this.serverUrl ? { token: '', ...result.body } : result.body);
    return this;
  }

  async _expired() {
    this._clear();
    if (typeof this.options.onExpired === 'function') { this.options.onExpired(); return null; }
    if (this.options.autoLogin !== false) {
      // About to leave for the launcher: not "signed out", which would flash the sign-in button.
      this._state('loading');
      await this.login();
    }
    return null;
  }

  /** Send the person to the HR launcher, which brings them straight back signed in. */
  async login() {
    let launcher = this._launcherUrl;
    // In server mode the server knows which HR system it is wired to (a laptop uses a stand-in).
    if (!launcher && this.serverUrl && !this.apiUrl) {
      const fromServer = await this._json(this.serverUrl + '/config').catch(() => ({ ok: false }));
      if (fromServer.ok && fromServer.body.apiUrl) this.apiUrl = trimSlash(fromServer.body.apiUrl);
    }
    // The launcher's address changes about never, so it is remembered for a day (per portal): signing in again
    // skips the lookup, one round trip fewer before the person is on their way.
    const portal = this.apiUrl || DEFAULT_API_URL;
    if (!launcher) launcher = this._rememberedLauncher(portal);
    if (!launcher) {
      const config = await this._json(portal + '/v1/apps/configuration').catch(() => ({ ok: false }));
      launcher = config.ok ? config.body.launcherUrl : '';
      if (launcher) this._rememberLauncher(portal, launcher);
    }
    if (!launcher) throw new Error('Torch could not find the HR launcher. Pass launcherUrl to Torch.init.');
    this._noteAttempt();
    this._chooseSignedOut(false);
    this._state('loading');
    const challenge = await this._beginChallenge();
    let target = launcher + (launcher.includes('?') ? '&' : '?') + 'launch=' + encodeURIComponent(this.appKey);
    if (challenge) target += '&challenge=' + challenge;
    if (this._test) target += '&test=1' + (this._test.role ? '&role=' + encodeURIComponent(this._test.role) : '');
    // replace(), not assign(): the sign-in page is a hop, not a place to come back to, so the Back button
    // from the app goes to wherever the person was before it instead of into the hop again.
    const { location } = this.env;
    if (typeof location.replace === 'function') location.replace(target);
    else location.assign(target);
  }

  /**
   * Sign out of this app in this browser. It clears the sign-in here AND tells the HR system, so a copy of the token that
   * someone else took stops renewing too (it can still be used on the app's own server until it expires, at most ten
   * minutes, unless that server asks the HR system on every request). The person's other browsers stay signed in; pass
   * `{ everywhere: true }` to end every sign-in they have to this app. It does not sign the person out of the HR portal.
   * If the HR system cannot be reached the sign-in is still cleared here and simply runs out by itself. It waits for the
   * HR system's answer for three seconds at most.
   */
  async logout(options = {}) {
    const everywhere = !!options && options.everywhere === true;
    const json = { 'Content-Type': 'application/json' };
    let ended = Promise.resolve();
    // Sent before anything is cleared, with keepalive so it still arrives if the page is closed or reloaded right after.
    if (this.serverUrl) {
      ended = this._json(this.serverUrl + '/logout', { method: 'POST', credentials: 'include', keepalive: true, ...(everywhere ? { headers: json, body: JSON.stringify({ everywhere: true }) } : {}) }).catch(() => {});
    } else if (this.token) {
      ended = this._json((this.apiUrl || DEFAULT_API_URL) + '/v1/apps/session/logout', {
        method: 'POST', keepalive: true, headers: { ...json, Authorization: 'Bearer ' + this.token }, body: JSON.stringify(everywhere ? { everywhere: true } : {})
      }).catch(() => {});
    }
    this._chooseSignedOut(true);
    this._clear();
    let timer;
    await Promise.race([ended, new Promise((resolve) => { timer = this.env.setTimeout(resolve, LOGOUT_WAIT_MS); })]);
    this.env.clearTimeout(timer);
  }

  /**
   * fetch() that carries the sign-in. In direct mode it adds the Bearer token (and renews once on a
   * 401); in server mode it sends the session cookie.
   */
  async fetch(input, init = {}) {
    const send = () => {
      const headers = new Headers(init.headers || {});
      if (!this.serverUrl && this.token && this._mayCarryToken(input)) headers.set('Authorization', 'Bearer ' + this.token);
      return this.env.fetch(input, { ...init, headers, ...(this.serverUrl ? { credentials: 'include' } : {}) });
    };
    let response = await send();
    if (response.status === 401 && (this.token || this.serverUrl)) {
      const renewed = await this.refresh();
      if (renewed) response = await send();
    }
    return response;
  }
}

let current = null;

/** The one client a page normally needs. */
export const Torch = {
  /** Start sign-in. Resolves with the client, or null if the visitor was sent to the launcher. */
  async init(options, env) {
    current = new TorchClient(options, env);
    return current.init();
  },
  get client() { return current; },
  /** The version of this SDK file. */
  version: SDK_VERSION,
  get user() { return current ? current.user : null; },
  get roles() { return current ? current.roles : []; },
  get token() { return current ? current.token : ''; },
  get signedIn() { return !!current && current.signedIn; },
  /** True after the visitor signed out on purpose; show a sign-in button, call Torch.login() when pressed. */
  get signedOut() { return !!current && current.signedOut; },
  can(role) { return !!current && current.can(role); },
  /** HR data scopes the person has given this app (an array; empty when none). */
  get scopes() { return current ? current.scopes : []; },
  /** True when the app may read this HR data right now, e.g. Torch.hasScope('leave:read'). */
  hasScope(scope) { return !!current && current.hasScope(scope); },
  /** HR data, read fresh: me() for what the scopes allow, schedule(), leave(), directory({ q }), team(). */
  me() { if (!current) throw new Error('Call Torch.init() first'); return current.me(); },
  schedule() { if (!current) throw new Error('Call Torch.init() first'); return current.schedule(); },
  leave() { if (!current) throw new Error('Call Torch.init() first'); return current.leave(); },
  directory(params) { if (!current) throw new Error('Call Torch.init() first'); return current.directory(params); },
  team() { if (!current) throw new Error('Call Torch.init() first'); return current.team(); },
  onChange(listener) { return current ? current.onChange(listener) : () => {}; },
  fetch(input, init) {
    if (!current) throw new Error('Call Torch.init() first');
    return current.fetch(input, init);
  },
  refresh() { return current ? current.refresh() : Promise.resolve(null); },
  login() { return current ? current.login() : Promise.resolve(); },
  /** Sign out of this app in this browser (and tell the portal). `{ everywhere: true }` ends every sign-in the person has to it. */
  logout(options) { return current ? current.logout(options) : Promise.resolve(); }
};

export default Torch;
