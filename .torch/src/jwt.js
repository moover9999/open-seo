// Verify the tokens the HR system signs (Ed25519 / "EdDSA"), using only the platform's WebCrypto,
// so the same code runs in Node 20+, Deno, Bun and Cloudflare Workers.

import { TorchAuthError, base64urlToBytes, base64urlToString, trimSlash } from './shared.js';

/**
 * Fetches and caches the HR system's public keys. A token signed with a key we have not seen
 * triggers one refetch (at most every `minRefetchMs`), which is how key rotation reaches you.
 */
export function createJwksClient({ jwksUri, fetch: fetchImpl = globalThis.fetch, ttlMs = 10 * 60_000, minRefetchMs = 30_000, now = () => Date.now() }) {
  let keys = new Map();
  let fetchedAt = 0;
  let inflight = null;

  async function load() {
    let response;
    try {
      response = await fetchImpl(jwksUri, { headers: { Accept: 'application/json' } });
    } catch (error) {
      // An unreachable HR system is a 503 the app can show, not an unhandled crash.
      throw new TorchAuthError(`Could not reach the HR system's public keys at ${jwksUri}: ${error.message}`, { code: 'jwks_unavailable', status: 503 });
    }
    if (!response.ok) throw new TorchAuthError(`Could not fetch the HR system's public keys (${response.status})`, { code: 'jwks_unavailable', status: 503 });
    const body = await response.json();
    const next = new Map();
    for (const jwk of body.keys || []) {
      if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || !jwk.x) continue;
      const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, crv: jwk.crv, x: jwk.x }, { name: 'Ed25519' }, false, ['verify']);
      next.set(jwk.kid || '', key);
    }
    keys = next;
    fetchedAt = now();
  }

  async function refresh() {
    inflight ||= load().finally(() => { inflight = null; });
    return inflight;
  }

  return {
    async getKey(kid = '') {
      const age = now() - fetchedAt;
      if (!fetchedAt || age > ttlMs) await refresh();
      let key = keys.get(kid) || (keys.size === 1 && !kid ? [...keys.values()][0] : undefined);
      if (!key && now() - fetchedAt > minRefetchMs) {
        await refresh();
        key = keys.get(kid);
      }
      return key;
    }
  };
}

/**
 * Check a token's signature, expiry, audience and issuer.
 * @returns {Promise<object>} the claims
 * @throws {TorchAuthError} code is one of token_malformed, token_bad_signature, token_expired,
 *   token_wrong_audience, token_wrong_issuer
 */
export async function verifyJwt(token, { getKey, audience, issuer, now = Date.now(), clockSkewSeconds = 5 }) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || parts.some((part) => !part)) throw new TorchAuthError('Malformed token', { code: 'token_malformed' });

  let header;
  let claims;
  try {
    header = JSON.parse(base64urlToString(parts[0]));
    claims = JSON.parse(base64urlToString(parts[1]));
  } catch {
    throw new TorchAuthError('Malformed token', { code: 'token_malformed' });
  }
  // The algorithm is decided here, never by the token, so it cannot ask for a weaker check.
  if (header?.alg !== 'EdDSA' || !claims || typeof claims !== 'object') throw new TorchAuthError('Malformed token', { code: 'token_malformed' });

  const key = await getKey(header.kid || '');
  if (!key) throw new TorchAuthError('Token was signed by an unknown key', { code: 'token_bad_signature' });
  const valid = await crypto.subtle.verify({ name: 'Ed25519' }, key, base64urlToBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!valid) throw new TorchAuthError('Token signature is not valid', { code: 'token_bad_signature' });

  if (typeof claims.exp !== 'number' || (claims.exp + clockSkewSeconds) * 1000 <= now) throw new TorchAuthError('Token has expired', { code: 'token_expired' });
  if (audience && claims.aud !== audience) throw new TorchAuthError(`Token is for "${claims.aud}", not "${audience}"`, { code: 'token_wrong_audience' });
  if (issuer && trimSlash(claims.iss) !== trimSlash(issuer)) throw new TorchAuthError('Token was issued by a different system', { code: 'token_wrong_issuer' });
  return claims;
}
