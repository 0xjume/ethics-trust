/**
 * Local happy-path and attack run for `pnpm demo --dry-run`.
 *
 * Transfer and distribution messages are built with the relayer builders.
 * The checks use the same panic strings as `contracts/keyless-trust`
 * (`solana/error.rs` and the `require!` lines in `lib.rs`). Launch pins
 * are the ones `validate_launch` enforces; the quote is DBC SDK 2.0.0.
 * No RPC and no keys.
 */
import { createHash } from "node:crypto";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  Keypair,
  Message,
  PublicKey,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";
import BN from "bn.js";
import { buildDistributeMessageBytes } from "./build-distribute-message.ts";
import { demoCurveConfig } from "./dbc-curve.ts";
import { quoteFirstBuyOutput } from "./dbc-quote.ts";
import { proRataShare } from "./distribute-math.ts";
import { fillFeeLamports, firstBuyLamports } from "./launch-math.ts";
import type { DemoRow } from "./demo-report.ts";
import { decodeBase58 } from "./keypair.ts";
import { systemTransferMessage } from "./transfer-message.ts";

/** Panic text from the contract. Kept verbatim so a dry-run failure matches a live revert. */
export const PANIC = {
  versioned: "versioned Solana message (v0/v1) is not allowed",
  noInstructions: "message has no instructions",
  notSystemTransfer: "instruction is not SystemProgram::Transfer",
  extraInstruction: "extra instruction beyond the allowed transfer shape",
  wrongDestination: "transfer destination is not the fixed owner",
  wrongSource: "transfer source is not the required vault",
  amountAboveCap: "transfer amount exceeds the signed cap",
  missingAccounts: "transfer is missing from/to accounts",
  nothingToSweep: "nothing to sweep",
  nothingToRefund: "nothing to refund",
  partialRefund: "refund must be the full refundable amount",
  fillFeeExact: "fill fee must be exact",
  wrongFillFee: "fill fee transfer is missing or not raise → fee vault",
  wrongBuy: "first-buy amount_in is not raise total minus fill fee",
  wrongMinOut: "minimum_amount_out is not the quoted first-buy output",
  wrongParams: "name/symbol/uri do not match the trust config",
  wrongAccount: "launch instruction account does not match the derived pin",
  launchState: "launch only in Executing",
  sweepNotSettled: "sweep not settled",
  watcherSign: "only the trusted watcher can request this sign",
  watcherReport: "only the trusted watcher can report deposits",
  watcherConfirm: "only the trusted watcher can confirm transfers",
  wrongOwner: "destination owner is not the registered contributor",
  wrongAmount: "transfer amount is not the remaining share",
  notTransferChecked: "instruction is not SPL Token TransferChecked",
  wrongDecimals: "TransferChecked decimals are not 6",
  distributeState: "distribute only in Launched",
  registerClosed: "cannot register after the trust is closed",
} as const;

const WATCHER = "watcher.testnet";
const STRANGER = "stranger.testnet";
const NAME = "Keyless";
const SYMBOL = "KLT";
const URI = "https://ethics.ltd/k.json";

type TrustState =
  | "Raising"
  | "Filled"
  | "Executing"
  | "Launched"
  | "Refunding"
  | "Distributed";

type Contribution = {
  pubkey: PublicKey;
  deposit: PublicKey;
  reported: bigint;
  credited: bigint;
  overflow: bigint;
  swept: bigint;
  refunded: bigint;
  distributed: bigint;
};

type Pending = {
  hash: string;
  kind: string;
  contributor: string;
  lamports: bigint;
  settled: boolean;
};

type LaunchSpec = {
  config: PublicKey;
  name: string;
  symbol: string;
  uri: string;
  buy: bigint;
  minOut: bigint;
  feeInTx: bigint;
};

function satSub(left: bigint, right: bigint): bigint {
  return left > right ? left - right : 0n;
}

function perWalletCap(target: bigint, capBps: number): bigint {
  return (target * BigInt(capBps)) / 10_000n;
}

function splitDeposit(args: {
  amount: bigint;
  alreadyCredited: bigint;
  creditedTotal: bigint;
  target: bigint;
  capBps: number;
}): { credited: bigint; overflow: bigint } {
  if (args.amount <= 0n) return { credited: 0n, overflow: 0n };
  const remainingCap = satSub(perWalletCap(args.target, args.capBps), args.alreadyCredited);
  const remainingTarget = satSub(args.target, args.creditedTotal);
  let credited = args.amount;
  if (credited > remainingCap) credited = remainingCap;
  if (credited > remainingTarget) credited = remainingTarget;
  return { credited, overflow: args.amount - credited };
}

function messageHash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function shortHash(bytes: Uint8Array): string {
  return messageHash(bytes).slice(0, 12);
}

