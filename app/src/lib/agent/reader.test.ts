import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTtlCache } from "./cache.ts";
import { createAgentReader } from "./reader.ts";
import { loadAgentEnv } from "./network.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function viewResult(value: unknown): Response {
  return jsonResponse({
    jsonrpc: "2.0",
    id: "keyless-trust",
    result: { result: [...Buffer.from(JSON.stringify(value))] },
  });
}

describe("testnet guard", () => {
  it("defaults to the m10 testnet contract and fastnear", () => {
    const env = loadAgentEnv({});
    assert.equal(env.contractId, "m10.keyless-trust-dev-54ef71.testnet");
    assert.equal(env.nearRpc, "https://rpc.testnet.fastnear.com");
    assert.equal(env.solanaRpc, "https://api.devnet.solana.com");
  });

  it("accepts another testnet NEAR host", () => {
    const env = loadAgentEnv({ KEYLESS_TRUST_NEAR_RPC: "https://rpc.testnet.near.org" });
    assert.equal(env.nearRpc, "https://rpc.testnet.near.org");
  });

  it("refuses a mainnet MPC signer before any RPC call", async () => {
    let calls = 0;
    const agent = createAgentReader(loadAgentEnv({}), {
      fetch: async () => {
        calls += 1;
        throw new Error("should not fetch");
      },
    });
    await assert.rejects(
      agent.derivedPublicKey("trust/1/raise", "m10.keyless-trust-dev-54ef71.testnet", "v1.signer.near"),
      /Refusing mainnet/,
    );
    assert.equal(calls, 0);
  });

  it("refuses a mainnet contract, NEAR RPC, and Solana RPC", () => {
    assert.throws(() => loadAgentEnv({ NEXT_PUBLIC_CONTRACT_ID: "trust.near" }), /Refusing mainnet/);
    assert.throws(() => loadAgentEnv({ KEYLESS_TRUST_NEAR_RPC: "https://rpc.mainnet.near.org" }), /Refusing mainnet/);
    assert.throws(
      () => loadAgentEnv({ KEYLESS_TRUST_SOLANA_RPC: "https://api.mainnet-beta.solana.com" }),
      /Refusing mainnet/,
    );
    assert.throws(() => loadAgentEnv({ KEYLESS_TRUST_NEAR_RPC: "https://rpc.near.org" }), /Refusing mainnet/);
  });
});

describe("NEAR read cache", () => {
  it("reuses a view response and does not cache a rate limit", async () => {
    let calls = 0;
    const fetchImpl = async (_url: string, init?: RequestInit): Promise<Response> => {
      calls += 1;
      const request = JSON.parse(String(init?.body)) as { method: string };
      if (calls === 1) return jsonResponse({ jsonrpc: "2.0", id: "keyless-trust" }, 429);
      assert.equal(request.method, "query");
      return viewResult([{ id: 1 }]);
    };
    const agent = createAgentReader(loadAgentEnv({}), { fetch: fetchImpl, ttlMs: 20_000, now: () => 1_000 });
    await assert.rejects(agent.view("list_trusts", { from_index: 0, limit: 20 }), /rate-limited/);
    const first = await agent.view<Array<{ id: number }>>("list_trusts", { from_index: 0, limit: 20 });
    const second = await agent.view<Array<{ id: number }>>("list_trusts", { from_index: 0, limit: 20 });
    assert.equal(first[0]?.id, 1);
    assert.deepEqual(second, first);
    assert.equal(calls, 2);
  });

  it("drops a cached value after the ttl", async () => {
    let now = 0;
    let loads = 0;
    const cache = createTtlCache(20, () => now);
    const first = await cache.get("k", async () => {
      loads += 1;
      return "a";
    });
    now = 19;
    const second = await cache.get("k", async () => {
      loads += 1;
      return "b";
    });
    now = 20;
    const third = await cache.get("k", async () => {
      loads += 1;
      return "c";
    });
    assert.equal(first, "a");
    assert.equal(second, "a");
    assert.equal(third, "c");
    assert.equal(loads, 2);
  });
});
