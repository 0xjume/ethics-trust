import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { POST } from "../../app/api/mcp/route.ts";

const ACCEPT = "application/json, text/event-stream";

async function rpc(body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; text: string; session: string | null }> {
  const response = await POST(
    new Request("https://trust.ethics.ltd/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: ACCEPT,
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  );
  return {
    status: response.status,
    text: await response.text(),
    session: response.headers.get("mcp-session-id"),
  };
}

function message(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed);
  const data = trimmed
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .find((line) => line.startsWith("{"));
  if (!data) throw new Error(`No JSON-RPC body in ${text.slice(0, 400)}`);
  return JSON.parse(data);
}

describe("MCP route", () => {
  it("lists the five read-only tools", async () => {
    const opened = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "keyless-trust-test", version: "0.0.0" },
      },
    });
    assert.equal(opened.status, 200, opened.text);
    const initialized = message(opened.text) as { result?: { serverInfo?: { name?: string } } };
    assert.equal(initialized.result?.serverInfo?.name, "keyless-trust");

    const listed = await rpc(
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      opened.session ? { "mcp-session-id": opened.session } : {},
    );
    assert.equal(listed.status, 200, listed.text);
    const body = message(listed.text) as { result?: { tools?: Array<{ name: string }> } };
    const names = (body.result?.tools ?? []).map((tool) => tool.name).sort();
    assert.deepEqual(names, [
      "get_contribution_instructions",
      "get_refund_or_claim_status",
      "get_trust",
      "list_trusts",
      "verify_trust",
    ]);
  });
});