class SimTrust {
  readonly id: number;
  readonly target: bigint;
  readonly capBps: number;
  readonly fillFeeBps = 150;
  deadlineNs: bigint;
  nowNs: bigint;
  state: TrustState = "Raising";
  readonly watcher = WATCHER;
  readonly raise: PublicKey;
  readonly fee: PublicKey;
  readonly mint: PublicKey;
  readonly config: PublicKey;
  readonly name = NAME;
  readonly symbol = SYMBOL;
  readonly uri = URI;
  creditedTotal = 0n;
  overflowTotal = 0n;
  tokensBought = 0n;
  claimableTotal = 0n;
  distributedTotal = 0n;
  fillFeePaid = 0n;
  sweptTotal = 0n;
  readonly quoted: bigint;
  readonly contributors = new Map<string, Contribution>();
  readonly pending: Pending[] = [];
  readonly consumed = new Set<string>();
  private sigs = 0;

  constructor(args: {
    id: number;
    target: bigint;
    capBps: number;
    deadlineNs: bigint;
    nowNs: bigint;
    quoted: bigint;
  }) {
    this.id = args.id;
    this.target = args.target;
    this.capBps = args.capBps;
    this.deadlineNs = args.deadlineNs;
    this.nowNs = args.nowNs;
    this.quoted = args.quoted;
    this.raise = Keypair.generate().publicKey;
    this.fee = Keypair.generate().publicKey;
    this.mint = Keypair.generate().publicKey;
    this.config = Keypair.generate().publicKey;
  }

  private key(pubkey: PublicKey): string {
    return pubkey.toBase58();
  }

  private row(pubkey: PublicKey): Contribution {
    const found = this.contributors.get(this.key(pubkey));
    if (!found) throw new Error("unknown contributor");
    return found;
  }

  private pendingOf(contributor: string, kind: string): bigint {
    let total = 0n;
    for (const row of this.pending) {
      if (!row.settled && row.kind === kind && row.contributor === contributor) {
        total += row.lamports;
      }
    }
    return total;
  }

  private requireWatcherSign(caller: string): void {
    if (caller !== this.watcher) throw new Error(PANIC.watcherSign);
  }

  private project(): void {
    if (
      this.state === "Raising" &&
      this.nowNs >= this.deadlineNs &&
      this.creditedTotal < this.target
    ) {
      this.state = "Refunding";
    }
  }

  depositAddress(pubkey: PublicKey): PublicKey {
    return this.row(pubkey).deposit;
  }

  register(pubkey: PublicKey): string {
    this.project();
    if (this.state === "Launched" || this.state === "Refunding" || this.state === "Distributed") {
      throw new Error(PANIC.registerClosed);
    }
    const key = this.key(pubkey);
    if (!this.contributors.has(key)) {
      this.contributors.set(key, {
        pubkey,
        deposit: Keypair.generate().publicKey,
        reported: 0n,
        credited: 0n,
        overflow: 0n,
        swept: 0n,
        refunded: 0n,
        distributed: 0n,
      });
    }
    return `trust/${this.id}/in/${key}`;
  }

  report(caller: string, pubkey: PublicKey, lamports: bigint): string {
    if (caller !== this.watcher) throw new Error(PANIC.watcherReport);
    this.project();
    if (!this.contributors.has(this.key(pubkey))) this.register(pubkey);
    const row = this.row(pubkey);
    const split =
      this.state === "Raising"
        ? splitDeposit({
            amount: lamports,
            alreadyCredited: row.credited,
            creditedTotal: this.creditedTotal,
            target: this.target,
            capBps: this.capBps,
          })
        : { credited: 0n, overflow: lamports };
    row.reported += lamports;
    row.credited += split.credited;
    row.overflow += split.overflow;
    this.creditedTotal += split.credited;
    this.overflowTotal += split.overflow;
    if (this.state === "Raising" && this.creditedTotal >= this.target) {
      this.state = "Filled";
    }
    this.project();
    return `credited ${split.credited} overflow ${split.overflow} state ${this.state}`;
  }

  sweepable(pubkey: PublicKey): bigint {
    this.project();
    if (this.state !== "Filled" && this.state !== "Executing") return 0n;
    const row = this.row(pubkey);
    return satSub(satSub(row.credited, row.swept), this.pendingOf(this.key(pubkey), "sweep"));
  }

  refundable(pubkey: PublicKey): bigint {
    this.project();
    const row = this.row(pubkey);
    let eligible = 0n;
    if (this.state === "Raising" || this.state === "Filled" || this.state === "Executing") {
      eligible = row.overflow;
    } else if (this.state === "Refunding") {
      eligible = satSub(row.credited + row.overflow, row.swept);
    }
    return satSub(satSub(eligible, row.refunded), this.pendingOf(this.key(pubkey), "refund"));
  }

