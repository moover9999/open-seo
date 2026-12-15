import { createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { MCP_AUTH_CONTEXT_PROP } from "@/server/mcp/context";
import { handleTorchSearchConsoleMcpRequest } from "@/server/mcp/transport";

const mocks = vi.hoisted(() => ({
  ensureLocalWorkspaceOrganization: vi.fn(),
  ensureUserRecord: vi.fn(),
  createOpenSeoMcpServer: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("@/middleware/ensure-user/delegated", () => ({
  resolveLocalNoAuthContext: vi.fn(),
  ensureLocalWorkspaceOrganization: mocks.ensureLocalWorkspaceOrganization,
  ensureUserRecord: mocks.ensureUserRecord,
}));
vi.mock("@/lib/auth", () => ({
  getHostedBaseUrl: () => "https://open-seo.test",
}));
vi.mock("@/server/mcp/server", () => ({
  createOpenSeoMcpServer: (props?: unknown) => {
    mocks.createOpenSeoMcpServer(props);
    return new McpServer({ name: "OpenSEO MCP", version: "0.0.11" });
  },
}));
vi.mock("agents/mcp/server", () => ({
  createMcpHandler: () => async () =>
    Response.json({ handledBy: "modern" }, { status: 200 }),
}));

const ctx: ExecutionContext = {
  waitUntil() {},
  passThroughOnException() {},
  props: {},
};

function createMcpRequest(headers?: Record<string, string>) {
  return new Request("https://open-seo.test/mcp", {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
}

describe("Torch Search Console MCP transport", () => {
  const credential = "a".repeat(64);
  const projectId = "a4c8159c-4db3-4b38-9aef-10d6527e090a";
  const config = {
    OPENSEO_MCP_TOKEN_SHA256: createHash("sha256")
      .update(credential)
      .digest("hex"),
    OPENSEO_MCP_PROJECT_ID: projectId,
  };

  it("keeps the route disabled without both settings", async () => {
    const response = await handleTorchSearchConsoleMcpRequest(
      createMcpRequest(),
      {},
      ctx,
    );
    expect(response.status).toBe(404);
  });

  it.each([
    undefined,
    "Bearer " + "b".repeat(64),
    "Bearer " + config.OPENSEO_MCP_TOKEN_SHA256,
  ])(
    "denies missing, invalid, or hashed credentials before resolving the workspace",
    async (authorization) => {
      const request = createMcpRequest(
        authorization ? { Authorization: authorization } : {},
      );
      const response = await handleTorchSearchConsoleMcpRequest(
        request,
        config,
        ctx,
      );
      expect(response.status).toBe(401);
      expect(mocks.ensureLocalWorkspaceOrganization).not.toHaveBeenCalled();
    },
  );

  it("dispatches verified credentials with a single-project scope", async () => {
    mocks.ensureLocalWorkspaceOrganization.mockResolvedValue("torch-workspace");
    const request = createMcpRequest({ Authorization: `Bearer ${credential}` });
    const response = await handleTorchSearchConsoleMcpRequest(
      request,
      config,
      ctx,
    );
    expect(response.status).toBe(200);
    expect(mocks.createOpenSeoMcpServer).toHaveBeenCalledWith({
      [MCP_AUTH_CONTEXT_PROP]: {
        organizationId: "torch-workspace",
        gscProjectId: projectId,
        role: "member",
        baseUrl: "https://open-seo.test",
        userId: "service:search-console",
        userEmail: "search-console@localhost",
      },
    });
  });

  const operatorCredential = "c".repeat(64);
  const operatorConfig = {
    ...config,
    OPENSEO_MCP_OPERATOR_TOKEN_SHA256: createHash("sha256")
      .update(operatorCredential)
      .digest("hex"),
  };

  it("gives the operator credential the whole workspace, without a project setting", async () => {
    mocks.ensureLocalWorkspaceOrganization.mockResolvedValue("torch-workspace");
    mocks.ensureUserRecord.mockResolvedValue("mcp-operator@localhost");
    const response = await handleTorchSearchConsoleMcpRequest(
      createMcpRequest({ Authorization: `Bearer ${operatorCredential}` }),
      {
        OPENSEO_MCP_OPERATOR_TOKEN_SHA256:
          operatorConfig.OPENSEO_MCP_OPERATOR_TOKEN_SHA256,
      },
      ctx,
    );
    expect(response.status).toBe(200);
    expect(mocks.createOpenSeoMcpServer).toHaveBeenCalledWith({
      [MCP_AUTH_CONTEXT_PROP]: {
        organizationId: "torch-workspace",
        role: "owner",
        baseUrl: "https://open-seo.test",
        userId: "service:mcp-operator",
        userEmail: "mcp-operator@localhost",
      },
    });
  });

  it("keeps the Search Console credential scoped when both are configured", async () => {
    mocks.ensureLocalWorkspaceOrganization.mockResolvedValue("torch-workspace");
    await handleTorchSearchConsoleMcpRequest(
      createMcpRequest({ Authorization: `Bearer ${credential}` }),
      operatorConfig,
      ctx,
    );
    expect(mocks.createOpenSeoMcpServer).toHaveBeenCalledWith({
      [MCP_AUTH_CONTEXT_PROP]: {
        organizationId: "torch-workspace",
        gscProjectId: projectId,
        role: "member",
        baseUrl: "https://open-seo.test",
        userId: "service:search-console",
        userEmail: "search-console@localhost",
      },
    });
    expect(mocks.ensureUserRecord).not.toHaveBeenCalled();
  });
});
