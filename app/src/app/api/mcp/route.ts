import { createMcpHandler } from "mcp-handler";
import { AGENT_INSTRUCTIONS } from "@/lib/agent/facts";
import { registerAgentTools } from "@/lib/agent/register";
import { liveReader } from "@/lib/agent/reader";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;

const handler = createMcpHandler(
  (server) => {
    registerAgentTools(server, liveReader());
  },
  {
    serverInfo: { name: "keyless-trust", version: "0.1.0" },
    instructions: AGENT_INSTRUCTIONS,
  },
);

export { handler as GET, handler as POST };
