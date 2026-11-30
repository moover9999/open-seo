# Plug-in app platform contract

Authoritative implementation: `backend/src/routes/v1/apps.js`, `backend/src/lib/platform-apps.js`,
`backend/src/lib/launch-tokens.js`. The SDK in `sdk/` is checked against it by
`backend/tests/sdk-contract.test.js`.

## Launch link

`POST /v1/apps/{key}/launch` (employee session) returns
`{ success, url, expiresIn: 60 }` where `url` = the app's `launchUrl` +
`#torch_code=tlc_...&torch_api=<API address>`. The code is single use, 60 s, bound to one app.

## Exchange

`POST {api}/v1/apps/token` JSON `{ clientId: <appKey>, code, codeVerifier?, clientSecret? }`

- `signIn: "pkce"` app (the default for new apps): **no secret and no Origin check**. The code was minted
  with a challenge, and `codeVerifier` must hash to it (see "PKCE" below).
- `signIn: "secret"` app, public: no secret; the request must carry a browser `Origin` listed in `allowedOrigins`.
- `signIn: "secret"` app, confidential: `clientSecret` required.
- Any code minted with a challenge needs its `codeVerifier`, whatever the sign-in mode. The code is spent
  by the attempt, right or wrong.

## PKCE (sign-in with no secret)

1. The app makes a `verifier`: 43 to 128 characters of `[A-Za-z0-9-._~]` (the SDK uses 32 random bytes,
   base64url, 43 characters), keeps it in the browser that is signing in (`sessionStorage`) and computes
   `challenge = base64url(SHA-256(verifier))` (43 characters, no padding). Method `S256` only
   (`GET /v1/apps/configuration` lists `codeChallengeMethods`).
