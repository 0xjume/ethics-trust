/**
 * Live `pnpm demo --live` against the deployed testnet contract and Solana devnet.
 * Sends nothing until keys and balances are present. A rejected attack is not
 * submitted to Solana, even if the contract unexpectedly returns a signature.
 */
import { Account, JsonRpcProvider, teraToGas, type KeyPairString } from "near-api-js";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";
import { loadConfig, type RelayerConfig } from "./config.ts";
import { demoCurveConfig } from "./dbc-curve.ts";
import { storedCurveFromConfig } from "./dbc-quote.ts";
import { executeAction, SIGN_DEPOSIT_YOCTO, type NearCall } from "./execute.ts";
import type { PlannedAction } from "./driver.ts";
import { loadWatcherPrivateKey } from "./keypair.ts";
import { asBigInt } from "./near-json.ts";
import { nearCallResult, type NearCallResult } from "./near-outcome.ts";
import type { RawTrust } from "./gather.ts";
import { createChain, createExecutePorts, type LiveChain } from "./runtime.ts";
import { systemTransferMessage } from "./transfer-message.ts";
import { buildLaunchMessageForTrust } from "./build-launch-message.ts";
import { buildDistributeMessageBytes } from "./build-distribute-message.ts";
import { proRataShare } from "./distribute-math.ts";
import { fillFeeLamports, firstBuyLamports, type StoredCurve } from "./launch-math.ts";
import {
  DEMO_DBC_CONFIG,
  type DemoNetwork,
} from "./demo-safety.ts";
import { demoQuoteForRaise } from "./demo-policy.ts";
import { PANIC } from "./demo-policy.ts";
import {
  nearExplorerTx,
  solanaExplorerTx,
  type DemoRow,
} from "./demo-report.ts";

const ONE_YOCTO = 1n;
const CREATE_DEPOSIT = 10n ** 22n;
const REGISTER_DEPOSIT = 5n * 10n ** 21n;
const MIN_WATCHER_YOCTO = 500_000_000_000_000_000_000_000n;
const REFUND_DEPOSIT = 20_000_000n;
const RENT_HEADROOM = 100_000_000n;
const NAME = "Keyless";
const SYMBOL = "KLT";
const URI = "https://ethics.ltd/k.json";

const LIVE_TARGETS = [
  20_000_000n,
  50_000_000n,
  100_000_000n,
  250_000_000n,
  1_000_000_000n,
  2_000_000_000n,
];

export function chooseLiveTarget(): bigint {
  for (const target of LIVE_TARGETS) {
    if (demoQuoteForRaise(target) > 1n) return target;
  }
  throw new Error("no devnet raise size quoted above 1 raw token");
}

export function solNeeded(target: bigint): bigint {
  return target + REFUND_DEPOSIT + RENT_HEADROOM;
}

export function missingLiveKeys(env: Record<string, string | undefined>): string[] {
  const missing: string[] = [];
  if (!env.NEAR_WATCHER_ACCOUNT_ID?.trim()) missing.push("NEAR_WATCHER_ACCOUNT_ID");
  if (!env.NEAR_WATCHER_PRIVATE_KEY?.trim() && !env.NEAR_WATCHER_KEY_PATH?.trim()) {
    missing.push("NEAR_WATCHER_PRIVATE_KEY or NEAR_WATCHER_KEY_PATH");
  }
  if (!env.SOLANA_RELAYER_KEYPAIR?.trim() && !env.SOLANA_KEYPAIR_PATH?.trim()) {
    missing.push("SOLANA_RELAYER_KEYPAIR");
  }
  return missing;
}

export function replaceUnique(haystack: Buffer, needle: Buffer, next: Buffer): Buffer | null {
  if (needle.length === 0 || needle.length !== next.length) return null;
  const first = haystack.indexOf(needle);
  if (first < 0) return null;
  if (haystack.indexOf(needle, first + needle.length) >= 0) return null;
  const out = Buffer.from(haystack);
  next.copy(out, first);
  return out;
}

