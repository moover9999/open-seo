# Building plug-in apps on the HR system

You can build an internal tool and have **sign-in, people, and roles come from the HR system**. You
write no login page, no user table and no permission screen. People open your app from the HR
launcher and arrive already identified, holding the roles an admin gave them.

This guide is for staff who build internal tools, and for the AI agents they work with.

**Fastest way:** open the portal's **Build an app** page (`/build-an-app.html`). Fill in four boxes,
copy the generated prompt into your AI agent, and it scaffolds or retrofits the app, tests it and
runs the same automatic checks the portal will run. Then you submit it in the Developer console.
Everything below is the detail behind that page.

## The idea in one minute

```
 launcher            HR system                        your app
    |  click "CRM Lite"  |                                |
    |------------------->| checks the person may open it  |
    |                    | mints a one-time code (60 s)   |
    |<-------------------|                                |
    |  redirect to  https://crm.example.com/#torch_code=...
    |------------------------------------------------------>
    |                    |  POST /v1/apps/token {code}    |
    |                    |<-------------------------------|
    |                    |  signed token: who, which roles|
    |                    |------------------------------->|
```

- The **code** travels in the `#fragment`, so it is never sent to a server or written to a proxy log.
  It works once, for one app, for about a minute.
- The **token** is signed by the HR system (Ed25519). Your app checks it against the public key at
  `/v1/apps/jwks.json`, so it needs no shared secret just to know who is calling. It lasts 10
  minutes and renews itself.
- Your app **never sees the person's HR session token**, which opens the whole HR API. It sees only
  its own token, good for your app and nothing else.
- **Who may open the app, and with which roles, is decided in the HR admin panel**, not in your code.

## For AI agents: the kit

Everything an agent needs is published with the portal, so it works from any machine and any repo:

| File | What it is |
|---|---|
| `/sdk/llms.txt` | One index of everything below (the convention agents look for). |
| `/sdk/torch-app-kit.tar.gz` | The kit: the SDK, templates, mock portal, CLI, Go package and the agent skill. No npm install of ours. |
| `/sdk/prompts/start.md` | The short prompt the Build an app page gives you: a one-time pairing code and two commands. |
| `/sdk/prompts/new-app.md`, `/sdk/prompts/existing-app.md` | The long prompts (no pairing code; you register by hand). `paired-new-app.md` and `paired-existing-app.md` are what `torch-app start` prints as the agent's task. |
| `/sdk/AGENTS.md` | Drop-in rules for an app's repository. |
| `/sdk/guide.md`, `/sdk/contract.md` | This guide and the exact protocol. |

The kit puts three things into a project, for people and agents alike:

- **`.torch/`**: the SDK, vendored (zero dependencies; has its own `package.json` with `"type": "module"`,
  so it also loads from a CommonJS project with `await import('./.torch/src/server.js')`).
- **`AGENTS.md` and `CLAUDE.md`**: the rules (never build auth, never use the portal's session, check
  roles on the server, keep the secret on the server, do not push or deploy unasked). Existing files
  keep their own content; only a marked block is added or refreshed.
- **`.claude/skills/torch-app-builder/`**: the procedure, with this guide and the protocol in `references/`
  and a worked retrofit example.

### Pairing: the short way in

On the Build an app page, **Create my app and get the prompt** registers nothing yet; it records what you
typed and gives you a **one-time pairing code** inside a short prompt. Your agent then runs:

```bash
mkdir -p /tmp/torch-kit && curl -fsSL <portal>/sdk/torch-app-kit.tar.gz | tar xz -C /tmp/torch-kit
node /tmp/torch-kit/sdk/bin/torch-app.js start --api <api> --code tl_pair_...
```

`start` looks at what the code sets up (without using it), scaffolds a new project or adopts the existing
one, then **uses the code once**: the portal registers the app as a draft (no checks run yet, so an
undeployed app is not rejected), and `start` stores

- the **client secret** in `.env.local` (git-ignored, mode 0600; never printed), together with `TORCH_APP_KEY`
  and `TORCH_API_URL`;
- a **pairing credential** in `.torch-pairing.json` (git-ignored). It can only act on this one app: look at its
  status, report a local `verify`, ship it, and nudge the admins. It expires after 7 days and the developer
  can disconnect it from the Build an app page;

and prints the agent's task (`prompts/paired-*.md`). When the human has deployed the app and says
"deployed", the agent runs `node .torch/bin/torch-app.js ship`: it sends the final `torch.app.json`, the
portal starts its checks against the live address, `ship` waits for the result and prints it (what failed,
how to fix it, what happens next), and tells the admins when the app passed and is waiting. A `verify` run
in a paired project also reports its verdict, so the page can tick "local checks passed" by itself.

The code works once and expires after 24 hours; a new code replaces the old one. Pairing never approves
anything by itself: the portal still runs every check, and an admin still decides who may open the app
(unless a super admin chose "approve it at once, for its builder only" in Settings, which makes a passing app live for its
owner only).

Two more choices on the Build an app page ride along in the draft:

- **Who should be able to open it?** *Just me* or *Everyone*. It becomes the manifest's `access` request,
  never a grant. After `ship` passes, the page, `torch-app ship` and `torch-app status` say who can open the
  app now and what is still waiting for an admin.
- **Who puts it online?** The default is the human: the agent commits and never pushes. Choosing *Let my agent
  do it too* (a **new** app with **no secret** only; the portal ignores it otherwise) lets the agent push its own
  branch (never `main`), create or update the app on the team's host (Coolify, Openship or other) with the tools
  the human's own setup gives it, deploy it, put the live address in `torch.app.json` and run `ship` itself.
  It must not create accounts, pay for anything, change DNS it was not told about, or touch other apps, and it
  asks when something is unclear. `PLATFORM_DEPLOY_NOTES` tells it where apps live. If the agent has no deploy
  tooling it stops and hands back as usual.

Two more ways in:

```bash
mkdir -p /tmp/torch-kit && curl -fsSL <portal>/sdk/torch-app-kit.tar.gz | tar xz -C /tmp/torch-kit

# a NEW app
node /tmp/torch-kit/sdk/bin/create-torch-app.js lead-tracker --template static --key lead_tracker --title "Lead Tracker" --url https://lead-tracker.example.com

# an EXISTING app: run in its root; never overwrites the project's own files
node /tmp/torch-kit/sdk/bin/torch-app.js adopt --dir . --key old_tool --title "Old Tool" --url https://old.example.com --type confidential
```

An existing app keeps its current login and gets portal sign-in **next to** it, switched on only when
`TORCH_CLIENT_SECRET` is set. Anything dangerous (spending money, deleting data, holding keys) gets its
own role. See the skill's "retrofit" section and
[`sdk/examples/hetzner-sniper`](../../sdk/examples/hetzner-sniper) for a worked case behind a strict
Content-Security-Policy.

## Quick start

```bash
node /tmp/torch-kit/sdk/bin/create-torch-app.js lead-tracker                      # static site, runs in the browser
node /tmp/torch-kit/sdk/bin/create-torch-app.js ledger-sync --template express    # Node server with role-guarded routes
cd lead-tracker
npm run dev                                            # local stand-in for the HR system + your app
```

`npm run dev` opens a **mock HR system**. Visit the `/mock/launch?app=<key>` link it prints, pick a
person (each has different roles) and you land in your app exactly as the real launcher would send
you. Nothing about the mock needs network access or admin approval.

When it works locally:

