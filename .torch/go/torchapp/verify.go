// Package torchapp lets a Go service use Torch Labs HR sign-in and roles, the same way the Node
// SDK (@torchlabs/app-sdk) does. Standard library only, so it can be copied into any project.
//
// The HR system signs a short-lived token (Ed25519, "EdDSA") naming the person and the roles they
// hold in your app. This file checks one: signature (against the HR system's published key),
// expiry, audience (your app key) and issuer.
package torchapp

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"
)

// AuthError is a refusal with a stable Code (token_expired, token_bad_signature, ...) and the HTTP
// status to answer with.
type AuthError struct {
	Code    string
	Message string
	Status  int
}

func (e *AuthError) Error() string { return e.Message }

func authErr(status int, code, format string, args ...any) *AuthError {
	return &AuthError{Code: code, Status: status, Message: fmt.Sprintf(format, args...)}
}

// Probation is derived from the end date on the person's record: Status is "none", "on_probation" or "completed".
type Probation struct {
	Status   string `json:"status"`
	EndDate  string `json:"endDate"`
	DaysLeft *int   `json:"daysLeft"`
}

// Employment arrives with the sign-in when the app asked for the employment:read scope and the person agreed.
type Employment struct {
	JoinDate       string    `json:"joinDate"`
	TenureDays     int       `json:"tenureDays"`
	EmploymentType string    `json:"employmentType"`
	Probation      Probation `json:"probation"`
}

// Org arrives with the sign-in when the app asked for the org:read scope and the person agreed.
type Org struct {
	Department string `json:"department"`
	JobTitle   string `json:"jobTitle"`
	Manager    *struct {
		Name string `json:"name"`
	} `json:"manager"`
	WorkProfile string `json:"workProfile"`
}

// Identity is a verified person, as the HR system described them in the token.
type Identity struct {
	ID      string
	Email   string
	Name    string
	AppRole string   // their functional role in the company (finance, sales, ...)
	Roles   []string // the roles they hold in THIS app; always includes "user"
	Token   string
	Expires time.Time
	// HR data the person has given this app (asked for in torch.app.json, approved, agreed to). Employment and Org are
	// nil unless their scope is in Scopes; check HasScope before using any of it, the app must work without it.
	Scopes     []string
	Employment *Employment
	Org        *Org
}

// HasScope reports whether the person has given the app this HR data scope (for example "leave:read").
func (i *Identity) HasScope(scope string) bool {
	if i == nil {
		return false
	}
	for _, s := range i.Scopes {
		if s == scope {
			return true
		}
	}
	return false
}

// Can reports whether the person holds the role.
func (i *Identity) Can(role string) bool {
	if i == nil {
		return false
	}
	for _, r := range i.Roles {
		if r == role {
			return true
		}
	}
	return false
}

type claims struct {
	Iss        string      `json:"iss"`
	Aud        string      `json:"aud"`
	Sub        string      `json:"sub"`
	Email      string      `json:"email"`
	Name       string      `json:"name"`
	AppRole    string      `json:"appRole"`
	Roles      []string    `json:"roles"`
	Exp        float64     `json:"exp"`
	Scp        []string    `json:"scp"`
	Employment *Employment `json:"employment"`
	Org        *Org        `json:"org"`
}

type jwk struct {
	Kty string `json:"kty"`
	Crv string `json:"crv"`
	X   string `json:"x"`
	Kid string `json:"kid"`
}

// keySet fetches and caches the HR system's public keys. A token signed by a key we have not seen
// triggers one refetch (at most every minRefetch), which is how key rotation reaches the service.
type keySet struct {
	uri        string
	client     *http.Client
	now        func() time.Time
	ttl        time.Duration
	minRefetch time.Duration

	mu        sync.Mutex
	keys      map[string]ed25519.PublicKey
	fetchedAt time.Time
}

func (k *keySet) load(ctx context.Context) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, k.uri, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	res, err := k.client.Do(req)
	if err != nil {
		return authErr(503, "jwks_unavailable", "could not reach the HR system's public keys at %s: %v", k.uri, err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return authErr(503, "jwks_unavailable", "the HR system's public keys answered HTTP %d", res.StatusCode)
	}
	var doc struct {
		Keys []jwk `json:"keys"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(nil, res.Body, 1<<20)).Decode(&doc); err != nil {
		return authErr(503, "jwks_unavailable", "the HR system's public keys could not be read: %v", err)
	}
	next := map[string]ed25519.PublicKey{}
	for _, key := range doc.Keys {
		if key.Kty != "OKP" || key.Crv != "Ed25519" {
			continue
		}
		raw, err := base64.RawURLEncoding.DecodeString(key.X)
		if err != nil || len(raw) != ed25519.PublicKeySize {
			continue
		}
		next[key.Kid] = ed25519.PublicKey(raw)
	}
	k.keys = next
	k.fetchedAt = k.now()
	return nil
}

func (k *keySet) get(ctx context.Context, kid string) (ed25519.PublicKey, error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.fetchedAt.IsZero() || k.now().Sub(k.fetchedAt) > k.ttl {
		if err := k.load(ctx); err != nil {
			return nil, err
		}
	}
	if key, ok := k.keys[kid]; ok {
		return key, nil
	}
	if kid == "" && len(k.keys) == 1 {
		for _, key := range k.keys {
			return key, nil
		}
	}
	if k.now().Sub(k.fetchedAt) > k.minRefetch {
		if err := k.load(ctx); err != nil {
			return nil, err
		}
		if key, ok := k.keys[kid]; ok {
			return key, nil
		}
	}
	return nil, nil
}

func decodePart(part string, into any) error {
	raw, err := base64.RawURLEncoding.DecodeString(part)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, into)
}

// verify checks a token and returns who it names. The algorithm is fixed to EdDSA here and is never
// taken from the token, so a token cannot ask for a weaker check.
func (a *App) verify(ctx context.Context, token string) (*Identity, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 || parts[0] == "" || parts[1] == "" || parts[2] == "" {
		return nil, authErr(401, "token_malformed", "malformed token")
	}
	var header struct {
		Alg string `json:"alg"`
		Kid string `json:"kid"`
	}
	var c claims
	if decodePart(parts[0], &header) != nil || decodePart(parts[1], &c) != nil || header.Alg != "EdDSA" {
		return nil, authErr(401, "token_malformed", "malformed token")
	}
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return nil, authErr(401, "token_malformed", "malformed token")
	}
	key, err := a.keys.get(ctx, header.Kid)
	if err != nil {
		var ae *AuthError
		if errors.As(err, &ae) {
			return nil, ae
		}
		return nil, authErr(503, "jwks_unavailable", "%v", err)
	}
	if key == nil || !ed25519.Verify(key, []byte(parts[0]+"."+parts[1]), signature) {
		return nil, authErr(401, "token_bad_signature", "token signature is not valid")
	}
	expires := time.Unix(int64(c.Exp), 0)
	if c.Exp == 0 || !a.now().Before(expires.Add(5*time.Second)) {
		return nil, authErr(401, "token_expired", "token has expired")
	}
	if c.Aud != a.cfg.AppKey {
		return nil, authErr(401, "token_wrong_audience", "token is for %q, not %q", c.Aud, a.cfg.AppKey)
	}
	if strings.TrimRight(c.Iss, "/") != a.issuer {
		return nil, authErr(401, "token_wrong_issuer", "token was issued by a different system")
	}
	return &Identity{ID: c.Sub, Email: c.Email, Name: c.Name, AppRole: c.AppRole, Roles: c.Roles, Token: token, Expires: expires, Scopes: c.Scp, Employment: c.Employment, Org: c.Org}, nil
}
