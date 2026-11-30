package torchapp

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// Version is the version of this package. It is the same number as the rest of the SDK (sdk/src/version.js; a
// test keeps them equal) and is sent to the HR system when someone signs in, so the Developer console can say
// when an app is behind the newest SDK. `torch-app update` replaces this package with the newest one.
const Version = "1.4.1"

// Config says which app this is and where the HR system lives.
type Config struct {
	AppKey       string // the key in torch.app.json
	APIURL       string // the HR system, e.g. https://hr.trytorchlabs.com (no trailing slash)
	ClientSecret string // only for an app registered with signIn "secret": the secret shown once at registration
	Issuer       string // token issuer to require; defaults to APIURL
	CookieName   string // defaults to torch_session
	HTTPClient   *http.Client
	Now          func() time.Time
}

// App is a service that signs people in through the HR system.
type App struct {
	cfg    Config
	issuer string
	keys   *keySet
	client *http.Client
	now    func() time.Time

	mu           sync.Mutex
	launcherURL  string
	launcherTime time.Time
}

// New builds an App. APIURL and AppKey are required.
func New(cfg Config) (*App, error) {
	cfg.APIURL = strings.TrimRight(cfg.APIURL, "/")
	if cfg.AppKey == "" || cfg.APIURL == "" {
		return nil, authErr(500, "torch_misconfigured", "torchapp needs an AppKey and an APIURL")
	}
	if cfg.CookieName == "" {
		cfg.CookieName = "torch_session"
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}
	now := cfg.Now
	if now == nil {
		now = time.Now
	}
	issuer := strings.TrimRight(cfg.Issuer, "/")
	if issuer == "" {
		issuer = cfg.APIURL
	}
	return &App{
		cfg: cfg, issuer: issuer, client: client, now: now,
		keys: &keySet{uri: cfg.APIURL + "/v1/apps/jwks.json", client: client, now: now, ttl: 10 * time.Minute, minRefetch: 30 * time.Second},
	}, nil
}

// Verify checks a token offline against the HR system's published key.
func (a *App) Verify(ctx context.Context, token string) (*Identity, error) {
	return a.verify(ctx, token)
}

// Session is what the HR system returns for a launch code or a refresh.
type Session struct {
	Token     string
	ExpiresIn int
	Identity  *Identity
}

type hrResponse struct {
	Success   bool     `json:"success"`
	Error     string   `json:"error"`
	Code      string   `json:"code"`
	Token     string   `json:"token"`
	ExpiresIn int      `json:"expiresIn"`
	Roles     []string `json:"roles"`
	User      struct {
		ID         string      `json:"id"`
		Email      string      `json:"email"`
		Name       string      `json:"name"`
		AppRole    string      `json:"appRole"`
		Scopes     []string    `json:"scopes"`
		Employment *Employment `json:"employment"`
		Org        *Org        `json:"org"`
	} `json:"user"`
}

func (a *App) call(ctx context.Context, method, path string, body any, token string) (*hrResponse, error) {
	var reader io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, a.cfg.APIURL+"/v1/apps"+path, reader)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := a.client.Do(req)
	if err != nil {
		return nil, authErr(503, "hr_unreachable", "could not reach the HR system at %s: %v", a.cfg.APIURL, err)
	}
	defer res.Body.Close()
	var out hrResponse
	_ = json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&out)
	if res.StatusCode >= 300 || !out.Success {
		status := 400
		switch {
		case res.StatusCode == 401 || res.StatusCode == 403:
			status = res.StatusCode
		case res.StatusCode >= 500:
			status = 502
		}
		code := out.Code
		if code == "" {
			code = "hr_error"
		}
		msg := out.Error
		if msg == "" {
			msg = http.StatusText(res.StatusCode)
		}
		return nil, &AuthError{Code: code, Message: msg, Status: status}
	}
	return &out, nil
}