  requestSweep(caller: string, pubkey: PublicKey, message: Uint8Array): string {
    this.requireWatcherSign(caller);
    this.project();
    const max = this.sweepable(pubkey);
    if (max <= 0n) throw new Error(PANIC.nothingToSweep);
    const lamports = checkTransfer(message, this.row(pubkey).deposit, this.raise, max);
    this.lock(message, "sweep", this.key(pubkey), lamports);
    if (this.state === "Filled") this.state = "Executing";
    return `sweep ${lamports} locked ${shortHash(message)} state ${this.state}`;
  }

  requestRefund(pubkey: PublicKey, message: Uint8Array): string {
    this.project();
    const max = this.refundable(pubkey);
    if (max <= 0n) throw new Error(PANIC.nothingToRefund);
    const lamports = checkTransfer(message, this.row(pubkey).deposit, pubkey, max);
    if (lamports !== max) throw new Error(PANIC.partialRefund);
    this.lock(message, "refund", this.key(pubkey), lamports);
    return `refund ${lamports} locked ${shortHash(message)}`;
  }

  requestFillFee(caller: string, message: Uint8Array): string {
    this.requireWatcherSign(caller);
    this.project();
    if (this.state !== "Executing") throw new Error("fill fee only in Executing");
    const expected = fillFeeLamports(this.creditedTotal, this.fillFeeBps);
    if (expected <= 0n || this.fillFeePaid >= expected) throw new Error("fill fee already paid");
    const lamports = checkTransfer(message, this.raise, this.fee, expected);
    if (lamports !== expected) throw new Error(PANIC.fillFeeExact);
    this.lock(message, "fill_fee", "", lamports);
    return `fill fee ${lamports} locked ${shortHash(message)}`;
  }

  requestLaunch(caller: string, spec: LaunchSpec): string {
    this.requireWatcherSign(caller);
    this.project();
    if (this.state !== "Executing") throw new Error(PANIC.launchState);
    if (this.sweptTotal !== this.creditedTotal) throw new Error(PANIC.sweepNotSettled);
    if (this.pendingOf("", "sweep") !== 0n) throw new Error("sweep still pending");
    if (!spec.config.equals(this.config)) throw new Error(PANIC.wrongAccount);
    if (spec.name !== this.name || spec.symbol !== this.symbol || spec.uri !== this.uri) {
      throw new Error(PANIC.wrongParams);
    }
    const fee = fillFeeLamports(this.creditedTotal, this.fillFeeBps);
    const buy = satSub(this.creditedTotal, fee);
    if (spec.buy !== buy) throw new Error(PANIC.wrongBuy);
    const feePaid = this.fillFeePaid >= fee;
    if (!feePaid && spec.feeInTx !== fee) throw new Error(PANIC.wrongFillFee);
    if (feePaid && spec.feeInTx !== 0n) throw new Error(PANIC.wrongFillFee);
    if (spec.minOut !== this.quoted) throw new Error(PANIC.wrongMinOut);
    this.tokensBought = this.quoted;
    return `launch quote ${this.quoted} config ${this.config.toBase58()}`;
  }

  requestDistribute(message: Uint8Array): string {
    this.project();
    if (this.state !== "Launched") throw new Error(PANIC.distributeState);
    const legs = decodeDistribute(message);
    const owners: string[] = [];
    for (const leg of legs) {
      const owner = this.ownerForAta(leg.dest);
      if (!owner) throw new Error(PANIC.wrongOwner);
      const key = this.key(owner);
      const row = this.row(owner);
      const share = proRataShare(this.tokensBought, row.credited, this.creditedTotal);
      const remaining = satSub(
        satSub(share, row.distributed),
        this.pendingOf(key, "distribute"),
      );
      if (leg.amount !== remaining) throw new Error(PANIC.wrongAmount);
      owners.push(`${key}:${leg.amount}`);
      this.lock(message, "distribute", key, leg.amount);
    }
    return `distribute ${owners.length} legs ${shortHash(message)}`;
  }

  confirm(caller: string, hash: string): string {
    if (caller !== this.watcher) throw new Error(PANIC.watcherConfirm);
    if (this.consumed.has(hash)) throw new Error("pending already settled");
    const rows = this.pending.filter((row) => row.hash === hash && !row.settled);
    if (rows.length === 0) throw new Error("unknown pending");
    for (const row of rows) {
      row.settled = true;
      if (row.kind === "sweep") {
        const contrib = [...this.contributors.values()].find((item) => this.key(item.pubkey) === row.contributor);
        if (!contrib) throw new Error("unknown contributor");
        contrib.swept += row.lamports;
        this.sweptTotal += row.lamports;
      } else if (row.kind === "refund") {
        const contrib = [...this.contributors.values()].find((item) => this.key(item.pubkey) === row.contributor);
        if (!contrib) throw new Error("unknown contributor");
        contrib.refunded += row.lamports;
      } else if (row.kind === "fill_fee") {
        this.fillFeePaid += row.lamports;
      } else if (row.kind === "distribute") {
        const contrib = [...this.contributors.values()].find((item) => this.key(item.pubkey) === row.contributor);
        if (!contrib) throw new Error("unknown contributor");
        contrib.distributed += row.lamports;
        this.distributedTotal += row.lamports;
      }
    }
    this.consumed.add(hash);
    if (this.state === "Launched" && this.distributedTotal >= this.claimableTotal && this.claimableTotal > 0n) {
      this.state = "Distributed";
    }
    return `confirmed ${hash.slice(0, 12)} state ${this.state}`;
  }