1. `npm run validate` checks `torch.app.json` against the HR system's rules.
2. Deploy your app at the `launchUrl` in the manifest.
3. `npm run verify` runs the same automated checks the HR system will run (see
   [Automated verification](#automated-verification)). Fix anything it lists.
4. Register it in the portal's **Developer console** (or `torch-app register`). You get a
   **client secret once** if it has a server. The HR system checks the live app within a minute and
   either rejects it with a report of what to fix, or passes it.
5. An admin chooses who can open it (**Admin → App access → Plug-in apps**).

## The manifest (`torch.app.json`)

```json
{
  "key": "crm_lite",
  "title": "CRM Lite",
  "description": "Track leads and follow-ups",
  "tagline": "Every lead in one place",
  "category": "Sales",
  "icon": "chart",
  "color": "sales",
  "launchUrl": "https://crm-lite.example.com/",
  "allowedOrigins": ["https://staging.crm-lite.example.com"],
  "clientType": "public",
  "signIn": "pkce",
  "scopes": ["employment:read"],
  "roles": [
    { "key": "approver", "label": "Approver", "description": "Can approve discounts" }
  ]
}
```

| Field | Rules |
|---|---|
| `key` | 3-40 chars, `a-z 0-9 _`, starts with a letter. Permanent. Cannot reuse a built-in app's key. |
| `title`, `description`, `category` | What the launcher shows. Title is required (max 60). |
| `tagline`, `icon`, `color` | Optional look of the launcher tile. `tagline`: a short line under the name (max 80; shown instead of `description` when set). `icon`: `app`, `chart`, `server`, `users`, `clock`, `calendar`, `wallet`, `tag`, `chat`, `shield`, `box` or `code` (default: the first letter of the title). `color`: `default`, `core`, `sales`, `marketing`, `finance`, `operations`, `hr` or `customer` (default: from `category`). Changing them never re-runs the checks. |
| `launchUrl` | Where people are sent. `https` only (`http` is allowed for `localhost` while building). No credentials, no `#fragment`. |
| `allowedOrigins` | Every address your page runs on (max 10). The launch URL's origin is always included. |
| `clientType` | `public`: runs in a browser only. `confidential`: has a server that checks the portal's sign-ins itself. Cannot be changed later. |
| `signIn` | How the app proves it is the app. `pkce` (**the default for new apps**): no secret at all; see [Signing in](#signing-in-with-no-secret-pkce). `secret` (what an app registered without this field gets): a server holds a **client secret**, a browser-only page is recognised by its origin. An app can move from `secret` to `pkce` (it drops the secret at once); it cannot move back. |
| `access` | Optional. Who you would **like** to be able to open the app once an admin agrees: a list (max 5) of `{ "subjectType": "everyone" }` or `{ "subjectType": "role", "subject": "finance", "appRole": "approver" }` (`appRole` defaults to `user`, or one of your declared roles). It **grants nothing**: the admin screen shows it ("Asked for: Everyone") and offers one click to grant exactly that. Individual people are chosen by an admin. Changing it never re-runs the checks or sends an approved app back for approval. |
| `scopes` | Optional. The HR data your app would like to read about the person using it (max 8): `employment:read`, `org:read`, `schedule:read`, `leave:read`, `directory:read`, `team:read`. Low-risk ones are approved at once; the rest wait for an admin. See [HR data scopes](#hr-data-scopes). Changing them never re-runs the checks or sends an approved app back for approval. |
| `roles` | Roles your app defines, on top of the built-in `user` that everyone who may open the app holds. Max 20; keys `a-z 0-9 _`. |

**Choosing a client type.** If your app has a server, make it `confidential`: the server trades the
code and keeps the session in an `HttpOnly` cookie, so the page never holds a token at all. A static
site is `public`. Neither needs a secret any more: that is what `signIn: "pkce"` is for.

### Signing in with no secret (PKCE)

An app with `signIn: "pkce"` has no client secret, so there is nothing to copy to a server, hide, leak or
rotate, and no environment variables to set (the SDK knows the app key from your code and defaults to the
production portal). The SDK does this for you; this is what happens:

1. The app finds nobody signed in. The browser makes a random **verifier** (43 URL-safe characters) and
   keeps it in `sessionStorage`. It sends the launcher only the **challenge**, the base64url SHA-256 of it:
   `<launcher>?launch=<appKey>&challenge=<challenge>`.
2. The launcher is the portal's sign-in page (`authorize.html`; its address is `launcherUrl` in
   `/v1/apps/configuration`, so never hard-code it). If the person is not signed in to the portal it signs
   them in right there, the first time they open the app it says what the app receives (name, email, roles),
   then it checks they may open the app and mints a one-time code stored **with that challenge**, and sends
   them back to the app with the code after the `#`. Both hops replace the page in history, so the Back
   button never returns into a sign-in.
3. The page trades the code with the verifier: directly (`POST /v1/apps/token {clientId, code, codeVerifier}`)
   or, in server mode, by posting `{code, verifier}` to your server's `/torch/session`, which forwards it.
   The portal checks the verifier hashes to the challenge. Wrong or missing: refused, and the code is spent.

So a leaked code (a shared screen, a log, a link forwarded to someone) is useless without the verifier,
which never left the browser that began the sign-in. It also stops "login CSRF", where someone gets you to
finish *their* sign-in. Opening a `pkce` app from the launcher goes to the app's address with no code (after
checking access), and the app starts the sign-in itself; the owner's **Test open** rides along as
`torch_test` / `torch_role` hints that the SDK passes to the launcher. A page that keeps failing to sign in
stops after three tries in a minute instead of bouncing forever.

Writing your own client (no SDK)? Follow the steps above and see `contract.md`. An app that still uses a
secret (`signIn: "secret"`) can also send a challenge; once a code has one, the verifier is required too.

### The `verification` block

If your app has a server, tell the checker which paths to call. Every request it sends is a
**GET**; it never changes anything.

```json
"verification": {
  "protectedPaths": ["/api/me"],
  "roleRoutes": [{ "path": "/api/admin/secret", "role": "admin" }],
  "healthPath": "/healthz"
}
```

| Field | Meaning |
|---|---|
| `protectedPaths` | GET paths that need a signed-in person and answer 2xx for one (max 10). **Required when `clientType` is `confidential`.** |
| `roleRoutes` | GET paths that need a role (max 5). The checker proves a person without the role is refused and a person with it is let in. The role must be declared in `roles`. |
| `healthPath` | A GET path that answers 2xx with no sign-in, so a night-time outage can be told apart from a bug. |

Editing the manifest later (`PATCH`, or the console) keeps approval, **except** if you change
`launchUrl`, `allowedOrigins` or the set of role keys. Those put an approved app back to *pending*
and run the checks again. Changing the `verification` block or anything else the checks look at
also re-runs them.

## Using the SDK

### A static site (browser only)

```html
<script type="module">
  import { Torch } from './torch.js';   // or, better, the managed copy that updates itself: https://tl-hrportal.netlify.app/sdk/v1/torch.js
  const me = await Torch.init({ appKey: 'crm_lite' });   // signs in, or sends the visitor to the launcher
  if (me) {
    greet(Torch.user.name);
    if (Torch.can('approver')) showApproveButtons();
    const leads = await (await Torch.fetch('https://api.example.com/leads')).json();
  }
</script>
```

**SDK versions.** Load `https://<portal>/sdk/v1/torch.js`. Version 1 only ever receives changes that keep
working apps working (new options, fixes). A change that would break an app goes to a new `/sdk/v2/` and
version 1 stays exactly as it is. `https://<portal>/sdk/torch.js` is the same file as version 1 and never
moves to version 2, so apps that already use it keep working.

`Torch.fetch` adds `Authorization: Bearer <token>`, renews the token once on a `401`, and retries.
The token is renewed automatically a minute before it ends. If renewal fails (access removed, app
suspended) the visitor is sent back to the launcher, or `onExpired` runs if you gave one.

**Signing out, and nothing flashing.** `Torch.logout()` clears this app's sign-in and it *stays* signed
out: a reload (in any tab of the app) shows your signed-out state instead of sending the visitor straight
back through the launcher. Show a "Sign in with Torch Labs" button that calls `Torch.login()`; signing in
again forgets the choice. (`Torch.signedOut` tells you; it does not sign the person out of the HR portal.)

Signing out also reaches the HR system (SDK 1.4.0 and later): `Torch.logout()` sends `POST /v1/apps/session/logout`
with the token, which ends **this browser's** sign-in, including any copy of its token someone else took (it can no
longer renew, and `/session` and HR data answer `401 session_revoked`). The person's other browsers stay signed in;
`Torch.logout({ everywhere: true })` ends every sign-in they have to your app. If the HR system cannot be reached the
sign-in is still cleared in the browser and runs out by itself, and `logout()` waits at most three seconds. A copy of the
token still works on your own server until it expires (up to 10 minutes) unless your server asks the HR system on every
request (`torch.middleware({ checkSession: true })`). In server mode `POST /torch/logout` does the same on your server's behalf.

Torch also marks the page: `<html data-torch="loading | signed-in | signed-out | error">`. Hide private
content with CSS alone, so it is never drawn before the answer is known (no script, no flash):

```html
<style>
  html:not([data-torch="signed-in"]) [data-torch-private] { display: none; }
  html:not([data-torch="signed-out"]) [data-torch-signed-out] { display: none; }
  html[data-torch]:not([data-torch="loading"]) [data-torch-loading] { display: none; }
</style>
<p data-torch-loading>Signing you in…</p>
<section data-torch-signed-out><button onclick="Torch.login()">Sign in with Torch Labs</button></section>
<section data-torch-private> …the app… </section>
```

While the visitor is on their way to the sign-in page the state stays `loading`, never `signed-out`.
This hides content from view only; the real check is still on your server.

**Your own API must verify the token.** Anything in the browser is only a convenience; the real
check belongs on your server (below). The browser SDK trusts the HR system over TLS, it does not
verify signatures.

### A Node server

```js
import express from 'express';
import { createTorchApp } from './.torch/src/server.js';   // vendored by the kit

const torch = createTorchApp({ appKey: 'ledger_sync' });   // a pkce app needs nothing from the environment
// (an older secret app also reads TORCH_CLIENT_SECRET; TORCH_API_URL points it at another portal)
const app = express();
app.use(express.json());
app.use('/torch', torch.routes());                         // sign-in endpoints for the browser SDK

app.get('/api/me', torch.middleware(), (req, res) => res.json(req.torch.user));
app.get('/api/payouts', torch.middleware(), torch.requireRole('approver'), listPayouts);
```

and in the page: `Torch.init({ appKey: 'ledger_sync', serverUrl: '/torch' })`.

The routes `torch.routes()` mounts set and clear the session cookie, so they answer only your app's own pages
(SDK 1.3.1 and later, Node and Go): a request the browser marks cross-site (`Sec-Fetch-Site`, or an `Origin` that is not
your host) gets `403 cross_site_blocked`, and `POST /session` needs `Content-Type: application/json` (`415 json_required`).
Keep `serverUrl` a path on the page's own origin, as above; a server on another subdomain would be refused. The browser
SDK sends everything correctly, and a request with no browser labels (curl, a server calling a server) is not affected.

`req.torch` is `{ user: {id,email,name,appRole}, roles, can(role), token, claims }`.

- `middleware()` reads `Authorization: Bearer` or the session cookie, and verifies signature,
  expiry, audience (your `appKey`) and issuer.
- `middleware({ checkSession: true })` also asks the HR system on every request, so removing
  someone's access (or suspending the app, or locking the account) takes effect **immediately**
  instead of when their 10-minute token ends. Use it for sensitive actions.
- `middleware({ optional: true })` lets anonymous requests through with no `req.torch`.
- `requireRole('a', 'b')` passes if the person holds **any** of the listed roles.

A **Go** service can copy [`sdk/go/torchapp`](../../sdk/go/torchapp) (standard library only): `torchapp.New`, `app.Require(handler, "role")`, and `app.Routes()` for the sign-in endpoints. [`sdk/examples/hetzner-sniper`](../../sdk/examples/hetzner-sniper) is a worked example (an existing Go tool behind a strict CSP).

Any other language: fetch `/v1/apps/jwks.json`, verify the `EdDSA` JWT, and check `aud` equals your
app key and `iss` equals the HR system's address. The claims are below.

### The CLI

| Command | Does |
|---|---|
| `torch-app validate` | Checks `torch.app.json`. |
| `torch-app mock [--serve public] [--port 4010] [--users users.json] [--withhold leave:read]` | Local stand-in HR system. `--serve` hosts your static folder on the same origin. It approves every scope your manifest asks for and answers with sample HR data; `--withhold` (or `"withhold": [...]` on a person) removes a scope so you can see your app without it. |
| `torch-app scopes` | Lists the HR data scopes, who approves each, and which ones your manifest asks for. |
| `torch-app adopt --key k --title t --url u [--type public\|confidential] [--sign-in pkce\|secret] [--dir .]` | Adds `.torch/`, `AGENTS.md`, `CLAUDE.md` and the skill to an **existing** project, and starts a `torch.app.json`. Never overwrites the project's own files. |
| `torch-app verify [--url u] [--mock-api u] [--json]` | Runs the automatic checks locally. |
| `torch-app start --code tl_pair_... [--api u]` | Pairing: scaffolds (new app, in `./<key>`) or adopts (existing app, in the current folder), registers the app with the one-time code, keeps a client secret (only for the older `secret` sign-in) in `.env.local` and the pairing credential in `.torch-pairing.json`, and prints the agent's task. Run it from the downloaded kit. |
| `torch-app ship` | The app is deployed: sends the final `torch.app.json`, makes the portal check the live app, waits for the result, prints it. Needs a paired project. Exit code 0 only when the checks passed. |
| `torch-app register` | Registers the app by hand. Needs `TORCH_EMAIL` and `TORCH_TOKEN` (your portal session). Prefer pairing or the Developer console. |
| `torch-app status` | Where the app stands. A paired project asks the portal with its credential; otherwise it needs `TORCH_EMAIL` and `TORCH_TOKEN`. |

`users.json` for the mock is a list of `{ "id", "email", "name", "appRole", "roles": ["user","approver"], "hr": { "joinDate", "probationEnd", "department", "jobTitle", "leave": {...} } }` (`hr` is the sample data for the HR scopes).
A role of `"*"` means every role your app declares; `"noAccess": true` models someone with no access.

## Roles and who can open the app

Your app declares roles; **admins decide who holds them**. In *Admin → App access → Plug-in apps →
Who can open*, each line gives a role to:

- **Everyone** (every active employee),
- **A functional role** (Finance, Sales, ... the same roles used for the built-in apps), or
- **One person** (by email).

A person holds the **union** of every line that matches them. No matching line means they cannot
open the app and it does not appear in their launcher. Inactive or locked accounts never can.

Check roles on the server (`requireRole`). Hiding a button is a courtesy, not security.

## HR data scopes

Besides who someone is and which roles they hold, an app can ask to read **HR data** about the person using it:
when they joined, whether they are on probation, their department, their leave. You list what you need in
`scopes` in `torch.app.json`, an admin approves it, and each person is asked to agree.

| Scope | What the app gets | Who approves | How it arrives |
|---|---|---|---|
| `employment:read` | `joinDate`, `tenureDays`, `employmentType` (`intern` or `employee`), `probation` (`status`: `none`, `on_probation` or `completed`, with `endDate` and `daysLeft`) | Automatic | In the sign-in (`Torch.user.employment`) |
| `org:read` | `department`, `jobTitle`, `manager` (name only), `workProfile` | Automatic | In the sign-in (`Torch.user.org`) |
| `schedule:read` | Today and the next seven days: shifts, day off, leave, holidays | An admin | Read fresh (`Torch.schedule()`) |
| `leave:read` | This year's balances and the last 50 requests | An admin | Read fresh (`Torch.leave()`) |
| `directory:read` | Name, email, department and job title of other active staff (search with `q`) | A super admin | Read fresh (`Torch.directory({ q })`) |
| `team:read` | For managers: the people who report directly to them, with employment details and whether they are on leave today | A super admin | Read fresh (`Torch.team()`) |

`torch-app scopes` prints this table, with a tick on the ones your manifest asks for.

**A scope reaches your app only when three things are true:** your manifest asks for it, an admin approved it
(low-risk ones are approved the moment you ask), **and the person agreed** to it on the sign-in page. They can turn
each one off later from their profile; it stops within one token's life (ten minutes). So an app must work without
any scope: check `Torch.hasScope('leave:read')` (browser) or `req.torch.hasScope('leave:read')` (server) before
showing anything that needs it, and say why you want the data so people agree.

```js
const me = await Torch.init({ appKey: 'crm_lite', apiOrigins: [] });
if (Torch.hasScope('employment:read')) {
  const { joinDate, probation } = Torch.user.employment;            // arrived with the sign-in
  banner.textContent = probation.status === 'on_probation' ? `On probation until ${probation.endDate}` : '';
}
if (Torch.hasScope('leave:read')) {
  try { renderBalances((await Torch.leave()).balances); }           // read fresh, never older than the request
  catch (error) { if (error.code !== 'scope_not_consented') throw error; }
}
```

```js
// server
app.get('/api/leave', torch.middleware(), torch.requireScope('leave:read'), async (req, res) => {
  res.json(await req.torch.leave());
});
```

- **Asking.** Registering or editing with `scopes` grants the low-risk ones at once. A sensitive one shows in the
  admin screen as *waiting*; your app keeps working without it, and the Developer console shows the chip with who has
  to approve it. An approved app that adds a sensitive scope is **not** sent back to pending: the admins are emailed once.
- **Approving.** An admin with App access ticks the scopes in the Approve dialog or presses **HR data** on the app.
  Only a super admin can grant (or take away) `directory:read` and `team:read`. Removing a scope stops it within about
  ten minutes and emails the owner. A super admin can take one away from every app at once.
- **Agreeing.** The sign-in page lists each approved scope in plain words with a tick box. Someone who agreed before is
  only asked about scopes that are new. A scope the person turned off is not asked about again. The owner's **Test
  open** skips the question (it is their own data) but still needs approval.
- **Seeing what was read.** Every read is logged per app, person and scope (once a minute at most, kept 90 days). The
  person sees it on their profile page, admins in the app's **HR data** dialog, and the Developer console shows when
  each approved scope was last read.
- **When it fails.** A read answers `403` with a `code`: `scope_not_requested` (add it to `scopes`),
  `scope_not_granted` (waiting for an admin), or `scope_not_consented` (the person has not agreed). Each shows up in
  the Developer console's problem list with what to do. Nothing here is a reason to stop the app working.
- **Least data.** Ask only for what a feature needs and do not keep HR data longer than it needs. The checks warn about a
  scope the browser code never uses (`scopes.declared_used`) and about checking a scope that was not requested
  (`scopes.undeclared`).

## What the token contains

| Claim | Meaning |
|---|---|
| `iss` | The HR system's address. |
| `aud` | Your app key. Reject tokens for any other app. |
| `sub` | The employee's id. Stable. |
| `email`, `name` | Who they are. |
| `appRole` | Their functional role (`finance`, `sales`, ...). |
| `roles` | Your app's roles they hold, always including `user`. |
| `scp` | The HR data scopes the person has given your app (asked for, approved and agreed to). Absent when there are none. |
| `employment`, `org` | The blocks for `employment:read` and `org:read`. Present only with their scope. |
| `auth_time` | When they originally signed in via the launcher (refresh keeps it). |
| `cid` | One id per sign-in, kept by every renewal (opaque; ignore it). Signing out in a browser ends the sign-in with this id. |
| `sid` | Which portal session the sign-in came from (opaque; do not parse it). Renewal needs that session to still be live. |
| `gen` | The sign-out generation the token was issued under (opaque; do not parse it, and ignore it if absent). A sign-out raises it, and a token from an older generation is refused with `401 session_revoked`. |
| `iat`, `exp`, `jti` | Issued, expires (10 minutes), unique id. |

Tokens renew through `POST /v1/apps/session/refresh` for as long as the original sign-in is
younger than the HR session length (8 hours by default); after that the person returns through the
launcher. Roles are re-read on every renewal, so a change reaches your app within minutes.

**Renewal also needs two things to still be true.** The person must still be signed in to the portal:
signing out of the portal, or an admin ending their session, stops renewal (`401 portal_session_ended`), so
an app sign-in ends within one token's life (10 minutes). And they must not have withdrawn the app: the
first time someone opens an app the sign-in page says what it receives (name, email, roles) and records
that they agreed; they can withdraw from their profile page and admins can end one person's access to one
app. Until they agree again, renewal answers `401 consent_revoked`. Both mean the same to your app: send the
person back through the launcher (`Torch.fetch` and the server SDK do this for you).
`GET /v1/apps/session` answers "is this token still good, and what are their roles right now?".

### The hosted SDK (recommended for pages)

For a page that runs in the browser, load the SDK from the portal and forget about it:

```html
<script type="module">
  import { Torch } from 'https://tl-hrportal.netlify.app/sdk/v1/torch.js';
  const me = await Torch.init({ appKey: 'crm_lite', apiOrigins: [] });
</script>
```

Nothing to install, copy, update or redeploy. `v1` is a compatibility family: your page gets the newest 1.x build,
and 1.x only ever receives changes that keep working apps working (new features arrive on the `Torch` object, never as
new named exports). A release that would break an app is a new family (`/sdk/v2/torch.js`), which you adopt on purpose by
changing that address.

- **How it stays up.** That address is a small loader on the portal's CDN. It loads the managed build from the API and,
  if the API is down, slow (over 2.5 seconds) or the build is broken, runs the copy bundled with the portal's last
  deploy. Your page keeps working either way. Apps that already load `/sdk/v1/torch.js` or `/sdk/torch.js` from the portal
  are managed too, with no change on their side.
- **Staged rollouts and rollback.** Admins release a new build to a share of apps first (the same apps every time),
  watch it, then make it stable for everyone. If it misbehaves they withdraw it and every app is back on the previous
  build on its next page load (browsers check with the API on every load; a page that is already open keeps what it
  loaded until it is reloaded). This is managed in the Admin panel (App access, *SDK releases and adoption*).
- **Pinning.** `https://tl-hrportal.netlify.app/sdk/v1.2.0/torch.js` is exactly that build, forever (static, immutable,
  no API involved). The API also serves `https://hr.trytorchlabs.com/sdk/releases.json` with each build's checksum, so
  you can add `integrity="sha384-..." crossorigin="anonymous"` to a script tag and the browser refuses anything else. An
  admin can also hold one app on one version from the portal.
- **Who can publish.** A build is stored only if it is signed with the release key, which never reaches the
  portal's server (`node sdk/scripts/publish-release.mjs`), and only a super admin can start serving it.
- **Without the loader.** `https://hr.trytorchlabs.com/sdk/v1/torch.js` serves the managed build directly (no fallback
  if the API is down). Use the portal address above unless you have a reason not to.

An app that keeps its own copy of `torch.js` (or the server SDK in Node or Go) is not covered: the portal sees which
SDK version each app reports when someone signs in, and shows the owner a notice in the Developer console and on the
Build an app page for as long as the app is behind: security updates first, with how to update, and by email
(every two days for a security update, weekly otherwise). "Remind me later" hides it for a day (security) or a week and
it comes back by itself. The notice ends when the app signs someone in with the newest version. Apps that load the
hosted SDK are never reminded.

### Keeping the SDK current

The browser half is **hosted by default**: `create-torch-app` makes the page import `<portal>/sdk/v1/torch.js`, which
updates itself (`--own-copy` keeps a file in the project instead, for offline work). The server half (Node, Go) and
the kit in `.torch/` are code the app runs on its own server, so they are copies, and only change when someone
updates them. An older project that still keeps `public/torch.js` is moved to the hosted address by the next update. The portal publishes the newest version at `/sdk/version.json` (version,
checksums, and what changed in each release, with security fixes and things you must do marked). Three ways to
update, easiest first:

1. **Paste a prompt.** The Developer console shows, on each app's card, which SDK it signs in with and whether
   it is behind. **Copy the update prompt** and paste it into your AI agent in the project folder. It runs the
   updater, does what the update says needs doing, checks the app, and commits on a branch. It never deploys.
2. **Run one command** in the project: `node .torch/bin/torch-app.js update`. It also points plain pages at the hosted
   address and deletes the copy nothing needs any more (`--own-copy` skips that; a project with a bundler is left
   alone). `--check` only says whether it is behind (exit code 3 when it is; add `--security-only` and it is 3 only when the
   missing update has security fixes, which is what a build gate wants). A project with no `.torch/` can run it from the downloaded kit:
   `curl -fsSL <portal>/sdk/torch-app-kit.tar.gz | tar xz -C /tmp/torch-kit && node /tmp/torch-kit/sdk/bin/torch-app.js update --dir .`
3. **Do nothing** for a page that loads `<portal>/sdk/v1/torch.js` directly: version 1 only receives changes that
   keep working apps working, and it is already current. (A server-side app still uses its own copy.)

**Gate your build.** A server-side app keeps its own copy of the SDK, so nothing can update it from outside. Make the
build itself refuse to ship while a security fix is waiting. After updating, add one step that runs the check and fails
only when it answers 3 (an unreachable portal answers 1, which lets the build through, and an ordinary feature release
answers 0):

```dockerfile
# Node app whose image contains .torch/ (the usual case)
COPY .torch ./.torch
RUN node .torch/bin/torch-app.js update --check --security-only; code=$?; [ "$code" -ne 3 ] || exit 1
```

```dockerfile
# Go app: its build image has no Node, so check in a small stage the build then depends on
FROM node:22-alpine AS sdkgate
WORKDIR /app
COPY .torch ./.torch
RUN node .torch/bin/torch-app.js update --check --security-only; code=$?; [ "$code" -ne 3 ] || exit 1

FROM golang:1.26-alpine AS build
COPY --from=sdkgate /app/.torch/version.json /tmp/sdk-gate-passed
```

Without Docker, run the same line as a CI step (`npm run sdk:check` in the Express scaffold). When it stops a build, run
`node .torch/bin/torch-app.js update`, test, and deploy.

The updater downloads the kit, checks it is the file the portal published (a checksum), and replaces only the
Torch Labs parts: `.torch/`, the Torch Labs block in `AGENTS.md` and `CLAUDE.md`, the builder skill, and any
copy of `torch.js` it can recognise. Your own files are never touched. Lines marked ACTION NEEDED are changes
to make in your own code. Apps report their SDK version when someone signs in (since 1.1.0); an app that has
never reported shows "not reported yet", which means an older SDK or no recent sign-ins.

## HR system endpoints

Browsable in the in-app **API reference** under *Plug-in apps*.

| Endpoint | Who | Purpose |
|---|---|---|
| `GET /v1/apps/configuration` | public | Discovery: issuer, endpoints, launcher address. |
| `GET /v1/apps/jwks.json` (also `/.well-known/jwks.json`) | public | Public key for verifying tokens. |
| `POST /v1/apps/token` `{clientId, code, codeVerifier?, clientSecret?}` | the app | Code → token. A `pkce` app sends `codeVerifier` and no secret; a code minted with a challenge always needs its verifier. |
| `GET /v1/apps/session` | app token | Is it still valid; current roles. |
| `GET /v1/apps/me`, `/me/schedule`, `/me/leave`, `/directory?q=&limit=&offset=`, `/team` | app token | HR data for the token's person, read fresh. `/me` needs no scope and returns what the granted scopes allow. The others need `schedule:read`, `leave:read`, `directory:read`, `team:read` (asked for, approved and agreed to, checked on every call). Limited to 120 calls a minute per app and person. |
| `GET /v1/apps/scopes` | public | The scopes with their wording, risk and how they are delivered. |
| `POST /v1/apps/session/refresh` | app token | New token. |
| `POST /v1/apps/session/logout` | app token | End this browser's sign-in (the token's chain, and any copy of it); body `{ "everywhere": true }` ends every sign-in the person has to the app. A token from before chains existed ends them all. Answers `{ success, scope }`; audited as `platform_app.signed_out` (`by: app`). |
| `POST /v1/apps/:key/launch` `{challenge?, test?, role?}` | employee | Used by the launcher: one-time code in a URL. A `pkce` app is opened with no code unless a `challenge` is sent (the app starts the sign-in itself). |
| `POST /v1/apps`, `GET /v1/apps/mine`, `PATCH /v1/apps/:key`, `POST /v1/apps/:key/rotate-secret` | developer | Register, list, edit, rotate. Needs the Developer console app. Registering and risky edits start the checks. `mine` also returns `issuer` (what `TORCH_API_URL` must be), and for each app its `usage`, `firstSignInAt` / `lastSignInAt`, recent `problems` in plain words, and `degraded`. |
| `POST /v1/apps/pair`, `GET /v1/apps/pair`, `POST /v1/apps/pair/revoke` | developer | The Build an app page: create a pairing (one-time code, 24 hours, one live code per app), list my pairings with what the portal has seen (agent connected, local checks reported, shipped), disconnect. The code is returned once; only its hash is stored. |
| `GET /v1/apps/pair/draft`, `POST /v1/apps/pair/connect` | a pairing code (`Authorization: Bearer tl_pair_...`) | `draft` shows what the code would set up without using it. `connect` uses it once: registers the draft app (or picks up the one already registered), returns the client secret (only on first registration) and a pairing credential. A failed registration gives the code back. |
| `GET /v1/apps/pair/status`, `POST /v1/apps/pair/report`, `POST /v1/apps/pair/ship`, `POST /v1/apps/pair/remind-admin` | a pairing credential (`Bearer tl_pcred_...`, 7 days) | The agent's side, for one app only. `ship` saves the final manifest (refused while `launchUrl` is still a placeholder such as `example.com`), starts the portal's checks and answers 202; poll `status` until the run finishes. `remind-admin` emails the admins (once a day) once the app passed. |
| `POST /v1/apps/:key/launch` `{test: true, role?}` | the app's owner | **Test open**: the owner opens their own app, signed in as themselves, while it is still pending, as every role or just one. The token carries `test: true`. Nobody else can do this. |
| `POST /v1/apps/:key/remind-admin` | the app's owner | Emails the admins who manage App access that a pending app, which passed its checks, is waiting. Once a day per app. |
| `POST /v1/apps/:key/revoke-old-secret` | the app's owner | Switch off the previous client secret now, instead of waiting out the 15-minute grace period. |
| `POST /v1/apps/:key/verify` (`?wait=true` to wait), `GET /v1/apps/:key/verifications`, `GET /v1/apps/:key/verifications/:id` | the app's owner | Run the checks now; list past runs; read one full report. |
| `GET /v1/apps/developer-access`, `POST /v1/apps/developer-access/request` | any employee | Do I have the Developer Console, and ask an admin for it (with an optional note). One open request at a time; at most 5 a day. |
| `GET /v1/apps/admin/developer-requests`, `POST /v1/apps/admin/developer-requests/:id/decision` | admin (App access permission) | See who is asking; approve or decline (with a note they are shown). Approving switches the Developer Console on for them. |
| `GET /v1/apps/admin/all`, `PATCH /v1/apps/admin/:key/status`, `GET/PUT /v1/apps/admin/:key/grants` | admin (App access permission) | Approve, suspend, grant. **Approving needs a passing verification**; a super admin can pass `force: true`, which is written into the note. Approving can carry `grants` (the same list `PUT .../grants` takes), so the app is approved and opened to people in one step; a bad line stops the approval. The owner is emailed what was decided and who can open it. |
| `GET/PUT /v1/apps/admin/:key/scopes`, `GET /v1/apps/admin/:key/scope-reads` | admin (App access permission) | Which HR data scopes an app holds: `PUT` takes the complete list to grant (a subset of what it asked for; `directory:read` and `team:read` need a super admin). `PATCH .../status` can carry `scopes` too. `scope-reads` is who read what and when. |
| `GET /v1/apps/consents`, `DELETE/PUT /v1/apps/consents/:key/scopes/:scope`, `GET /v1/apps/consents/reads` | the employee | Their own: the apps they agreed to and what each can read, turning one scope off or on, and what apps read about them. |
| `POST /v1/apps/consents/:key/sign-out` | the employee | Sign out of one app everywhere: every token the app holds for them stops renewing, and the session check and HR data answer `401 session_revoked` at once, on every device. An app that verifies tokens offline (the default) keeps accepting one until it expires, up to 10 minutes; `checkSession: true` closes that gap. They can sign in again straight away; what they agreed to stays. Withdrawing agreement (`DELETE /v1/apps/consents/:key`) does this too. |
| `POST /v1/apps/admin/:key/sign-out` | admin (App access permission) | The same for one person (`{ "email": "..." }`) or for everyone (no email), without suspending the app: for example after its server was breached. Both are in the audit log (`platform_app.signed_out`). |
| `POST /v1/apps/admin/:key/verify`, `GET /v1/apps/admin/:key/verifications`, `GET /v1/apps/admin/:key/verifications/:id` | admin (App access permission) | Run the checks for any app; read the reports. |

