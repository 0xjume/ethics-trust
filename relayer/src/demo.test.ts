import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runDryRunDemo, demoQuoteForRaise, PANIC } from "./demo-policy.ts";
import { chooseLiveTarget, missingLiveKeys, replaceUnique, solNeeded } from "./demo-live.ts";
import { assertDemoNetwork, demoNetworkFromEnv } from "./demo-safety.ts";
import { formatDemoReport, nearExplorerTx, solanaExplorerTx } from "./demo-report.ts";

describe("pnpm demo dry-run", () => {
  const rows = runDryRunDemo();

  it("accepts the happy path and rejects every attack", () => {
    const failed = rows.filter((row) => row.result !== "PASS");
    assert.deepEqual(
      failed.map((row) => `${row.id}: ${row.detail}`),
      [],
    );
    assert.ok(rows.some((row) => row.kind === "happy"));
    assert.ok(rows.some((row) => row.kind === "attack"));
  });

  it("covers the disallowed shapes", () => {
    const attacks = new Map(rows.filter((row) => row.kind === "attack").map((row) => [row.id, row]));
    const expectPanic: Array<[string, string]> = [
      ["refund to an outside address", PANIC.wrongDestination],
      ["partial refund", PANIC.partialRefund],
      ["double refund", PANIC.nothingToRefund],
      ["sweep larger than the 1% cap", PANIC.amountAboveCap],
      ["sweep from a deposit vault to an outside address", PANIC.wrongDestination],
      ["non-watcher request_sweep", PANIC.watcherSign],
      ["non-watcher report_deposit", PANIC.watcherReport],
      ["non-watcher confirm_transfer", PANIC.watcherConfirm],
      ["second transfer hidden beside a sweep", PANIC.extraInstruction],
      ["versioned Solana message", PANIC.versioned],
      ["sweep from the relayer instead of the deposit vault", PANIC.wrongSource],
      ["fill fee to an outside address", PANIC.wrongDestination],
      ["fill fee larger than 1.5%", PANIC.amountAboveCap],
      ["partial fill fee", PANIC.fillFeeExact],
      ["DBC create into a different config", PANIC.wrongAccount],
      ["DBC create with different name/symbol/uri", PANIC.wrongParams],
      ["DBC minimum_amount_out off by one", PANIC.wrongMinOut],
      ["launch before sweeps settle", PANIC.sweepNotSettled],
      ["distribute to a non-contributor", PANIC.wrongOwner],
      ["distribute a share other than the floor", PANIC.wrongAmount],
      ["distribution after the trust is already distributed", PANIC.distributeState],
      ["register after launch", PANIC.registerClosed],
      ["non-watcher request_launch", PANIC.watcherSign],
      ["non-watcher request_fill_fee", PANIC.watcherSign],
    ];
    for (const [id, panic] of expectPanic) {
      const row = attacks.get(id);
      assert.ok(row, `missing attack: ${id}`);
      assert.equal(row.expect, "reject");
      assert.equal(row.result, "PASS");
      assert.ok(row.detail.includes(panic), `${id} detail was ${row.detail}`);
      assert.equal(row.tx, "dry-run");
    }
  });

  it("prints a pass/fail table", () => {
    const text = formatDemoReport("demo", rows);
    assert.match(text, /\| Case \| Kind \| Expect \| Result \| Evidence \| Tx \|/);
    assert.match(text, /0 failed/);
    assert.match(text, /sweep larger than the 1% cap/);
  });
});

describe("demo network gate", () => {
  it("allows the default testnet contract and devnet RPC", () => {
    assert.doesNotThrow(() => assertDemoNetwork(demoNetworkFromEnv({})));
  });

  it("refuses mainnet RPC URLs and a contract that is not testnet", () => {
    assert.throws(
      () =>
        assertDemoNetwork(
          demoNetworkFromEnv({ SOLANA_RPC_URL: "https://api.mainnet-beta.solana.com" }),
        ),
      /devnet/,
    );
    assert.throws(
      () => assertDemoNetwork(demoNetworkFromEnv({ NEAR_RPC_URL: "https://rpc.mainnet.near.org" })),
      /testnet/,
    );
    assert.throws(
      () => assertDemoNetwork(demoNetworkFromEnv({ NEAR_CONTRACT_ID: "trust.near" })),
      /\.testnet/,
    );
    assert.throws(
      () => assertDemoNetwork(demoNetworkFromEnv({ NEAR_NETWORK: "mainnet" })),
      /mainnet/,
    );
  });
});

describe("live helpers", () => {
  it("picks a raise whose quote is above 1 and sizes the devnet balance", () => {
    const target = chooseLiveTarget();
    assert.ok(demoQuoteForRaise(target) > 1n);
    assert.ok(solNeeded(target) > target);
  });

  it("names missing keys and does not read their values into the error", () => {
    const missing = missingLiveKeys({});
    assert.deepEqual(missing, [
      "NEAR_WATCHER_ACCOUNT_ID",
      "NEAR_WATCHER_PRIVATE_KEY or NEAR_WATCHER_KEY_PATH",
      "SOLANA_RELAYER_KEYPAIR",
    ]);
  });

  it("replaces one pubkey and refuses an ambiguous splice", () => {
    const needle = Buffer.from("abcdefgh");
    const next = Buffer.from("ijklmnop");
    const once = replaceUnique(Buffer.from("xxabcdefghxx"), needle, next);
    assert.equal(once?.toString(), "xxijklmnopxx");
    assert.equal(replaceUnique(Buffer.from("abcdefghabcdefgh"), needle, next), null);
    assert.equal(replaceUnique(Buffer.from("nope"), needle, next), null);
  });

  it("builds explorer links for testnet and devnet", () => {
    assert.equal(
      nearExplorerTx("abc"),
      "https://testnet.nearblocks.io/txns/abc",
    );
    assert.match(solanaExplorerTx("sig"), /cluster=devnet/);
  });
});