func (r *hrResponse) session(a *App) *Session {
	return &Session{Token: r.Token, ExpiresIn: r.ExpiresIn, Identity: &Identity{
		ID: r.User.ID, Email: r.User.Email, Name: r.User.Name, AppRole: r.User.AppRole, Roles: r.Roles,
		Token: r.Token, Expires: a.now().Add(time.Duration(r.ExpiresIn) * time.Second),
		Scopes: r.User.Scopes, Employment: r.User.Employment, Org: r.User.Org,
	}}
}

// Exchange trades the one-time launch code from the launcher for a signed token. An app that signs in
// with a client secret passes only the code; see ExchangeWithVerifier for one that has no secret.
func (a *App) Exchange(ctx context.Context, code string) (*Session, error) {
	return a.ExchangeWithVerifier(ctx, code, "")
}

// ExchangeWithVerifier is Exchange for an app registered with signIn "pkce": it has no client secret,
// and the code only works together with the verifier the browser kept when it began the sign-in (the
// browser SDK sends it to POST /session as "verifier").
func (a *App) ExchangeWithVerifier(ctx context.Context, code, verifier string) (*Session, error) {
	if code == "" {
		return nil, authErr(400, "code_required", "a launch code is required")
	}
	body := map[string]string{"clientId": a.cfg.AppKey, "code": code, "sdk": "go/" + Version}
	if verifier != "" {
		body["codeVerifier"] = verifier
	}
	if a.cfg.ClientSecret != "" {
		body["clientSecret"] = a.cfg.ClientSecret
	}
	out, err := a.call(ctx, http.MethodPost, "/token", body, "")
	if err != nil {
		return nil, err
	}
	return out.session(a), nil
}

// Refresh trades a still-valid token for a fresh one (the HR system re-reads the person's roles).
func (a *App) Refresh(ctx context.Context, token string) (*Session, error) {
	out, err := a.call(ctx, http.MethodPost, "/session/refresh", map[string]string{}, token)
	if err != nil {
		return nil, err
	}
	return out.session(a), nil
}

// Logout ends this sign-in on the HR system, so a copy of the token someone else took stops renewing too (it can still be
// used on the app's own server until it expires, at most ten minutes, unless the server asks the HR system on every
// request). With everywhere true every sign-in the person has to this app ends. It never fails the caller: the result says
// whether the HR system was told, and when it was not the token simply runs out.
func (a *App) Logout(ctx context.Context, token string, everywhere bool) bool {
	if token == "" {
		return false
	}
	body := map[string]any{}
	if everywhere {
		body["everywhere"] = true
	}
	_, err := a.call(ctx, http.MethodPost, "/session/logout", body, token)
	return err == nil
}

// Check asks the HR system whether the token is still good right now and what the person's roles are
// now. Removing someone's access, suspending the app or locking their account shows up here at once.
func (a *App) Check(ctx context.Context, token string) (*Identity, error) {
	out, err := a.call(ctx, http.MethodGet, "/session", nil, token)
	if err != nil {
		return nil, err
	}
	return out.session(a).Identity, nil
}

// TokenFrom reads the token from "Authorization: Bearer" or the session cookie.
func (a *App) TokenFrom(r *http.Request) string {
	if h := r.Header.Get("Authorization"); len(h) > 7 && strings.EqualFold(h[:7], "bearer ") {
		return strings.TrimSpace(h[7:])
	}
	if c, err := r.Cookie(a.cfg.CookieName); err == nil {
		return c.Value
	}
	return ""
}

// Identify verifies the caller. It returns (nil, nil) when no token was sent at all.
func (a *App) Identify(r *http.Request) (*Identity, error) {
	token := a.TokenFrom(r)
	if token == "" {
		return nil, nil
	}
	return a.verify(r.Context(), token)
}

