import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentReader, IndexedResult, NearTransaction, SolanaSignature } from "./reader.ts";
import {
  getContributionInstructions,
  getRefundOrClaimStatus,
  getTrust,
  listTrusts,
  permissionLabel,
  verifyTrust,
  type ContributionRecord,
  type ToolOutput,
  type TrustRecord,
} from "./tools.ts";

const PUBKEY = "B4paagQ87U6kmpn3AoXYaZMQVsFCJbZtjh8tBoKDDXwj";
const STORED = "F1aZA8xz3ueSpV5CQFB8PGz8y5QXZZtFdZJRTcZQ8DR6";

function trust(overrides: Partial<TrustRecord> = {}): TrustRecord {
  return {
    id: 1,
    target_lamports: "10000000000",
    cap_bps: 100,
    fill_fee_bps: 150,
    deadline_ns: "1735689600000000000",
    execution_timeout_ns: "86400000000000",
    filled_at_ns: null,
    execution_started_ns: null,
    raise_path: "trust/1/raise",
    fee_path: "trust/1/fees",
    raise_address: "RaiseVault11111111111111111111111111111111",
    fee_address: null,
    mint_path: "trust/1/mint",
    mint_address: null,
    pool_address: null,
    fill_fee_paid: "0",
    dbc_config: "3TPLwDd588cqc28ntKQYWc9gRs7UY7iL7y1FXcLwQ8mj",
    name: "Demo",
    symbol: "DEMO",
    uri: "https://example.test/demo",
    params_hash: "ab".repeat(32),
    credited_total: "1000000000",
    overflow_total: "0",
    tokens_bought: "0",
    claimable_total: "0",
    distributed_total: "0",
    watcher: "watcher.testnet",
    state: "Raising",
    curve: { base_fee_mode: 0, points: [] },
    ...overrides,
  };
}

function contribution(overrides: Partial<ContributionRecord> = {}): ContributionRecord {
  return {
    trust_id: 1,
    contributor: PUBKEY,
    deposit_path: `trust/1/in/${PUBKEY}`,
    deposit_address: STORED,
    reported_lamports: "40000000",
    credited_lamports: "40000000",
    overflow_lamports: "0",
    swept_lamports: "0",
    refunded_lamports: "0",
    raise_refunded_lamports: "0",
    distributed_tokens: "0",
    last_solana_sig: "",
    ...overrides,
  };
}

function reader(options?: {
  trust?: TrustRecord | null;
  contribution?: ContributionRecord | null;
  refundable?: string;
  raiseRefundable?: string;
  claimable?: string;
  keys?: Array<{ public_key: string; permission: unknown }>;
}): { reader: AgentReader; calls: string[] } {
  const calls: string[] = [];
  const row = options && "trust" in options ? options.trust : trust();
  const contrib = options && "contribution" in options ? options.contribution : contribution();
  const agent: AgentReader = {
    contractId: "m10.keyless-trust-dev-54ef71.testnet",
    nearRpcHost: "rpc.testnet.fastnear.com",
    solanaRpcHost: "api.devnet.solana.com",
    async view<T>(method: string, args?: Record<string, unknown>): Promise<T> {
      calls.push(`${method}:${JSON.stringify(args ?? {})}`);
      if (method === "list_trusts") return [trust()] as T;
      if (method === "get_trust") return (row ?? null) as T;
      if (method === "get_contribution") return (contrib ?? null) as T;
      if (method === "deposit_address") {
        return {
          trust_id: 1,
          contributor: PUBKEY,
          path: `trust/1/in/${PUBKEY}`,
          predecessor: "m10.keyless-trust-dev-54ef71.testnet",
          mpc_contract: "v1.signer-prod.testnet",
          domain_id: 1,
        } as T;
      }
      if (method === "refundable") return (options?.refundable ?? "0") as T;
      if (method === "raise_refundable") return (options?.raiseRefundable ?? "0") as T;
      if (method === "claimable") return (options?.claimable ?? "0") as T;
      if (method === "mpc_contract") return "v1.signer-prod.testnet" as T;
      if (method === "domain_id") return 1 as T;
      if (method === "dbc_program") return "dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN" as T;
      if (method === "derivation_paths") return ["trust/1/raise", "trust/1/fees", "trust/1/mint"] as T;
      throw new Error(`unexpected view ${method}`);
    },
    async accessKeys() {
      calls.push("access_keys");
      return (options?.keys ?? []).map((key) => ({
        public_key: key.public_key,
        access_key: { permission: key.permission },
      }));
    },
    async derivedPublicKey(path: string) {
      calls.push(`derived:${path}`);
      return "ed25519:DerivedKey111111111111111111111111111111111";
    },
    async recentSolanaSignatures(): Promise<IndexedResult<SolanaSignature>> {
      calls.push("solana_signatures");
      return { rows: [{ signature: "sig1", slot: 3, err: null, confirmationStatus: "finalized" }], error: null };
    },
    async recentNearTransactions(): Promise<IndexedResult<NearTransaction>> {
      calls.push("near_txns");
      return {
        rows: [{ hash: "nearhash", method: "report_deposit", signer: "watcher.testnet", blockTimestamp: "1" }],
        error: null,
      };
    },
  };
  return { reader: agent, calls };
}

