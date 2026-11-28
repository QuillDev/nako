/** Claude Code discovers Nako's tool schemas here. The Bun agent loop executes each returned call. */
import { readFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const tools = JSON.parse(readFileSync(process.argv[2]!, "utf8"));
const server = new Server({ name: "nako", version: "1" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, () => ({
  content: [{ type: "text", text: "Nako will execute this tool and return its result in the next round." }],
}));
await server.connect(new StdioServerTransport());
