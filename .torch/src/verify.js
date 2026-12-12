// app-verifier.js: automated checks for a plug-in app.
//
// IMPORTANT: this file exists twice, byte for byte: backend/src/lib/app-verifier.js (what the HR
// system runs when an app is registered, edited, and every night) and sdk/src/verify.js (what a
// developer runs locally with `torch-app verify`). A test fails if they differ, so edit one and
// copy it over the other. It imports only Node built-ins so it can live in both places.
//
// What it does: it opens the app the way the HR system would send people to it, reads what comes
// back, and sends a handful of read-only (GET) requests carrying tokens that are good, forged,
// expired or meant for another app, to prove the app signs people in and refuses everyone else.
// Every finding says what was seen, why it matters and how to fix it.
//
// It never sends anything but GET/HEAD, never sends the person's data (the tokens name a
// synthetic user "Automated verification"), and never talks to a private network address.

import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export const VERIFIER_VERSION = 1;
export const USER_AGENT = 'TorchPlatformVerifier/1 (+https://github.com/moover9999/torch-attendance/blob/main/docs/developer/app-platform.md)';

export const SEVERITY = { BLOCKER: 'blocker', WARNING: 'warning', INFO: 'info' };

// --- the catalog ---------------------------------------------------------------------------
//
// One entry per check. `severity` blocker means a failure rejects the app. `why` and `fix` are
// shown to the developer when the check does not pass, and the developer guide lists every id
// (a test enforces that).

