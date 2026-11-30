import { parseNearJson } from "@keyless-trust/ui/format";
import { createLimiter, createTtlCache } from "./cache";
import { CACHE_TTL_MS, NEARBLOCKS_TESTNET_API, RPC_CONCURRENCY, mpcContractId, solanaAddressFromNearKey } from "./facts";
import { hostnameOf, loadAgentEnv, type AgentEnv } from "./network";

export type AccessKeyView = {
  public_key?: string;
  access_key?: { permission?: unknown };
};

export type SolanaSignature = {
  signature: string;
  slot: number | null;
  err: string | null;
  confirmationStatus: string | null;
};

export type NearTransaction = {
  hash: string;
  method: string | null;
  signer: string | null;
  blockTimestamp: string | null;
};

export type IndexedResult<T> = {
  rows: T[];
  error: string | null;
};

export type AgentReader = {
  contractId: string;
  nearRpcHost: string;
  solanaRpcHost: string;
  view<T>(method: string, args?: Record<string, unknown>): Promise<T>;
  accessKeys(): Promise<AccessKeyView[]>;
  derivedPublicKey(path: string, predecessor: string, mpcAccount?: string): Promise<string>;
  recentSolanaSignatures(address: string, limit?: number): Promise<IndexedResult<SolanaSignature>>;
  recentNearTransactions(limit?: number): Promise<IndexedResult<NearTransaction>>;
};

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export function createAgentReader(
  env: AgentEnv = loadAgentEnv(),
  options?: { fetch?: FetchLike; ttlMs?: number; now?: () => number },
): AgentReader {
  const fetchImpl = options?.fetch ?? ((url, init) => fetch(url, init));
  const cache = createTtlCache(options?.ttlMs ?? CACHE_TTL_MS, options?.now);
  const limit = createLimiter(RPC_CONCURRENCY);
  const nearHost = hostnameOf(env.nearRpc);
  const solHost = hostnameOf(env.solanaRpc);

  async function rpc<T>(url: string, method: string, params: unknown): Promise<T> {
    const key = `${url}\n${method}\n${JSON.stringify(params)}`;
    return cache.get(key, () =>
      limit(async () => {
        const response = await fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: "keyless-trust", method, params }),
          signal: AbortSignal.timeout(8_000),
        });
        if (response.status === 429) {
          throw new Error("The testnet RPC rate-limited this read. Retry shortly.");
        }
        if (!response.ok) {
          throw new Error(`RPC ${response.status} from ${hostnameOf(url)}`);
        }
        const body = (await response.json()) as { error?: { message?: string }; result?: T };
        if (body.error) {
          throw new Error(body.error.message ?? "RPC error");
        }
        return body.result as T;
      }),
    );
  }

  function decodeCallResult(result: { result?: number[] | string }): unknown {
    const raw = result.result;
    const bytes =
      typeof raw === "string"
        ? Uint8Array.from(Buffer.from(raw, "base64"))
        : Uint8Array.from(raw ?? []);
    return parseNearJson(new TextDecoder().decode(bytes));
  }

  return {
    contractId: env.contractId,
    nearRpcHost: nearHost,
    solanaRpcHost: solHost,
    async view<T>(method: string, args: Record<string, unknown> = {}): Promise<T> {
      const result = await rpc<{ result?: number[] | string }>(env.nearRpc, "query", {
        request_type: "call_function",
        finality: "final",
        account_id: env.contractId,
        method_name: method,
        args_base64: Buffer.from(JSON.stringify(args)).toString("base64"),
      });
      return decodeCallResult(result) as T;
    },
    async accessKeys(): Promise<AccessKeyView[]> {
      const result = await rpc<{ keys?: AccessKeyView[] }>(env.nearRpc, "query", {
        request_type: "view_access_key_list",
        finality: "final",
        account_id: env.contractId,
      });
      return result.keys ?? [];
    },
    async derivedPublicKey(path: string, predecessor: string, mpcAccount = mpcContractId()): Promise<string> {
      const account = mpcAccount.trim();
      if (!account.endsWith(".testnet") || account.toLowerCase().includes("mainnet")) {
        throw new Error(`Refusing mainnet: MPC signer must be a testnet account (${account || "empty"})`);
      }
      const result = await rpc<{ result?: number[] | string }>(env.nearRpc, "query", {
        request_type: "call_function",
        finality: "final",
        account_id: account,
        method_name: "derived_public_key",
        args_base64: Buffer.from(JSON.stringify({ path, predecessor, domain_id: 1 })).toString("base64"),
      });
      const parsed = decodeCallResult(result);
      const key = typeof parsed === "string" ? parsed : String(parsed ?? "");
      if (!key.startsWith("ed25519:")) {
        throw new Error("MPC derived_public_key did not return an ed25519 key");
      }
      return key;
    },
    async recentSolanaSignatures(address: string, take = 5): Promise<IndexedResult<SolanaSignature>> {
      try {
        const result = await rpc<Array<Record<string, unknown>>>(env.solanaRpc, "getSignaturesForAddress", [
          address,
          { limit: Math.min(5, Math.max(1, take)) },
        ]);
        const rows = (Array.isArray(result) ? result : []).slice(0, 5).map((row) => ({
          signature: String(row.signature ?? ""),
          slot: typeof row.slot === "number" ? row.slot : null,
          err: row.err == null ? null : JSON.stringify(row.err),
          confirmationStatus: typeof row.confirmationStatus === "string" ? row.confirmationStatus : null,
        }));
        return { rows: rows.filter((row) => row.signature.length > 0), error: null };
      } catch (error) {
        return { rows: [], error: error instanceof Error ? error.message : "Solana RPC failed" };
      }
    },
    async recentNearTransactions(take = 5): Promise<IndexedResult<NearTransaction>> {
      const limitCount = Math.min(5, Math.max(1, take));
      const url = `${NEARBLOCKS_TESTNET_API}/v1/account/${encodeURIComponent(env.contractId)}/txns?per_page=${limitCount}`;
      try {
        return await cache.get(`nearblocks\n${url}`, () =>
          limit(async () => {
            const response = await fetchImpl(url, { signal: AbortSignal.timeout(4_000) });
            if (!response.ok) {
              return { rows: [], error: `NEARBlocks testnet returned ${response.status}` };
            }
            const body = (await response.json()) as { txns?: unknown[] };
            const rows = (Array.isArray(body.txns) ? body.txns : []).slice(0, limitCount).map(readNearTxn);
            return { rows: rows.filter((row) => row.hash.length > 0), error: null };
          }),
        );
      } catch (error) {
        return { rows: [], error: error instanceof Error ? error.message : "NEARBlocks testnet failed" };
      }
    },
  };
}

function readNearTxn(value: unknown): NearTransaction {
  const row = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const actions = Array.isArray(row.actions) ? row.actions : [];
  const first = actions[0] && typeof actions[0] === "object" ? (actions[0] as Record<string, unknown>) : {};
  const method =
    typeof first.method === "string" ? first.method : typeof row.method === "string" ? row.method : null;
  const hash =
    typeof row.transaction_hash === "string"
      ? row.transaction_hash
      : typeof row.hash === "string"
        ? row.hash
        : "";
  return {
    hash,
    method,
    signer: typeof row.signer_account_id === "string" ? row.signer_account_id : null,
    blockTimestamp: row.block_timestamp == null ? null : String(row.block_timestamp),
  };
}

let singleton: AgentReader | undefined;

export function liveReader(): AgentReader {
  if (!singleton) singleton = createAgentReader(loadAgentEnv());
  return singleton;
}

export { solanaAddressFromNearKey };
