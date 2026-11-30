import {
  asBigInt,
  formatNearTime,
  formatSol,
  formatTokens,
  nearblocksAccount,
  nearblocksTx,
  sharePercent,
  solanaExplorerAddress,
  solanaExplorerTx,
} from "@keyless-trust/ui/format";
import { isSolanaPubkey } from "@keyless-trust/ui/validate";
import {
  CUSTODY,
  DISTRIBUTE_GAS_TGAS,
  REFUND_GAS_TGAS,
  REGISTER_GAS_TGAS,
  REGISTER_NEAR,
  RENT_EXEMPT_MIN_LAMPORTS,
  SIGN_NEAR,
  mpcContractId,
  proofTransactions,
  solanaAddressFromNearKey,
} from "./facts";
import type { AgentReader } from "./reader";

export type ToolOutput = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

type Amount = string | number;

export type TrustRecord = {
  id: number;
  target_lamports: Amount;
  cap_bps: number;
  fill_fee_bps: number;
  deadline_ns: Amount;
  execution_timeout_ns: Amount;
  filled_at_ns: Amount | null;
  execution_started_ns: Amount | null;
  raise_path: string;
  fee_path: string;
  raise_address: string | null;
  fee_address: string | null;
  mint_path: string;
  mint_address: string | null;
  pool_address: string | null;
  fill_fee_paid: Amount;
  dbc_config: string;
  name: string;
  symbol: string;
  uri: string;
  params_hash: string;
  credited_total: Amount;
  overflow_total: Amount;
  tokens_bought: Amount;
  claimable_total: Amount;
  distributed_total: Amount;
  watcher: string;
  state: string;
  curve?: Record<string, unknown>;
};

export type ContributionRecord = {
  trust_id: number;
  contributor: string;
  deposit_path: string;
  deposit_address: string | null;
  reported_lamports: Amount;
  credited_lamports: Amount;
  overflow_lamports: Amount;
  swept_lamports: Amount;
  refunded_lamports: Amount;
  raise_refunded_lamports: Amount;
  distributed_tokens: Amount;
  last_solana_sig: string;
};

type DepositView = {
  trust_id: number;
  contributor: string;
  path: string;
  predecessor: string;
  mpc_contract: string;
  domain_id: string | number;
};

const CLOSED = new Set(["Launched", "Refunding", "Distributed"]);
const FORWARD = ["Raising", "Filled", "Executing", "Launched", "Distributed"] as const;
const SYSTEM_PROGRAM = "11111111111111111111111111111111";

export async function listTrusts(
  reader: AgentReader,
  args: { from_index?: number; limit?: number } = {},
): Promise<ToolOutput> {
  return run(async () => {
    const fromIndex = args.from_index ?? 0;
    const limit = args.limit ?? 20;
    if (!Number.isInteger(fromIndex) || fromIndex < 0) throw new Error("from_index must be a non-negative integer");
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("limit must be an integer from 1 to 50");
    const trusts = await reader.view<TrustRecord[]>("list_trusts", { from_index: fromIndex, limit });
    return {
      ...network(reader),
      from_index: fromIndex,
      limit,
      note: "raised SOL is credited_total, which the named watcher reported. It is not a Solana balance.",
      trusts: (trusts ?? []).map(summarize),
    };
  });
}

export async function getTrust(reader: AgentReader, args: { trust_id: number }): Promise<ToolOutput> {
  return run(async () => {
    const trustId = requireTrustId(args.trust_id);
    const trust = await reader.view<TrustRecord | null>("get_trust", { trust_id: trustId });
    if (!trust) throw new Error(`Trust ${trustId} is not on this testnet contract`);
    return trustDetail(trust);
  });
}

