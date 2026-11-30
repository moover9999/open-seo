import { beforeEach, describe, expect, it, vi } from "vitest";

const { workerEnv, torch, local } = vi.hoisted(() => ({
  workerEnv: {} as Record<string, string | undefined>,
  torch: vi.fn(),
  local: vi.fn(),
}));
vi.mock("cloudflare:workers", () => ({ env: workerEnv }));
vi.mock("./delegated", () => ({ resolveLocalNoAuthContext: local }));
vi.mock("./torchPortal", () => ({ resolveTorchPortalContext: torch }));
vi.mock("./cloudflareAccess", () => ({
  resolveCloudflareAccessContext: vi.fn(),
}));
vi.mock("./everyApp", () => ({ resolveEveryAppContext: vi.fn() }));
vi.mock("./hosted", () => ({ resolveHostedContext: vi.fn() }));

import { resolveUserContextFromHeaders } from "./resolve";

const withToken = new Headers({ Authorization: "Bearer t" });

describe("portal sign-in is opt-in", () => {
  beforeEach(() => {
    local.mockResolvedValue({ userId: "local-admin" });
    torch.mockResolvedValue({ userId: "torch:emp_1" });
  });

  it("never reads a portal token unless AUTH_MODE=torch_portal", async () => {
    workerEnv.AUTH_MODE = "local_noauth";
    await expect(resolveUserContextFromHeaders(withToken)).resolves.toEqual({
      userId: "local-admin",
    });
    expect(torch).not.toHaveBeenCalled();
  });

  it("reads it when AUTH_MODE=torch_portal", async () => {
    workerEnv.AUTH_MODE = "torch_portal";
    await expect(resolveUserContextFromHeaders(withToken)).resolves.toEqual({
      userId: "torch:emp_1",
    });
    expect(local).not.toHaveBeenCalled();
  });
});
