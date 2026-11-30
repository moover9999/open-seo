---
name: torch-app-builder
description: Use when building a NEW internal app, or changing an EXISTING one, so that it signs people in through the Torch Labs HR portal and uses the portal's roles instead of its own login. Covers choosing static vs server, the torch.app.json manifest, the vendored SDK in .torch/, role checks, retrofitting an app that already has its own login or a strict Content-Security-Policy, testing against the local mock HR system, passing the automated verification, and registering the app for submission.
---

# Torch App Builder

Make an internal app use **Torch Labs HR sign-in and roles**. The app builds no login page, no user
table and no permission screen: the portal says who is here and which roles they hold. This file is
the procedure. The full reference is `references/guide.md`; the exact protocol is
`references/platform-contract.md`.

## Ground rules (read first)

1. **Never build auth.** No passwords, no user table, no token signing, no `isAdmin` column. Identity
   and roles come in the signed token. An existing login may stay as a fallback, but is never extended.
2. **Never use or ask for an employee's HR session token** (`torch_employee_session` in the portal's
   storage), an admin token, `ADMIN_PASSWORD`, or an HR service key (`tl_agent_...`). The app only ever
   holds **its own** token from the launch-code exchange.
3. **Roles are checked on the server.** Hiding a button is a courtesy. Every route that must be
   restricted gets a server-side role check. If the app can spend money or change data, it needs its
   own role (for example `operator`); being allowed to open the app is not enough.
4. **A client secret never goes in browser code, git, logs or chat.** New apps (`"signIn": "pkce"`, the
   default) have no secret at all. An older app (`"signIn": "secret"`) is shown one once at registration and
   keeps it only in the server's environment as `TORCH_CLIENT_SECRET`.
5. **You cannot approve your own app.** Registering starts automatic checks; an admin then decides who
   may open it. Do not look for a way around either.
6. **Do not invent endpoints, scopes or SDK functions.** If something is not in `references/`, it does
   not exist yet; say so.
7. **Do not push, merge, deploy or set secrets** unless the human told you to. Work on a branch and
   hand back.

## Where the SDK is

Everything the app needs is vendored in the project under **`.torch/`** (zero dependencies):

| Path | Use |
|---|---|
| `.torch/src/browser.js` | the browser client. A plain page does NOT copy it: it imports it from the portal's hosted address (`https://<portal>/sdk/v1/torch.js`), which updates itself, and the templates do that. Copy it into the project only when the project has a bundler or must run offline. |
| `.torch/src/server.js` | Node server: `createTorchApp`, `middleware()`, `requireRole()`, `routes()` |
| `.torch/src/mock.js` | `startMockHrm`, a local stand-in for the HR system |
| `.torch/bin/torch-app.js` | CLI: `validate`, `mock`, `verify`, `start`, `ship`, `register`, `status` |
| `.torch/go/torchapp/` | Go package for Go servers. Copy into `internal/torchapp`. |

`.torch/` has its own `package.json` with `"type": "module"`, so it also works inside a CommonJS
project: load it with `await import('./.torch/src/server.js')`.

If `.torch/` is missing, get the kit: `mkdir -p /tmp/torch-kit && curl -fsSL <PORTAL>/sdk/torch-app-kit.tar.gz | tar xz -C /tmp/torch-kit`,
then `node /tmp/torch-kit/sdk/bin/torch-app.js adopt --dir .` (needs `--key`, `--title`, `--url`).

## Step 1: new app or existing app?

- **New:** `node <kit>/sdk/bin/create-torch-app.js <folder> --template static|express --key <key> --title "<Title>" --url <https address>`.
  It writes a working project that already signs people in, with `.torch/`, `AGENTS.md` and this skill. Go to Step 3.
- **Existing:** run `torch-app adopt` in the project root (see above), then Step 2.

Pick the shape:

| The app... | Use | `clientType` |
|---|---|---|
| is a static site / SPA, or calls only third-party APIs | browser SDK | `public` |
| has a server, a database, or secrets | server SDK; the page runs in `serverUrl` mode | `confidential` |
| has a server in Go | `.torch/go/torchapp` | `confidential` |
| has a server in another language | verify the token yourself (see "Other languages") | `confidential` |

Prefer `confidential` whenever there is a server: the page then holds no token at all.

Decide the **roles** beyond the built-in `user` (which everyone who may open the app holds): only
roles that change what a person can do (`approver`, `operator`, `admin`). Never one role per person.

## Step 2: retrofit an existing app

1. **Map it first, change nothing yet.** Find: the stack, how it serves the page, its existing auth
   (cookie, password, none), every route that reads or changes data, and any Content-Security-Policy.