export async function getContributionInstructions(
  reader: AgentReader,
  args: { trust_id: number; contributor_solana_pubkey: string },
): Promise<ToolOutput> {
  return run(async () => {
    const trustId = requireTrustId(args.trust_id);
    const contributor = requirePubkey(args.contributor_solana_pubkey);
    const trust = await reader.view<TrustRecord | null>("get_trust", { trust_id: trustId });
    if (!trust) throw new Error(`Trust ${trustId} is not on this testnet contract`);
    const [view, contribution] = await Promise.all([
      reader.view<DepositView>("deposit_address", { trust_id: trustId, contributor_solana_pubkey: contributor }),
      reader.view<ContributionRecord | null>("get_contribution", { trust_id: trustId, contributor }),
    ]);
    const stored = contribution?.deposit_address ?? null;
    let address = stored;
    let addressSource: "contribution" | "derived_public_key" = "contribution";
    if (!address) {
      const nearKey = await reader.derivedPublicKey(view.path, view.predecessor, String(view.mpc_contract));
      address = solanaAddressFromNearKey(nearKey);
      addressSource = "derived_public_key";
    }
    const cap = (asBigInt(trust.target_lamports) * BigInt(trust.cap_bps)) / 10_000n;
    const credited = asBigInt(contribution?.credited_lamports ?? 0);
    const room = cap > credited ? cap - credited : 0n;
    const targetLeft = asBigInt(trust.target_lamports) - asBigInt(trust.credited_total);
    const targetRemaining = targetLeft > 0n ? targetLeft : 0n;
    const maxStillCredited = trust.state === "Raising" ? min(room, targetRemaining) : 0n;
    const canRegister = !CLOSED.has(trust.state);
    return {
      ...network(reader),
      trust_id: trustId,
      state: trust.state,
      contributor,
      registered: Boolean(contribution),
      path: view.path,
      predecessor: view.predecessor,
      mpc_contract: String(view.mpc_contract),
      domain_id: String(view.domain_id),
      deposit_address: address,
      deposit_address_source: addressSource,
      explorer: solanaExplorerAddress(address),
      cap: { bps: trust.cap_bps, ...lamports(cap) },
      already_credited: lamports(credited),
      overflow: lamports(contribution?.overflow_lamports ?? 0),
      target_remaining: lamports(targetRemaining),
      max_still_credited: lamports(maxStillCredited),
      rent_exempt_min: lamports(RENT_EXEMPT_MIN_LAMPORTS),
      guidance: guidance({
        state: trust.state,
        capBps: trust.cap_bps,
        cap,
        credited,
        maxStillCredited,
        registered: Boolean(contribution),
        canRegister,
      }),
      register: {
        method: "register",
        args: { trust_id: trustId, solana_pubkey: contributor },
        attached_near: REGISTER_NEAR,
        gas_tgas_used_by_the_web_app: REGISTER_GAS_TGAS,
        allowed: canRegister,
        reason: canRegister ? null : `register is rejected while the Trust is ${trust.state}`,
      },
      devnet_transfer: {
        cluster: "devnet",
        program_id: SYSTEM_PROGRAM,
        instruction: "system transfer",
        from: contributor,
        to: address,
        server_signs: false,
      },
      custody: CUSTODY,
    };
  });
}

