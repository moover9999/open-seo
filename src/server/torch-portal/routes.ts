import { z } from "zod";
import {
  hasOperatorRole,
  readTorchToken,
  TORCH_APP_KEY,
  TORCH_SESSION_COOKIE,
  verifyTorchToken,
  type TorchIdentity,
} from "./identity";
import { TORCH_SDK_REPORT } from "./sdk-version";

// The few endpoints AUTH_MODE=torch_portal adds next to the app's own routes
// (server.ts calls this first):
//   POST /torch/session   trade the portal's one-time launch code for a token, set the session cookie
//   POST /torch/refresh   a fresh token before the 10-minute one runs out
//   POST /torch/logout    end the sign-in at the portal, clear the cookie
//   GET  /torch/config    where to send a signed-out visitor (the portal's launcher)
//   GET  /api/me          who is signed in (any role): the portal's "protected path"
//   GET  /api/me/operator the same, but only for the operator role
// Returns null for every other path so the app handles it.

type Deps = {
  apiUrl: string;
  fetchImpl?: typeof fetch;
  getKey?: Parameters<typeof verifyTorchToken>[2];
};

const sessionBody = z.object({
  code: z.string().min(1).max(512),
  verifier: z.string().max(200).optional(),
});

const portalTokenReply = z.object({
  token: z.string().min(1),
  expiresIn: z.number().int().positive(),
});

const configurationReply = z.object({ launcherUrl: z.string().min(1) });

const NO_STORE = { "Cache-Control": "no-store" };

function json(
  status: number,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

function fail(status: number, code: string, error: string) {
  return json(status, { success: false, code, error });
}

// The routes that set or clear the session cookie answer the app's own pages
// only. Browsers label every request with Sec-Fetch-Site, which a page can't
// change; older ones send Origin on POST. A request with neither (curl) isn't a
// browser being steered by another site.
function isCrossSite(request: Request) {
  const site = request.headers.get("sec-fetch-site");
  if (site) return site !== "same-origin" && site !== "none";
  const origin = request.headers.get("origin");
  if (!origin) return false;
  return (
    !URL.canParse(origin) || new URL(origin).host !== new URL(request.url).host
  );
}

function sessionCookie(request: Request, token: string, maxAgeSeconds: number) {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${TORCH_SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

async function callPortal(
  deps: Deps,
  path: string,
  init: { method?: string; body?: unknown; token?: string } = {},
) {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (init.body) headers["Content-Type"] = "application/json";
  if (init.token) headers.Authorization = `Bearer ${init.token}`;
  const response = await (deps.fetchImpl ?? fetch)(
    `${deps.apiUrl}/v1/apps${path}`,
    {
      method: init.method ?? "GET",
      headers,
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(8000),
    },
  );
  const data: unknown = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

function portalFailure(status: number, data: unknown) {
  const { code, error } = z
    .object({ code: z.string().optional(), error: z.string().optional() })
    .catch({})
    .parse(data);
  const mapped =
    status === 401 || status === 403 || status === 400 ? status : 502;
  return fail(
    mapped,
    code ?? "portal_error",
    error ?? "The portal refused the request.",
  );
}

/** Verify the token a portal call returned, and answer with it as the session cookie. */
async function startSession(
  request: Request,
  deps: Deps,
  status: number,
  data: unknown,
) {
  const reply = portalTokenReply.safeParse(data);
  if (status !== 200 || !reply.success) return portalFailure(status, data);
  // The cookie is only ever set for a token this app would itself accept.
  const identity = await verifyTorchToken(
    reply.data.token,
    deps.apiUrl,
    deps.getKey,
  );
  if (!identity)
    return fail(
      502,
      "token_rejected",
      "The portal returned a token this app does not accept.",
    );
  return json(
    200,
    {
      success: true,
      user: summarize(identity),
      roles: identity.roles,
      expiresIn: reply.data.expiresIn,
    },
    {
      "Set-Cookie": sessionCookie(
        request,
        reply.data.token,
        reply.data.expiresIn,
      ),
    },
  );
}

function summarize(identity: TorchIdentity) {
  return { id: identity.sub, email: identity.email, name: identity.name };
}

export async function handleTorchPortalRequest(
  request: Request,
  deps: Deps,
): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  const isGet = request.method === "GET";
  const isPost = request.method === "POST";

  try {
    if (isGet && (pathname === "/api/me" || pathname === "/api/me/operator")) {
      const token = readTorchToken(request.headers);
      const identity = token
        ? await verifyTorchToken(token, deps.apiUrl, deps.getKey)
        : null;
      if (!identity)
        return fail(
          401,
          "sign_in_required",
          "Sign in through the Torch Labs portal to use OpenSEO.",
        );
      if (pathname === "/api/me/operator" && !hasOperatorRole(identity)) {
        return fail(403, "role_required", "This needs the operator role.");
      }
      return json(200, {
        success: true,
        user: summarize(identity),
        roles: identity.roles,
      });
    }

    if (isGet && pathname === "/torch/config") {
      const { status, data } = await callPortal(deps, "/configuration");
      const reply = configurationReply.safeParse(data);
      if (status !== 200 || !reply.success)
        return fail(
          502,
          "portal_unreachable",
          "Could not find the Torch Labs launcher.",
        );
      return json(200, {
        success: true,
        launcherUrl: reply.data.launcherUrl,
        appKey: TORCH_APP_KEY,
      });
    }

    if (
      isPost &&
      ["/torch/session", "/torch/refresh", "/torch/logout"].includes(pathname)
    ) {
      if (isCrossSite(request))
        return fail(
          403,
          "cross_site_blocked",
          "Sign-in requests have to come from OpenSEO's own pages.",
        );

      if (pathname === "/torch/session") {
        // A web form can't send JSON, so asking for it keeps another site from posting a code here.
        if (
          !request.headers
            .get("content-type")
            ?.toLowerCase()
            .startsWith("application/json")
        ) {
          return fail(415, "json_required", "Send the code as JSON.");
        }
        const body = sessionBody.safeParse(
          await request.json().catch(() => null),
        );
        if (!body.success)
          return fail(400, "code_required", "A launch code is required.");
        const { status, data } = await callPortal(deps, "/token", {
          method: "POST",
          body: {
            clientId: TORCH_APP_KEY,
            code: body.data.code,
            ...(body.data.verifier ? { codeVerifier: body.data.verifier } : {}),
            // Which SDK kit this app is on, so the portal's update notice clears.
            sdk: TORCH_SDK_REPORT,
          },
        });
        return startSession(request, deps, status, data);
      }

      const token = readTorchToken(request.headers);
      if (pathname === "/torch/refresh") {
        if (!token) return fail(401, "sign_in_required", "Not signed in.");
        const { status, data } = await callPortal(deps, "/session/refresh", {
          method: "POST",
          body: {},
          token,
        });
        return startSession(request, deps, status, data);
      }

      // Logout: tell the portal first (it ends the sign-in for anyone holding a copy), then clear the cookie whatever it said.
      if (token) {
        await callPortal(deps, "/session/logout", {
          method: "POST",
          body: {},
          token,
        }).catch(() => null);
      }
      return json(
        200,
        { success: true },
        { "Set-Cookie": sessionCookie(request, "", 0) },
      );
    }
  } catch (error) {
    console.error("torch_portal request failed:", error);
    return fail(
      503,
      "portal_unreachable",
      "Could not reach the Torch Labs portal.",
    );
  }
  return null;
}
