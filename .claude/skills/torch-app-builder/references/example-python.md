# Python server (FastAPI / Flask): verify the token yourself

There is no Python SDK. A Python server does the same two things the Node middleware does: verify the
signed token on every request, and, on routes that matter, ask the HR system whether the person still
has access. Everything below uses only endpoints in `platform-contract.md`.

```
pip install "pyjwt[crypto]" requests
```

```python
import os, time, requests, jwt  # PyJWT with the cryptography extra (needed for EdDSA)

API = os.environ["TORCH_API_URL"].rstrip("/")   # e.g. https://hr.trytorchlabs.com  (the token `iss`)
APP_KEY = os.environ["TORCH_APP_KEY"]           # the manifest `key`; the token `aud`

_jwks = {"at": 0, "keys": {}}

def _key(kid):
    if kid not in _jwks["keys"] or time.time() - _jwks["at"] > 3600:
        data = requests.get(f"{API}/v1/apps/jwks.json", timeout=5).json()
        _jwks["keys"] = {k["kid"]: jwt.algorithms.OKPAlgorithm.from_jwk(k) for k in data["keys"]}
        _jwks["at"] = time.time()
    return _jwks["keys"][kid]

def verify(token):
    """Return the claims, or raise jwt.InvalidTokenError. Never accepts another algorithm."""
    kid = jwt.get_unverified_header(token).get("kid")
    return jwt.decode(token, _key(kid), algorithms=["EdDSA"], audience=APP_KEY, issuer=API,
                      options={"require": ["exp", "aud", "iss", "sub"]})

def roles_now(token):
    """Ask the HR system. Returns the person's roles right now, or None when access has gone."""
    r = requests.get(f"{API}/v1/apps/session", headers={"Authorization": f"Bearer {token}"}, timeout=5)
    if r.status_code in (401, 403):
        return None
    r.raise_for_status()
    return r.json()["roles"]
```

Use it like this:

- Every protected route: `claims = verify(token)`; refuse with 401 if it raises; refuse with 403 if the
  needed role is not in `claims["roles"]`.
- Routes that move money, delete data or change who can do what (usually the `admin` role): also call
  `roles_now(token)` and check the role in *its* answer. This is what Node's `checkSession: true` and
  Go's session check do. Without it, a person whose role was removed keeps it until their token expires
  (about 10 minutes, see `tokenTtlSeconds` in `GET /v1/apps/configuration`).
- Cache nothing about roles longer than you can accept for that route.

## Testing against the mock

`torch-app mock` implements `/v1/apps/jwks.json` and `/v1/apps/session`, so point `TORCH_API_URL` at
the mock (e.g. `http://127.0.0.1:4010`) and the same code runs unchanged. The token's `iss` is the
mock's address, so `API` must match it exactly. If your own stand-in refuses a token it minted, check
`iss` (no trailing slash), `aud` (your app key) and that the person holds a role for this app: the
session check answers 403 `no_access` when they hold none.
