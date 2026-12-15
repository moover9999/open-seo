import { env } from "cloudflare:workers";
import { AppError } from "@/server/lib/errors";
import type { OpenSeoToolDefinition, ToolSchema } from "@/server/mcp/server";

// The Torch Search Console connection (handleTorchSearchConsoleMcpRequest) is pinned to one
// project, and withMcpProjectAuth already rejects any other projectId. These research tools
// are billed per request by DataForSEO, so the connection also gets a daily call budget.
// The count lives in memory: a restart resets it, which is acceptable for a spend guard on a
// single container. A call is one tool invocation, and a bulk call (up to 10 queries) is one call.
export const DEFAULT_DAILY_RESEARCH_CALLS = 100;
const MAX_DAILY_RESEARCH_CALLS = 10_000;

const usage = new Map<string, number>();

export function parseDailyResearchLimit(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "")
    return DEFAULT_DAILY_RESEARCH_CALLS;
  const parsed = Number(raw);
  return Number.isInteger(parsed) &&
    parsed >= 0 &&
    parsed <= MAX_DAILY_RESEARCH_CALLS
    ? parsed
    : DEFAULT_DAILY_RESEARCH_CALLS;
}

export function consumeScopedResearchCall(
  limit: number,
  now = new Date(),
): number {
  const day = now.toISOString().slice(0, 10);
  for (const key of usage.keys()) if (key !== day) usage.delete(key);
  const used = usage.get(day) ?? 0;
  if (used >= limit) {
    throw new AppError(
      "RATE_LIMITED",
      `This connection's daily research limit of ${limit} calls is used up. It resets at 00:00 UTC.`,
    );
  }
  usage.set(day, used + 1);
  return used + 1;
}

export function resetScopedResearchUsage() {
  usage.clear();
}

export function scopedResearchDailyLimit(): number {
  return parseDailyResearchLimit(env.OPENSEO_MCP_DAILY_RESEARCH_CALLS);
}

export function withScopedResearchBudget<Input extends ToolSchema>(
  tool: OpenSeoToolDefinition<Input>,
  limit: number,
): OpenSeoToolDefinition<Input> {
  return {
    ...tool,
    handler: (args, context) => {
      consumeScopedResearchCall(limit);
      return tool.handler(args, context);
    },
  };
}
