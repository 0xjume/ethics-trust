/**
 * `pnpm demo` — happy path and adversarial cases for Keyless Trust.
 *
 * `--dry-run` (also the default) builds real Solana messages and applies the
 * contract's rejection rules locally. No keys, no RPC.
 * `--live` sends the same shapes to NEAR testnet and Solana devnet.
 * Either mode refuses a mainnet RPC URL or a contract id that does not end
 * in `.testnet`.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { assertDemoNetwork, demoNetworkFromEnv } from "./demo-safety.ts";
import { runDryRunDemo } from "./demo-policy.ts";
import { runLiveDemo } from "./demo-live.ts";
import { demoFailed, formatDemoReport } from "./demo-report.ts";

function loadDotEnv(path: string): void {
  if (!existsSync(path)) return;
  const text = readFileSync(path, "utf8");
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function wantLive(argv: string[]): boolean {
  if (argv.includes("--dry-run")) return false;
  if (argv.includes("--live")) return true;
  return process.env.DEMO_LIVE === "1";
}

async function main(): Promise<void> {
  loadDotEnv(resolve(process.cwd(), ".env"));
  loadDotEnv(resolve(process.cwd(), "../.env"));
  loadDotEnv(resolve(process.cwd(), "../../.env"));
  const live = wantLive(process.argv.slice(2));
  const net = demoNetworkFromEnv(process.env);
  assertDemoNetwork(net);

  const local = runDryRunDemo();
  console.log(
    formatDemoReport(
      live
        ? "Local simulation (no RPC). Live rows follow."
        : "Dry run. No keys and no transactions. Pass means the contract rule rejected the attack, or the honest step was accepted.",
      local,
    ),
  );
  if (!live) {
    process.exit(demoFailed(local) ? 1 : 0);
  }

  console.log("");
  const remote = await runLiveDemo(process.env, net);
  console.log(
    formatDemoReport(
      `Live NEAR testnet ${net.contractId} and Solana devnet. Disallowed messages were not submitted to Solana.`,
      remote,
    ),
  );
  process.exit(demoFailed(local) || demoFailed(remote) ? 1 : 0);
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    process.exit(1);
  });
}