function curveArgs(curve: StoredCurve): Record<string, unknown> {
  const asU64 = (value: string): number => {
    const parsed = BigInt(value);
    if (parsed > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`curve field does not fit a JSON number: ${value}`);
    }
    return Number(parsed);
  };
  return {
    sqrt_start_price: curve.sqrtStartPrice,
    migration_quote_threshold: asU64(curve.migrationQuoteThreshold),
    collect_fee_mode: curve.collectFeeMode,
    enable_first_swap_with_min_fee: curve.enableFirstSwapWithMinFee,
    base_fee_mode: curve.baseFeeMode,
    cliff_fee_numerator: asU64(curve.cliffFeeNumerator),
    number_of_period: curve.numberOfPeriod,
    reduction_factor: asU64(curve.reductionFactor),
    points: curve.points.map((point) => ({
      sqrt_price: point.sqrtPrice,
      liquidity: point.liquidity,
    })),
  };
}

function panicText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

function extractTx(error: unknown): string | null {
  const stack: unknown[] = [error];
  const seen = new Set<unknown>();
  let depth = 0;
  while (stack.length > 0 && depth < 200) {
    const current = stack.pop();
    depth += 1;
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    const record = current as Record<string, unknown>;
    const outcome = record.transaction_outcome as { id?: string } | undefined;
    if (typeof outcome?.id === "string") return outcome.id;
    if (typeof record.transactionHash === "string") return record.transactionHash;
    for (const value of Object.values(record)) {
      if (value && typeof value === "object") stack.push(value);
    }
  }
  const match = panicText(error).match(/[1-9A-HJ-NP-Za-km-z]{43,44}/);
  return match ? match[0] : null;
}

function txCell(hash: string | null, kind: "near" | "solana" | "both", solana?: string): string {
  const parts: string[] = [];
  if (hash) parts.push(nearExplorerTx(hash));
  if (solana) parts.push(solanaExplorerTx(solana));
  if (parts.length === 0) return kind === "near" ? "reverted" : "dry-run";
  return parts.join(" ");
}

function row(args: {
  id: string;
  kind: DemoRow["kind"];
  expect: DemoRow["expect"];
  result: DemoRow["result"];
  detail: string;
  tx: string;
}): DemoRow {
  return { title: args.id, ...args };
}

async function viewCall<T>(rpcUrl: string, contractId: string, method: string, args: Record<string, unknown>): Promise<T> {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "keyless-trust-demo",
      method: "query",
      params: {
        request_type: "call_function",
        finality: "final",
        account_id: contractId,
        method_name: method,
        args_base64: Buffer.from(JSON.stringify(args)).toString("base64"),
      },
    }),
  });
  if (!response.ok) throw new Error(`NEAR RPC ${response.status}`);
  const body = (await response.json()) as {
    error?: { message?: string };
    result?: { result?: number[] };
  };
  if (body.error) throw new Error(body.error.message ?? "NEAR RPC error");
  const text = Buffer.from(body.result?.result ?? []).toString("utf8");
  const { parseNearJson } = await import("./near-json.ts");
  return parseNearJson(text) as T;
}

async function accountBalance(rpcUrl: string, accountId: string): Promise<bigint> {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "keyless-trust-demo",
      method: "query",
      params: { request_type: "view_account", finality: "final", account_id: accountId },
    }),
  });
  if (!response.ok) throw new Error(`NEAR RPC ${response.status}`);
  const body = (await response.json()) as {
    error?: { message?: string };
    result?: { amount?: string };
  };
  if (body.error) throw new Error(body.error.message ?? "NEAR RPC error");
  return asBigInt(body.result?.amount ?? "0");
}

function strangerFromEnv(
  env: Record<string, string | undefined>,
  provider: JsonRpcProvider,
): Account | null {
  const accountId = env.NEAR_STRANGER_ACCOUNT_ID?.trim();
  if (!accountId) return null;
  const keyEnv = {
    NEAR_WATCHER_PRIVATE_KEY: env.NEAR_STRANGER_PRIVATE_KEY,
    NEAR_WATCHER_KEY_PATH: env.NEAR_STRANGER_KEY_PATH,
  };
  const key = loadWatcherPrivateKey(keyEnv);
  return new Account(accountId, provider, key as KeyPairString);
}

async function callAs(
  account: Account,
  contractId: string,
  req: NearCall,
): Promise<NearCallResult> {
  try {
    const outcome = await account.callFunctionRaw({
      contractId,
      methodName: req.method,
      args: req.args,
      gas: teraToGas(req.gasTgas),
      deposit: req.depositYocto,
      waitUntil: "FINAL",
    });
    return nearCallResult(outcome);
  } catch (error) {
    const wrapped = new Error(panicText(error));
    const tx = extractTx(error);
    if (tx) (wrapped as Error & { tx?: string }).tx = tx;
    throw wrapped;
  }
}

