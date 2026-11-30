import {
  createRemoteJWKSet,
  errors,
  jwtVerify,
  type JWTVerifyGetKey,
} from "jose";
import { z } from "zod";

// AUTH_MODE=torch_portal. The Torch Labs HR portal signs people in and signs a
// short-lived token (EdDSA, 10 minutes) for this app; the token's roles decide
// what they can do. This file only checks that token. Nothing here stores a
// password or a user table of its own.

/** The key this app is registered under in the portal. It is the token's audience. */
export const TORCH_APP_KEY = "open_seo";
/** The one role that may use OpenSEO. It can spend provider credit and change data. */
const TORCH_OPERATOR_ROLE = "operator";
export const TORCH_SESSION_COOKIE = "torch_session";
const DEFAULT_TORCH_API_URL = "https://hr.trytorchlabs.com";

const claimsSchema = z.object({
  sub: z.string().min(1),
  email: z.string().min(1),
  name: z.string().optional(),
  roles: z.array(z.string()).default([]),
});

export type TorchIdentity = z.infer<typeof claimsSchema>;

/** The portal's API address, which is also the token issuer. */
export function getTorchApiUrl(configured: string | undefined) {
  return (configured?.trim() || DEFAULT_TORCH_API_URL).replace(/\/+$/, "");
}

const jwksByApi = new Map<string, JWTVerifyGetKey>();

function getJwks(apiUrl: string) {
  const existing = jwksByApi.get(apiUrl);
  if (existing) return existing;
  const jwks = createRemoteJWKSet(new URL(`${apiUrl}/v1/apps/jwks.json`));
  jwksByApi.set(apiUrl, jwks);
  return jwks;
}

/**
 * The identity in a portal token, or null when the token is not one this app
 * accepts (bad signature, expired, another audience or issuer, another
 * algorithm, missing claims). A portal that can't be reached is not "no
 * identity": that error is thrown so it reads as an outage, not a sign-out.
 */
export async function verifyTorchToken(
  token: string,
  apiUrl: string,
  getKey: JWTVerifyGetKey = getJwks(apiUrl),
): Promise<TorchIdentity | null> {
  try {
    const { payload } = await jwtVerify(token, getKey, {
      issuer: apiUrl,
      audience: TORCH_APP_KEY,
      algorithms: ["EdDSA"],
    });
    return claimsSchema.parse(payload);
  } catch (error) {
    if (error instanceof errors.JWKSTimeout) throw error;
    if (error instanceof errors.JOSEError || error instanceof z.ZodError) {
      return null;
    }
    throw error;
  }
}

/** The token a request carries: an Authorization bearer, else the session cookie. */
export function readTorchToken(headers: Headers): string | null {
  const bearer = /^Bearer\s+(.+)$/i.exec(headers.get("authorization") ?? "");
  if (bearer?.[1]) return bearer[1].trim();
  for (const part of (headers.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === TORCH_SESSION_COOKIE) {
      try {
        return decodeURIComponent(part.slice(at + 1).trim()) || null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function hasOperatorRole(identity: TorchIdentity) {
  return identity.roles.includes(TORCH_OPERATOR_ROLE);
}