function json(result: ToolOutput): Record<string, unknown> {
  assert.equal(result.isError, undefined);
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

describe("agent tool handlers", () => {
  it("lists trusts with testnet labels and credited lamports", async () => {
    const { reader: agent } = reader();
    const body = json(await listTrusts(agent, {}));
    assert.equal(body.near, "testnet");
    assert.equal(body.solana, "devnet");
    assert.equal(body.contract_id, "m10.keyless-trust-dev-54ef71.testnet");
    const trusts = body.trusts as Array<Record<string, unknown>>;
    assert.equal(trusts[0]?.state, "Raising");
    assert.equal((trusts[0]?.raised as { lamports: string }).lamports, "1000000000");
    assert.equal(trusts[0]?.params_hash, "ab".repeat(32));
  });

  it("rejects a limit the contract would not accept", async () => {
    const { reader: agent, calls } = reader();
    const result = await listTrusts(agent, { limit: 51 });
    assert.equal(result.isError, true);
    assert.equal(calls.length, 0);
  });

  it("returns status, vaults, params hash, and timeline", async () => {
    const { reader: agent } = reader();
    const body = json(await getTrust(agent, { trust_id: 1 }));
    assert.equal(body.state, "Raising");
    assert.equal(body.params_hash, "ab".repeat(32));
    assert.equal((body.raised as { sol: string }).sol, "1");
    const vaults = body.vaults as { raise: { path: string; address: string } };
    assert.equal(vaults.raise.path, "trust/1/raise");
    const timeline = body.timeline as Array<{ step: string; current: boolean }>;
    assert.equal(timeline.find((step) => step.current)?.step, "Raising");
    assert.equal((body.fill_fee as { lamports: string }).lamports, "15000000");
  });

  it("says when a trust is missing", async () => {
    const { reader: agent } = reader({ trust: null });
    const result = await getTrust(agent, { trust_id: 9 });
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /Trust 9/);
  });

  it("uses the stored deposit address and the 1% cap", async () => {
    const { reader: agent, calls } = reader();
    const body = json(
      await getContributionInstructions(agent, { trust_id: 1, contributor_solana_pubkey: PUBKEY }),
    );
    assert.equal(body.deposit_address, STORED);
    assert.equal(body.deposit_address_source, "contribution");
    assert.equal(body.path, `trust/1/in/${PUBKEY}`);
    assert.equal((body.cap as { lamports: string; bps: number }).bps, 100);
    assert.equal((body.cap as { lamports: string }).lamports, "100000000");
    assert.equal((body.max_still_credited as { lamports: string }).lamports, "60000000");
    assert.equal(body.custody, expectCustody());
    assert.equal((body.devnet_transfer as { server_signs: boolean }).server_signs, false);
    assert.equal(calls.some((call) => call.startsWith("derived:")), false);
    assert.equal(JSON.stringify(body).includes("private_key"), false);
  });

  it("derives a deposit address when the contribution row has none", async () => {
    const { reader: agent, calls } = reader({ contribution: null });
    const body = json(
      await getContributionInstructions(agent, { trust_id: 1, contributor_solana_pubkey: `  ${PUBKEY}  ` }),
    );
    assert.equal(body.registered, false);
    assert.equal(body.deposit_address_source, "derived_public_key");
    assert.equal(body.deposit_address, "DerivedKey111111111111111111111111111111111");
    assert.match(String(body.guidance), /0\.005 NEAR/);
    assert.equal(calls.some((call) => call.startsWith("derived:")), true);
  });

  it("does not credit a new deposit after Raising", async () => {
    const { reader: agent } = reader({ trust: trust({ state: "Filled" }) });
    const body = json(
      await getContributionInstructions(agent, { trust_id: 1, contributor_solana_pubkey: PUBKEY }),
    );
    assert.equal((body.max_still_credited as { lamports: string }).lamports, "0");
    assert.match(String(body.guidance), /overflow/);
  });

  it("rejects a pubkey before any RPC call", async () => {
    const { reader: agent, calls } = reader();
    const result = await getContributionInstructions(agent, {
      trust_id: 1,
      contributor_solana_pubkey: "not-a-key",
    });
    assert.equal(result.isError, true);
    assert.equal(calls.length, 0);
  });

  it("reports a claim without signing it", async () => {
    const { reader: agent } = reader({
      trust: trust({ state: "Launched", pool_address: "pool", tokens_bought: "1000000" }),
      claimable: "250000",
      refundable: "0",
      raiseRefundable: "0",
    });
    const body = json(await getRefundOrClaimStatus(agent, { trust_id: 1, contributor_solana_pubkey: PUBKEY }));
    const calls = body.calls as Array<{ method: string; available: boolean; server_signs: boolean }>;
    assert.equal(calls.find((call) => call.method === "request_distribute")?.available, true);
    assert.equal(calls.find((call) => call.method === "request_refund")?.available, false);
    assert.equal(body.server_signs, false);
    assert.equal(calls.every((call) => call.server_signs === false), true);
    assert.match(JSON.stringify(body), /no signature/);
  });

  it("reports a full refund when the view is non-zero", async () => {
    const { reader: agent } = reader({
      trust: trust({ state: "Refunding" }),
      refundable: "5000000",
      raiseRefundable: "1000",
    });
    const body = json(await getRefundOrClaimStatus(agent, { trust_id: 1, contributor_solana_pubkey: PUBKEY }));
    const calls = body.calls as Array<{ method: string; available: boolean; amount: string }>;
    assert.equal(calls.find((call) => call.method === "request_refund")?.available, true);
    assert.equal(calls.find((call) => call.method === "request_refund")?.amount, "5000000");
    assert.equal(calls.find((call) => call.method === "request_raise_refund")?.available, true);
    assert.equal(calls.find((call) => call.method === "request_distribute")?.available, false);
    const timeline = json(await getTrust(agent, { trust_id: 1 })).timeline as Array<{ step: string }>;
    assert.deepEqual(
      timeline.map((step) => step.step),
      ["Raising", "Refunding"],
    );
  });

  it("treats an account with no full-access key as keyless", async () => {
    const { reader: agent } = reader({
      keys: [{ public_key: "ed25519:abc", permission: { FunctionCall: { method_names: [] } } }],
    });
    const body = json(await verifyTrust(agent, {}));
    assert.equal(body.keyless, true);
    assert.equal(body.full_access_keys, 0);
    assert.equal((body.mpc as { matches: boolean }).matches, true);
    const proof = body.proof as Array<{ kind: string; network: string; hash: string }>;
    assert.equal(proof[0]?.kind, "near-deploy");
    assert.equal(proof[0]?.network, "testnet");
    assert.equal(proof[1]?.network, "devnet");
    assert.equal((body.recent_near_transactions as { transactions: unknown[] }).transactions.length, 1);
    assert.equal(permissionLabel("FullAccess"), "FullAccess");
  });

  it("does not call the account keyless when a full-access key is present", async () => {
    const { reader: agent } = reader({
      keys: [{ public_key: "ed25519:root", permission: "FullAccess" }],
    });
    const body = json(await verifyTrust(agent, { trust_id: 1 }));
    assert.equal(body.keyless, false);
    assert.equal(body.full_access_keys, 1);
  });
});

function expectCustody(): string {
  return "This server does not hold keys, does not sign, and does not submit transactions. Send devnet SOL from your own Solana wallet. Submit NEAR calls from your own testnet account.";
}