export async function getRefundOrClaimStatus(
  reader: AgentReader,
  args: { trust_id: number; contributor_solana_pubkey: string },
): Promise<ToolOutput> {
  return run(async () => {
    const trustId = requireTrustId(args.trust_id);
    const contributor = requirePubkey(args.contributor_solana_pubkey);
    const trust = await reader.view<TrustRecord | null>("get_trust", { trust_id: trustId });
    if (!trust) throw new Error(`Trust ${trustId} is not on this testnet contract`);
    const [refundRaw, raiseRaw, claimRaw, contribution, view] = await Promise.all([
      reader.view<Amount>("refundable", { trust_id: trustId, contributor }),
      reader.view<Amount>("raise_refundable", { trust_id: trustId, contributor }),
      reader.view<Amount>("claimable", { trust_id: trustId, contributor }),
      reader.view<ContributionRecord | null>("get_contribution", { trust_id: trustId, contributor }),
      reader.view<DepositView>("deposit_address", { trust_id: trustId, contributor_solana_pubkey: contributor }),
    ]);
    let deposit = contribution?.deposit_address ?? null;
    if (!deposit) {
      const nearKey = await reader.derivedPublicKey(view.path, view.predecessor, String(view.mpc_contract));
      deposit = solanaAddressFromNearKey(nearKey);
    }
    const refund = asBigInt(refundRaw);
    const raise = asBigInt(raiseRaw);
    const claim = asBigInt(claimRaw);
    return {
      ...network(reader),
      trust_id: trustId,
      state: trust.state,
      contributor,
      registered: Boolean(contribution),
      deposit_address: deposit,
      raise_address: trust.raise_address,
      mint_address: trust.mint_address,
      refundable: lamports(refund),
      raise_refundable: lamports(raise),
      claimable: tokenAmount(claim),
      distributed_tokens: tokenAmount(contribution?.distributed_tokens ?? 0),
      calls: [
        nearCall({
          method: "request_refund",
          available: refund > 0n,
          permission: "permissionless",
          gasTgas: REFUND_GAS_TGAS,
          source: deposit,
          destination: contributor,
          amount: refund.toString(),
          shape:
            "Legacy Solana message. One System transfer of the full refundable balance from the deposit address to this pubkey. Optional ComputeBudget. Any other instruction is rejected. Your pubkey is the fee payer and co-signs. The contract asks the MPC to sign the deposit path.",
        }),
        nearCall({
          method: "request_raise_refund",
          available: raise > 0n,
          permission: "permissionless",
          gasTgas: REFUND_GAS_TGAS,
          source: trust.raise_address,
          destination: contributor,
          amount: raise.toString(),
          shape:
            "Legacy Solana message. One System transfer of the full raise-refundable balance from the raise vault to this pubkey. The contract signs trust/<id>/raise. The view is non-zero only in Refunding.",
        }),
        nearCall({
          method: "request_distribute",
          available: trust.state === "Launched" && claim > 0n,
          permission: "permissionless",
          gasTgas: DISTRIBUTE_GAS_TGAS,
          source: trust.raise_address,
          destination: contributor,
          amount: claim.toString(),
          shape:
            "Launched only. One MPC sign on trust/<id>/raise. Up to 5 legs. Each leg is an optional CreateIdempotent paid by the fee payer and one Tokenkeg TransferChecked of 10 bytes, decimals 6, for this pubkey's remaining floor share. The contract requires at least 60 TGas. ComputeBudget is rejected. Nothing is booked until the watcher calls confirm_transfer.",
        }),
      ],
      custody: CUSTODY,
      server_signs: false,
    };
  });
}

export async function verifyTrust(reader: AgentReader, args: { trust_id?: number } = {}): Promise<ToolOutput> {
  return run(async () => {
    const trustId = args.trust_id == null ? 1 : requireTrustId(args.trust_id);
    const [keys, mpc, domain, program, paths, trust, recentNear] = await Promise.all([
      reader.accessKeys(),
      reader.view<string>("mpc_contract"),
      reader.view<Amount>("domain_id"),
      reader.view<string>("dbc_program"),
      reader.view<string[]>("derivation_paths", { trust_id: trustId }),
      reader.view<TrustRecord | null>("get_trust", { trust_id: trustId }),
      reader.recentNearTransactions(5),
    ]);
    const listed = (keys ?? []).map((key) => ({
      public_key: key.public_key ?? null,
      permission: permissionLabel(key.access_key?.permission),
    }));
    const fullAccess = listed.filter((key) => key.permission === "FullAccess");
    const raise = trust?.raise_address ?? null;
    const recentSol = raise
      ? await reader.recentSolanaSignatures(raise, 5)
      : { rows: [], error: "No raise address is stored for this Trust yet" };
    const expectedMpc = mpcContractId();
    return {
      ...network(reader),
      keyless: fullAccess.length === 0,
      full_access_keys: fullAccess.length,
      access_key_count: listed.length,
      access_keys: listed,
      keyless_meaning:
        fullAccess.length === 0
          ? "No full-access key is on the contract account. Solana vaults are Ed25519 addresses derived by Chain Signatures. The contract asks the MPC signer to sign only a refund, a capped sweep, one Meteora DBC create-and-buy, or a pro-rata distribution."
          : "A full-access key is on the contract account. The account can sign arbitrary NEAR transactions.",
      mpc: {
        contract: String(mpc),
        domain_id: String(domain),
        expected_contract: expectedMpc,
        expected_domain_id: "1",
        domain_meaning: "domain id 1 is Ed25519",
        matches: String(mpc) === expectedMpc && String(domain) === "1",
      },
      dbc_program: String(program),
      trust_id: trustId,
      trust_found: Boolean(trust),
      paths,
      vaults: trust
        ? {
            raise: address(trust.raise_path, trust.raise_address),
            fees: address(trust.fee_path, trust.fee_address),
            mint: address(trust.mint_path, trust.mint_address),
            pool: address("DBC pool", trust.pool_address),
          }
        : null,
      proof: proofTransactions().map((row) => ({
        ...row,
        url: row.kind === "near-deploy" ? nearblocksTx(row.hash) : solanaExplorerTx(row.hash),
      })),
      recent_near_transactions: {
        source: "api-testnet.nearblocks.io",
        error: recentNear.error,
        transactions: recentNear.rows.map((row) => ({
          ...row,
          url: row.hash ? nearblocksTx(row.hash) : null,
        })),
      },
      recent_solana_signatures: {
        cluster: "devnet",
        address: raise,
        error: recentSol.error,
        signatures: recentSol.rows.map((row) => ({
          ...row,
          url: solanaExplorerTx(row.signature),
        })),
      },
      contract_explorer: nearblocksAccount(reader.contractId),
      remaining_assumption:
        "The MPC signer set can collectively sign any payload for a derived key. The watcher named at create_trust can delay a step and can skew credits among registered contributors. The watcher cannot add a destination the contract did not pin.",
    };
  });
}

