import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AgentReader } from "./reader";
import {
  getContributionInstructions,
  getRefundOrClaimStatus,
  getTrust,
  listTrusts,
  verifyTrust,
} from "./tools";

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

const trustId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER).describe("Trust id on the testnet contract");
const pubkey = z
  .string()
  .trim()
  .min(32)
  .max(44)
  .describe("Contributor Solana public key, base58. The agent signs with this key itself.");

export function registerAgentTools(server: McpServer, reader: AgentReader): void {
  server.registerTool(
    "list_trusts",
    {
      title: "List Trusts",
      description:
        "List Trusts on the NEAR testnet contract. Read-only. Raised amounts are watcher-credited lamports, not a Solana balance. Mainnet is refused.",
      inputSchema: z.object({
        from_index: z.number().int().min(0).max(10_000).optional().describe("How many Trusts to skip. Default 0."),
        limit: z.number().int().min(1).max(50).optional().describe("Page size. Default 20. The contract caps this at 50."),
      }),
      annotations: READ_ONLY,
    },
    async (args) => listTrusts(reader, args),
  );

  server.registerTool(
    "get_trust",
    {
      title: "Get Trust",
      description:
        "Read one Trust: state, credited and target lamports, deadline, derived vaults, params hash, and timeline. Read-only. NEAR testnet.",
      inputSchema: z.object({ trust_id: trustId }),
      annotations: READ_ONLY,
    },
    async (args) => getTrust(reader, args),
  );

  server.registerTool(
    "get_contribution_instructions",
    {
      title: "Contribution instructions",
      description:
        "Derive the Solana devnet deposit address for a contributor pubkey and the per-wallet cap. Does not accept SOL, hold a key, or sign. The agent sends SOL from its own devnet wallet after register.",
      inputSchema: z.object({
        trust_id: trustId,
        contributor_solana_pubkey: pubkey,
      }),
      annotations: READ_ONLY,
    },
    async (args) => getContributionInstructions(reader, args),
  );

  server.registerTool(
    "get_refund_or_claim_status",
    {
      title: "Refund or claim status",
      description:
        "Read refundable lamports, raise-refundable lamports, and remaining claimable tokens. Describes the NEAR method the agent's own account would submit. Returns no signature and no blockhash.",
      inputSchema: z.object({
        trust_id: trustId,
        contributor_solana_pubkey: pubkey,
      }),
      annotations: READ_ONLY,
    },
    async (args) => getRefundOrClaimStatus(reader, args),
  );

  server.registerTool(
    "verify_trust",
    {
      title: "Verify Trust",
      description:
        "Keyless proof for the testnet contract: access keys, Chain Signatures signer and paths, and recent transactions. Read-only. A full-access key means the account is not keyless.",
      inputSchema: z.object({
        trust_id: trustId.optional().describe("Trust whose paths and vaults to include. Default 1."),
      }),
      annotations: READ_ONLY,
    },
    async (args) => verifyTrust(reader, args),
  );
}