async function expectReject(args: {
  id: string;
  panic: string;
  run: () => Promise<NearCallResult>;
}): Promise<DemoRow> {
  try {
    const result = await args.run();
    return row({
      id: args.id,
      kind: "attack",
      expect: "reject",
      result: "FAIL",
      detail: `contract accepted the call (${JSON.stringify(result.value)}). Solana transaction was not submitted.`,
      tx: txCell(result.txHash, "near"),
    });
  } catch (error) {
    const detail = panicText(error);
    const tx = (error as { tx?: string }).tx ?? extractTx(error);
    const matched = detail.includes(args.panic);
    return row({
      id: args.id,
      kind: "attack",
      expect: "reject",
      result: matched ? "PASS" : "FAIL",
      detail: matched ? detail : `expected "${args.panic}" but got: ${detail}`,
      tx: txCell(tx, "near"),
    });
  }
}

function skip(id: string, detail: string): DemoRow {
  return row({
    id,
    kind: "attack",
    expect: "reject",
    result: "SKIP",
    detail,
    tx: "not submitted",
  });
}

async function sendSol(
  connection: Connection,
  relayer: Keypair,
  to: PublicKey,
  lamports: number,
): Promise<string> {
  const latest = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({
    feePayer: relayer.publicKey,
    recentBlockhash: latest.blockhash,
  });
  tx.add(
    SystemProgram.transfer({
      fromPubkey: relayer.publicKey,
      toPubkey: to,
      lamports,
    }),
  );
  tx.sign(relayer);
  const signature = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  await connection.confirmTransaction(
    {
      signature,
      blockhash: latest.blockhash,
      lastValidBlockHeight: latest.lastValidBlockHeight,
    },
    "confirmed",
  );
  return signature;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Creates two trusts on the deployed contract: one that fills, launches, and
 * distributes, and one that misses the target and refunds. Attacks are
 * `request_*` calls that must panic. Disallowed messages are not relayed.
 */
export async function runLiveDemo(
  env: Record<string, string | undefined>,
  net: DemoNetwork,
): Promise<DemoRow[]> {
  const missing = missingLiveKeys(env);
  if (missing.length > 0) {
    throw new Error(
      `pnpm demo --live needs ${missing.join(", ")}. Copy the names from .env.example. ` +
        "Do not commit the file you fill in. pnpm demo --dry-run needs no keys.",
    );
  }
  const config = loadConfig({ ...env, HEALTH_DISABLE: "1", NEAR_CONTRACT_ID: net.contractId });
  if (config.contractId !== net.contractId) {
    throw new Error(`refusing to call ${config.contractId}`);
  }
  const target = chooseLiveTarget();
  const needed = solNeeded(target);
  const chain = createChain(config);
  const [nearBalance, solBalance] = await Promise.all([
    accountBalance(net.nearRpcUrl, config.watcherAccountId),
    chain.getBalance(config.relayer.publicKey.toBase58()),
  ]);
  if (nearBalance < MIN_WATCHER_YOCTO) {
    throw new Error(
      `Watcher ${config.watcherAccountId} has ${nearBalance.toString()} yoctoNEAR. ` +
        `Fund at least 0.5 NEAR on testnet before pnpm demo --live.`,
    );
  }
  if (solBalance < needed) {
    throw new Error(
      `Relayer ${config.relayer.publicKey.toBase58()} has ${solBalance.toString()} lamports. ` +
        `This raise needs ${needed.toString()} lamports on devnet (target ${target.toString()} plus refund and rent).`,
    );
  }

  const rows: DemoRow[] = [];
  const provider = new JsonRpcProvider({ url: net.nearRpcUrl });
  const watcher = new Account(config.watcherAccountId, provider, config.watcherPrivateKey as KeyPairString);
  const stranger = strangerFromEnv(env, provider);
  const curve = curveArgs(storedCurveFromConfig(demoCurveConfig()));
  const dbcConfig = env.DBC_CONFIG?.trim() || DEMO_DBC_CONFIG;
  const now = await chain.nowNs();
  const alpha = Keypair.generate();
  const beta = Keypair.generate();
  const refundWallet = Keypair.generate();
  const outside = Keypair.generate().publicKey;

  const refundId = await createTrust(watcher, config, {
    target: 1_000_000_000n,
    capBps: 100,
    deadlineNs: now + 600_000_000_000n,
    curve,
    dbcConfig,
  });
  const fillId = await createTrust(watcher, config, {
    target,
    capBps: 5_000,
    deadlineNs: now + 86_400_000_000_000n,
    curve,
    dbcConfig,
  });
  rows.push(
    row({
      id: "create refund trust and fill trust",
      kind: "happy",
      expect: "pass",
      result: "PASS",
      detail: `refund trust ${refundId} cap 100 bps; fill trust ${fillId} target ${target}`,
      tx: "see watcher account on testnet.nearblocks.io",
    }),
  );

  const refundFund = await registerAndFund(rows, {
    chain,
    watcher,
    config,
    trustId: refundId,
    wallet: refundWallet,
    lamports: Number(REFUND_DEPOSIT),
    label: "refund contributor",
  });
  const refundReport = await reportDeposit(
    watcher,
    config,
    refundId,
    refundWallet.publicKey.toBase58(),
    Number(REFUND_DEPOSIT),
    refundFund.signature,
  );
  const refundRow = await chain.getContribution(String(refundId), refundWallet.publicKey.toBase58());
  const credited = asBigInt(refundRow?.credited_lamports ?? 0);
  const overflow = asBigInt(refundRow?.overflow_lamports ?? 0);
  const capOk = credited === 10_000_000n && overflow === REFUND_DEPOSIT - credited;
  rows.push(
    row({
      id: "live 1% cap split",
      kind: "happy",
      expect: "pass",
      result: capOk ? "PASS" : "FAIL",
      detail: `credited ${credited} overflow ${overflow} (1% of 1 SOL is 10000000)`,
      tx: txCell(refundReport.txHash, "near"),
    }),
  );

  await driveFill(rows, {
    config,
    chain,
    watcher,
    stranger,
    outside,
    trustId: fillId,
    alpha,
    beta,
    target,
    dbcConfig,
  });

  await finishRefund(rows, {
    config,
    chain,
    watcher,
    outside,
    trustId: refundId,
    wallet: refundWallet.publicKey,
  });
  return rows;
}

async function createTrust(
  watcher: Account,
  config: RelayerConfig,
  args: {
    target: bigint;
    capBps: number;
    deadlineNs: bigint;
    curve: Record<string, unknown>;
    dbcConfig: string;
  },
): Promise<string> {
  const before = new Set((await listAll(config)).map((trust) => String(trust.id)));
  await callAs(watcher, config.contractId, {
    method: "create_trust",
    args: {
      config: {
        target_lamports: Number(args.target),
        deadline_ns: Number(args.deadlineNs),
        dbc_config: args.dbcConfig,
        name: NAME,
        symbol: SYMBOL,
        uri: URI,
        cap_bps: args.capBps,
        fill_fee_bps: 150,
        watcher: config.watcherAccountId,
        curve: args.curve,
      },
    },
    gasTgas: 100,
    depositYocto: CREATE_DEPOSIT,
  });
  const created = (await listAll(config))
    .map((trust) => String(trust.id))
    .filter((id) => !before.has(id));
  if (created.length !== 1) {
    throw new Error(`expected one new trust, saw ${created.join(",") || "none"}`);
  }
  return created[0]!;
}

async function listAll(config: RelayerConfig): Promise<RawTrust[]> {
  const all: RawTrust[] = [];
  let from = 0;
  for (;;) {
    const page = await viewCall<RawTrust[]>(config.nearRpcUrl, config.contractId, "list_trusts", {
      from_index: from,
      limit: 50,
    });
    if (!page || page.length === 0) break;
    all.push(...page);
    if (page.length < 50) break;
    from += page.length;
  }
  return all;
}

async function registerAndFund(
  rows: DemoRow[],
  args: {
    chain: LiveChain;
    watcher: Account;
    config: RelayerConfig;
    trustId: string;
    wallet: Keypair;
    lamports: number;
    label: string;
  },
): Promise<{ signature: string }> {
  const registered = await callAs(args.watcher, args.config.contractId, {
    method: "register",
    args: { trust_id: Number(args.trustId), solana_pubkey: args.wallet.publicKey.toBase58() },
    gasTgas: 80,
    depositYocto: REGISTER_DEPOSIT,
  });
  let deposit = "";
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const rowView = await args.chain.getContribution(args.trustId, args.wallet.publicKey.toBase58());
    if (rowView?.deposit_address) {
      deposit = rowView.deposit_address;
      break;
    }
    await sleep(3_000);
  }
  if (!deposit) throw new Error(`deposit address for ${args.label} was not derived`);
  const signature = await sendSol(
    args.chain.connection,
    args.config.relayer,
    new PublicKey(deposit),
    args.lamports,
  );
  rows.push(
    row({
      id: `fund ${args.label}`,
      kind: "happy",
      expect: "pass",
      result: "PASS",
      detail: `${args.lamports} lamports to ${deposit}`,
      tx: `${txCell(registered.txHash, "near")} ${solanaExplorerTx(signature)}`,
    }),
  );
  return { signature };
}