Errors are `{ "success": false, "error": "...", "code": "..." }`. Useful codes: `invalid_code`
(used, expired or made up: open the app from the launcher again), `origin_not_allowed`,
`client_secret_invalid`, `pkce_verifier_invalid` (the code was not finished by the browser that started it), `pkce_required`, `challenge_invalid`, `sign_in_immutable`, `app_not_approved`, `no_access`, `employee_inactive`, `session_too_old`, `portal_session_ended`, `consent_required` (on a launch it also lists `scopes` the person has not been asked about), `consent_revoked`, `scope_not_requested`, `scope_not_granted`, `scope_not_consented`, `scope_needs_super_admin`, `scope_unknown`,
`verification_required` (approving an unverified app), `verification_running`, `pairing_code_invalid`
(used, expired, replaced or made up), `pairing_credential_invalid`, `launch_url_placeholder`, `app_key_reserved`,
`verification_too_soon` / `verification_rate_limited` (HTTP 429).

## Automated verification

Nobody reviews your app by hand. The HR system opens it, reads what comes back, and decides.

**When it runs**

| When | What happens |
|---|---|
| You register an app, or edit its address, origins, roles, client type or `verification` block | Checked within a minute. **Problems reject the app** and come back as a report. A pass moves it to *pending* so an admin can choose who may open it, or straight to *approved* when a super admin chose that in *Settings → Plug-in apps* ("approve it at once, for its builder only": live for its **owner only**, with every role it defines; or "approve it at once": approved, opening to whoever has a grant). The same choices exist as the server variables `PLATFORM_AUTO_APPROVE_OWNER_ONLY` and `PLATFORM_AUTO_APPROVE`, which only supply the default. |
| You press **Run the checks again** (console) or `POST /v1/apps/:key/verify` | Same run. A pass lifts an automatic rejection. At most one run every 20 seconds and 20 an hour. |
| Every night, for approved apps | Re-checked. An app that **becomes unsafe is suspended at once** (it now accepts forged tokens, skips a role check, or has a secret in its page). An app that cannot be reached is suspended after **three nights in a row**. Any other problem is recorded and emailed, but a working app is not pulled. |

