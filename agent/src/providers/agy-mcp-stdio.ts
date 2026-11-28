import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const endpoint = process.env.NAKO_TOOL_ENDPOINT!;
const headers = { authorization: `Bearer ${process.env.NAKO_TOOL_TOKEN}`, "content-type": "application/json" };
async function request(params?: unknown) {
  const response = await fetch(endpoint, {
    method: params ? "POST" : "GET",
    body: params ? JSON.stringify(params) : undefined,
    headers,
  });
  if (!response.ok) throw new Error(`Nako tool host returned HTTP ${response.status}`);
  return response.json();
}
const server = new Server({ name: "nako", version: "1" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => request());
server.setRequestHandler(CallToolRequestSchema, (req) => request(req.params));
await server.connect(new StdioServerTransport());