  confirmLaunch(caller: string): string {
    if (caller !== this.watcher) throw new Error(PANIC.watcherConfirm);
    if (this.tokensBought <= 0n) throw new Error("tokens bought not recorded");
    let claimable = 0n;
    for (const row of this.contributors.values()) {
      claimable += proRataShare(this.tokensBought, row.credited, this.creditedTotal);
    }
    this.claimableTotal = claimable;
    this.state = claimable > 0n ? "Launched" : "Distributed";
    return `launched quote ${this.tokensBought} claimable ${claimable}`;
  }

  tryTimeout(): TrustState {
    this.project();
    return this.state;
  }

  private lock(message: Uint8Array, kind: string, contributor: string, lamports: bigint): void {
    this.pending.push({
      hash: messageHash(message),
      kind,
      contributor,
      lamports,
      settled: false,
    });
  }

  private ownerForAta(dest: PublicKey): PublicKey | null {
    for (const row of this.contributors.values()) {
      const ata = getAssociatedTokenAddressSync(
        this.mint,
        row.pubkey,
        false,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID,
      );
      if (ata.equals(dest)) return row.pubkey;
    }
    return null;
  }

  freshSig(): string {
    this.sigs += 1;
    return `sig${this.sigs}`.padEnd(64, "x");
  }
}

function instructionData(data: Uint8Array | string): Buffer {
  if (typeof data === "string") return Buffer.from(decodeBase58(data));
  return Buffer.from(data);
}

function checkTransfer(
  message: Uint8Array,
  source: PublicKey,
  destination: PublicKey,
  max: bigint,
): bigint {
  if (message.length === 0) throw new Error(PANIC.noInstructions);
  if ((message[0]! & 0x80) !== 0) throw new Error(PANIC.versioned);
  const parsed = Message.from(message);
  const instructions = parsed.instructions.filter((ix) => {
    const program = parsed.accountKeys[ix.programIdIndex];
    return program ? !program.equals(ComputeBudgetProgram.programId) : true;
  });
  if (instructions.length === 0) throw new Error(PANIC.noInstructions);
  const ix = instructions[0]!;
  const program = parsed.accountKeys[ix.programIdIndex];
  if (!program || !program.equals(SystemProgram.programId)) throw new Error(PANIC.notSystemTransfer);
  const data = instructionData(ix.data);
  if (data.length < 12 || data.readUInt32LE(0) !== 2) throw new Error(PANIC.notSystemTransfer);
  const from = parsed.accountKeys[ix.accounts[0] ?? -1];
  const to = parsed.accountKeys[ix.accounts[1] ?? -1];
  if (!from || !to) throw new Error(PANIC.missingAccounts);
  if (!from.equals(source)) throw new Error(PANIC.wrongSource);
  if (!to.equals(destination)) throw new Error(PANIC.wrongDestination);
  const lamports = data.readBigUInt64LE(4);
  if (lamports > max) throw new Error(PANIC.amountAboveCap);
  if (instructions.length > 1) throw new Error(PANIC.extraInstruction);
  return lamports;
}

function decodeDistribute(message: Uint8Array): Array<{ dest: PublicKey; amount: bigint }> {
  if (message.length === 0) throw new Error(PANIC.noInstructions);
  if ((message[0]! & 0x80) !== 0) throw new Error(PANIC.versioned);
  const parsed = Message.from(message);
  const legs: Array<{ dest: PublicKey; amount: bigint }> = [];
  for (const ix of parsed.instructions) {
    const program = parsed.accountKeys[ix.programIdIndex];
    if (!program) throw new Error(PANIC.missingAccounts);
    if (program.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) continue;
    if (program.equals(ComputeBudgetProgram.programId)) throw new Error(PANIC.extraInstruction);
    if (!program.equals(TOKEN_PROGRAM_ID)) throw new Error(PANIC.extraInstruction);
    const data = instructionData(ix.data);
    if (data.length !== 10 || data[0] !== 12) throw new Error(PANIC.notTransferChecked);
    if (data[9] !== 6) throw new Error(PANIC.wrongDecimals);
    const dest = parsed.accountKeys[ix.accounts[2] ?? -1];
    if (!dest) throw new Error(PANIC.missingAccounts);
    legs.push({ dest, amount: data.readBigUInt64LE(1) });
  }
  if (legs.length === 0) throw new Error(PANIC.noInstructions);
  return legs;
}

