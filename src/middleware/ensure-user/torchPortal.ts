import { env } from "cloudflare:workers";
import { AppError } from "@/server/lib/errors";
import {
  getTorchApiUrl,
  hasOperatorRole,
  readTorchToken,
  verifyTorchToken,
  type TorchIdentity,
} from "@/server/torch-portal/identity";
import {
  ensureLocalWorkspaceOrganization,
  ensureUserRecord,
} from "./delegated";
import type { EnsuredUserContext } from "./types";

/** The verified portal identity on a request, or null when there is none. */
async function readTorchIdentity(
  headers: Headers,
): Promise<TorchIdentity | null> {
  const token = readTorchToken(headers);
  if (!token) return null;
  return verifyTorchToken(token, getTorchApiUrl(env.TORCH_API_URL));
}

// AUTH_MODE=torch_portal: the Torch Labs portal signs in the person and signs
// their roles into a token. Everyone let in works in one shared workspace (the
// one local_noauth used, so existing data stays); a person needs the `operator`
// role. OpenSEO spends provider credit and deletes data on the operator's say,
// so merely being allowed to open it from the portal is not enough.
export async function resolveTorchPortalContext(
  headers: Headers,
): Promise<EnsuredUserContext> {
  const identity = await readTorchIdentity(headers);
  if (!identity) throw new AppError("UNAUTHENTICATED");
  if (!hasOperatorRole(identity)) {
    throw new AppError("FORBIDDEN", "OpenSEO needs the operator role.");
  }
  // The prefix keeps a portal employee id from ever equalling another mode's
  // user id (the local admin, a Cloudflare Access subject).
  const userId = `torch:${identity.sub}`;
  const userEmail = await ensureUserRecord(userId, identity.email);
  const organizationId = await ensureLocalWorkspaceOrganization();
  return {
    userId,
    userEmail,
    emailVerified: true,
    organizationId,
    role: "owner",
  };
}
