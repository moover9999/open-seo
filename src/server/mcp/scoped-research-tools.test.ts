import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkersOAuthMcpProps } from "./context";
import {
  consumeScopedResearchCall,
  DEFAULT_DAILY_RESEARCH_CALLS,
  parseDailyResearchLimit,
  resetScopedResearchUsage,
} from "./scoped-research-budget";
import { createOpenSeoMcpServer } from "./server";

vi.mock("cloudflare:workers", () => ({
  env: {},
  waitUntil: (promise: Promise<unknown>) => void promise,
  DurableObject: class {
    readonly ctx = null;
  },
}));
vi.mock("@/server/lib/posthog", () => ({
  captureServerEvent: vi.fn(),
  captureServerError: vi.fn(),
}));
vi.mock("@/server/lib/self-host-telemetry", () => ({
  incrementSelfHostMcpToolCallCount: vi.fn(),
}));

const PROJECT = "a4c8159c-4db3-4b38-9aef-10d6527e090a";
const OTHER_PROJECT = "11111111-2222-4333-8444-555555555555";

async function connect(scoped: boolean) {
  const server = createOpenSeoMcpServer(
    createWorkersOAuthMcpProps({
      userId: "service:search-console",
      userEmail: "search-console@localhost",
      organizationId: "org_test",
      role: scoped ? "member" : "owner",
      baseUrl: "https://open-seo.test",
      ...(scoped
        ? { gscProjectId: PROJECT }
        : { clientId: "client_test", scopes: ["mcp"] }),
    }),
  );
  const client = new Client({ name: "scoped-research", version: "1" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

describe("daily research budget", () => {
  beforeEach(() => resetScopedResearchUsage());

  it("allows calls up to the limit, then refuses until the next UTC day", () => {
    const day1 = new Date("2026-12-01T10:00:00Z");
    expect(consumeScopedResearchCall(2, day1)).toBe(1);
    expect(consumeScopedResearchCall(2, day1)).toBe(2);
    expect(() => consumeScopedResearchCall(2, day1)).toThrow(
      /daily research limit of 2/,
    );
    expect(consumeScopedResearchCall(2, new Date("2026-12-02T00:00:01Z"))).toBe(
      1,
    );
  });

  it("treats a zero limit as research switched off", () => {
    expect(() => consumeScopedResearchCall(0)).toThrow();
  });

  it("falls back to the default for missing or malformed settings", () => {
    expect(parseDailyResearchLimit(undefined)).toBe(
      DEFAULT_DAILY_RESEARCH_CALLS,
    );
    expect(parseDailyResearchLimit("")).toBe(DEFAULT_DAILY_RESEARCH_CALLS);
    expect(parseDailyResearchLimit("lots")).toBe(DEFAULT_DAILY_RESEARCH_CALLS);
    expect(parseDailyResearchLimit("-5")).toBe(DEFAULT_DAILY_RESEARCH_CALLS);
    expect(parseDailyResearchLimit("1e9")).toBe(DEFAULT_DAILY_RESEARCH_CALLS);
    expect(parseDailyResearchLimit("25")).toBe(25);
    expect(parseDailyResearchLimit("0")).toBe(0);
  });
});

describe("scoped Search Console connection", () => {
  it("exposes read-only research tools and no tool that writes, saves or schedules", async () => {
    const names = (await (await connect(true)).listTools()).tools.map(
      (t) => t.name,
    );
    expect(new Set(names)).toEqual(
      new Set([
        "whoami",
        "list_projects",
        "get_search_console_performance",
        "inspect_urls",
        "research_keywords",
        "get_keyword_metrics",
        "get_suggested_keywords",
        "get_serp_results",
        "get_domain_overview",
        "get_domain_keyword_suggestions",
        "get_backlinks_overview",
        "get_ranked_keywords",
        "get_backlinks_profile",
        "get_ai_visibility_tracker",
        "get_ai_visibility_run",
        "get_ai_visibility_results",
        "get_ai_visibility_sources",
        "get_ai_visibility_answer",
        "get_ai_visibility_trend",
      ]),
    );
    for (const forbidden of [
      "create_project",
      "save_keywords",
      "remove_saved_keywords",
      "create_rank_tracker",
      "run_ai_visibility_check",
      "save_ai_visibility_tracker",
      "set_ai_visibility_schedule",
      "export_ai_visibility_data",
      "update_project_context",
      "delete_report",
    ]) {
      expect(names).not.toContain(forbidden);
    }
  });

  it("leaves the full tool list untouched for ordinary connections", async () => {
    const names = (await (await connect(false)).listTools()).tools.map(
      (t) => t.name,
    );
    expect(names).toContain("create_project");
    expect(names).toContain("save_keywords");
    expect(names.length).toBeGreaterThan(30);
  });

  it("refuses AI visibility reads on any project other than the bound one", async () => {
    const result = await (
      await connect(true)
    ).callTool({
      name: "get_ai_visibility_sources",
      arguments: { projectId: OTHER_PROJECT },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(
      /FORBIDDEN|forbidden|not allowed|access/i,
    );
  });

  it("refuses research on any project other than the bound one", async () => {
    resetScopedResearchUsage();
    const client = await connect(true);
    const result = await client.callTool({
      name: "get_serp_results",
      arguments: {
        projectId: OTHER_PROJECT,
        queries: [{ keyword: "asn lookup" }],
      },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(
      /FORBIDDEN|forbidden|not allowed|access/i,
    );
  });

  it("refuses competitor gap reads on any project other than the bound one", async () => {
    resetScopedResearchUsage();
    const client = await connect(true);
    for (const [name, args] of [
      ["get_ranked_keywords", { target: "example.com" }],
      ["get_backlinks_profile", { target: "example.com" }],
    ] as const) {
      const result = await client.callTool({
        name,
        arguments: { projectId: OTHER_PROJECT, ...args },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toMatch(
        /FORBIDDEN|forbidden|not allowed|access/i,
      );
    }
  });
});