export function permissionLabel(permission: unknown): string {
  if (permission === "FullAccess") return "FullAccess";
  if (permission && typeof permission === "object") return "FunctionCall";
  return "Unknown";
}

function trustDetail(trust: TrustRecord) {
  const fee = (asBigInt(trust.credited_total) * BigInt(trust.fill_fee_bps)) / 10_000n;
  const buy = asBigInt(trust.credited_total) > fee ? asBigInt(trust.credited_total) - fee : 0n;
  const dust = asBigInt(trust.tokens_bought) - asBigInt(trust.claimable_total);
  return {
    id: trust.id,
    name: trust.name,
    symbol: trust.symbol,
    state: trust.state,
    raised: lamports(trust.credited_total),
    target: lamports(trust.target_lamports),
    percent_of_target: sharePercent(trust.credited_total, trust.target_lamports),
    overflow: lamports(trust.overflow_total),
    deadline: stampTime(trust.deadline_ns),
    execution_timeout_ns: asBigInt(trust.execution_timeout_ns).toString(),
    filled_at: stampTime(trust.filled_at_ns),
    execution_started_at: stampTime(trust.execution_started_ns),
    cap_bps: trust.cap_bps,
    fill_fee_bps: trust.fill_fee_bps,
    fill_fee: lamports(fee),
    fill_fee_paid: lamports(trust.fill_fee_paid),
    buy_size_after_fee: lamports(buy),
    watcher: trust.watcher,
    params_hash: trust.params_hash,
    dbc_config: trust.dbc_config,
    uri: trust.uri,
    curve: trust.curve ?? null,
    tokens_bought: tokenAmount(trust.tokens_bought),
    claimable_total: tokenAmount(trust.claimable_total),
    distributed_total: tokenAmount(trust.distributed_total),
    dust_tokens: tokenAmount(dust < 0n ? 0n : dust),
    vaults: {
      raise: address(trust.raise_path, trust.raise_address),
      fees: address(trust.fee_path, trust.fee_address),
      mint: address(trust.mint_path, trust.mint_address),
      pool: address("DBC pool", trust.pool_address),
    },
    timeline: timeline(trust),
  };
}

function summarize(trust: TrustRecord) {
  return {
    id: trust.id,
    name: trust.name,
    symbol: trust.symbol,
    state: trust.state,
    raised: lamports(trust.credited_total),
    target: lamports(trust.target_lamports),
    percent_of_target: sharePercent(trust.credited_total, trust.target_lamports),
    deadline: stampTime(trust.deadline_ns),
    params_hash: trust.params_hash,
    cap_bps: trust.cap_bps,
    fill_fee_bps: trust.fill_fee_bps,
    watcher: trust.watcher,
  };
}

function timeline(trust: TrustRecord) {
  const steps = trust.state === "Refunding" ? (["Raising", "Refunding"] as const) : FORWARD;
  return steps.map((step) => ({
    step,
    current: step === trust.state,
    detail: timelineDetail(step, trust),
  }));
}