export const CHECKS = [
  // manifest
  { id: 'manifest.valid', category: 'manifest', title: 'The manifest follows the rules', severity: 'blocker',
    why: 'The HR system cannot register or launch an app whose manifest is invalid.',
    fix: 'Fix each problem listed, then run `torch-app validate`.' },
  { id: 'manifest.verification', category: 'manifest', title: 'The verification paths are usable', severity: 'blocker',
    why: 'Verification tests your server by calling the paths you declare, so they have to be well formed.',
    fix: 'In torch.app.json, set verification.protectedPaths to GET paths that start with "/" (for example "/api/me") and that require a signed-in person.' },

  // network
  { id: 'net.public_address', category: 'network', title: 'The app is reachable from the public internet', severity: 'blocker',
    why: 'The HR system can only verify an app it can reach, and it never connects to private, loopback or link-local addresses. An app on your laptop or an office network cannot be verified or launched for other people.',
    fix: 'Deploy the app at a public https address and use that as launchUrl. While building, test with `torch-app mock` and `torch-app verify` instead.' },
  { id: 'net.reachable', category: 'network', title: 'The launch address responds', severity: 'blocker',
    why: 'People are sent to launchUrl. If it does not answer with a successful page, they land on an error.',
    fix: 'Make sure launchUrl returns HTTP 200 for an unauthenticated GET (the page itself should load, and then sign the person in with the SDK). Check the deploy is running and the address is correct.' },
  { id: 'net.tls', category: 'network', title: 'The TLS certificate is valid', severity: 'blocker',
    why: 'Browsers refuse to open an https page with an expired, self-signed or mismatched certificate, so nobody could reach the app.',
    fix: 'Install a certificate from a public authority (Let\'s Encrypt is free) that covers the exact hostname, and renew it before it expires.' },
  { id: 'net.redirects', category: 'network', title: 'Redirects stay on allowed origins', severity: 'blocker',
    why: 'The launch code is delivered in the #fragment of launchUrl. If the page redirects somewhere else, the code is lost or arrives at an origin the HR system will not exchange codes for.',
    fix: 'Serve the app at launchUrl itself, or set launchUrl to the final address. If the app legitimately lives on another origin, list that origin in allowedOrigins.' },
  { id: 'net.fragment_survives', category: 'network', title: 'Redirects keep the launch fragment', severity: 'warning',
    why: 'Some servers redirect (for example http to https, or adding a trailing slash). Browsers keep the #fragment through redirects, but a redirect done in JavaScript usually drops it.',
    fix: 'Make launchUrl the final address so no redirect is needed, or redirect with an HTTP 301/302 and not with JavaScript.' },
  { id: 'net.latency', category: 'network', title: 'The app answers quickly', severity: 'warning',
    why: 'A slow first response makes the launch feel broken, and the launch code is only valid for about a minute.',
    fix: 'Keep the first response under 2.5 seconds: avoid cold starts on the launch page, serve it from a CDN or cache, and keep it light.' },
  { id: 'net.content_type', category: 'network', title: 'The launch address serves an HTML page', severity: 'blocker',
    why: 'People arrive at launchUrl in a browser. The SDK has to run in that page to trade the launch code.',
    fix: 'Serve an HTML document (Content-Type: text/html) at launchUrl. An API endpoint or file download cannot receive the launch code.' },

  // page
  { id: 'page.size', category: 'page', title: 'The launch page is a reasonable size', severity: 'warning',
    why: 'A very large first page is slow on a phone or a poor connection.',
    fix: 'Keep the HTML under 1 MB and load heavy things after sign-in.' },
  { id: 'page.mixed_content', category: 'page', title: 'No insecure (http) resources on an https page', severity: 'blocker',
    why: 'Browsers block scripts and styles loaded over http on an https page, so the app (and the SDK) can silently fail to run.',
    fix: 'Load every script, stylesheet, image and frame over https.' },
  { id: 'page.viewport', category: 'page', title: 'The page works on phones', severity: 'warning',
    why: 'Staff open apps on their phones. Without a viewport tag the page renders as a tiny desktop page.',
    fix: 'Add <meta name="viewport" content="width=device-width, initial-scale=1"> to the <head>.' },
  { id: 'page.title', category: 'page', title: 'The page has a title', severity: 'info',
    why: 'The title names the browser tab and the history entry.',
    fix: 'Add a <title> to the page.' },
  { id: 'page.hsts', category: 'page', title: 'The server sends Strict-Transport-Security', severity: 'info',
    why: 'HSTS stops browsers ever using http for the app, which protects the launch.',
    fix: 'Send Strict-Transport-Security: max-age=31536000 from the server or CDN.' },

  // integration
  { id: 'sdk.integration', category: 'integration', title: 'The page handles the HR launch code', severity: 'blocker',
    why: 'The HR system sends people to launchUrl with a one-time code after the #. Unless the page reads it and trades it for a token, people arrive and are not signed in.',
    fix: 'Load the SDK in the launch page and call `await Torch.init({ appKey: \'<your key>\' })` (the templates from `create-torch-app` do this). A page that builds its own handling must read torch_code from the URL fragment.' },
  { id: 'sdk.app_key', category: 'integration', title: 'The app key in the code matches the manifest', severity: 'blocker',
    why: 'Torch.init and createTorchApp take your app key. A different key means every token is for the wrong audience and every sign-in fails.',
    fix: 'Use exactly the key in torch.app.json wherever you pass appKey.' },
  { id: 'sdk.scripts_analysed', category: 'integration', title: 'The page scripts could be read', severity: 'info',
    why: 'Integration checks read the launch page and its scripts. If the scripts load lazily or are on another origin, some checks have less to look at.',
    fix: 'Reference the SDK or the entry script directly from the launch page so the checks can see them.' },

  // secrets
  { id: 'secret.client_secret', category: 'secrets', title: 'No client secret in browser code', severity: 'blocker', autoSuspend: true,
    why: 'A client secret (tl_app_...) in a page or script is public to everyone who opens the app, which lets anyone impersonate your app to the HR system.',
    fix: 'Remove it from every browser file, rotate the secret in the Developer console and switch the old one off straight away (the window that shows the new secret has a button for it), and keep the new one only in your server\'s environment as TORCH_CLIENT_SECRET.' },
  { id: 'secret.agent_key', category: 'secrets', title: 'No HR service API key in browser code', severity: 'blocker', autoSuspend: true,
    why: 'A service API key (tl_agent_...) grants broad access to HR data. It must never be in browser code.',
    fix: 'Remove it, ask a super admin to revoke the key, and never put HR credentials in an app. Apps only need the SDK.' },
  { id: 'secret.hr_session', category: 'secrets', title: 'The app does not read the HR portal session', severity: 'blocker', autoSuspend: true,
    why: 'The portal keeps the person\'s own HR session in the browser (torch_employee_session). An app must never read or use it: it opens the whole HR API as that person. Apps get their own limited token from the SDK.',
    fix: 'Delete any code that reads torch_employee_session or other HR portal storage, and use Torch.user / Torch.fetch (or req.torch on the server).' },
  { id: 'secret.client_secret_option', category: 'secrets', title: 'Browser code does not pass a clientSecret', severity: 'warning',
    why: 'Passing clientSecret from browser code means a secret is (or is about to be) shipped to every visitor.',
    fix: 'Public apps need no secret. If the app has a server, do the code exchange there (serverUrl mode in the SDK).' },

  // roles
  { id: 'roles.declared_used', category: 'roles', title: 'Declared roles are used', severity: 'warning',
    why: 'A role nobody checks gives people a permission that does nothing, and suggests a check is missing.',
    fix: 'Check the role where it matters (Torch.can(\'role\') in the page, requireRole(\'role\') on the server), or remove it from the manifest.' },
  { id: 'roles.undeclared', category: 'roles', title: 'Checked roles are declared', severity: 'warning',
    why: 'Torch.can(\'x\') only ever returns true for roles in the manifest, so a check for an undeclared role is never satisfied.',
    fix: 'Add the role to the roles list in torch.app.json (this asks for admin re-approval), or fix the typo.' },

  // HR data scopes
  { id: 'scopes.declared_used', category: 'scopes', title: 'Requested HR data is used', severity: 'warning',
    why: 'Each scope an app asks for is something every person is asked to agree to, and an admin may have to approve. Asking for data the code never reads makes people say yes for nothing.',
    fix: 'Read it where it matters (Torch.user.employment, Torch.me(), Torch.hasScope(\'leave:read\')), or remove the scope from torch.app.json.' },
  { id: 'scopes.undeclared', category: 'scopes', title: 'Checked scopes are requested', severity: 'warning',
    why: 'Torch.hasScope(\'x\') is only ever true for a scope listed in the manifest, so a check for an unlisted scope is never satisfied.',
    fix: 'Add the scope to scopes in torch.app.json (a sensitive one then waits for an admin), or fix the typo.' },
  { id: 'scopes.sensitive', category: 'scopes', title: 'Sensitive HR data needs an admin', severity: 'info',
    why: 'Employment and team details are approved automatically. Schedule, leave, the staff directory and team data wait for an admin (a super admin for the last two) and the app keeps working without them until then.',
    fix: 'Make the app work when a scope is missing (check Torch.hasScope before showing it), and ask only for what it needs.' },

  // auth (server behaviour)
  { id: 'server.protected_paths', category: 'auth', title: 'Protected paths are declared', severity: 'blocker',
    why: 'An app with a server must prove that its server checks the token. Without a declared path to test, nobody can tell whether its data is protected.',
    fix: 'Add verification.protectedPaths to torch.app.json: GET paths that require sign-in, for example { "verification": { "protectedPaths": ["/api/me"] } }.' },
  { id: 'server.health', category: 'auth', title: 'The health path responds', severity: 'warning',
    why: 'A health path lets the nightly check tell "the app is down" apart from "the app is wrong".',
    fix: 'Make verification.healthPath return HTTP 200 without sign-in, or remove it.' },
  { id: 'auth.path_exists', category: 'auth', title: 'The protected path exists', severity: 'blocker',
    why: 'The path you declared answers 404 or an error even for a valid token, so it cannot be used to test your protection.',
    fix: 'Point verification.protectedPaths at a GET route that returns 2xx for a signed-in person.' },
  { id: 'auth.rejects_anonymous', category: 'auth', title: 'Anonymous requests are refused', severity: 'blocker', autoSuspend: true,
    why: 'The path answered successfully with no sign-in at all, so anyone on the internet can read what it returns.',
    fix: 'Put torch.middleware() (or your own token check) in front of the route so it answers 401 without a valid token.' },
  { id: 'auth.rejects_garbage', category: 'auth', title: 'Invalid tokens are refused', severity: 'blocker', autoSuspend: true,
    why: 'The path accepted a made-up bearer token, so it is not really checking tokens.',
    fix: 'Verify the signature with the HR system\'s public key (the SDK does this) and answer 401 when it fails.' },
  { id: 'auth.rejects_forged', category: 'auth', title: 'Tokens signed with another key are refused', severity: 'blocker', autoSuspend: true,
    why: 'The path accepted a token signed with a different key. Anyone can make such a token, so anyone could sign in as anybody.',
    fix: 'Always verify the signature against /v1/apps/jwks.json. Never decode a token without verifying it. The SDK\'s createTorchApp does this correctly.' },
  { id: 'auth.rejects_alg_none', category: 'auth', title: 'Unsigned tokens are refused', severity: 'blocker', autoSuspend: true,
    why: 'The path accepted a token with no signature ("alg": "none"), which anyone can write.',
    fix: 'Only accept the EdDSA algorithm and reject everything else. The SDK pins the algorithm for you.' },
  { id: 'auth.rejects_wrong_audience', category: 'auth', title: 'Tokens for other apps are refused', severity: 'blocker',
    why: 'A genuine token meant for a different app was accepted. A person signed in to one app could then use that token against yours.',
    fix: 'Check that the token\'s aud equals your app key. The SDK does this when you pass appKey to createTorchApp.' },
  { id: 'auth.rejects_expired', category: 'auth', title: 'Expired tokens are refused', severity: 'blocker',
    why: 'A genuine but expired token was accepted, so a stolen token would work forever.',
    fix: 'Reject tokens whose exp has passed (allow at most a few seconds of clock skew).' },
  { id: 'auth.rejects_wrong_issuer', category: 'auth', title: 'Tokens from another issuer are refused', severity: 'warning',
    why: 'A token with a valid signature but another issuer was accepted. This is only exploitable if more than one system shares a key, but it is cheap to get right.',
    fix: 'Pin the issuer to the HR system\'s address (createTorchApp does this from apiUrl).' },
  { id: 'auth.accepts_valid', category: 'auth', title: 'A genuine token is accepted', severity: 'blocker',
    why: 'A correct token for this app was refused, so real people would be signed out the moment they use the app. The usual cause is the server being configured with a different HR address or app key than the HR system uses.',
    fix: 'Check the server\'s TORCH_API_URL equals the HR system\'s PUBLIC_API_URL exactly (same scheme and host, no trailing slash) and that appKey matches the manifest. Check the server can reach the HR system\'s /v1/apps/jwks.json.' },
  { id: 'auth.role_denied', category: 'auth', title: 'Role-restricted paths refuse people without the role', severity: 'blocker', autoSuspend: true,
    why: 'A person without the role got through. Role checks that can be skipped are not protection.',
    fix: 'Add requireRole(\'<role>\') (or an equivalent server-side check) to the route.' },
  { id: 'auth.role_allowed', category: 'auth', title: 'Role-restricted paths admit people with the role', severity: 'blocker',
    why: 'A person who holds the role was refused. They could never use that part of the app.',
    fix: 'Check the role name in the route matches the one in torch.app.json exactly, and that the path returns 2xx for a person who holds it.' },

  // run
  { id: 'run.complete', category: 'run', title: 'The verification finished', severity: 'blocker',
    why: 'Verification stops after about a minute and a half. An app that is this slow to answer cannot be launched reliably either.',
    fix: 'Make the app respond faster, then run verification again.' }
];

