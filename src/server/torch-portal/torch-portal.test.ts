import { generateKeyPair, SignJWT, type CryptoKey } from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { verifyTorchToken } from "./identity";
import kit from "../../../.torch/version.json";
import { handleTorchPortalRequest } from "./routes";
import { TORCH_SDK_REPORT } from "./sdk-version";

const API = "https://hr.example.com";
let signing: CryptoKey;
let getKey: () => Promise<CryptoKey>;

beforeAll(async () => {
  const keys = await generateKeyPair("EdDSA", { crv: "Ed25519" });
  signing = keys.privateKey;
  getKey = async () => keys.publicKey;
});

async function token(
  claims: {
    roles?: string[];
    aud?: string;
    iss?: string;
    exp?: string;
    key?: CryptoKey;
  } = {},
) {
  return new SignJWT({
    email: "ana@example.com",
    name: "Ana",
    roles: claims.roles ?? ["user"],
  })
    .setProtectedHeader({ alg: "EdDSA" })
    .setSubject("emp_1")
    .setAudience(claims.aud ?? "open_seo")
    .setIssuer(claims.iss ?? API)
    .setIssuedAt()
    .setExpirationTime(claims.exp ?? "10m")
    .sign(claims.key ?? signing);
}

const get = (path: string, init: RequestInit = {}) =>
  handleTorchPortalRequest(
    new Request(`https://seo.example.com${path}`, init),
    { apiUrl: API, getKey },
  );

describe("portal tokens", () => {
  it("accepts a genuine token and refuses every kind of bad one", async () => {
    await expect(
      verifyTorchToken(await token(), API, getKey),
    ).resolves.toMatchObject({ sub: "emp_1", roles: ["user"] });

    const other = await generateKeyPair("EdDSA", { crv: "Ed25519" });
    const bad = [
      await token({ key: other.privateKey }), // signed with another key
      await token({ exp: "-1m" }), // expired
      await token({ aud: "another_app" }),
      await token({ iss: "https://evil.example.com" }),
      // unsigned (alg none)
      `${btoa(JSON.stringify({ alg: "none" }))}.${btoa(JSON.stringify({ sub: "x", aud: "open_seo", iss: API, roles: ["operator"] }))}.`,
      "not-a-jwt",
    ];
    for (const value of bad) {
      await expect(verifyTorchToken(value, API, getKey)).resolves.toBeNull();
    }
  });
});

describe("portal routes", () => {
  it("answers /api/me 401 to anyone without a good token, 200 to any signed-in person", async () => {
    expect((await get("/api/me"))?.status).toBe(401);
    expect(
      (await get("/api/me", { headers: { Authorization: "Bearer junk" } }))
        ?.status,
    ).toBe(401);
    expect(
      (
        await get("/api/me", {
          headers: { Authorization: `Bearer ${await token()}` },
        })
      )?.status,
    ).toBe(200);
  });

  it("lets only the operator role through /api/me/operator, by header or cookie", async () => {
    const user = await token();
    const operator = await token({ roles: ["user", "operator"] });
    expect((await get("/api/me/operator"))?.status).toBe(401);
    expect(
      (
        await get("/api/me/operator", {
          headers: { Authorization: `Bearer ${user}` },
        })
      )?.status,
    ).toBe(403);
    expect(
      (
        await get("/api/me/operator", {
          headers: { Authorization: `Bearer ${operator}` },
        })
      )?.status,
    ).toBe(200);
    expect(
      (
        await get("/api/me/operator", {
          headers: { Cookie: `torch_session=${operator}` },
        })
      )?.status,
    ).toBe(200);
  });

  it("trades a launch code for an HttpOnly session cookie and forwards the PKCE verifier", async () => {
    const portal = vi.fn<typeof fetch>(async () =>
      Response.json({
        success: true,
        token: await token({ roles: ["operator"] }),
        expiresIn: 600,
      }),
    );
    const response = await handleTorchPortalRequest(
      new Request("https://seo.example.com/torch/session", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({ code: "tlc_1", verifier: "v".repeat(43) }),
      }),
      { apiUrl: API, getKey, fetchImpl: portal },
    );
    expect(response?.status).toBe(200);
    expect(response?.headers.get("set-cookie")).toMatch(
      /^torch_session=.+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/,
    );
    const sent = portal.mock.calls[0]?.[1]?.body;
    expect(JSON.parse(typeof sent === "string" ? sent : "")).toEqual({
      clientId: "open_seo",
      code: "tlc_1",
      codeVerifier: "v".repeat(43),
      sdk: `node/${kit.sdk}`,
    });
  });

  it("reports the vendored SDK kit's version in the form the portal accepts", () => {
    expect(TORCH_SDK_REPORT).toBe(`node/${kit.sdk}`);
    expect(TORCH_SDK_REPORT).toMatch(/^node\/\d{1,3}\.\d{1,3}\.\d{1,3}$/);
  });

  it("renews the session with the portal and sets the new token as the cookie", async () => {
    const old = await token();
    const portal = vi.fn<typeof fetch>(async () =>
      Response.json({
        success: true,
        token: await token({ roles: ["operator"] }),
        expiresIn: 600,
      }),
    );
    const response = await handleTorchPortalRequest(
      new Request("https://seo.example.com/torch/refresh", {
        method: "POST",
        headers: {
          Cookie: `torch_session=${old}`,
          "Sec-Fetch-Site": "same-origin",
        },
      }),
      { apiUrl: API, getKey, fetchImpl: portal },
    );
    expect(response?.status).toBe(200);
    const cookie = response?.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/^torch_session=.+Max-Age=600/);
    expect(cookie).not.toContain(encodeURIComponent(old));
    expect(portal.mock.calls[0]?.[0]).toBe(`${API}/v1/apps/session/refresh`);
    expect(
      new Headers(portal.mock.calls[0]?.[1]?.headers).get("authorization"),
    ).toBe(`Bearer ${old}`);
  });

  it("sets no cookie when the portal returns a token this app would refuse", async () => {
    const portal = vi.fn<typeof fetch>(async () =>
      Response.json({
        success: true,
        token: await token({ aud: "another_app" }),
        expiresIn: 600,
      }),
    );
    const response = await handleTorchPortalRequest(
      new Request("https://seo.example.com/torch/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "tlc_1" }),
      }),
      { apiUrl: API, getKey, fetchImpl: portal },
    );
    expect(response?.status).toBe(502);
    expect(response?.headers.get("set-cookie")).toBeNull();
  });

  it("refuses sign-in posts from another site, and non-JSON posts", async () => {
    const post = (headers: Record<string, string>) =>
      get("/torch/session", {
        method: "POST",
        headers,
        body: JSON.stringify({ code: "tlc_1" }),
      });
    expect(
      (
        await post({
          "Content-Type": "application/json",
          "Sec-Fetch-Site": "cross-site",
        })
      )?.status,
    ).toBe(403);
    expect(
      (
        await post({
          "Content-Type": "application/json",
          Origin: "https://evil.example.com",
        })
      )?.status,
    ).toBe(403);
    expect(
      (await post({ "Content-Type": "application/x-www-form-urlencoded" }))
        ?.status,
    ).toBe(415);
  });

  it("leaves every other path to the app", async () => {
    expect(await get("/projects")).toBeNull();
    expect(await get("/api/health")).toBeNull();
  });
});