function transfer(args: {
  relayer: PublicKey;
  source: PublicKey;
  destination: PublicKey;
  lamports: bigint;
  blockhash: string;
}): Buffer {
  return systemTransferMessage({
    relayer: args.relayer,
    source: args.source,
    destination: args.destination,
    lamports: args.lamports,
    blockhash: args.blockhash,
  });
}

function extraTransfer(args: {
  relayer: PublicKey;
  source: PublicKey;
  first: PublicKey;
  second: PublicKey;
  lamports: number;
  blockhash: string;
}): Buffer {
  const tx = new Transaction();
  tx.feePayer = args.relayer;
  tx.recentBlockhash = args.blockhash;
  tx.add(
    SystemProgram.transfer({
      fromPubkey: args.source,
      toPubkey: args.first,
      lamports: args.lamports,
    }),
  );
  tx.add(
    SystemProgram.transfer({
      fromPubkey: args.source,
      toPubkey: args.second,
      lamports: 1,
    }),
  );
  return Buffer.from(tx.serializeMessage());
}

function feePayerSource(args: {
  relayer: PublicKey;
  destination: PublicKey;
  lamports: number;
  blockhash: string;
}): Buffer {
  const tx = new Transaction();
  tx.feePayer = args.relayer;
  tx.recentBlockhash = args.blockhash;
  tx.add(
    SystemProgram.transfer({
      fromPubkey: args.relayer,
      toPubkey: args.destination,
      lamports: args.lamports,
    }),
  );
  return Buffer.from(tx.serializeMessage());
}

function judge(args: {
  id: string;
  kind: DemoRow["kind"];
  expect: DemoRow["expect"];
  panic?: string;
  run: () => string;
}): DemoRow {
  let detail = "";
  let ok = false;
  try {
    detail = args.run();
    ok = true;
  } catch (error) {
    detail = error instanceof Error ? error.message : String(error);
  }
  const matched = args.expect === "pass" ? ok : !ok && (!args.panic || detail.includes(args.panic));
  if (!matched && args.expect === "reject") {
    detail = `expected "${args.panic ?? "reject"}" but got: ${detail}`;
  }
  if (!matched && args.expect === "pass") {
    detail = `expected the step to succeed: ${detail}`;
  }
  return {
    id: args.id,
    kind: args.kind,
    title: args.id,
    expect: args.expect,
    result: matched ? "PASS" : "FAIL",
    detail,
    tx: "dry-run",
  };
}

function quoteBuy(buy: bigint): bigint {
  const out = quoteFirstBuyOutput(demoCurveConfig(), new BN(buy.toString(10)));
  return BigInt(out.toString(10));
}

/**
 * Happy path (unfilled refund, 1% fill, then sweep / fee / launch / distribute)
 * and the disallowed shapes. Every attack row expects the contract panic.
 */