function timelineDetail(step: string, trust: TrustRecord): string {
  if (step === "Filled") {
    return trust.filled_at_ns ? formatNearTime(trust.filled_at_ns) : "When credited SOL reaches the target";
  }
  if (step === "Executing") {
    return trust.execution_started_ns ? formatNearTime(trust.execution_started_ns) : "Starts at the first sweep";
  }
  if (step === "Launched") return trust.pool_address ? "Pool is set" : "After the create-and-buy confirms";
  if (step === "Distributed") return "Every floor share is booked";
  if (step === "Refunding") return "Deadline missed, or the execution window expired";
  return `Until ${formatNearTime(trust.deadline_ns)}`;
}

function guidance(input: {
  state: string;
  capBps: number;
  cap: bigint;
  credited: bigint;
  maxStillCredited: bigint;
  registered: boolean;
  canRegister: boolean;
}): string {
  const capSol = formatSol(input.cap);
  const creditedSol = formatSol(input.credited);
  const maxSol = formatSol(input.maxStillCredited);
  const register = input.registered
    ? "This pubkey is already registered."
    : input.canRegister
      ? `Call register from your own NEAR testnet account before sending. Attach ${REGISTER_NEAR} NEAR. The web app attaches ${REGISTER_GAS_TGAS} TGas.`
      : `register is rejected while the Trust is ${input.state}.`;
  const credit =
    input.state === "Raising"
      ? `In Raising, report_deposit credits min(amount, remaining per-wallet cap, remaining target). Cap is ${input.capBps} bps of the target (${capSol} SOL). This pubkey is already credited ${creditedSol} SOL, so at most ${maxSol} SOL of a new deposit can still be credited.`
      : `This Trust is ${input.state}. A deposit reported after Raising is overflow. It does not increase credited_total. Overflow stays refundable.`;
  return `${credit} ${register} Send SOL on Solana devnet from this pubkey to the deposit address. The contract treats ${RENT_EXEMPT_MIN_LAMPORTS} lamports as the rent-exempt minimum. A transfer that would leave the deposit account below that cannot land. The watcher must call report_deposit before the contract credits the SOL. ${CUSTODY}`;
}

function nearCall(input: {
  method: string;
  available: boolean;
  permission: string;
  gasTgas: number;
  source: string | null;
  destination: string;
  amount: string;
  shape: string;
}) {
  return {
    method: input.method,
    available: input.available,
    permission: input.permission,
    attached_near: SIGN_NEAR,
    gas_tgas: input.gasTgas,
    source: input.source,
    destination: input.destination,
    amount: input.amount,
    shape: input.shape,
    server_signs: false,
    signed_by: "The caller's own NEAR account submits the method. The caller's Solana pubkey co-signs when it is the fee payer. This server returns no signature and no blockhash.",
  };
}

function network(reader: AgentReader) {
  return {
    near: "testnet",
    solana: "devnet",
    contract_id: reader.contractId,
    near_rpc_host: reader.nearRpcHost,
    solana_rpc_host: reader.solanaRpcHost,
  };
}

function lamports(raw: unknown): { lamports: string; sol: string } {
  return { lamports: asBigInt(raw).toString(), sol: formatSol(raw) };
}

function tokenAmount(raw: unknown): { raw: string; tokens: string; decimals: 6 } {
  return { raw: asBigInt(raw).toString(), tokens: formatTokens(raw), decimals: 6 };
}

function stampTime(raw: unknown): { ns: string; utc: string } | null {
  if (raw == null || raw === "") return null;
  return { ns: asBigInt(raw).toString(), utc: formatNearTime(raw) };
}

function address(path: string, value: string | null) {
  return {
    path,
    address: value,
    explorer: value ? solanaExplorerAddress(value) : null,
  };
}

function requireTrustId(value: number): number {
  if (!Number.isInteger(value) || value <= 0 || value > Number.MAX_SAFE_INTEGER) {
    throw new Error("trust_id must be a positive integer");
  }
  return value;
}

function requirePubkey(value: string): string {
  const text = value.trim();
  if (!isSolanaPubkey(text)) {
    throw new Error("contributor_solana_pubkey must be a base58 Solana public key (32 bytes)");
  }
  return text;
}

function min(left: bigint, right: bigint): bigint {
  return left < right ? left : right;
}

async function run(fn: () => Promise<unknown>): Promise<ToolOutput> {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await fn(), null, 2) }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : "The tool failed";
    return { isError: true, content: [{ type: "text", text: message }] };
  }
}