// LauncherURL is where people open apps from; sending a signed-out visitor to
// LauncherURL + "?launch=<appKey>" brings them straight back signed in.
func (a *App) LauncherURL(ctx context.Context) string {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.launcherURL != "" && a.now().Sub(a.launcherTime) < 10*time.Minute {
		return a.launcherURL
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.cfg.APIURL+"/v1/apps/configuration", nil)
	if err != nil {
		return ""
	}
	res, err := a.client.Do(req)
	if err != nil {
		return a.launcherURL
	}
	defer res.Body.Close()
	var doc struct {
		LauncherURL string `json:"launcherUrl"`
	}
	_ = json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&doc)
	if doc.LauncherURL != "" {
		a.launcherURL, a.launcherTime = doc.LauncherURL, a.now()
	}
	return a.launcherURL
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeAuthError(w http.ResponseWriter, err error) {
	if ae, ok := err.(*AuthError); ok {
		writeJSON(w, ae.Status, map[string]any{"success": false, "error": ae.Message, "code": ae.Code})
		return
	}
	writeJSON(w, 500, map[string]any{"success": false, "error": "server error"})
}

// crossSite reports whether a browser sent this request from another site. The routes that set or clear the
// session cookie only answer the app's own pages: browsers label every request with Sec-Fetch-Site (a page cannot
// change it) and older ones send Origin on a POST. A request with neither (curl, a server calling a server) is not a
// browser being steered by another site, so it passes.
func crossSite(r *http.Request) bool {
	if site := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site"))); site != "" {
		return site != "same-origin" && site != "none"
	}
	origin := r.Header.Get("Origin")
	if origin == "" {
		return false
	}
	parsed, err := url.Parse(origin)
	if err != nil || parsed.Host == "" {
		return true
	}
	forwarded := strings.TrimSpace(strings.Split(r.Header.Get("X-Forwarded-Host"), ",")[0])
	for _, host := range []string{r.Host, forwarded} {
		if host != "" && strings.EqualFold(host, parsed.Host) {
			return false
		}
	}
	return true
}

// isJSON reports whether the request body is declared as JSON (parameters such as charset are ignored). A web form
// cannot send JSON, so asking for it keeps another site from posting a code here on a visitor's behalf.
func isJSON(r *http.Request) bool {
	media := strings.ToLower(strings.TrimSpace(strings.Split(r.Header.Get("Content-Type"), ";")[0]))
	return media == "application/json"
}

func writeCrossSite(w http.ResponseWriter) {
	writeJSON(w, 403, map[string]any{"success": false, "error": "sign-in requests have to come from this app's own pages", "code": "cross_site_blocked"})
}

func secureCookie(r *http.Request) bool {
	if strings.EqualFold(strings.Split(r.Header.Get("X-Forwarded-Proto"), ",")[0], "https") || r.TLS != nil {
		return true
	}
	host := r.Host
	return !(strings.HasPrefix(host, "localhost") || strings.HasPrefix(host, "127.0.0.1") || strings.HasPrefix(host, "[::1]"))
}

func (a *App) setCookie(w http.ResponseWriter, r *http.Request, value string, maxAge int) {
	http.SetCookie(w, &http.Cookie{
		Name: a.cfg.CookieName, Value: value, Path: "/", MaxAge: maxAge,
		HttpOnly: true, SameSite: http.SameSiteLaxMode, Secure: secureCookie(r),
	})
}

func identityJSON(i *Identity) map[string]any {
	out := map[string]any{"id": i.ID, "email": i.Email, "name": i.Name, "appRole": i.AppRole}
	if len(i.Scopes) > 0 {
		out["scopes"] = i.Scopes
	}
	if i.Employment != nil {
		out["employment"] = i.Employment
	}
	if i.Org != nil {
		out["org"] = i.Org
	}
	return out
}

