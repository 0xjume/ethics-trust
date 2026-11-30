import { DEFAULT_NEAR_RPC, DEFAULT_SOLANA_RPC, contractId } from "./facts";

export type AgentEnv = {
  contractId: string;
  nearRpc: string;
  solanaRpc: string;
};

export function hostnameOf(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Refusing mainnet: RPC URL is invalid (${url})`);
  }
  return parsed.hostname.toLowerCase();
}

/**
 * Fail closed. A host is accepted only when its name says testnet (NEAR) or
 * devnet (Solana). Mainnet hosts, and anything ambiguous, are rejected.
 */
export function assertTestnetOnly(env: AgentEnv): void {
  const account = env.contractId.trim();
  if (!account.endsWith(".testnet") || account.toLowerCase().includes("mainnet")) {
    throw new Error(`Refusing mainnet: contract id must be a NEAR testnet account (${account || "empty"})`);
  }
  const nearHost = hostnameOf(env.nearRpc);
  if (!nearHost.includes("testnet") || nearHost.includes("mainnet")) {
    throw new Error(`Refusing mainnet: NEAR RPC host must be a testnet host (${nearHost})`);
  }
  const solHost = hostnameOf(env.solanaRpc);
  if (!solHost.includes("devnet") || solHost.includes("mainnet")) {
    throw new Error(`Refusing mainnet: Solana RPC host must be a devnet host (${solHost})`);
  }
}

export function loadAgentEnv(env: Record<string, string | undefined> = process.env): AgentEnv {
  const loaded: AgentEnv = {
    contractId: (env.NEXT_PUBLIC_CONTRACT_ID || contractId()).trim(),
    nearRpc: (env.KEYLESS_TRUST_NEAR_RPC || DEFAULT_NEAR_RPC).trim(),
    solanaRpc: (env.KEYLESS_TRUST_SOLANA_RPC || env.NEXT_PUBLIC_SOLANA_RPC_URL || DEFAULT_SOLANA_RPC).trim(),
  };
  assertTestnetOnly(loaded);
  return loaded;
}