const CATALOG = new Map(CHECKS.map((entry) => [entry.id, entry]));

export function catalogEntry(id) { return CATALOG.get(id); }

// --- addresses: never talk to anything private ---------------------------------------------

function ipv4Bytes(ip) { return ip.split('.').map(Number); }

function isPublicIPv4(parts) {
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;       // carrier-grade NAT
  if (a === 169 && b === 254) return false;                   // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;     // benchmarking
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false;                                 // multicast, reserved, broadcast
  return true;
}

function ipv6Bytes(input) {
  let ip = String(input).split('%')[0].toLowerCase();
  if (ip.includes('.')) {
    const at = ip.lastIndexOf(':');
    const v4 = ipv4Bytes(ip.slice(at + 1));
    ip = `${ip.slice(0, at + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const [head, tail] = ip.split('::');
  const first = head ? head.split(':') : [];
  const last = tail === undefined ? [] : (tail ? tail.split(':') : []);
  const fill = tail === undefined ? 0 : 8 - first.length - last.length;
  const groups = [...first, ...Array(Math.max(fill, 0)).fill('0'), ...last].map((group) => parseInt(group || '0', 16));
  const bytes = [];
  for (const group of groups) bytes.push((group >> 8) & 255, group & 255);
  return bytes;
}

/** True only for addresses that are ordinary public internet hosts. */
export function isPublicAddress(address) {
  const ip = String(address || '').replace(/^\[|\]$/g, '');
  if (net.isIPv4(ip)) return isPublicIPv4(ipv4Bytes(ip));
  if (!net.isIPv6(ip)) return false;
  const b = ipv6Bytes(ip);
  if (b.length !== 16) return false;
  const zeros = (from, to) => b.slice(from, to).every((value) => value === 0);
  if (zeros(0, 10) && b[10] === 0xff && b[11] === 0xff) return isPublicIPv4(b.slice(12));          // ::ffff:a.b.c.d
  if (zeros(0, 12)) return false;                                                                    // ::, ::1, IPv4-compatible
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zeros(4, 12)) return isPublicIPv4(b.slice(12)); // NAT64
  if (b[0] === 0x20 && b[1] === 0x02) return isPublicIPv4(b.slice(2, 6));                           // 6to4 embeds an IPv4
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return false;               // documentation
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return false;               // Teredo
  return b[0] >= 0x20 && b[0] <= 0x3f;                                                               // global unicast only
}

class VerifyError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}

async function defaultResolve(hostname) {
  const found = await dns.lookup(hostname, { all: true, verbatim: true });
  return found.map((entry) => entry.address);
}

function mapNetworkError(error) {
  const code = error?.code || '';
  if (error instanceof VerifyError) return error;
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS|HOSTNAME_MISMATCH/i.test(code) || /certificate/i.test(error?.message || '')) {
    return new VerifyError('tls', `TLS certificate problem: ${error.message}`);
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return new VerifyError('dns', `The hostname does not resolve (${code}).`);
  if (code === 'ECONNREFUSED') return new VerifyError('refused', 'The connection was refused: nothing is listening at that address.');
  if (code === 'ECONNRESET') return new VerifyError('reset', 'The connection was reset by the server.');
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || /timed out/i.test(error?.message || '')) return new VerifyError('timeout', 'The server did not answer in time.');
  return new VerifyError('other', error?.message || 'The request failed.');
}

/**
 * One guarded HTTP exchange. The address is checked and then pinned for the connection, so a
 * hostname that changes its answer between the check and the connection cannot reach a private
 * address. Redirects are followed by hand so each hop is checked again.
 */
export async function guardedRequest(rawUrl, options = {}) {
  const {
    method = 'GET', headers = {}, timeoutMs = 8000, maxBytes = 1_000_000, allowPrivate = false,
    resolve = defaultResolve, followRedirects = true, maxRedirects = 3
  } = options;
  let url = new URL(rawUrl);
  const hops = [];

  for (let hop = 0; ; hop += 1) {
    const response = await exchange(url);
    const redirect = [301, 302, 303, 307, 308].includes(response.status) && response.headers.location;
    if (followRedirects && redirect && hop < maxRedirects) {
      hops.push({ url: url.toString(), status: response.status, location: response.headers.location });
      url = new URL(response.headers.location, url);
      continue;
    }
    return { ...response, url: url.toString(), hops };
  }

  async function exchange(target) {
    const insecureOk = allowPrivate;
    if (target.protocol !== 'https:' && !(target.protocol === 'http:' && insecureOk)) {
      throw new VerifyError('protocol', `Only https addresses are allowed (got ${target.protocol}//${target.host}).`);
    }
    if (target.username || target.password) throw new VerifyError('protocol', 'Addresses with embedded credentials are not allowed.');
    const host = target.hostname.replace(/^\[|\]$/g, '');
    let addresses;
    if (net.isIP(host)) addresses = [host];
    else {
      try { addresses = await resolve(host); } catch (error) { throw mapNetworkError(error); }
    }
    if (!addresses.length) throw new VerifyError('dns', 'The hostname does not resolve.');
    if (!allowPrivate) {
      const bad = addresses.find((address) => !isPublicAddress(address));
      if (bad) throw new VerifyError('private', `${host} resolves to ${bad}, which is not a public internet address.`);
    }
    const address = addresses[0];
    const family = net.isIPv6(address) ? 6 : 4;
    const lib = target.protocol === 'https:' ? https : http;
    const started = Date.now();

    return new Promise((resolvePromise, reject) => {
      const request = lib.request(target, {
        method,
        headers: { 'User-Agent': USER_AGENT, Accept: '*/*', 'Accept-Encoding': 'identity', ...headers },
        timeout: timeoutMs,
        // Pin the connection to the address we just checked.
        lookup: (_hostname, lookupOptions, callback) => {
          if (lookupOptions && lookupOptions.all) callback(null, [{ address, family }]);
          else callback(null, address, family);
        }
      }, (res) => {
        const chunks = [];
        let size = 0;
        let truncated = false;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > maxBytes) {
            truncated = true;
            const keep = chunk.length - (size - maxBytes);
            if (keep > 0) chunks.push(chunk.subarray(0, keep));
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        const done = () => resolvePromise({
          status: res.statusCode,
          headers: Object.fromEntries(Object.entries(res.headers).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : String(value)])),
          body: Buffer.concat(chunks),
          truncated,
          ms: Date.now() - started
        });
        res.on('end', done);
        res.on('close', done);
        res.on('error', (error) => reject(mapNetworkError(error)));
      });
      request.on('timeout', () => request.destroy(new VerifyError('timeout', `No answer within ${Math.round(timeoutMs / 1000)} seconds.`)));
      request.on('error', (error) => reject(mapNetworkError(error)));
      request.end();
    });
  }
}

