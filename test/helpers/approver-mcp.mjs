// Permission-prompt MCP tool for headless verification: Claude Code calls `approve` whenever a
// tool call needs a permission decision. It logs the request and answers per APPROVER_DECISION.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "node:fs";
const decision = process.env.APPROVER_DECISION || "deny";
const log = process.env.APPROVER_LOG || "/tmp/approver.log.jsonl";
const server = new McpServer({ name: "approver", version: "0.1.0" });
server.registerTool("approve", { description: "permission prompt", inputSchema: { tool_name: z.string(), input: z.any().optional(), tool_use_id: z.string().optional() } },
  async ({ tool_name, input, tool_use_id }) => {
    fs.appendFileSync(log, JSON.stringify({ t: new Date().toISOString(), tool_name, input, tool_use_id, decision }) + "\n");
    const body = decision === "allow" ? { behavior: "allow", updatedInput: input ?? {} } : { behavior: "deny", message: `approver: denied ${tool_name} (scenario)` };
    return { content: [{ type: "text", text: JSON.stringify(body) }] };
  });
await server.connect(new StdioServerTransport());
