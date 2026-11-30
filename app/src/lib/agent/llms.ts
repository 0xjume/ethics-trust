import { CANONICAL_SITE, README_URL, REPO_URL, contractId, mpcContractId, proofTransactions } from "./facts";

const SITE = CANONICAL_SITE;

function proofLine(kind: "near-deploy" | "solana-launch"): string {
  const row = proofTransactions().find((item) => item.kind === kind);
  return row?.hash ?? "";
}

/** Short llmstxt.org page. Facts only, from this repository. */
export function llmsTxt(): string {
  const id = contractId();
  const deploy = proofLine("near-deploy");
  const launch = proofLine("solana-launch");
  return `# Keyless Trust

> A NEAR testnet contract owns Solana devnet raise vaults through Chain Signatures and signs only allowed transaction shapes. No person or server holds a vault key. This is a hackathon demo on testnet and devnet. It is not an offering.

Keyless Trust is NEAR testnet and Solana devnet only. Mainnet is refused. The contract account is \`${id}\`. The MPC signer is \`${mpcContractId()}\`, domain id 1 (Ed25519). The Solana address is the derived public key with the \`ed25519:\` prefix removed. The predecessor in that derivation is the contract account.

## Custody

Callers do not supply vault addresses. \`create_trust\` asks the MPC signer for these paths:

- \`trust/<id>/raise\` — raise vault. Sweep destination, launch buyer, pool creator.
- \`trust/<id>/fees\` — fee vault. Receives the fill fee.
- \`trust/<id>/mint\` — base mint. The contract signs the launch message with this key.
- \`trust/<id>/in/<pubkey>\` — deposit address for that contributor. \`<pubkey>\` is the contributor's base58 Solana public key.

The contract signs only a full refund, a capped sweep, one Meteora DBC create-and-buy, and a pro-rata distribution. The per-wallet cap is set at \`create_trust\`. 100 basis points is 1% of the target. The default fill fee is 150 basis points (1.5%).

## Read a Trust

View calls use NEAR finality \`final\` on the contract above.

- \`list_trusts\` with \`from_index\` and \`limit\`. The contract caps \`limit\` at 50.
- \`get_trust\` with \`trust_id\`. \`credited_total\` is what the named watcher has reported. It is not a Solana balance.
- \`get_contribution\` with \`trust_id\` and \`contributor\`.
- \`deposit_address\` with \`trust_id\` and \`contributor_solana_pubkey\`. Returns the path and the MPC inputs. The address is \`derived_public_key\` on \`${mpcContractId()}\`, or the address stored on the contribution after \`register\`.
- \`refundable\`, \`raise_refundable\`, and \`claimable\` with \`trust_id\` and \`contributor\`.
- \`derivation_paths\`, \`mpc_contract\`, \`domain_id\`, and \`view_access_key_list\` on the contract account.

## Contribute

1. \`register(trust_id, solana_pubkey)\` is permissionless. Attach 0.005 NEAR. It is rejected in \`Launched\`, \`Refunding\`, and \`Distributed\`.
2. Send Solana devnet SOL from that same pubkey to the derived deposit address. Your own Solana wallet signs that transfer.
3. The watcher named at \`create_trust\` calls \`report_deposit\`. In \`Raising\`, the contract credits \`min(amount, remaining per-wallet cap, remaining target)\` and marks the rest as overflow.

The contract treats 890,880 lamports as the rent-exempt minimum. A transfer that would leave the deposit account below that cannot land.

## Refund and claim

- \`request_refund\` and \`request_raise_refund\` are permissionless. Attach 0.01 NEAR. The amount must be the full refundable balance. The destination is the registered pubkey.
- In \`Raising\`, \`Filled\`, and \`Executing\`, the deposit refund is overflow only. In \`Refunding\`, it is credited plus overflow minus what was swept. In \`Launched\` and \`Distributed\`, the deposit refund is zero.
- \`request_distribute\` is permissionless in \`Launched\`. Attach at least 60 TGas and 0.01 NEAR. Up to 5 pro-rata legs. The share is \`floor(tokens_bought * credited / credited_total)\`.
- Sweep, fill fee, and launch are watcher-only.

## Verify

Keylessness means \`view_access_key_list\` on \`${id}\` shows no full-access key, and the vaults are Chain Signatures paths. Recorded transactions linked from the app: testnet deploy \`${deploy}\`, devnet launch \`${launch}\`.

The MPC signer set can collectively sign any payload. That is the Chain Signatures assumption. A watcher can delay a step or skew credits. A watcher cannot add a destination the contract did not pin.

## Links

- [Live app](${SITE}): NEAR testnet and Solana devnet
- [Trusts](${SITE}/trusts): \`list_trusts\` on the deployed contract
- [Verify](${SITE}/verify): access keys, MPC paths, deploy and launch transactions
- [llms-full.txt](${SITE}/llms-full.txt): longer factual notes for agents
- [MCP](${SITE}/api/mcp): read-only Streamable HTTP. The same path is \`/api/mcp\` on the host that served this file. Tools do not hold keys.
- [Repository](${REPO_URL})
- [README](${README_URL})
- [Contract on NEARBlocks testnet](https://testnet.nearblocks.io/address/${id})
`;
}