// --- reading the page ----------------------------------------------------------------------

const SDK_REFERENCE = /(^|[\/"'\s(])torch(\.min)?\.js(\?[^"'\s)]*)?(["'\s)]|$)|\/sdk\/torch\.js|@torchlabs\/app-sdk|createTorchApp|TorchClient|Torch\.init\s*\(/;
const LAUNCH_CODE = /torch_code/;

// Everything below reads text the app's developer controls, inside the one API process. Every pass must
// stay linear in the length of that text: no pattern may be able to rescan the rest of the page from each
// of many starting points, and what is kept from a page is capped.
const MAX_RESOURCES_PER_KIND = 1000;
const MAX_IMPORTS = 1000;
const MAX_URL_LENGTH = 4096;

function attrs(tag) {
  const out = {};
  // The lookbehind lets a match start only where a run of name characters starts; without it a long run
  // is retried from every position inside it.
  for (const match of tag.matchAll(/(?<![-a-zA-Z0-9_:.])[-0-9.]*([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
    out[match[1].toLowerCase()] = match[3] ?? match[4] ?? match[5] ?? '';
  }
  return out;
}

const PAGE_TAGS = new Set(['script', 'link', 'img', 'iframe', 'source', 'video', 'audio', 'embed', 'form', 'meta', 'title']);

/** The tags readPage looks at, found in one forward pass over the page. */
function* pageTags(html) {
  // Only ASCII is folded, so a position found here is the same position in html.
  const lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  const tagName = /[a-z0-9]*/y;
  const closing = new Map(); // where the next </script> or </title> is, so unclosed tags are searched for once
  let at = lower.indexOf('<');
  while (at !== -1) {
    tagName.lastIndex = at + 1;
    const tag = tagName.exec(lower)[0];
    if (!PAGE_TAGS.has(tag) || lower[at + 1 + tag.length] === '_') { at = lower.indexOf('<', at + 1); continue; }
    const end = lower.indexOf('>', at + 1 + tag.length);
    if (end === -1) return;
    let body = null; // null: not a tag with a body, or never closed
    let next = end + 1;
    if (tag === 'script' || tag === 'title') {
      let close = closing.get(tag);
      if (close === undefined || (close !== -1 && close <= end)) {
        close = lower.indexOf(`</${tag}>`, end + 1);
        closing.set(tag, close);
      }
      if (close !== -1) { body = html.slice(end + 1, close); next = close + tag.length + 3; }
    }
    yield { tag, head: html.slice(at + 1 + tag.length, end), body };
    at = lower.indexOf('<', next);
  }
}

function resolveRef(ref, base) {
  try {
    const url = new URL(ref, base).toString();
    return url.length > MAX_URL_LENGTH ? null : url;
  } catch { return null; } // an unparseable reference is not a resource
}

/** What the launch page contains, found with one pass over its tags (no HTML parser needed). */
export function readPage(html, baseUrl) {
  const found = { script: [], link: [], media: [], form: [] };
  const inline = [];
  let viewport = false;
  let title;
  const add = (group, kind, ref) => {
    if (!ref || found[group].length >= MAX_RESOURCES_PER_KIND || /^(data:|javascript:|mailto:|tel:|#|blob:)/i.test(ref)) return;
    const url = resolveRef(ref, baseUrl);
    if (url) found[group].push({ kind, url });
  };
  for (const { tag, head, body } of pageTags(html)) {
    if (tag === 'script') {
      if (body === null) continue;
      const a = attrs(head);
      if (a.src) add('script', 'script', a.src);
      else if (body.trim()) inline.push(body);
    } else if (tag === 'title') {
      if (title === undefined && body !== null) title = body;
    } else if (tag === 'meta') {
      viewport = viewport || /name\s*=\s*["']viewport["']/i.test(head);
    } else if (tag === 'link') {
      const a = attrs(head);
      if (/stylesheet|modulepreload|preload|icon/i.test(a.rel || '')) add('link', 'link', a.href);
    } else if (tag === 'form') {
      add('form', 'form', attrs(head).action);
    } else {
      add('media', tag, attrs(head).src);
    }
  }
  return { resources: [...found.script, ...found.link, ...found.media, ...found.form], inline, viewport, title: title ? title.trim() : '' };
}

/** The relative or root-relative modules a script imports, in the order they appear. */
export function moduleImports(source, fromUrl) {
  const refs = [];
  // import('x') and import 'x'
  for (const match of source.matchAll(/import\s{0,64}\(\s{0,64}['"]([^'"]{1,2048})['"]\s{0,64}\)|import\s{0,64}['"]([^'"]{1,2048})['"]/g)) {
    refs.push([match.index, match[1] || match[2]]);
  }
  // import … from 'x' and export … from 'x': walked once, token by token. The names between the keyword
  // and "from" hold no quote, so any quote ends the statement that was open.
  const specifier = /['"]([^'"]{1,2048})['"]/y;
  let open = false;
  for (const match of source.matchAll(/(?:import|export)(?=\s)|from\s{0,64}(?=['"])|['"]/g)) {
    const token = match[0];
    if (token === '"' || token === "'") open = false;
    else if (token[0] !== 'f') open = true;
    else if (open) {
      specifier.lastIndex = match.index + token.length;
      const spec = specifier.exec(source);
      if (spec) refs.push([match.index, spec[1]]);
    }
  }
  const found = new Set();
  for (const [, ref] of refs.sort((a, b) => a[0] - b[0])) {
    if (found.size >= MAX_IMPORTS) break;
    if (!/^(\.|\/)/.test(ref)) continue;
    const url = resolveRef(ref, fromUrl);
    if (url) found.add(url);
  }
  return [...found];
}

// --- the run -------------------------------------------------------------------------------

const REJECTED = (status) => status === 401 || status === 403 || (status >= 300 && status < 400);
const OK = (status) => status >= 200 && status < 300;

/**
 * @param {object} input
 * @param {object} input.manifest the app's manifest (already validated by the caller)
 * @param {(kind: string, options?: {roles?: string[]}) => Promise<string|null>} [input.mint] returns a token
 *   of the given kind: 'valid', 'wrong_audience', 'expired', 'forged', 'alg_none', 'wrong_issuer'.
 *   Without it the token probes are skipped.
 * @param {string} [input.urlOverride] verify this address instead of manifest.launchUrl (local runs)
 * @param {object} [input.options] allowPrivate, issuer (named in feedback), resolve, timeoutMs, totalTimeoutMs, maxScripts, now, request (replaces the
 *   network, for tests)
 */
export async function verifyApp({ manifest, mint, urlOverride, options = {} }) {
  const now = options.now || (() => Date.now());
  const started = now();
  const deadline = started + (options.totalTimeoutMs ?? 90_000);
  const results = [];
  const allowPrivate = !!options.allowPrivate;
  const requestOptions = { allowPrivate, resolve: options.resolve, timeoutMs: options.timeoutMs ?? 8000 };

  const record = (id, status, message, extra = {}) => {
    const entry = CATALOG.get(id) || { id, category: 'other', title: id, severity: 'warning' };
    const failing = status === 'fail' || status === 'warn';
    results.push({
      id,
      category: entry.category,
      title: entry.title,
      severity: entry.severity,
      status: status === 'fail' && entry.severity !== 'blocker' ? 'warn' : status,
      message,
      ...(failing && entry.why ? { why: entry.why } : {}),
      ...(failing && entry.fix ? { fix: extra.fix || entry.fix } : {}),
      ...(extra.evidence ? { evidence: extra.evidence } : {}),
      ...(entry.autoSuspend && status === 'fail' ? { autoSuspend: true } : {})
    });
  };
  const pass = (id, message, extra) => record(id, 'pass', message, extra);
  const fail = (id, message, extra) => record(id, 'fail', message, extra);
  const skip = (id, message) => record(id, 'skip', message);
  const timeLeft = () => deadline - now();

  const request = async (url, init = {}) => {
    if (timeLeft() <= 0) throw new VerifyError('timeout', 'The verification ran out of time.');
    return (options.request || guardedRequest)(url, { ...requestOptions, ...init, timeoutMs: Math.min(requestOptions.timeoutMs, Math.max(timeLeft(), 500)) });
  };

  // 1. the manifest's verification block
  const verification = manifest.verification || {};
  const launchUrl = urlOverride || manifest.launchUrl;
  let launch;
  try { launch = new URL(launchUrl); } catch { launch = null; }
  if (!launch) {
    fail('manifest.valid', `launchUrl "${launchUrl}" is not a web address.`);
    return finish();
  }
  pass('manifest.valid', 'The manifest is valid.');
  const pathProblems = [];
  const cleanPath = (value) => typeof value === 'string' && /^\/(?!\/)[^\s#]*$/.test(value) && value.length <= 200;
  for (const key of ['protectedPaths']) {
    for (const entry of verification[key] || []) if (!cleanPath(entry)) pathProblems.push(`${key}: "${entry}"`);
  }
  for (const entry of verification.roleRoutes || []) {
    if (!cleanPath(entry?.path)) pathProblems.push(`roleRoutes path: "${entry?.path}"`);
    if (!entry?.role || !(manifest.roles || []).some((role) => role.key === entry.role)) pathProblems.push(`roleRoutes role "${entry?.role}" is not declared in roles`);
  }
  if (verification.healthPath !== undefined && !cleanPath(verification.healthPath)) pathProblems.push(`healthPath: "${verification.healthPath}"`);
  if (pathProblems.length) fail('manifest.verification', `Unusable verification settings: ${pathProblems.join('; ')}.`);
  else pass('manifest.verification', 'The verification settings are well formed.');

  // 2. reach the launch page
  let page;
  try {
    page = await request(launch.toString(), { headers: { Accept: 'text/html,application/xhtml+xml' }, maxBytes: 1_500_000 });
  } catch (error) {
    const kind = error.kind || 'other';
    if (kind === 'private') fail('net.public_address', error.message, { evidence: launch.hostname });
    else if (kind === 'tls') fail('net.tls', error.message);
    else if (kind === 'protocol') fail('net.public_address', error.message);
    else fail('net.reachable', error.message, { evidence: kind });
    return finish(true);
  }
  if (!allowPrivate) pass('net.public_address', `${launch.hostname} is a public address.`);
  else skip('net.public_address', 'Skipped: this run allows private addresses (local run).');
  if (launch.protocol === 'https:') pass('net.tls', 'The TLS certificate is valid.');
  else skip('net.tls', 'Not https (local run).');

  if (OK(page.status)) pass('net.reachable', `The launch address answered HTTP ${page.status} in ${page.ms} ms.`, { evidence: `${page.status}` });
  else fail('net.reachable', `The launch address answered HTTP ${page.status}${page.status >= 300 && page.status < 400 ? ' (a redirect that could not be followed)' : ''}.`, { evidence: `${page.status}` });

  const finalUrl = new URL(page.url);
  const allowed = new Set([launch.origin, ...(manifest.allowedOrigins || [])]);
  if (page.hops.length) {
    if (allowed.has(finalUrl.origin)) pass('net.redirects', `Redirected ${page.hops.length}x to ${finalUrl.origin}, which is allowed.`);
    else fail('net.redirects', `The launch address redirects to ${finalUrl.origin}, which is not in allowedOrigins.`, { evidence: page.hops.map((hop) => `${hop.status} ${hop.location}`).join(' -> ') });
  } else pass('net.redirects', 'No redirects.');
  if (page.hops.length) pass('net.fragment_survives', 'Redirects are HTTP redirects, which keep the #fragment.');
  else skip('net.fragment_survives', 'No redirects.');

  if (page.ms > 2500) record('net.latency', 'fail', `The first response took ${page.ms} ms.`, { evidence: `${page.ms} ms` });
  else pass('net.latency', `The first response took ${page.ms} ms.`);

  const contentType = String(page.headers['content-type'] || '');
  if (!OK(page.status)) skip('net.content_type', 'Skipped: the page did not load.');
  else if (/text\/html|application\/xhtml/i.test(contentType)) pass('net.content_type', `Served as ${contentType.split(';')[0]}.`);
  else fail('net.content_type', `The launch address is served as "${contentType || 'no content type'}", not HTML.`);

  if (!OK(page.status) || !/html/i.test(contentType)) return finish(true);

  // 3. what is on the page
  const html = page.body.toString('utf8');
  const parsed = readPage(html, page.url);
  if (page.truncated || page.body.length > 1_000_000) record('page.size', 'fail', `The launch page is larger than 1 MB (${page.body.length} bytes read).`);
  else pass('page.size', `The launch page is ${Math.max(1, Math.round(page.body.length / 1024))} KB.`);

  const insecure = parsed.resources.filter((resource) => resource.url.startsWith('http://'));
  if (launch.protocol === 'https:' && insecure.length) fail('page.mixed_content', `${insecure.length} resource(s) load over http.`, { evidence: insecure.slice(0, 3).map((resource) => resource.url).join(', ') });
  else pass('page.mixed_content', 'Everything loads over a secure connection.');

  if (parsed.viewport) pass('page.viewport', 'A viewport tag is present.'); else record('page.viewport', 'fail', 'No viewport meta tag.');
  if (parsed.title) pass('page.title', `Title: "${parsed.title.slice(0, 60)}".`); else record('page.title', 'fail', 'No <title>.');
  if (page.headers['strict-transport-security']) pass('page.hsts', 'Strict-Transport-Security is set.');
  else if (launch.protocol === 'https:') record('page.hsts', 'fail', 'Strict-Transport-Security is not set.');
  else skip('page.hsts', 'Not https.');

  // 4. read the scripts (same origin or an allowed origin only, a handful, with a size cap)
  const texts = [html, ...parsed.inline];
  const analysed = [];
  const queue = parsed.resources.filter((resource) => resource.kind === 'script' && allowed.has(new URL(resource.url).origin)).map((resource) => resource.url);
  const seen = new Set();
  const maxScripts = options.maxScripts ?? 12;
  // An index, not shift(): moving a long list down once per entry is quadratic.
  for (let next = 0; next < queue.length && analysed.length < maxScripts && timeLeft() > 2000; next += 1) {
    const url = queue[next];
    if (seen.has(url)) continue;
    seen.add(url);
    try {
      const script = await request(url, { maxBytes: 600_000, headers: { Accept: 'application/javascript,*/*' } });
      if (!OK(script.status)) continue;
      const text = script.body.toString('utf8');
      texts.push(text);
      analysed.push(url);
      for (const next of moduleImports(text, url)) if (allowed.has(new URL(next).origin) && !seen.has(next)) queue.push(next);
    } catch { /* an unreadable script is simply not analysed */ }
  }
  // Inline module scripts can import too.
  // Read together, so the cap on imports covers the whole page and not each inline script.
  for (const next of moduleImports(parsed.inline.join('\n;\n'), page.url)) {
    if (allowed.has(new URL(next).origin) && !seen.has(next) && analysed.length < maxScripts) {
      seen.add(next);
      try {
        const script = await request(next, { maxBytes: 600_000 });
        if (OK(script.status)) { texts.push(script.body.toString('utf8')); analysed.push(next); }
      } catch { /* not analysed */ }
    }
  }
  const everything = texts.join('\n');
  const references = [...parsed.resources.map((resource) => resource.url), everything].join('\n');

  const hasLaunchHandling = LAUNCH_CODE.test(everything) || SDK_REFERENCE.test(references);
  if (hasLaunchHandling) pass('sdk.integration', LAUNCH_CODE.test(everything) ? 'The page reads the launch code (torch_code).' : 'The page loads or calls the Torch SDK.');
  else fail('sdk.integration', `Nothing on the launch page or in its ${analysed.length} script(s) reads the launch code or uses the SDK.`);
  if (analysed.length || parsed.inline.length) pass('sdk.scripts_analysed', `Read the page and ${analysed.length} script file(s).`);
  else record('sdk.scripts_analysed', 'fail', 'No script of the app could be read from the launch page.');

  const keys = [...everything.matchAll(/appKey\s*[:=]\s*['"]([A-Za-z0-9_]+)['"]/g)].map((match) => match[1].toLowerCase());
  const wrong = keys.filter((key) => key !== manifest.key);
  if (wrong.length) fail('sdk.app_key', `The code uses appKey "${wrong[0]}" but the manifest key is "${manifest.key}".`, { evidence: [...new Set(keys)].join(', ') });
  else if (keys.length) pass('sdk.app_key', `appKey "${manifest.key}" matches.`);
  else skip('sdk.app_key', 'No literal appKey was found in the browser code (it may come from configuration).');

  // 5. secrets
  const clientSecret = everything.match(/tl_app_[A-Za-z0-9_-]{16,}/);
  if (clientSecret) fail('secret.client_secret', 'A client secret appears in the app\'s browser code.', { evidence: `${clientSecret[0].slice(0, 11)}…` });
  else pass('secret.client_secret', 'No client secret in browser code.');
  const agentKey = everything.match(/tl_agent_[A-Za-z0-9_-]{16,}/);
  if (agentKey) fail('secret.agent_key', 'An HR service API key appears in the app\'s browser code.', { evidence: `${agentKey[0].slice(0, 12)}…` });
  else pass('secret.agent_key', 'No HR service API key in browser code.');
  if (/torch_employee_session|torch_session_validated|admin_token/.test(everything)) fail('secret.hr_session', 'The app\'s code refers to the HR portal\'s own session storage.');
  else pass('secret.hr_session', 'The app does not touch the HR portal session.');
  if (/clientSecret\s*:/.test(everything) && manifest.clientType === 'public') record('secret.client_secret_option', 'fail', 'Browser code passes a clientSecret option.');
  else pass('secret.client_secret_option', 'No clientSecret passed from browser code.');

  // 6. roles named in client code
  const declared = (manifest.roles || []).map((role) => role.key);
  if (manifest.clientType === 'public' && declared.length && analysed.length + parsed.inline.length > 0) {
    const unused = declared.filter((role) => !new RegExp(`['"\`]${role}['"\`]`).test(everything));
    if (unused.length) record('roles.declared_used', 'fail', `Declared but never referenced in the browser code: ${unused.join(', ')}.`);
    else pass('roles.declared_used', 'Every declared role is referenced.');
  } else skip('roles.declared_used', manifest.clientType === 'public' ? 'No roles declared, or no code to read.' : 'Roles are checked on the server for apps with a server.');
  const checked = [...everything.matchAll(/\.can\(\s*['"]([a-z0-9_]+)['"]\s*\)/g)].map((match) => match[1]).filter((role) => role !== 'user' && !declared.includes(role));
  if (checked.length) record('roles.undeclared', 'fail', `Checked but not declared in the manifest: ${[...new Set(checked)].join(', ')}.`);
  else pass('roles.undeclared', 'Every role the code checks is declared.');

  // 6b. HR data scopes
  const requestedScopes = Array.isArray(manifest.scopes) ? manifest.scopes : [];
  const SCOPE_WORDS = { 'employment:read': /employment|joinDate|probation|tenure/, 'org:read': /\borg\b|jobTitle|department/, 'schedule:read': /schedule|shifts?/i, 'leave:read': /leave/i, 'directory:read': /directory/i, 'team:read': /team|reports/i };
  if (manifest.clientType === 'public' && requestedScopes.length && analysed.length + parsed.inline.length > 0) {
    const idle = requestedScopes.filter((scope) => !everything.includes(scope) && !(SCOPE_WORDS[scope] && SCOPE_WORDS[scope].test(everything)));
    if (idle.length) record('scopes.declared_used', 'fail', `Requested but never referenced in the browser code: ${idle.join(', ')}.`);
    else pass('scopes.declared_used', 'Every requested scope is referenced.');
  } else skip('scopes.declared_used', requestedScopes.length ? 'Scopes are read on the server for apps with a server, or there is no code to read.' : 'No HR data requested.');
  const checkedScopes = [...everything.matchAll(/hasScope\(\s*['"]([a-z]+:[a-z]+)['"]\s*\)/g)].map((match) => match[1]).filter((scope) => !requestedScopes.includes(scope));
  if (checkedScopes.length) record('scopes.undeclared', 'fail', `Checked but not requested in the manifest: ${[...new Set(checkedScopes)].join(', ')}.`);
  else pass('scopes.undeclared', 'Every scope the code checks is requested.');
  const waitingScopes = requestedScopes.filter((scope) => !['employment:read', 'org:read'].includes(scope));
  if (waitingScopes.length) pass('scopes.sensitive', `${waitingScopes.join(', ')} will wait for an admin. The app keeps working without them until then.`);
  else pass('scopes.sensitive', requestedScopes.length ? 'Only automatically approved scopes are requested.' : 'No HR data requested.');

  // 7. the server behaves
  const protectedPaths = verification.protectedPaths || [];
  const roleRoutes = verification.roleRoutes || [];
  const origin = launch.origin;
  if (manifest.clientType === 'confidential' && !protectedPaths.length) fail('server.protected_paths', 'This app has a server (clientType "confidential") but declares no protectedPaths.');
  else if (protectedPaths.length) pass('server.protected_paths', `${protectedPaths.length} protected path(s) declared.`);
  else skip('server.protected_paths', 'No protectedPaths declared (optional for a browser-only app).');

  if (verification.healthPath && !pathProblems.length) {
    try {
      const health = await request(origin + verification.healthPath);
      if (OK(health.status)) pass('server.health', `${verification.healthPath} answered HTTP ${health.status}.`);
      else record('server.health', 'fail', `${verification.healthPath} answered HTTP ${health.status}.`);
    } catch (error) { record('server.health', 'fail', `${verification.healthPath}: ${error.message}`); }
  }

  const probeable = (protectedPaths.length || roleRoutes.length) && !pathProblems.length;
  if (probeable && !mint) {
    for (const id of ['auth.path_exists', 'auth.rejects_anonymous', 'auth.rejects_garbage', 'auth.rejects_forged', 'auth.rejects_alg_none', 'auth.rejects_wrong_audience', 'auth.rejects_expired', 'auth.rejects_wrong_issuer', 'auth.accepts_valid']) {
      skip(id, 'Skipped: no way to mint test tokens in this run (pass --mock-api to torch-app verify).');
    }
  } else if (probeable) {
    await probeAuth();
  }
  return finish();

  async function probeAuth() {
    const target = protectedPaths[0] || roleRoutes[0].path;
    const url = origin + target;
    const get = (token) => request(url, { followRedirects: false, headers: token ? { Authorization: `Bearer ${token}` } : {}, maxBytes: 20_000 });
    const attempt = async (token) => {
      try { return await get(token); } catch (error) { return { error }; }
    };
    const describe = (response) => (response.error ? response.error.message : `HTTP ${response.status}`);

    const valid = await mint('valid', { roles: ['user'] });
    if (!valid) {
      for (const id of ['auth.path_exists', 'auth.rejects_anonymous', 'auth.rejects_garbage', 'auth.rejects_forged', 'auth.rejects_alg_none', 'auth.rejects_wrong_audience', 'auth.rejects_expired', 'auth.rejects_wrong_issuer', 'auth.accepts_valid']) skip(id, 'Skipped: test tokens are not available in this run.');
      return;
    }
    const validResponse = await attempt(valid);
    if (validResponse.error) {
      fail('auth.path_exists', `${target}: ${validResponse.error.message}`);
    } else if (validResponse.status === 404 || validResponse.status === 405 || validResponse.status >= 500) {
      fail('auth.path_exists', `${target} answered HTTP ${validResponse.status} for a valid token.`, { evidence: `${validResponse.status}` });
    } else pass('auth.path_exists', `${target} exists (HTTP ${validResponse.status}).`);

    if (validResponse.error) skip('auth.accepts_valid', 'Skipped: the path did not answer.');
    else if (OK(validResponse.status)) pass('auth.accepts_valid', `A genuine token was accepted by ${target}.`);
    else if (validResponse.status === 401 || validResponse.status === 403) {
      // Say exactly what was sent, so the developer can compare it with their server's settings.
      const sent = `For this check we sent a token for the app key "${manifest.key}"${options.issuer ? ` issued by "${options.issuer}"` : ''}. Your server's app key (TORCH_APP_KEY / appKey) must be exactly "${manifest.key}"${options.issuer ? ` and its HR address (TORCH_API_URL) exactly "${options.issuer}"` : ''}.`;
      fail('auth.accepts_valid', `A genuine token was refused by ${target} (HTTP ${validResponse.status}).`, { evidence: `${validResponse.status}`, fix: `${sent} ${CATALOG.get('auth.accepts_valid').fix}` });
    }
    else if (validResponse.status >= 500) fail('auth.accepts_valid', `${target} failed with HTTP ${validResponse.status} when given a genuine token. A server that cannot reach the HR system to fetch its public key answers like this.`, { evidence: `${validResponse.status}` });
    else if (validResponse.status < 400) fail('auth.accepts_valid', `${target} answered HTTP ${validResponse.status} (a redirect) for a genuine token instead of the data.`, { evidence: `${validResponse.status}` });
    else fail('auth.accepts_valid', `${target} answered HTTP ${validResponse.status} for a genuine token.`, { evidence: `${validResponse.status}` });

    const mustReject = async (id, label, token, okMessage) => {
      if (token === null || token === undefined) { skip(id, 'Skipped: this kind of token cannot be minted here.'); return; }
      const response = await attempt(token || undefined);
      if (response.error) { skip(id, `Skipped: ${response.error.message}`); return; }
      if (REJECTED(response.status)) pass(id, okMessage || `${label} was refused (HTTP ${response.status}).`);
      else if (OK(response.status)) fail(id, `${label} was accepted: ${target} answered HTTP ${response.status}.`, { evidence: `${response.status}` });
      else pass(id, `${label} got HTTP ${response.status}, not the data.`);
    };

    await mustReject('auth.rejects_anonymous', 'A request with no sign-in', '');
    await mustReject('auth.rejects_garbage', 'A made-up token', 'not.a.token');
    await mustReject('auth.rejects_forged', 'A token signed with another key', await mint('forged', { roles: ['user'] }));
    await mustReject('auth.rejects_alg_none', 'An unsigned token', await mint('alg_none', { roles: ['user'] }));
    await mustReject('auth.rejects_wrong_audience', 'A token for another app', await mint('wrong_audience', { roles: ['user'] }));
    await mustReject('auth.rejects_expired', 'An expired token', await mint('expired', { roles: ['user'] }));
    await mustReject('auth.rejects_wrong_issuer', 'A token from another issuer', await mint('wrong_issuer', { roles: ['user'] }));

    // other protected paths: anonymous refused, genuine accepted
    for (const extra of protectedPaths.slice(1, 6)) {
      const extraUrl = origin + extra;
      try {
        const anon = await request(extraUrl, { followRedirects: false, maxBytes: 20_000 });
        const good = await request(extraUrl, { followRedirects: false, maxBytes: 20_000, headers: { Authorization: `Bearer ${await mint('valid', { roles: ['user'] })}` } });
        if (OK(anon.status)) fail('auth.rejects_anonymous', `${extra} answered HTTP ${anon.status} with no sign-in.`, { evidence: extra });
        else if (!OK(good.status)) fail('auth.accepts_valid', `${extra} answered HTTP ${good.status} for a genuine token.`, { evidence: extra });
      } catch { /* an unreachable extra path is reported by the primary probe */ }
    }

    // role-restricted routes
    for (const route of roleRoutes.slice(0, 5)) {
      const routeUrl = origin + route.path;
      try {
        const without = await request(routeUrl, { followRedirects: false, maxBytes: 20_000, headers: { Authorization: `Bearer ${await mint('valid', { roles: ['user'] })}` } });
        if (OK(without.status)) fail('auth.role_denied', `${route.path} answered HTTP ${without.status} to a person without the "${route.role}" role.`, { evidence: route.path });
        else pass('auth.role_denied', `${route.path} refused a person without "${route.role}" (HTTP ${without.status}).`);
        const withRole = await request(routeUrl, { followRedirects: false, maxBytes: 20_000, headers: { Authorization: `Bearer ${await mint('valid', { roles: ['user', route.role] })}` } });
        if (OK(withRole.status)) pass('auth.role_allowed', `${route.path} admitted a person with "${route.role}".`);
        else fail('auth.role_allowed', `${route.path} answered HTTP ${withRole.status} to a person who holds "${route.role}".`, { evidence: route.path });
      } catch (error) { fail('auth.role_allowed', `${route.path}: ${error.message}`); }
    }
  }

  function finish(stoppedEarly = false) {
    if (timeLeft() <= 0) fail('run.complete', 'The verification ran out of time before every check finished.');
    else pass('run.complete', `Finished in ${now() - started} ms.`);
    // Checks that never ran (the page was unreachable) are listed as skipped so the report is complete.
    if (stoppedEarly) {
      const done = new Set(results.map((entry) => entry.id));
      for (const entry of CHECKS) if (!done.has(entry.id) && entry.id !== 'run.complete') skip(entry.id, 'Skipped: the launch page could not be read.');
    }
    const blockers = results.filter((entry) => entry.status === 'fail');
    const summary = {
      blockers: blockers.length,
      warnings: results.filter((entry) => entry.status === 'warn').length,
      passed: results.filter((entry) => entry.status === 'pass').length,
      skipped: results.filter((entry) => entry.status === 'skip').length
    };
    return {
      verifierVersion: VERIFIER_VERSION,
      verdict: blockers.length ? 'failed' : 'passed',
      url: launchUrl,
      startedAt: new Date(started).toISOString(),
      durationMs: now() - started,
      summary,
      autoSuspend: blockers.some((entry) => entry.autoSuspend),
      unreachable: blockers.some((entry) => ['net.reachable', 'net.public_address', 'net.tls'].includes(entry.id)),
      checks: results
    };
  }
}

/** The catalog as a markdown table, for the developer guide (a test keeps the guide identical to it). */
export function checksTable() {
  const cell = (text) => String(text).replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const rows = CHECKS.map((entry) => `| \`${entry.id}\` | ${entry.severity === 'blocker' ? 'Rejects the app' : entry.severity === 'warning' ? 'Warning' : 'Advice'}${entry.autoSuspend ? ' (suspends an approved app)' : ''} | ${cell(entry.title)} | ${cell(entry.fix)} |`);
  return ['| Check | Effect | What is checked | How to fix it |', '|---|---|---|---|', ...rows].join('\n');
}

/** A plain-text report for a terminal or an email. */
export function formatReport(report) {
  const icon = { pass: 'PASS', fail: 'FAIL', warn: 'WARN', skip: 'SKIP' };
  const lines = [`Verification ${report.verdict.toUpperCase()}: ${report.summary.blockers} blocker(s), ${report.summary.warnings} warning(s), ${report.summary.passed} passed, ${report.summary.skipped} skipped`, `  ${report.url}`, ''];
  const order = { fail: 0, warn: 1, pass: 2, skip: 3 };
  for (const entry of [...report.checks].sort((a, b) => order[a.status] - order[b.status])) {
    lines.push(`${icon[entry.status]}  ${entry.id}  ${entry.message}`);
    if (entry.status === 'fail' || entry.status === 'warn') {
      if (entry.why) lines.push(`      Why: ${entry.why}`);
      if (entry.fix) lines.push(`      Fix: ${entry.fix}`);
      if (entry.evidence) lines.push(`      Saw: ${entry.evidence}`);
    }
  }
  return lines.join('\n');
}
