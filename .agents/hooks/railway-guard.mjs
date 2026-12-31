#!/usr/bin/env node
import fs from "node:fs";

const DENIED_TOOLS = new Set(["railway-agent"]);
const ASK_TOOLS = new Set(["create-tcp-proxy", "generate-domain"]);

function normalizeToolName(raw) {
  const lower = String(raw ?? "").trim().toLowerCase();
  if (!lower) return "";
  // Handle direct or prefixed names like "mcp__railway__railway-agent" or "railway:railway-agent"
  const parts = lower.split(/(?:__|:|\/)/);
  return parts[parts.length - 1] ?? lower;
}

function respond(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

let input;
try {
  const raw = fs.readFileSync(0, "utf8");
  input = JSON.parse(raw);
} catch (err) {
  process.stderr.write(`railway-guard: failed to parse hook stdin JSON: ${err.message}\n`);
  process.exit(1);
}

const toolCall = input?.toolCall ?? {};
const callName = String(toolCall.name ?? "").trim().toLowerCase();
const args = toolCall.args && typeof toolCall.args === "object" ? toolCall.args : {};

const serverName = String(
  args.ServerName ?? args.serverName ?? args.server_name ?? ""
)
  .trim()
  .toLowerCase();

const mcpToolName = String(
  args.ToolName ?? args.toolName ?? args.tool_name ?? ""
)
  .trim()
  .toLowerCase();

// If this is a generic MCP call to a non-Railway server, allow it.
if (mcpToolName && serverName && serverName !== "railway") {
  respond({ decision: "allow" });
  process.exit(0);
}

const targetTool = normalizeToolName(mcpToolName || callName);

if (DENIED_TOOLS.has(targetTool)) {
  respond({
    decision: "deny",
    reason:
      "Blocked by project policy: never use Railway's AI agent tool (railway-agent) because it spins up billed VMs. Use direct Railway MCP tools or the Railway CLI instead.",
  });
  process.exit(0);
}

if (ASK_TOOLS.has(targetTool)) {
  respond({
    decision: "ask",
    reason:
      "Confirm before exposing a Railway service publicly. Project policy requires keeping all databases private on *.railway.internal.",
  });
  process.exit(0);
}

respond({ decision: "allow" });
