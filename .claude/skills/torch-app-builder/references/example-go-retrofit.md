# Worked example: retrofitting a Go control panel behind a strict CSP

A real internal tool (a Go panel that watches Hetzner/OVH stock and **creates servers**, holding API
keys) moved onto portal sign-in. Useful whenever an existing app has its own login, a non-Node
server, or a Content-Security-Policy that allows only inline scripts and same-origin requests.

What was done, and why:

1. **Package, not a rewrite.** `.torch/go/torchapp` was copied to `internal/torchapp` (standard library only).
   It verifies the portal's tokens (EdDSA, audience, issuer, expiry, pinned algorithm), trades launch codes
   and keeps the session in an `HttpOnly` cookie.
2. **Off until configured.** HR sign-in is enabled only when `TORCH_CLIENT_SECRET` is set. Deploying the code
   changed nothing by itself. `TORCH_APP_KEY` and `TORCH_API_URL` are optional overrides.
3. **Password login kept.** Every `/api/*` route that was behind the password became "password session OR a
   verified portal token holding `operator`".
4. **A role for the dangerous thing.** The manifest declares `operator`. Holding only the baseline `user` role
   is refused with a message that names the missing role, because the panel spends money.
5. **Two verification paths.** `GET /api/me` (any signed-in person; returns name, roles and whether they are an
   operator) is the protected path; `GET /api/state` is the role route (`operator`); `/healthz` is the health path.
6. **The CSP stayed strict.** The page cannot load the SDK from another origin or call the portal, so it does
   the small part itself: read `#torch_code` from the fragment, `POST /torch/session` to its own server (which
   does the exchange with the client secret), then restore the router's `#/` hash *before* the hash router
   starts. A "Sign in with Torch Labs HR" button goes to `<launcherUrl>?launch=<appKey>`, found through
   `GET /torch/config`.
7. **Cross-site protection kept.** The panel already rejected cross-origin non-GET requests and required a JSON
   content type; the new `/torch/*` routes sit behind the same middleware, and a test proves a cross-origin
   `POST /torch/session` is refused.
8. **Tests.** Package tests against a fake portal (forged, expired, wrong audience, wrong issuer, `alg: none`,
   tampered claims, key rotation, unreachable portal); panel tests proving off-by-default, operator-only,
   password login unchanged, every state-changing route gated; and `torch-app verify` against the mock portal
   (31 checks, 0 problems).

Manifest used:

```json
{
  "key": "hetzner_sniper",
  "title": "Hetzner Sniper",
  "category": "Engineering",
  "launchUrl": "https://sniper.example.com/",
  "clientType": "confidential",
  "roles": [{ "key": "operator", "label": "Operator", "description": "Can configure and run tasks" }],
  "verification": {
    "protectedPaths": ["/api/me"],
    "roleRoutes": [{ "path": "/api/state", "role": "operator" }],
    "healthPath": "/healthz"
  }
}
```