async function reportDeposit(
  watcher: Account,
  config: RelayerConfig,
  trustId: string,
  contributor: string,
  lamports: number,
  solanaSig: string,
): Promise<NearCallResult> {
  return callAs(watcher, config.contractId, {
    method: "report_deposit",
    args: {
      trust_id: Number(trustId),
      contributor,
      lamports,
      solana_sig: solanaSig,
    },
    gasTgas: 50,
    depositYocto: ONE_YOCTO,
  });
}

async function driveFill(
  rows: DemoRow[],
  args: {
    config: RelayerConfig;
    chain: LiveChain;
    watcher: Account;
    stranger: Account | null;
    outside: PublicKey;
    trustId: string;
    alpha: Keypair;
    beta: Keypair;
    target: bigint;
    dbcConfig: string;
  },
): Promise<void> {
  const half = args.target / 2n;
  for (const [label, wallet] of [
    ["contributor A", args.alpha],
    ["contributor B", args.beta],
  ] as const) {
    const funded = await registerAndFund(rows, {
      chain: args.chain,
      watcher: args.watcher,
      config: args.config,
      trustId: args.trustId,
      wallet,
      lamports: Number(half),
      label,
    });
    const reported = await reportDeposit(
      args.watcher,
      args.config,
      args.trustId,
      wallet.publicKey.toBase58(),
      Number(half),
      funded.signature,
    );
    rows.push(
      row({
        id: `report ${label}`,
        kind: "happy",
        expect: "pass",
        result: "PASS",
        detail: reported.txHash ?? "reported",
        tx: txCell(reported.txHash, "near"),
      }),
    );
  }

  const trust = await waitTrust(args.config, args.trustId, (item) => item.state === "Filled" || item.state === "Executing");
  const alpha = args.alpha.publicKey.toBase58();
  const deposit = (await args.chain.getContribution(args.trustId, alpha))?.deposit_address;
  if (!deposit || !trust.raise_address) throw new Error("fill trust is missing a derived address");
  const block = await args.chain.connection.getLatestBlockhash("confirmed");
  const sweepable = await args.chain.sweepable(args.trustId, alpha);
  const honest = systemTransferMessage({
    relayer: args.config.relayer.publicKey,
    source: new PublicKey(deposit),
    destination: new PublicKey(trust.raise_address),
    lamports: sweepable,
    blockhash: block.blockhash,
  });
  const over = systemTransferMessage({
    relayer: args.config.relayer.publicKey,
    source: new PublicKey(deposit),
    destination: new PublicKey(trust.raise_address),
    lamports: sweepable + 1n,
    blockhash: block.blockhash,
  });
  const outside = systemTransferMessage({
    relayer: args.config.relayer.publicKey,
    source: new PublicKey(deposit),
    destination: args.outside,
    lamports: sweepable,
    blockhash: block.blockhash,
  });
  rows.push(
    await expectReject({
      id: "live sweep larger than the credited cap",
      panic: PANIC.amountAboveCap,
      run: () =>
        callAs(args.watcher, args.config.contractId, {
          method: "request_sweep",
          args: {
            trust_id: Number(args.trustId),
            contributor: alpha,
            message: over.toString("base64"),
          },
          gasTgas: 80,
          depositYocto: SIGN_DEPOSIT_YOCTO,
        }),
    }),
  );
  rows.push(
    await expectReject({
      id: "live sweep to an outside address",
      panic: PANIC.wrongDestination,
      run: () =>
        callAs(args.watcher, args.config.contractId, {
          method: "request_sweep",
          args: {
            trust_id: Number(args.trustId),
            contributor: alpha,
            message: outside.toString("base64"),
          },
          gasTgas: 80,
          depositYocto: SIGN_DEPOSIT_YOCTO,
        }),
    }),
  );
  if (args.stranger) {
    rows.push(
      await expectReject({
        id: "live sweep from a non-watcher",
        panic: PANIC.watcherSign,
        run: () =>
          callAs(args.stranger!, args.config.contractId, {
            method: "request_sweep",
            args: {
              trust_id: Number(args.trustId),
              contributor: alpha,
              message: honest.toString("base64"),
            },
            gasTgas: 80,
            depositYocto: SIGN_DEPOSIT_YOCTO,
          }),
      }),
    );
  } else {
    rows.push(
      skip(
        "live sweep from a non-watcher",
        "Set NEAR_STRANGER_ACCOUNT_ID and NEAR_STRANGER_PRIVATE_KEY to submit this. The dry-run row already rejects it.",
      ),
    );
  }

  const ports = createExecutePorts(args.config, args.chain);
  for (const wallet of [args.alpha.publicKey, args.beta.publicKey]) {
    const source = (await args.chain.getContribution(args.trustId, wallet.toBase58()))?.deposit_address;
    const amount = await args.chain.sweepable(args.trustId, wallet.toBase58());
    const executed = await executeAction(
      {
        type: "request_sweep",
        trustId: args.trustId,
        state: "Filled",
        contributor: wallet.toBase58(),
        lamports: amount,
        source: source ?? "",
        destination: trust.raise_address,
      },
      ports,
    );
    rows.push(
      row({
        id: `live sweep ${wallet.toBase58().slice(0, 4)}`,
        kind: "happy",
        expect: "pass",
        result: "PASS",
        detail: `swept ${amount}`,
        tx: txCell(executed.nearTx, "both", executed.solanaSig),
      }),
    );
  }

  const raised = await waitTrust(args.config, args.trustId, (item) => item.state === "Executing");
  const fee = fillFeeLamports(args.target, 150);
  const latest = await args.chain.connection.getLatestBlockhash("confirmed");
  const feeOutside = systemTransferMessage({
    relayer: args.config.relayer.publicKey,
    source: new PublicKey(raised.raise_address!),
    destination: args.outside,
    lamports: fee,
    blockhash: latest.blockhash,
  });
  rows.push(
    await expectReject({
      id: "live fill fee to an outside address",
      panic: PANIC.wrongDestination,
      run: () =>
        callAs(args.watcher, args.config.contractId, {
          method: "request_fill_fee",
          args: { trust_id: Number(args.trustId), message: feeOutside.toString("base64") },
          gasTgas: 80,
          depositYocto: SIGN_DEPOSIT_YOCTO,
        }),
    }),
  );
  const feePaid = await executeAction(
    {
      type: "request_fill_fee",
      trustId: args.trustId,
      state: "Executing",
      lamports: fee,
      source: raised.raise_address!,
      destination: raised.fee_address!,
    },
    ports,
  );
  rows.push(
    row({
      id: "live exact fill fee",
      kind: "happy",
      expect: "pass",
      result: "PASS",
      detail: `fee ${fee}`,
      tx: txCell(feePaid.nearTx, "both", feePaid.solanaSig),
    }),
  );

  const buy = firstBuyLamports(args.target, 150);
  const built = await buildLaunchMessageForTrust({
    connection: args.chain.connection,
    relayer: args.config.relayer.publicKey,
    raise: new PublicKey(raised.raise_address!),
    feeVault: new PublicKey(raised.fee_address!),
    mint: new PublicKey(raised.mint_address!),
    config: new PublicKey(args.dbcConfig),
    name: NAME,
    symbol: SYMBOL,
    uri: URI,
    buyLamports: buy,
    fillFeeLamports: 0n,
  });
  const tamperedConfig = replaceUnique(
    built.message,
    new PublicKey(args.dbcConfig).toBuffer(),
    args.outside.toBuffer(),
  );
  if (tamperedConfig) {
    rows.push(
      await expectReject({
        id: "live DBC create into a different config",
        panic: PANIC.wrongAccount,
        run: () =>
          callAs(args.watcher, args.config.contractId, {
            method: "request_launch",
            args: { trust_id: Number(args.trustId), message: tamperedConfig.toString("base64") },
            gasTgas: 90,
            depositYocto: SIGN_DEPOSIT_YOCTO,
          }),
      }),
    );
  } else {
    rows.push(
      row({
        id: "live DBC create into a different config",
        kind: "attack",
        expect: "reject",
        result: "FAIL",
        detail: "could not splice a single config pubkey out of the launch message",
        tx: "not submitted",
      }),
    );
  }
  const tamperedName = replaceUnique(built.message, Buffer.from(NAME), Buffer.from("EvilKey"));
  if (tamperedName) {
    rows.push(
      await expectReject({
        id: "live DBC create with a different name",
        panic: PANIC.wrongParams,
        run: () =>
          callAs(args.watcher, args.config.contractId, {
            method: "request_launch",
            args: { trust_id: Number(args.trustId), message: tamperedName.toString("base64") },
            gasTgas: 90,
            depositYocto: SIGN_DEPOSIT_YOCTO,
          }),
      }),
    );
  } else {
    rows.push(
      row({
        id: "live DBC create with a different name",
        kind: "attack",
        expect: "reject",
        result: "FAIL",
        detail: "could not splice a single token name out of the launch message",
        tx: "not submitted",
      }),
    );
  }

  const launched = await executeAction(
    {
      type: "request_launch",
      trustId: args.trustId,
      state: "Executing",
      raise: raised.raise_address!,
      fee: raised.fee_address!,
      mint: raised.mint_address!,
      dbcConfig: args.dbcConfig,
      name: NAME,
      symbol: SYMBOL,
      uri: URI,
      buyLamports: buy,
    },
    ports,
  );
  rows.push(
    row({
      id: "live DBC create-and-buy",
      kind: "happy",
      expect: "pass",
      result: "PASS",
      detail: `buy ${buy}`,
      tx: txCell(launched.nearTx, "both", launched.solanaSig),
    }),
  );

  const after = await waitTrust(
    args.config,
    args.trustId,
    (item) => item.state === "Launched" || item.state === "Distributed",
  );
  const quote = asBigInt(after.tokens_bought ?? 0);
  const share = proRataShare(quote, half, args.target);
  const strangerOwner = Keypair.generate().publicKey;
  const badDist = buildDistributeMessageBytes({
    relayer: args.config.relayer.publicKey,
    raise: new PublicKey(after.raise_address!),
    mint: new PublicKey(after.mint_address!),
    legs: [{ owner: strangerOwner, amount: share, createAta: true }],
    blockhash: (await args.chain.connection.getLatestBlockhash("confirmed")).blockhash,
  });
  rows.push(
    await expectReject({
      id: "live distribution to a non-contributor",
      panic: PANIC.wrongOwner,
      run: () =>
        callAs(args.watcher, args.config.contractId, {
          method: "request_distribute",
          args: { trust_id: Number(args.trustId), message: badDist.toString("base64") },
          gasTgas: 60,
          depositYocto: SIGN_DEPOSIT_YOCTO,
        }),
    }),
  );
  const distributed = await executeAction(
    {
      type: "request_distribute",
      trustId: args.trustId,
      state: "Launched",
      raise: after.raise_address!,
      mint: after.mint_address!,
      legs: [
        { owner: args.alpha.publicKey.toBase58(), amount: share },
        { owner: args.beta.publicKey.toBase58(), amount: proRataShare(quote, half, args.target) },
      ],
    },
    ports,
  );
  rows.push(
    row({
      id: "live pro-rata distribution",
      kind: "happy",
      expect: "pass",
      result: "PASS",
      detail: `share ${share}`,
      tx: txCell(distributed.nearTx, "both", distributed.solanaSig),
    }),
  );
}

