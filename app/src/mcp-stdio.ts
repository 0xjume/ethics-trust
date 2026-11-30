import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { AGENT_INSTRUCTIONS } from "./lib/agent/facts";
import { liveReader } from "./lib/agent/reader";
import { registerAgentTools } from "./lib/agent/register";

serveStdio(() => {
  const server = new McpServer(
    { name: "keyless-trust", version: "0.1.0" },
    { instructions: AGENT_INSTRUCTIONS },
  );
  registerAgentTools(server, liveReader());
  return server;
});