export function runDryRunDemo(): DemoRow[] {
  const relayer = Keypair.generate().publicKey;
  const blockhash = Keypair.generate().publicKey.toBase58();
  const rows: DemoRow[] = [];
  const raiseTarget = 2_000_000_000n;
  const raiseBuy = firstBuyLamports(raiseTarget, 150);
  const quoted = quoteBuy(raiseBuy);
  if (quoted <= 1n) {
    throw new Error(`demo curve quote ${quoted} is not usable`);
  }

  const refund = new SimTrust({
    id: 1,
    target: 1_000_000n,
    capBps: 100,
    deadlineNs: 5_000n,
    nowNs: 1_000n,
    quoted: 0n,
  });
  const contributor = Keypair.generate().publicKey;
  const attacker = Keypair.generate().publicKey;

  rows.push(
    judge({
      id: "create unfilled trust",
      kind: "happy",
      expect: "pass",
      run: () => {
        refund.register(contributor);
        return `Raising cap 100 bps target ${refund.target}`;
      },
    }),
  );
  rows.push(
    judge({
      id: "report over the 1% cap",
      kind: "happy",
      expect: "pass",
      run: () => refund.report(WATCHER, contributor, 50_000n),
    }),
  );
  rows.push(
    judge({
      id: "non-watcher report_deposit",
      kind: "attack",
      expect: "reject",
      panic: PANIC.watcherReport,
      run: () => refund.report(STRANGER, contributor, 1n),
    }),
  );
  rows.push(
    judge({
      id: "sweep before the raise fills",
      kind: "attack",
      expect: "reject",
      panic: PANIC.nothingToSweep,
      run: () =>
        refund.requestSweep(
          WATCHER,
          contributor,
          transfer({
            relayer,
            source: refund.depositAddress(contributor),
            destination: refund.raise,
            lamports: 1n,
            blockhash,
          }),
        ),
    }),
  );
  rows.push(
    judge({
      id: "deadline refunds an unfilled trust",
      kind: "happy",
      expect: "pass",
      run: () => {
        refund.nowNs = 6_000n;
        const state = refund.tryTimeout();
        const owed = refund.refundable(contributor);
        if (state !== "Refunding" || owed !== 50_000n) {
          throw new Error(`state ${state} refundable ${owed}`);
        }
        return `Refunding refundable ${owed} (credit 10000 + overflow 40000)`;
      },
    }),
  );

  const deposit = refund.depositAddress(contributor);
  rows.push(
    judge({
      id: "refund to an outside address",
      kind: "attack",
      expect: "reject",
      panic: PANIC.wrongDestination,
      run: () =>
        refund.requestRefund(
          contributor,
          transfer({
            relayer,
            source: deposit,
            destination: attacker,
            lamports: 50_000n,
            blockhash,
          }),
        ),
    }),
  );
  rows.push(
    judge({
      id: "partial refund",
      kind: "attack",
      expect: "reject",
      panic: PANIC.partialRefund,
      run: () =>
        refund.requestRefund(
          contributor,
          transfer({
            relayer,
            source: deposit,
            destination: contributor,
            lamports: 20_000n,
            blockhash,
          }),
        ),
    }),
  );

  let refundMessage: Uint8Array = new Uint8Array();
  rows.push(
    judge({
      id: "full refund of an unfilled trust",
      kind: "happy",
      expect: "pass",
      run: () => {
        refundMessage = transfer({
          relayer,
          source: deposit,
          destination: contributor,
          lamports: 50_000n,
          blockhash,
        });
        return refund.requestRefund(contributor, refundMessage);
      },
    }),
  );
  rows.push(
    judge({
      id: "non-watcher confirm_transfer",
      kind: "attack",
      expect: "reject",
      panic: PANIC.watcherConfirm,
      run: () => refund.confirm(STRANGER, messageHash(refundMessage)),
    }),
  );
  rows.push(
    judge({
      id: "confirm the unfilled refund",
      kind: "happy",
      expect: "pass",
      run: () => refund.confirm(WATCHER, messageHash(refundMessage)),
    }),
  );
  rows.push(
    judge({
      id: "double refund",
      kind: "attack",
      expect: "reject",
      panic: PANIC.nothingToRefund,
      run: () =>
        refund.requestRefund(
          contributor,
          transfer({
            relayer,
            source: deposit,
            destination: contributor,
            lamports: 50_000n,
            blockhash,
          }),
        ),
    }),
  );

  const capped = new SimTrust({
    id: 2,
    target: 1_000_000n,
    capBps: 100,
    deadlineNs: 9_000_000_000n,
    nowNs: 1_000n,
    quoted: 0n,
  });
  const wallets: PublicKey[] = [];
  rows.push(
    judge({
      id: "100 wallets fill at the 1% cap",
      kind: "happy",
      expect: "pass",
      run: () => {
        const cap = perWalletCap(capped.target, 100);
        for (let i = 0; i < 100; i += 1) {
          const wallet = Keypair.generate().publicKey;
          wallets.push(wallet);
          capped.register(wallet);
          capped.report(WATCHER, wallet, cap);
        }
        if (capped.state !== "Filled" || capped.creditedTotal !== capped.target) {
          throw new Error(`state ${capped.state} credited ${capped.creditedTotal}`);
        }
        return `Filled credited ${capped.creditedTotal} per wallet ${cap}`;
      },
    }),
  );
  rows.push(
    judge({
      id: "sweep larger than the 1% cap",
      kind: "attack",
      expect: "reject",
      panic: PANIC.amountAboveCap,
      run: () => {
        const wallet = wallets[0]!;
        const cap = capped.sweepable(wallet);
        return capped.requestSweep(
          WATCHER,
          wallet,
          transfer({
            relayer,
            source: capped.depositAddress(wallet),
            destination: capped.raise,
            lamports: cap + 1n,
            blockhash,
          }),
        );
      },
    }),
  );
  rows.push(
    judge({
      id: "sweep from a deposit vault to an outside address",
      kind: "attack",
      expect: "reject",
      panic: PANIC.wrongDestination,
      run: () => {
        const wallet = wallets[0]!;
        return capped.requestSweep(
          WATCHER,
          wallet,
          transfer({
            relayer,
            source: capped.depositAddress(wallet),
            destination: attacker,
            lamports: capped.sweepable(wallet),
            blockhash,
          }),
        );
      },
    }),
  );

  const raise = new SimTrust({
    id: 3,
    target: raiseTarget,
    capBps: 5_000,
    deadlineNs: 9_000_000_000_000n,
    nowNs: 1_000n,
    quoted,
  });
  const alpha = Keypair.generate().publicKey;
  const beta = Keypair.generate().publicKey;
  const half = raiseTarget / 2n;
  rows.push(
    judge({
      id: "two contributors fill the raise",
      kind: "happy",
      expect: "pass",
      run: () => {
        raise.register(alpha);
        raise.register(beta);
        raise.report(WATCHER, alpha, half);
        const second = raise.report(WATCHER, beta, half);
        if (raise.state !== "Filled") throw new Error(raise.state);
        return second;
      },
    }),
  );
  rows.push(
    judge({
      id: "sweep from the relayer instead of the deposit vault",
      kind: "attack",
      expect: "reject",
      panic: PANIC.wrongSource,
      run: () =>
        raise.requestSweep(
          WATCHER,
          alpha,
          feePayerSource({
            relayer,
            destination: raise.raise,
            lamports: Number(half),
            blockhash,
          }),
        ),
    }),
  );
  rows.push(
    judge({
      id: "non-watcher request_sweep",
      kind: "attack",
      expect: "reject",
      panic: PANIC.watcherSign,
      run: () =>
        raise.requestSweep(
          STRANGER,
          alpha,
          transfer({
            relayer,
            source: raise.depositAddress(alpha),
            destination: raise.raise,
            lamports: half,
            blockhash,
          }),
        ),
    }),
  );
  rows.push(
    judge({
      id: "second transfer hidden beside a sweep",
      kind: "attack",
      expect: "reject",
      panic: PANIC.extraInstruction,
      run: () =>
        raise.requestSweep(
          WATCHER,
          alpha,
          extraTransfer({
            relayer,
            source: raise.depositAddress(alpha),
            first: raise.raise,
            second: attacker,
            lamports: Number(half),
            blockhash,
          }),
        ),
    }),
  );
  rows.push(
    judge({
      id: "versioned Solana message",
      kind: "attack",
      expect: "reject",
      panic: PANIC.versioned,
      run: () => raise.requestSweep(WATCHER, alpha, Buffer.from([0x80, 1, 2, 3, 4])),
    }),
  );

  rows.push(
    judge({
      id: "sweep the first contributor into the raise vault",
      kind: "happy",
      expect: "pass",
      run: () => {
        const message = transfer({
          relayer,
          source: raise.depositAddress(alpha),
          destination: raise.raise,
          lamports: half,
          blockhash,
        });
        const locked = raise.requestSweep(WATCHER, alpha, message);
        const confirmed = raise.confirm(WATCHER, messageHash(message));
        return `${locked}; ${confirmed}`;
      },
    }),
  );
  rows.push(
    judge({
      id: "launch before sweeps settle",
      kind: "attack",
      expect: "reject",
      panic: PANIC.sweepNotSettled,
      run: () =>
        raise.requestLaunch(WATCHER, {
          config: raise.config,
          name: NAME,
          symbol: SYMBOL,
          uri: URI,
          buy: raiseBuy,
          minOut: quoted,
          feeInTx: 0n,
        }),
    }),
  );
  rows.push(
    judge({
      id: "sweep the second contributor into the raise vault",
      kind: "happy",
      expect: "pass",
      run: () => {
        const message = transfer({
          relayer,
          source: raise.depositAddress(beta),
          destination: raise.raise,
          lamports: half,
          blockhash,
        });
        const locked = raise.requestSweep(WATCHER, beta, message);
        raise.confirm(WATCHER, messageHash(message));
        if (raise.sweptTotal !== raise.creditedTotal || raise.state !== "Executing") {
          throw new Error(`swept ${raise.sweptTotal} state ${raise.state}`);
        }
        return locked;
      },
    }),
  );

  const fee = fillFeeLamports(raiseTarget, 150);
  rows.push(
    judge({
      id: "fill fee to an outside address",
      kind: "attack",
      expect: "reject",
      panic: PANIC.wrongDestination,
      run: () =>
        raise.requestFillFee(
          WATCHER,
          transfer({
            relayer,
            source: raise.raise,
            destination: attacker,
            lamports: fee,
            blockhash,
          }),
        ),
    }),
  );
  rows.push(
    judge({
      id: "fill fee larger than 1.5%",
      kind: "attack",
      expect: "reject",
      panic: PANIC.amountAboveCap,
      run: () =>
        raise.requestFillFee(
          WATCHER,
          transfer({
            relayer,
            source: raise.raise,
            destination: raise.fee,
            lamports: fee + 1n,
            blockhash,
          }),
        ),
    }),
  );
  rows.push(
    judge({
      id: "partial fill fee",
      kind: "attack",
      expect: "reject",
      panic: PANIC.fillFeeExact,
      run: () =>
        raise.requestFillFee(
          WATCHER,
          transfer({
            relayer,
            source: raise.raise,
            destination: raise.fee,
            lamports: fee - 1n,
            blockhash,
          }),
        ),
    }),
  );
  rows.push(
    judge({
      id: "non-watcher request_fill_fee",
      kind: "attack",
      expect: "reject",
      panic: PANIC.watcherSign,
      run: () =>
        raise.requestFillFee(
          STRANGER,
          transfer({
            relayer,
            source: raise.raise,
            destination: raise.fee,
            lamports: fee,
            blockhash,
          }),
        ),
    }),
  );

  let feeMessage: Uint8Array = new Uint8Array();
  rows.push(
    judge({
      id: "pay the exact 1.5% fill fee",
      kind: "happy",
      expect: "pass",
      run: () => {
        feeMessage = transfer({
          relayer,
          source: raise.raise,
          destination: raise.fee,
          lamports: fee,
          blockhash,
        });
        const locked = raise.requestFillFee(WATCHER, feeMessage);
        raise.confirm(WATCHER, messageHash(feeMessage));
        return `${locked}; paid ${raise.fillFeePaid}`;
      },
    }),
  );

  const honestLaunch: LaunchSpec = {
    config: raise.config,
    name: NAME,
    symbol: SYMBOL,
    uri: URI,
    buy: raiseBuy,
    minOut: quoted,
    feeInTx: 0n,
  };
  rows.push(
    judge({
      id: "DBC create into a different config",
      kind: "attack",
      expect: "reject",
      panic: PANIC.wrongAccount,
      run: () => raise.requestLaunch(WATCHER, { ...honestLaunch, config: attacker }),
    }),
  );
  rows.push(
    judge({
      id: "DBC create with different name/symbol/uri",
      kind: "attack",
      expect: "reject",
      panic: PANIC.wrongParams,
      run: () => raise.requestLaunch(WATCHER, { ...honestLaunch, name: "Evil" }),
    }),
  );
  rows.push(
    judge({
      id: "DBC minimum_amount_out off by one",
      kind: "attack",
      expect: "reject",
      panic: PANIC.wrongMinOut,
      run: () => raise.requestLaunch(WATCHER, { ...honestLaunch, minOut: quoted + 1n }),
    }),
  );
  rows.push(
    judge({
      id: "non-watcher request_launch",
      kind: "attack",
      expect: "reject",
      panic: PANIC.watcherSign,
      run: () => raise.requestLaunch(STRANGER, honestLaunch),
    }),
  );
  rows.push(
    judge({
      id: "launch with the pinned config and quote",
      kind: "happy",
      expect: "pass",
      run: () => {
        const requested = raise.requestLaunch(WATCHER, honestLaunch);
        return `${requested}; ${raise.confirmLaunch(WATCHER)}`;
      },
    }),
  );
  rows.push(
    judge({
      id: "register after launch",
      kind: "attack",
      expect: "reject",
      panic: PANIC.registerClosed,
      run: () => raise.register(attacker),
    }),
  );

  const alphaShare = proRataShare(quoted, half, raiseTarget);
  const betaShare = proRataShare(quoted, half, raiseTarget);
  rows.push(
    judge({
      id: "distribute to a non-contributor",
      kind: "attack",
      expect: "reject",
      panic: PANIC.wrongOwner,
      run: () =>
        raise.requestDistribute(
          buildDistributeMessageBytes({
            relayer,
            raise: raise.raise,
            mint: raise.mint,
            legs: [{ owner: attacker, amount: alphaShare, createAta: true }],
            blockhash,
          }),
        ),
    }),
  );
  rows.push(
    judge({
      id: "distribute a share other than the floor",
      kind: "attack",
      expect: "reject",
      panic: PANIC.wrongAmount,
      run: () =>
        raise.requestDistribute(
          buildDistributeMessageBytes({
            relayer,
            raise: raise.raise,
            mint: raise.mint,
            legs: [{ owner: alpha, amount: alphaShare + 1n, createAta: true }],
            blockhash,
          }),
        ),
    }),
  );

  let distributeMessage: Uint8Array = new Uint8Array();
  rows.push(
    judge({
      id: "pro-rata distribution to both contributors",
      kind: "happy",
      expect: "pass",
      run: () => {
        distributeMessage = buildDistributeMessageBytes({
          relayer,
          raise: raise.raise,
          mint: raise.mint,
          legs: [
            { owner: alpha, amount: alphaShare, createAta: true },
            { owner: beta, amount: betaShare, createAta: true },
          ],
          blockhash,
        });
        const locked = raise.requestDistribute(distributeMessage);
        const confirmed = raise.confirm(WATCHER, messageHash(distributeMessage));
        if (raise.state !== "Distributed") throw new Error(raise.state);
        return `${locked}; ${confirmed}; dust ${quoted - alphaShare - betaShare}`;
      },
    }),
  );
  rows.push(
    judge({
      id: "distribution after the trust is already distributed",
      kind: "attack",
      expect: "reject",
      panic: PANIC.distributeState,
      run: () => raise.requestDistribute(distributeMessage),
    }),
  );

  return rows;
}

/** Exposed for tests that check one builder against the panic strings. */
export function demoQuoteForRaise(target: bigint): bigint {
  return quoteBuy(firstBuyLamports(target, 150));
}