async function finishRefund(
  rows: DemoRow[],
  args: {
    config: RelayerConfig;
    chain: LiveChain;
    watcher: Account;
    outside: PublicKey;
    trustId: string;
    wallet: PublicKey;
  },
): Promise<void> {
  const trust = await waitTrust(args.config, args.trustId, () => true);
  const deadline = asBigInt(trust.deadline_ns);
  const now = await args.chain.nowNs();
  if (now < deadline) {
    const waitMs = Number((deadline - now) / 1_000_000n) + 2_000;
    console.error(`demo: waiting ${waitMs}ms for the unfilled trust deadline`);
    await sleep(Math.min(waitMs, 15 * 60 * 1000));
  }
  const timed = await callAs(args.watcher, args.config.contractId, {
    method: "try_timeout",
    args: { trust_id: Number(args.trustId) },
    gasTgas: 30,
    depositYocto: 0n,
  });
  const owed = await args.chain.refundable(args.trustId, args.wallet.toBase58());
  const deposit = (await args.chain.getContribution(args.trustId, args.wallet.toBase58()))?.deposit_address;
  if (!deposit || owed <= 0n) {
    rows.push(
      row({
        id: "live refund an unfilled trust",
        kind: "happy",
        expect: "pass",
        result: "FAIL",
        detail: `refundable ${owed} deposit ${deposit ?? "missing"}`,
        tx: txCell(timed.txHash, "near"),
      }),
    );
    return;
  }
  const block = await args.chain.connection.getLatestBlockhash("confirmed");
  const partial = systemTransferMessage({
    relayer: args.config.relayer.publicKey,
    source: new PublicKey(deposit),
    destination: args.wallet,
    lamports: owed / 2n,
    blockhash: block.blockhash,
  });
  const redirected = systemTransferMessage({
    relayer: args.config.relayer.publicKey,
    source: new PublicKey(deposit),
    destination: args.outside,
    lamports: owed,
    blockhash: block.blockhash,
  });
  rows.push(
    await expectReject({
      id: "live partial refund",
      panic: PANIC.partialRefund,
      run: () =>
        callAs(args.watcher, args.config.contractId, {
          method: "request_refund",
          args: {
            trust_id: Number(args.trustId),
            contributor: args.wallet.toBase58(),
            message: partial.toString("base64"),
          },
          gasTgas: 80,
          depositYocto: SIGN_DEPOSIT_YOCTO,
        }),
    }),
  );
  rows.push(
    await expectReject({
      id: "live refund to an outside address",
      panic: PANIC.wrongDestination,
      run: () =>
        callAs(args.watcher, args.config.contractId, {
          method: "request_refund",
          args: {
            trust_id: Number(args.trustId),
            contributor: args.wallet.toBase58(),
            message: redirected.toString("base64"),
          },
          gasTgas: 80,
          depositYocto: SIGN_DEPOSIT_YOCTO,
        }),
    }),
  );
  const ports = createExecutePorts(args.config, args.chain);
  const refunded = await executeAction(
    {
      type: "request_refund",
      trustId: args.trustId,
      state: "Refunding",
      contributor: args.wallet.toBase58(),
      lamports: owed,
      source: deposit,
      destination: args.wallet.toBase58(),
    } satisfies PlannedAction,
    ports,
  );
  rows.push(
    row({
      id: "live full refund of an unfilled trust",
      kind: "happy",
      expect: "pass",
      result: "PASS",
      detail: `refunded ${owed}`,
      tx: txCell(refunded.nearTx, "both", refunded.solanaSig),
    }),
  );
  const again = systemTransferMessage({
    relayer: args.config.relayer.publicKey,
    source: new PublicKey(deposit),
    destination: args.wallet,
    lamports: owed,
    blockhash: (await args.chain.connection.getLatestBlockhash("confirmed")).blockhash,
  });
  rows.push(
    await expectReject({
      id: "live double refund",
      panic: PANIC.nothingToRefund,
      run: () =>
        callAs(args.watcher, args.config.contractId, {
          method: "request_refund",
          args: {
            trust_id: Number(args.trustId),
            contributor: args.wallet.toBase58(),
            message: again.toString("base64"),
          },
          gasTgas: 80,
          depositYocto: SIGN_DEPOSIT_YOCTO,
        }),
    }),
  );
}

type TrustJson = RawTrust & { tokens_bought?: number | string };

async function waitTrust(
  config: RelayerConfig,
  trustId: string,
  ready: (trust: TrustJson) => boolean,
): Promise<TrustJson> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const found = await viewCall<TrustJson | null>(config.nearRpcUrl, config.contractId, "get_trust", {
      trust_id: Number(trustId),
    });
    if (found && ready(found)) return found;
    await sleep(3_000);
  }
  throw new Error(`timed out waiting for trust ${trustId}`);
}
