import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createDiscordMcpServer } from "./mcp.ts";

await createDiscordMcpServer().connect(new StdioServerTransport());