2. It sends the person to `{launcherUrl}?launch=<appKey>&challenge=<challenge>` (add `&test=1&role=<role>`
   for the owner's Test open, which the app learns from `#torch_test=1&torch_role=<role>` in its address).
3. The launcher calls `POST {api}/v1/apps/{key}/launch` with `{ challenge, test?, role? }` and redirects to
   the returned `url` (`launchUrl#torch_code=...&torch_api=...`).
4. The app trades `{ clientId, code, codeVerifier }`. A launch **without** a challenge for a `pkce` app
   returns the app's plain address (`#torch_api=...`, plus the test hints) and no code: the app starts the
   sign-in itself. Errors: 400 `pkce_verifier_invalid`, `pkce_required`, `challenge_invalid`.

200: `{ success, token, tokenType: "Bearer", expiresIn: 600, user: {id,email,name,appRole,scopes?,employment?,org?}, roles: [...] }`

Errors (`{success:false, error, code}`): 400 `token_request_invalid`, `invalid_code`; 401
`invalid_client`, `client_secret_invalid`, `origin_required`, `origin_not_allowed`; 403
`app_not_approved`, `no_access`, `employee_inactive`, `employee_not_found`.

## Token (JWT, alg EdDSA / Ed25519, header has `kid`)

```json
{ "iss": "https://hr.trytorchlabs.com", "aud": "<appKey>", "sub": "<employee id>",
  "email": "ada@example.com", "name": "Ada Lovelace", "appRole": "finance",
  "roles": ["approver", "user"], "auth_time": 1760000000,
  "scp": ["employment:read"], "employment": { "joinDate": "2026-09-01", "tenureDays": 77, "employmentType": "employee", "probation": { "status": "on_probation", "endDate": "2027-03-01", "daysLeft": 104 } },
  "iat": 1760000100, "exp": 1760000700, "jti": "<uuid>" }
```

Verify with the key from `GET {api}/v1/apps/jwks.json` (also `/.well-known/jwks.json`):
`{ keys: [{ kty:"OKP", crv:"Ed25519", x, kid, use:"sig", alg:"EdDSA" }] }`. Reject if the signature
fails, `exp` passed, `aud` != your app key, or `iss` != the HR API address. Never accept another
`alg`.

`scp`, `employment` and `org` appear only when the app asked for the scope (`employment:read`, `org:read`), an admin approved
it (these two automatically) and the person agreed. Other scopes are never in the token.

## HR data scopes

Manifest `scopes`: list (max 8) of `employment:read | org:read | schedule:read | leave:read | directory:read | team:read`
(`profile` is always included and is not listed). Low-risk (`employment:read`, `org:read`) are granted when asked; `schedule:read` and
`leave:read` need an admin; `directory:read` and `team:read` a super admin. A scope reaches the app only when asked for **and**
approved **and** agreed to by the person (withdrawn: gone within one token's life, and at once for the endpoints below).
Endpoints (Bearer app token, 120 calls a minute per app and person, JSON `{ success, ... }`):

- `GET {api}/v1/apps/me` -> `{ user, roles, scopes, employment?, org? }` (no scope needed; returns what the granted scopes allow)
- `GET {api}/v1/apps/me/schedule` (`schedule:read`) -> `{ today, week: [{ date, status, shifts, holiday }] }` (7 days)
- `GET {api}/v1/apps/me/leave` (`leave:read`) -> `{ year, balances: [{ type, entitled, used, adjusted, remaining }], requests: [{ type, halfDay, from, to, days, status }] }`
- `GET {api}/v1/apps/directory?q=&limit=&offset=` (`directory:read`) -> `{ people: [{ name, email, department, jobTitle }] }`
- `GET {api}/v1/apps/team` (`team:read`) -> `{ reports: [{ name, email, department, joinDate, tenureDays, employmentType, probation, onLeaveToday }] }`

403 codes: `scope_not_requested`, `scope_not_granted`, `scope_not_consented`. The app must carry on without the data.
`GET {api}/v1/apps/scopes` lists them with wording and risk.

## Session checks

- `GET {api}/v1/apps/session` (Bearer app token) -> `{ active, user, roles, expiresAt }` with the
  person's roles **right now**. 401 for a bad/expired token; 403 `no_access` / `app_not_approved` /
  `employee_inactive` when access has gone.
- `POST {api}/v1/apps/session/refresh` (Bearer app token) -> same shape as the exchange, new token,
  same `auth_time`. 401 `session_too_old` once `auth_time` is older than the HR session length.
  401 `session_revoked` when the person (or an admin) signed out of the app after this token was issued: the same
  answer comes from `GET /session` and the HR data endpoints. The token's `gen` claim is opaque; ignore it.
- `POST {api}/v1/apps/session/logout` (Bearer app token, optional body `{ "everywhere": true }`) -> `{ success, scope }`.
  Ends this sign-in (the token's `cid` chain, copies included); `everywhere` ends all of the person's sign-ins to the
  app. The `cid` and `gen` claims are opaque; ignore them. The browser SDK's `logout()` and the server packages' `/logout` call it.

## Discovery

`GET {api}/v1/apps/configuration` -> `{ issuer, jwksUri, tokenEndpoint, sessionEndpoint,
refreshEndpoint, launcherUrl, launchCodeTtlSeconds, tokenTtlSeconds, algorithm }`.
`launcherUrl` + `?launch=<appKey>` re-opens an app without a click (used when a sign-in ends).

## Manifest

`key` `^[a-z][a-z0-9_]{2,39}$` (not a built-in key); `title` 1-60; `description` <=200; `category`
<=40; `launchUrl` https (http only on localhost/127.0.0.1/*.localhost/*.test), no credentials, no
fragment; `allowedOrigins` <=10 origins under the same rule, launch origin always included;
`access` (optional request, grants nothing) list of <=5 `{subjectType: everyone|role, subject?, appRole?}`; `clientType` `public|confidential`; `signIn` `secret|pkce` (default `secret` when absent; `pkce` cannot go back to `secret`); `scopes` <=8 HR data scopes (optional; see below); `roles` <=20 of `^[a-z][a-z0-9_]{1,29}$` except `user`.
Validate with `torch-app validate` or `@torchlabs/app-sdk/manifest`.

## Statuses

`pending` (new, or moved/changed roles) -> `approved` (admin) -> `suspended` / `rejected` (admin).
Only `approved` apps can be launched or exchanged, and only they get browser (CORS) access when the
API pins one origin.

## Automated verification

`POST {api}/v1/apps/{key}/verify[?wait=true]` (owner) runs `backend/src/lib/app-verifier.js` against the
live app. `GET .../verifications` lists runs; `GET .../verifications/{id}` returns
`{ report: { verdict: "passed"|"failed", url, summary: {blockers,warnings,passed,skipped},
autoSuspend, unreachable, checks: [{ id, category, title, severity, status: "pass"|"fail"|"warn"|"skip",
message, why?, fix?, evidence? }] } }`.

Manifest `verification`: `{ protectedPaths: ["/api/me"], roleRoutes: [{path, role}], healthPath? }`, GET
paths starting with "/" (max 10 / 5). Required (`protectedPaths`) for `clientType: "confidential"`.

Outcomes: any `fail` rejects (status `rejected`, `reviewedBy: "verifier"`); a pass moves a verifier-rejected
or pending app to `pending` (or `approved` when the install sets PLATFORM_AUTO_APPROVE). Approving needs
`verificationStatus: "passed"` unless a super admin passes `force: true`. Nightly, an approved app with a
`fail` flagged `autoSuspend`, or unreachable three runs in a row, is suspended.

Local equivalent: `torch-app verify [--url <app>] [--mock-api <mock>] [--json]`.