// HR returns what the HR system answers for the HR data scopes: path is "/me", "/me/schedule", "/me/leave",
// "/directory" (optionally with "?q=name") or "/team". The answer is the JSON object as sent. A scope that is missing
// gives an *AuthError with Code scope_not_requested, scope_not_granted or scope_not_consented: carry on without it.
func (a *App) HR(ctx context.Context, token, path string) (map[string]any, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.cfg.APIURL+"/v1/apps"+path, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := a.client.Do(req)
	if err != nil {
		return nil, authErr(503, "hr_unreachable", "could not reach the HR system at %s: %v", a.cfg.APIURL, err)
	}
	defer res.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(io.LimitReader(res.Body, 4<<20)).Decode(&out)
	if ok, _ := out["success"].(bool); res.StatusCode >= 300 || !ok {
		status := 400
		switch {
		case res.StatusCode == 401 || res.StatusCode == 403:
			status = res.StatusCode
		case res.StatusCode >= 500:
			status = 502
		}
		code, _ := out["code"].(string)
		if code == "" {
			code = "hr_error"
		}
		msg, _ := out["error"].(string)
		if msg == "" {
			msg = http.StatusText(res.StatusCode)
		}
		return nil, &AuthError{Code: code, Message: msg, Status: status}
	}
	return out, nil
}

// Me, Schedule, Leave, Directory and Team are HR for each scope (see HR).
func (a *App) Me(ctx context.Context, token string) (map[string]any, error) {
	return a.HR(ctx, token, "/me")
}
func (a *App) Schedule(ctx context.Context, token string) (map[string]any, error) {
	return a.HR(ctx, token, "/me/schedule")
}
func (a *App) Leave(ctx context.Context, token string) (map[string]any, error) {
	return a.HR(ctx, token, "/me/leave")
}
func (a *App) Directory(ctx context.Context, token, query string) (map[string]any, error) {
	path := "/directory"
	if query != "" {
		path += "?q=" + url.QueryEscape(query)
	}
	return a.HR(ctx, token, path)
}
func (a *App) Team(ctx context.Context, token string) (map[string]any, error) {
	return a.HR(ctx, token, "/team")
}