/** Longer companion. Still factual, still testnet and devnet. */
export function llmsFullTxt(): string {
  const id = contractId();
  return `${llmsTxt()}
## Lifecycle

\`create_trust\` starts a Trust in \`Raising\`. Parameters are fixed on that call: target in lamports, deadline, \`cap_bps\` (1 to 10,000), fill fee (default 150 bps), execution timeout (default 24 hours), DBC config pubkey, token name, symbol, URI (at most 60 characters), watcher account, and the DBC curve. The caller attaches at least 0.01 NEAR.

- \`Raising\` becomes \`Filled\` when \`credited_total\` reaches the target.
- \`Raising\` becomes \`Refunding\` when the deadline passes below the target.
- The first accepted sweep moves \`Filled\` to \`Executing\`.
- \`confirm_launch_outcome\` sets \`Launched\`, or \`Distributed\` when every floor share is 0.
- \`try_timeout\` is permissionless. Views also project the timeout, so \`get_trust\` can show \`Refunding\` before the stored state is written.
- \`Launched\` and \`Distributed\` do not time out into \`Refunding\`.

## Allowed shapes

Every signed message is a legacy Solana message. A versioned message is rejected. Account 0 is the fee payer. The relayer may be the fee payer.

- Refund: System \`Transfer\` from the stored deposit address to the contributor pubkey, for the full refundable balance.
- Raise refund: \`Refunding\` only. System \`Transfer\` from the raise vault to the contributor pubkey, for the full raise-refundable balance.
- Capped sweep: \`Filled\` or \`Executing\`. Watcher-only. System \`Transfer\` from the deposit address to the raise vault, at most the credited amount that is not yet swept. The cap was applied at \`report_deposit\`.
- DBC create-and-buy: \`Executing\`, after the sweep is complete. Watcher-only. The contract signs the same message on \`trust/<id>/raise\` and \`trust/<id>/mint\`. \`minimum_amount_out\` must equal the in-contract quote. Callers attach at least 90 TGas and 0.01 NEAR.
- Pro-rata distribution: \`Launched\` only. Permissionless. Up to 5 Tokenkeg \`TransferChecked\` legs, decimals 6, from the raise vault's token account to the pubkey stored at \`register\`.

\`params_hash\` is \`sha256(config || 0 || name || 0 || symbol || 0 || uri || borsh(curve))\`. NEAR cannot read the Solana config account. A stored curve that quotes high makes the swap fail the pinned minimum. A stored curve that quotes low leaves the extra tokens in the raise token account.

## MCP tools

The endpoint is Streamable HTTP at \`/api/mcp\` (canonical URL ${SITE}/api/mcp). It is stateless. It reads NEAR testnet through \`https://rpc.testnet.fastnear.com\` unless \`KEYLESS_TRUST_NEAR_RPC\` names another host that contains \`testnet\`. Solana reads use a devnet host. Responses are cached in the server process for 20 seconds. A mainnet contract id or RPC host is refused.

All tools are read-only:

- \`list_trusts\` — \`from_index\`, \`limit\` (1 to 50)
- \`get_trust\` — status, raised and target lamports, deadline, vaults, \`params_hash\`, timeline
- \`get_contribution_instructions\` — derived devnet deposit address for one Solana pubkey, cap, and the \`register\` arguments. It does not send SOL.
- \`get_refund_or_claim_status\` — \`refundable\`, \`raise_refundable\`, and \`claimable\`, plus the NEAR method the caller's own account would submit. It returns no signature and no blockhash.
- \`verify_trust\` — access keys, MPC contract, domain id, derivation paths, the recorded deploy and launch transactions, and recent transactions when the public testnet index answers

A local stdio process runs the same tools: \`pnpm --filter @keyless-trust/app mcp\`, from this repository. It still does not hold keys.

## What this service will not do

It will not accept a mainnet contract or RPC. It will not hold a Solana key, a NEAR full-access key, or an MPC share. It will not sign a refund, a sweep, a launch, or a claim. It will not submit a transaction. An agent that wants to contribute uses its own NEAR testnet account for \`register\` and its own Solana devnet wallet for the transfer.

The 70/20/10 creator-fee split is not in this contract.
`;
}
