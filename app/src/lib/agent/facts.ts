import { CONTRACT_ID, MPC_CONTRACT, PROOF } from "../config";

/** Public facts the llms.txt page and the MCP tools both state. */

export const CANONICAL_SITE = "https://trust.ethics.ltd";
export const REPO_URL = "https://github.com/0xjume/ethics-trust";
export const README_URL = `${REPO_URL}/blob/main/README.md`;

export const DEFAULT_NEAR_RPC = "https://rpc.testnet.fastnear.com";
export const DEFAULT_SOLANA_RPC = "https://api.devnet.solana.com";
export const NEARBLOCKS_TESTNET_API = "https://api-testnet.nearblocks.io";

/** Rent-exempt minimum the contract uses when a leftover balance cannot land. */
export const RENT_EXEMPT_MIN_LAMPORTS = 890_880n;

export const REGISTER_NEAR = "0.005";
export const SIGN_NEAR = "0.01";
/** Gas the contribute page attaches to `register`. The contract checks the deposit. */
export const REGISTER_GAS_TGAS = 40;
/** Gas the actions page attaches to refund calls. The inner MPC `sign` uses 30 TGas. */
export const REFUND_GAS_TGAS = 60;
/** `request_distribute` rejects a call below this prepaid gas. */
export const DISTRIBUTE_GAS_TGAS = 60;

export const CACHE_TTL_MS = 20_000;
export const RPC_CONCURRENCY = 4;

export const AGENT_INSTRUCTIONS =
  "Keyless Trust on NEAR testnet and Solana devnet. Read-only tools. Mainnet is refused. This server does not hold keys, sign, or submit transactions. Deposits and refunds are signed by the caller's own wallets.";

export const CUSTODY =
  "This server does not hold keys, does not sign, and does not submit transactions. Send devnet SOL from your own Solana wallet. Submit NEAR calls from your own testnet account.";

export function contractId(): string {
  return CONTRACT_ID;
}

export function mpcContractId(): string {
  return MPC_CONTRACT;
}

export function proofTransactions(): Array<{
  kind: "near-deploy" | "solana-launch";
  network: "testnet" | "devnet";
  hash: string;
}> {
  return [
    { kind: "near-deploy", network: "testnet", hash: PROOF.deployTx },
    { kind: "solana-launch", network: "devnet", hash: PROOF.launchTx },
  ];
}

export function solanaAddressFromNearKey(nearKey: string): string {
  const prefix = "ed25519:";
  return nearKey.startsWith(prefix) ? nearKey.slice(prefix.length) : nearKey;
}