2. **Decide the protected paths.** Pick one GET route that needs only "signed in" (add a tiny
   `GET /api/me` that returns the caller's name and roles if none exists) and, for each dangerous area,
   one GET route that needs a role. These go in `torch.app.json` under `verification`.
3. **Add HR sign-in next to the existing login, not instead of it.** Keep the old login working. HR sign-in
   must be **additive and switchable**: an app with `"signIn": "secret"` keeps it **off unless
   `TORCH_CLIENT_SECRET` is set**, so shipping the change alters nothing until configured; an app with
   `"signIn": "pkce"` has no secret to gate on, so add `TORCH_PORTAL_SIGNIN=off` (on by default) as a switch.
   Either way every existing test of the old login must still pass.
4. **Gate by role.** The code that previously asked "is there a login session?" now asks "login session
   OR a verified HR token holding the required role". Anything that spends money, deletes data or holds
   keys needs the specific role, not just `user`.
5. **Strict CSP.** If the page's CSP allows only inline scripts and same-origin requests, you cannot load
   the SDK from another origin or call the portal from the browser. Use `confidential` + `serverUrl`
   mode: the page posts the launch code (from the `#torch_code=` fragment) to your own server at
   `/torch/session`, which does the exchange. Read the fragment before any hash router starts and
   restore the router's own hash afterwards. Do not loosen the CSP.
6. **Worked example:** `references/example-go-retrofit.md` (a Go control panel behind a strict CSP).

## Step 3: wire it in

**Browser**

```js
// Plain pages load the SDK from the portal's hosted address, so it updates itself. Do not vendor a copy.
import { Torch } from 'https://<portal>/sdk/v1/torch.js';
const me = await Torch.init({ appKey: '<key>' /*, serverUrl: '/torch' for a server app */ });
if (!me) { /* the visitor is being sent to the launcher; render nothing */ }
else { Torch.user.name; Torch.roles; Torch.can('<role>'); await Torch.fetch('/api/x'); }
```

**Node server**

```js
const torch = createTorchApp({ appKey: '<key>' });            // a pkce app needs nothing from the environment
                                                              // (an older secret app also reads TORCH_CLIENT_SECRET)
app.use('/torch', torch.routes());                            // needed by serverUrl mode
app.get('/api/me', torch.middleware(), (req, res) => res.json(req.torch.user));
app.post('/api/things', torch.middleware({ checkSession: true }), torch.requireRole('<role>'), handler);
```

`req.torch` is `{ user, roles, can(role), scopes, hasScope(scope), me(), schedule(), leave(), directory(), team(), token, claims }`. Use `checkSession: true` on routes that
move money or delete data: it asks the portal each time, so removed access takes effect at once.

**HR data (only if the app needs it).** Put the scope names in `torch.app.json` `scopes` (`torch-app scopes` lists them):
`employment:read` and `org:read` are approved automatically and arrive with the sign-in (`Torch.user.employment`, `Torch.user.org`);
`schedule:read`, `leave:read` (an admin) and `directory:read`, `team:read` (a super admin) are read fresh with `Torch.schedule()`,
`Torch.leave()`, `Torch.directory({ q })`, `Torch.team()` in the browser, or `req.torch.leave()` etc. on the server (guard routes with
`torch.requireScope('leave:read')`). Ask for the least you need. A scope can be missing (not approved yet, or the person said no),
so check `Torch.hasScope('<scope>')` first, catch errors with `.code` `scope_not_granted` / `scope_not_consented`, and keep the app
usable without the data. Do not store or log HR data longer than the feature needs. `torch-app mock --withhold leave:read` lets you
test the missing-scope path.

**Go server:** `torchapp.New(...)`, `app.Routes()` at `/torch/` (it passes the browser's verifier on, so no
secret is needed for a `pkce` app; `ExchangeWithVerifier` if you trade the code yourself),
`app.Require(handler, "<role>")`, `torchapp.From(r)` (with `who.HasScope("x")`, `who.Employment`, `who.Org`, `app.RequireScope(handler, "x")`, `app.Leave(ctx, token)`). See the package comments and `references/example-go-retrofit.md`.

**Other languages:** fetch `GET <API>/v1/apps/jwks.json`, verify the `EdDSA` (Ed25519) JWT, require
`aud == appKey`, `iss == <API>` and `exp` in the future; never accept another `alg`. Trade the launch
code yourself with `POST <API>/v1/apps/token {clientId, code, codeVerifier}` (add `clientSecret` for an
older `secret` app); the contract describes the verifier. Claims are in the contract.
For routes that must react to a removed role at once (admin routes), also call `GET <API>/v1/apps/session` with
the token and check the roles in its answer: that is what `checkSession: true` does in Node. Python: `references/example-python.md`.

## Step 4: test it

Test against the mock HR system. It signs real tokens and applies the real rules.

- `npm run dev` (templates) or `node .torch/bin/torch-app.js mock --manifest torch.app.json` then open the
  printed `/mock/launch?app=<key>` link and sign in as **each** mock person: one with only `user`, one with
  each role you defined, one with `noAccess`.
- Confirm: someone without the role gets **403** from every restricted route (call the route with `curl`,
  not only through the page); with no sign-in you get **401**; a reload keeps you signed in; the address
  bar no longer shows `#torch_code`.
- Run the app's own tests too. Do not claim it works until a role-gated route allowed one mock person
  and refused another.

## Step 5: verify like the portal will

The portal checks every app automatically and **rejects it with a report if it fails**, then re-checks
approved apps every night and suspends one that becomes unsafe. Run the same checks first:

```bash
node .torch/bin/torch-app.js verify --url http://127.0.0.1:<port>/ --mock-api http://127.0.0.1:4010
```

(`npm run verify` in scaffolded projects.) It must print `Verification PASSED` and exit 0. Fix every
`FAIL`; read every `WARN`. Without `--mock-api` the token checks are skipped, which is **not** a pass.
The checker sends only GET requests, so protected paths and role routes must be safe GET routes that
return 2xx for a signed-in person. Never "fix" a check by weakening the app (removing a path from
`protectedPaths`, accepting unsigned tokens). The checks mirror real attacks. Every check id and its
fix is in `references/guide.md#every-check`.

## Step 6: submit (a paired project ships; otherwise the human registers)

**If `.torch-pairing.json` exists** (the person used the Build an app page and `torch-app start` ran), the app is
already registered as a draft (an app with `"signIn": "secret"` also has its secret in `.env.local`). Never
print, commit or paste either file.

1. The human deploys the app at the manifest's `launchUrl` (**public internet**) and, for a server app, copies
   `TORCH_CLIENT_SECRET` (from `.env.local`, secret apps only; a `pkce` app has nothing to copy) into the
   server's environment. Make sure
   `launchUrl` in `torch.app.json` is the real address (`ship` refuses a placeholder such as `example.com`).
2. When they say "deployed", run `node .torch/bin/torch-app.js ship`. It saves the final manifest, makes the
   portal check the live app, waits and prints the result. Fix every FAIL it lists, redeploy if needed, ship again.
3. Once it passes, an admin gives people access (**App access -> Plug-in apps -> Who can open**), or the portal
   already made it live for the human alone (and asked an admin to open it up as the human requested).
   `ship` has already told the admins if it is waiting, and prints who can open it. `torch-app status` shows
   where it stands.
4. If the task you were given says the human **let you deploy**, follow that deploy step exactly (push only your own
   branch, use only the host tooling the human's setup gives you, never touch other apps, ask when unclear).
   Without that instruction you never push or deploy.

**Otherwise (no pairing), the human does this:**

1. Deploy the app at the manifest's `launchUrl` (**public internet**; localhost or a VPN-only host
   cannot be verified). A server app with `"signIn": "secret"` sets `TORCH_CLIENT_SECRET` and `TORCH_API_URL` in its environment; a `pkce` app sets nothing.
2. In the portal: **Developer console -> Register an app** (paste the fields from `torch.app.json`), or
   `torch-app register` with the person's own `TORCH_EMAIL` and `TORCH_TOKEN`. Do not fetch or store those
   credentials. Without the Developer Console app an admin must turn it on (App access).
3. If the app is confidential, the **client secret appears once**. It goes into the server's environment,
   never into chat or git.
4. The portal checks the live app within a minute and emails the result. Failures come back as a report
   (what was seen, why it matters, how to fix it): fix, deploy, press **Run the checks again**.
5. Once it passes, an admin gives people access (**App access -> Plug-in apps -> Who can open**), including
   any role such as `operator`. Then it appears in their launcher.

## Changing an app that is already registered

- Changing `launchUrl`, `allowedOrigins` or the set of role keys sends an approved app back to *pending* and
  re-runs the checks; warn the human first. Title, description, category, tagline, icon and color do not.
- Removing a role: first move people off it in *Who can open*.
- `key` and `clientType` cannot change; register a new app instead.
- Lost secret: rotate it in the Developer console (the old one keeps working for 15 minutes so you can deploy the new one; the human can switch it off sooner).
- Optional tile look in `torch.app.json`: `tagline` (max 80), `icon` and `color` (see the guide for the allowed values). Changing them never re-runs the checks.

## Failure guide

| You see | Meaning and fix |
|---|---|
| `invalid_code` | Code used, over a minute old, or the page reloaded with the old `#torch_code`. Open from the launcher again. |
| `origin_not_allowed` | The page's origin is not in `allowedOrigins`. |
| `origin_required` | A *public* app's exchange was called with no browser origin. Make it `confidential`. |
| `client_secret_invalid` | Wrong or rotated secret. |
| `app_not_approved` / `no_access` | Not approved yet / the person holds no grant. Both are admin actions. |
| `token_wrong_issuer` | `TORCH_API_URL` differs from the portal's `PUBLIC_API_URL`. Use the same address. |
| `session_too_old` | The original sign-in is past the session length; the person returns via the launcher. |
| `scope_not_requested` / `scope_not_granted` / `scope_not_consented` | HR data the app read without the scope in `scopes` / before an admin approved it / before the person agreed. Not an error to fix in production: check `hasScope` and carry on without it. |
| `net.public_address` | The app is not on the public internet. |
| `sdk.integration` | The launch page never calls `Torch.init` or reads `torch_code`. |
| `secret.*` | A secret or HR credential reached browser code. Remove it, rotate it, never commit it. |
| `auth.rejects_*` | The server is not verifying tokens properly. Use the middleware / `Require`. |
| `auth.accepts_valid` | Server misconfigured: wrong `TORCH_API_URL` or app key, or it cannot reach `/v1/apps/jwks.json`. |
