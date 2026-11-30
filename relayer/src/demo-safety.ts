/**
 * Refuses mainnet and any contract that is not a NEAR testnet account.
 * `pnpm demo` calls this before dry-run output and before any live RPC.
 */

export const DEMO_CONTRACT_ID = "m10.keyless-trust-dev-54ef71.testnet";
export const DEMO_NEAR_RPC = "https://rpc.testnet.near.org";
export const DEMO_SOLANA_RPC = "https://api.devnet.solana.com";
export const DEMO_DBC_CONFIG = "3TPLwDd588cqc28ntKQYWc9gRs7UY7iL7y1FXcLwQ8mj";

export type DemoNetwork = {
  contractId: string;
  nearRpcUrl: string;
  solanaRpcUrl: string;
  nearNetwork: string;
};

function refuseMainnet(name: string, value: string): void {
  if (value.toLowerCase().includes("mainnet")) {
    throw new Error(`${name} must be NEAR testnet or Solana devnet. Refusing ${value}.`);
  }
}

export function demoNetworkFromEnv(
  env: Record<string, string | undefined> = process.env,
): DemoNetwork {
  const contractId = (
    env.NEAR_CONTRACT_ID?.trim() ||
    env.CONTRACT_ID?.trim() ||
    DEMO_CONTRACT_ID
  );
  const nearRpcUrl = env.NEAR_RPC_URL?.trim() || DEMO_NEAR_RPC;
  const solanaRpcUrl = env.SOLANA_RPC_URL?.trim() || DEMO_SOLANA_RPC;
  const nearNetwork = env.NEAR_NETWORK?.trim() || "testnet";
  return { contractId, nearRpcUrl, solanaRpcUrl, nearNetwork };
}

/** Throws before any transaction when the target is not testnet/devnet. */
export function assertDemoNetwork(net: DemoNetwork): void {
  if (!net.contractId.endsWith(".testnet")) {
    throw new Error(
      `Contract id must end in .testnet. Refusing ${net.contractId || "(empty)"}.`,
    );
  }
  refuseMainnet("NEAR_RPC_URL", net.nearRpcUrl);
  refuseMainnet("SOLANA_RPC_URL", net.solanaRpcUrl);
  refuseMainnet("NEAR_NETWORK", net.nearNetwork);
  if (net.nearNetwork.toLowerCase() !== "testnet") {
    throw new Error(`NEAR_NETWORK must be testnet. Refusing ${net.nearNetwork}.`);
  }
}