// RequireScope wraps a handler (already behind Require) so only a person who has given the app all of these HR data
// scopes gets through; otherwise it answers 403 scope_required.
func (a *App) RequireScope(next http.Handler, scopes ...string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		who := From(r)
		if who == nil {
			writeJSON(w, 401, map[string]any{"success": false, "error": "sign in through the HR launcher to use this app", "code": "sign_in_required"})
			return
		}
		for _, scope := range scopes {
			if !who.HasScope(scope) {
				writeJSON(w, 403, map[string]any{"success": false, "error": "this needs HR data the person has not shared: " + scope, "code": "scope_required"})
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

// Routes serves the sign-in endpoints the browser SDK uses in server mode. Mount it with the prefix
// stripped, e.g. mux.Handle("/torch/", http.StripPrefix("/torch", app.Routes())):
//
//	POST /session  {"code": "...", "verifier": "..."}  trade the launch code (the verifier is for apps with no secret), set the session cookie
//	GET  /session                   who is signed in now (asks the HR system)
//	POST /refresh                   a fresh token, same cookie
//	POST /logout                    end this sign-in on the HR system, then clear the cookie
//	GET  /config                    which HR system this server uses, and where its launcher is
func (a *App) Routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /session", func(w http.ResponseWriter, r *http.Request) {
		if crossSite(r) {
			writeCrossSite(w)
			return
		}
		if !isJSON(r) {
			writeJSON(w, 415, map[string]any{"success": false, "error": "send the code as JSON (Content-Type: application/json)", "code": "json_required"})
			return
		}
		var body struct {
			Code     string `json:"code"`
			Verifier string `json:"verifier"`
		}
		_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&body)
		session, err := a.ExchangeWithVerifier(r.Context(), body.Code, body.Verifier)
		if err != nil {
			writeAuthError(w, err)
			return
		}
		a.setCookie(w, r, session.Token, session.ExpiresIn)
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, 200, map[string]any{"success": true, "user": identityJSON(session.Identity), "roles": session.Identity.Roles, "expiresIn": session.ExpiresIn})
	})
	mux.HandleFunc("GET /session", func(w http.ResponseWriter, r *http.Request) {
		token := a.TokenFrom(r)
		if token == "" {
			writeJSON(w, 401, map[string]any{"success": false, "error": "not signed in", "code": "sign_in_required"})
			return
		}
		who, err := a.verify(r.Context(), token)
		if err == nil {
			who, err = a.Check(r.Context(), token)
		}
		if err != nil {
			writeAuthError(w, err)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		expiresIn := int(time.Until(who.Expires).Seconds())
		if v, verr := a.verify(r.Context(), token); verr == nil {
			expiresIn = int(v.Expires.Sub(a.now()).Seconds())
		}
		writeJSON(w, 200, map[string]any{"success": true, "user": identityJSON(who), "roles": who.Roles, "expiresIn": expiresIn})
	})
	mux.HandleFunc("POST /refresh", func(w http.ResponseWriter, r *http.Request) {
		if crossSite(r) {
			writeCrossSite(w)
			return
		}
		token := a.TokenFrom(r)
		if token == "" {
			writeJSON(w, 401, map[string]any{"success": false, "error": "not signed in", "code": "sign_in_required"})
			return
		}
		session, err := a.Refresh(r.Context(), token)
		if err != nil {
			writeAuthError(w, err)
			return
		}
		a.setCookie(w, r, session.Token, session.ExpiresIn)
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, 200, map[string]any{"success": true, "user": identityJSON(session.Identity), "roles": session.Identity.Roles, "expiresIn": session.ExpiresIn})
	})
	mux.HandleFunc("POST /logout", func(w http.ResponseWriter, r *http.Request) {
		if crossSite(r) {
			writeCrossSite(w)
			return
		}
		// Tell the HR system first (it ends this sign-in for anyone holding a copy), then clear the cookie whatever it said.
		var body struct {
			Everywhere bool `json:"everywhere"`
		}
		_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&body)
		told := a.Logout(r.Context(), a.TokenFrom(r), body.Everywhere)
		a.setCookie(w, r, "", -1)
		writeJSON(w, 200, map[string]any{"success": true, "signedOutOnServer": told})
	})
	// HR data for the browser SDK's Torch.me() / schedule() / leave() / directory() / team() in server mode.
	for path, hrPath := range map[string]string{"/me": "/me", "/me/schedule": "/me/schedule", "/me/leave": "/me/leave", "/directory": "/directory", "/team": "/team"} {
		hrPath := hrPath
		mux.HandleFunc("GET "+path, func(w http.ResponseWriter, r *http.Request) {
			token := a.TokenFrom(r)
			if token == "" {
				writeJSON(w, 401, map[string]any{"success": false, "error": "not signed in", "code": "sign_in_required"})
				return
			}
			target := hrPath
			if hrPath == "/directory" && r.URL.RawQuery != "" {
				target += "?" + r.URL.RawQuery
			}
			out, err := a.HR(r.Context(), token, target)
			if err != nil {
				writeAuthError(w, err)
				return
			}
			w.Header().Set("Cache-Control", "no-store")
			writeJSON(w, 200, out)
		})
	}
	mux.HandleFunc("GET /config", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"success": true, "apiUrl": a.cfg.APIURL, "appKey": a.cfg.AppKey, "launcherUrl": a.LauncherURL(r.Context())})
	})
	return mux
}

// Require wraps a handler so only a verified person holding at least one of the roles gets through.
// With no roles it admits any verified person. It answers 401 for no/invalid token, 403 for the wrong role.
func (a *App) Require(next http.Handler, roles ...string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		who, err := a.Identify(r)
		if err != nil {
			writeAuthError(w, err)
			return
		}
		if who == nil {
			writeJSON(w, 401, map[string]any{"success": false, "error": "sign in through the HR launcher to use this app", "code": "sign_in_required"})
			return
		}
		if len(roles) > 0 {
			allowed := false
			for _, role := range roles {
				allowed = allowed || who.Can(role)
			}
			if !allowed {
				writeJSON(w, 403, map[string]any{"success": false, "error": "this needs one of the roles: " + strings.Join(roles, ", "), "code": "role_required"})
				return
			}
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), identityKey{}, who)))
	})
}

type identityKey struct{}

// From returns the verified person that Require put on the request, or nil.
func From(r *http.Request) *Identity {
	who, _ := r.Context().Value(identityKey{}).(*Identity)
	return who
}
