import { describe, expect, it, vi } from "vitest";
import type * as Identity from "@/server/torch-portal/identity";

const { verify } = vi.hoisted(() => ({ verify: vi.fn() }));
vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("./delegated", () => ({
  ensureUserRecord: vi.fn(async (_userId: string, email: string) => email),
  ensureLocalWorkspaceOrganization: vi.fn(async () => "delegated-local-admin"),
}));
vi.mock("@/server/torch-portal/identity", async (original) => ({
  ...(await original<typeof Identity>()),
  verifyTorchToken: verify,
}));

import { resolveTorchPortalContext } from "./torchPortal";

const withToken = new Headers({ Authorization: "Bearer t" });

describe("AUTH_MODE=torch_portal", () => {
  it("needs a token, and the operator role on it", async () => {
    await expect(
      resolveTorchPortalContext(new Headers()),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });

    verify.mockResolvedValueOnce(null);
    await expect(resolveTorchPortalContext(withToken)).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });

    verify.mockResolvedValueOnce({
      sub: "emp_1",
      email: "ana@example.com",
      roles: ["user"],
    });
    await expect(resolveTorchPortalContext(withToken)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("puts an operator in the workspace local_noauth used, under a prefixed user id", async () => {
    verify.mockResolvedValueOnce({
      sub: "emp_1",
      email: "ana@example.com",
      roles: ["user", "operator"],
    });
    await expect(resolveTorchPortalContext(withToken)).resolves.toEqual({
      userId: "torch:emp_1",
      userEmail: "ana@example.com",
      emailVerified: true,
      organizationId: "delegated-local-admin",
      role: "owner",
    });
  });
});