Every run that changes anything emails the owner. The full report (what was seen, why it matters,
how to fix it) is on the app's card in the Developer console and in the admin panel. The last 20
reports are kept.

**What the checker does and does not do.** It sends only GET requests, identifies itself as
`TorchPlatformVerifier/1`, makes a few dozen requests per run, and presents a made-up person
(`verification@platform.invalid`, "Automated verification") with test tokens that are valid for
your app for two minutes. It never connects to a private or loopback address, so the app must be
deployed on the public internet to be verified. It reads your launch page and the scripts it loads
from your own origins, but does not run a browser: it looks for the SDK or the launch-code handling
rather than clicking through a sign-in.

**Run it yourself first.** `torch-app verify` (or `npm run verify` in a scaffolded project) runs
the identical engine against your local app and the mock HR system, so nothing in the report is a
surprise:

```bash
npm run dev      # in one terminal
npm run verify   # in another: prints PASS/FAIL/WARN per check, with the fix for each problem
```

Without `--mock-api` the token checks are skipped (it says so). Exit code `1` means the app would
be rejected.

### Every check

A check marked *Rejects the app* is a blocker; *Warning* and *Advice* never reject. *Suspends an
approved app* marks the security checks the nightly run acts on.

<!-- checks:start -->
| Check | Effect | What is checked | How to fix it |
|---|---|---|---|
| `manifest.valid` | Rejects the app | The manifest follows the rules | Fix each problem listed, then run `torch-app validate`. |
| `manifest.verification` | Rejects the app | The verification paths are usable | In torch.app.json, set verification.protectedPaths to GET paths that start with "/" (for example "/api/me") and that require a signed-in person. |
| `net.public_address` | Rejects the app | The app is reachable from the public internet | Deploy the app at a public https address and use that as launchUrl. While building, test with `torch-app mock` and `torch-app verify` instead. |
| `net.reachable` | Rejects the app | The launch address responds | Make sure launchUrl returns HTTP 200 for an unauthenticated GET (the page itself should load, and then sign the person in with the SDK). Check the deploy is running and the address is correct. |
| `net.tls` | Rejects the app | The TLS certificate is valid | Install a certificate from a public authority (Let's Encrypt is free) that covers the exact hostname, and renew it before it expires. |
| `net.redirects` | Rejects the app | Redirects stay on allowed origins | Serve the app at launchUrl itself, or set launchUrl to the final address. If the app legitimately lives on another origin, list that origin in allowedOrigins. |
| `net.fragment_survives` | Warning | Redirects keep the launch fragment | Make launchUrl the final address so no redirect is needed, or redirect with an HTTP 301/302 and not with JavaScript. |
| `net.latency` | Warning | The app answers quickly | Keep the first response under 2.5 seconds: avoid cold starts on the launch page, serve it from a CDN or cache, and keep it light. |
| `net.content_type` | Rejects the app | The launch address serves an HTML page | Serve an HTML document (Content-Type: text/html) at launchUrl. An API endpoint or file download cannot receive the launch code. |
| `page.size` | Warning | The launch page is a reasonable size | Keep the HTML under 1 MB and load heavy things after sign-in. |
| `page.mixed_content` | Rejects the app | No insecure (http) resources on an https page | Load every script, stylesheet, image and frame over https. |
| `page.viewport` | Warning | The page works on phones | Add <meta name="viewport" content="width=device-width, initial-scale=1"> to the <head>. |
| `page.title` | Advice | The page has a title | Add a <title> to the page. |
| `page.hsts` | Advice | The server sends Strict-Transport-Security | Send Strict-Transport-Security: max-age=31536000 from the server or CDN. |
| `sdk.integration` | Rejects the app | The page handles the HR launch code | Load the SDK in the launch page and call `await Torch.init({ appKey: '<your key>' })` (the templates from `create-torch-app` do this). A page that builds its own handling must read torch_code from the URL fragment. |
| `sdk.app_key` | Rejects the app | The app key in the code matches the manifest | Use exactly the key in torch.app.json wherever you pass appKey. |
| `sdk.scripts_analysed` | Advice | The page scripts could be read | Reference the SDK or the entry script directly from the launch page so the checks can see them. |
| `secret.client_secret` | Rejects the app (suspends an approved app) | No client secret in browser code | Remove it from every browser file, rotate the secret in the Developer console and switch the old one off straight away (the window that shows the new secret has a button for it), and keep the new one only in your server's environment as TORCH_CLIENT_SECRET. |
| `secret.agent_key` | Rejects the app (suspends an approved app) | No HR service API key in browser code | Remove it, ask a super admin to revoke the key, and never put HR credentials in an app. Apps only need the SDK. |
| `secret.hr_session` | Rejects the app (suspends an approved app) | The app does not read the HR portal session | Delete any code that reads torch_employee_session or other HR portal storage, and use Torch.user / Torch.fetch (or req.torch on the server). |
| `secret.client_secret_option` | Warning | Browser code does not pass a clientSecret | Public apps need no secret. If the app has a server, do the code exchange there (serverUrl mode in the SDK). |
| `roles.declared_used` | Warning | Declared roles are used | Check the role where it matters (Torch.can('role') in the page, requireRole('role') on the server), or remove it from the manifest. |
| `roles.undeclared` | Warning | Checked roles are declared | Add the role to the roles list in torch.app.json (this asks for admin re-approval), or fix the typo. |
| `scopes.declared_used` | Warning | Requested HR data is used | Read it where it matters (Torch.user.employment, Torch.me(), Torch.hasScope('leave:read')), or remove the scope from torch.app.json. |
| `scopes.undeclared` | Warning | Checked scopes are requested | Add the scope to scopes in torch.app.json (a sensitive one then waits for an admin), or fix the typo. |
| `scopes.sensitive` | Advice | Sensitive HR data needs an admin | Make the app work when a scope is missing (check Torch.hasScope before showing it), and ask only for what it needs. |
| `server.protected_paths` | Rejects the app | Protected paths are declared | Add verification.protectedPaths to torch.app.json: GET paths that require sign-in, for example { "verification": { "protectedPaths": ["/api/me"] } }. |
| `server.health` | Warning | The health path responds | Make verification.healthPath return HTTP 200 without sign-in, or remove it. |
| `auth.path_exists` | Rejects the app | The protected path exists | Point verification.protectedPaths at a GET route that returns 2xx for a signed-in person. |
| `auth.rejects_anonymous` | Rejects the app (suspends an approved app) | Anonymous requests are refused | Put torch.middleware() (or your own token check) in front of the route so it answers 401 without a valid token. |
| `auth.rejects_garbage` | Rejects the app (suspends an approved app) | Invalid tokens are refused | Verify the signature with the HR system's public key (the SDK does this) and answer 401 when it fails. |
| `auth.rejects_forged` | Rejects the app (suspends an approved app) | Tokens signed with another key are refused | Always verify the signature against /v1/apps/jwks.json. Never decode a token without verifying it. The SDK's createTorchApp does this correctly. |
| `auth.rejects_alg_none` | Rejects the app (suspends an approved app) | Unsigned tokens are refused | Only accept the EdDSA algorithm and reject everything else. The SDK pins the algorithm for you. |
| `auth.rejects_wrong_audience` | Rejects the app | Tokens for other apps are refused | Check that the token's aud equals your app key. The SDK does this when you pass appKey to createTorchApp. |
| `auth.rejects_expired` | Rejects the app | Expired tokens are refused | Reject tokens whose exp has passed (allow at most a few seconds of clock skew). |
| `auth.rejects_wrong_issuer` | Warning | Tokens from another issuer are refused | Pin the issuer to the HR system's address (createTorchApp does this from apiUrl). |
| `auth.accepts_valid` | Rejects the app | A genuine token is accepted | Check the server's TORCH_API_URL equals the HR system's PUBLIC_API_URL exactly (same scheme and host, no trailing slash) and that appKey matches the manifest. Check the server can reach the HR system's /v1/apps/jwks.json. |
| `auth.role_denied` | Rejects the app (suspends an approved app) | Role-restricted paths refuse people without the role | Add requireRole('<role>') (or an equivalent server-side check) to the route. |
| `auth.role_allowed` | Rejects the app | Role-restricted paths admit people with the role | Check the role name in the route matches the one in torch.app.json exactly, and that the path returns 2xx for a person who holds it. |
| `run.complete` | Rejects the app | The verification finished | Make the app respond faster, then run verification again. |
<!-- checks:end -->

## Who may build apps

Anyone with the **Developer Console** app. It is not in any functional role by default, so staff
**ask for it themselves**: on the *Build an app* page, "Request developer access" (with an optional
note). Admins with the App access permission are emailed and see the request in **Admin → App access →
Developer access requests**, where **Approve** switches the app on for that person (their other apps
are kept; a person on a functional role is moved to *Custom* with the same apps plus this one) and
**Decline** tells them why. An admin can also tick it for someone directly in *Edit*. They can register and edit **their own** apps, which start *pending*. An
admin with the **App access** permission approves, suspends or rejects them and manages access.
Every register, edit, approval, grant change, launch and token exchange is written to the audit log.

## Operating it

Set in the API's environment (Coolify):

| Variable | Why |
|---|---|
| `PUBLIC_API_URL` | The address apps use to reach the API, e.g. `https://hr.trytorchlabs.com`. It becomes the token `iss` and the `torch_api` value in launch links. **Set it in production**; if unset it is read from the request, which behind a proxy can be wrong. |
| `PLATFORM_SIGNING_KEY` | Ed25519 private key (PEM, `\n` allowed). **Set this in production.** Unset, a key is derived from `SESSION_SECRET` (all instances agree, nothing stored), which ties two secrets together: one leak would let someone forge app tokens too, and the API logs a warning at start. `node backend/scripts/generate-platform-key.js` prints a new key (and, with `SESSION_SECRET` set, today's key as the previous one). |
| `PLATFORM_SIGNING_KEY_PREVIOUS` | The key being rotated away from. Its public half stays in `/v1/apps/jwks.json` and its tokens keep verifying, but it never signs. Set it together with a new `PLATFORM_SIGNING_KEY`, and remove it ten minutes later (tokens last ten minutes): nobody is signed out. |
| `PLATFORM_RATE_LIMIT` | `off` switches the ceilings on the app sign-in endpoints off (default on). They are generous: 300 token exchanges, 600 reads of an app's public info and 60 launches per person, each per minute, counted per API instance. |
| `CORS_ORIGIN` | If set to an origin or a comma-separated list of origins (not `*`), the app endpoints (`/token`, `/session`, `/session/refresh`, `/session/logout`, `/jwks.json`, `/configuration`) additionally answer the origin of any **approved** app. A suspended app loses this within 30 seconds. |
| `PLATFORM_AUTO_VERIFY` | Default `true`. `false` stops the automatic runs (registering and the nightly check); admins and owners can still run them by hand. **Only a default:** a super admin changes it in *Admin → Settings → Plug-in apps*, and what is saved there wins. |
| `PLATFORM_AUTO_APPROVE` | Default `false`. `true` approves an app the moment it passes. An admin still decides who may open it. **Only a default** (see *Settings → Plug-in apps*, "When an app passes its checks": wait for an admin / approve for its builder only / approve automatically). |
| `PLATFORM_AUTO_APPROVE_OWNER_ONLY` | Default `false`. `true` approves an app the moment it passes the checks, **for its owner only**: the owner is granted `user` and every role the app declares (unless an admin already set grants, which are kept), and nobody else can open it. If the builder asked for wider access (`access` in the manifest), the admins who manage App access are emailed, and **Grant what they asked** in *Admin → App access → Plug-in apps* opens it up in one click. Failing apps are never approved, and a rejected-by-an-admin app is not lifted. Ignored when `PLATFORM_AUTO_APPROVE` is on. **Only a default:** a super admin chooses this in *Settings → Plug-in apps* with no variable to set, and what is saved there wins. |
| `PLATFORM_DEPLOY_NOTES` | Optional free text (max 2000 characters) shown to a developer's AI agent when the developer chose "Let my agent deploy it too" on the Build an app page: where apps are hosted, which project or server, the domain pattern, which Git organisation. Guidance only: **never put a password, token or key in it** (the agent is told to stop if the notes ask it for one, and the Settings screen refuses notes that look like a credential). **Only a default:** edit it in *Settings → Plug-in apps*. |
| `PLATFORM_VERIFY_ALLOW_PRIVATE` (environment only, on purpose: a network-safety switch, not shown in Settings) | Default `false`. `true` lets the checker reach private addresses. For a staging install only; leave it off in production. |
| `FRONTEND_URL` | Where the launcher lives; returned as `launcherUrl` so an app can send signed-out visitors back. |

Run `npm run migrate` (migration `062_platform_apps.sql`) before deploying the API.

The kit is built into the portal's deploy (`sdk/scripts/build-kit.mjs`), filled in with the portal's address (`URL`) and the API's (`HR_API_URL`, default `https://hr.trytorchlabs.com`). The browser half of the SDK is published at `/sdk/v1/torch.js` (CORS-enabled; `/sdk/torch.js` is the same file), so a
static app can load it with one tag.

## Security notes

- Launch codes are 256-bit random, stored only as a SHA-256 hash, single use, 60 seconds, and bound
  to one app. A wrong origin or wrong secret does not consume a code; a wrong PKCE verifier does (it
  cannot be guessed again).
- A `pkce` app has no secret to leak. The code is tied to the browser that began the sign-in, so the
  fragment, a proxy log or a forwarded link cannot be used by anyone else. Challenges are S256 only.
- Verification pins the algorithm to `EdDSA`; a token cannot ask for a weaker one.
- The app can only learn what the token says, plus the HR data its scopes allow. It never gets the person's own
  HR session and cannot call the rest of the HR API as them. Each scope is asked for, approved by an admin (a super
  admin for the two most sensitive) and agreed to by the person, and is checked again on every read, so withdrawing
  one takes effect at once for reads and within one token's life for the token.
- The checker is built so it cannot be turned on your network: it connects only to public internet
  addresses (checked again on every redirect, and the connection is pinned to the address that was
  checked, so a hostname cannot change its answer in between), sends GET requests only, and caps
  response sizes and time.
- Secrets: a client secret is shown once and stored as a keyed hash. Rotate it from the console: you get
  a new secret and the previous one keeps working for 15 minutes, so you can deploy the new one without
  downtime. If the old one may have leaked, press *Switch the old secret off now*.
- An older public app's `Origin` check protects against other websites replaying a code. It is not a
  secret, so keep sensitive logic on a server you control and verify the token there. (A `pkce` app does
  not depend on it.)

## Troubleshooting

| Symptom | Cause |
|---|---|
| App not in the launcher | Not verified or approved yet, or you hold no grant. Check *Plug-in apps* in App access. |
| Rejected straight after registering | Read the report on the app's card; each problem says what was seen and how to fix it. Fix, deploy, press **Run the checks again**. |
| `net.public_address` | The app is on localhost or a private network. Deploy it on the public internet. Use `torch-app verify` while building. |
| `auth.accepts_valid` fails but the app works | The server's `TORCH_API_URL` differs from the HR system's `PUBLIC_API_URL`, or the server cannot reach `/v1/apps/jwks.json`. |
| Suspended overnight | The nightly run found a security failure or could not reach the app three nights running. The note says which; fix it and run the checks again. |
| `invalid_code` after clicking | The code was used or is over a minute old. Reloading the page with the old `#torch_code` cannot work; open it from the launcher again. |
| `origin_not_allowed` | The page's origin is not in `allowedOrigins`. Add it (this sends an approved app back to pending). |
| Works on the mock, `iss` mismatch in production | `PUBLIC_API_URL` is unset or differs from the `apiUrl` your server passes to `createTorchApp`. |
| 401 `token_expired` from your own API | The browser token ended and renewal failed. Use `Torch.fetch`, which renews. |
| Role missing after an admin granted it | It arrives on the next renewal (within ~9 minutes), or immediately with `checkSession: true`. |
