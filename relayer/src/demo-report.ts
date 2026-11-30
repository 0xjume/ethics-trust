/** Pass/fail rows printed by `pnpm demo`. */

export type DemoKind = "happy" | "attack";

export type DemoRow = {
  id: string;
  kind: DemoKind;
  title: string;
  expect: "pass" | "reject";
  result: "PASS" | "FAIL" | "SKIP";
  detail: string;
  /** Explorer URL, or `dry-run` when no transaction was sent. */
  tx: string;
};

export function nearExplorerTx(hash: string): string {
  return `https://testnet.nearblocks.io/txns/${hash}`;
}

export function solanaExplorerTx(signature: string): string {
  return `https://explorer.solana.com/tx/${signature}?cluster=devnet`;
}

function cell(value: string): string {
  return value.replace(/\|/g, "/").replace(/\s+/g, " ").trim();
}

export function formatDemoReport(heading: string, rows: DemoRow[]): string {
  const passed = rows.filter((row) => row.result === "PASS").length;
  const failed = rows.filter((row) => row.result === "FAIL").length;
  const skipped = rows.filter((row) => row.result === "SKIP").length;
  const lines = [
    heading,
    "",
    "| Case | Kind | Expect | Result | Evidence | Tx |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const row of rows) {
    lines.push(
      `| ${cell(row.id)} | ${row.kind} | ${row.expect} | ${row.result} | ${cell(row.detail)} | ${cell(row.tx)} |`,
    );
  }
  lines.push(
    "",
    `${passed} passed, ${failed} failed, ${skipped} skipped (${rows.length} rows).`,
  );
  return lines.join("\n");
}

export function demoFailed(rows: DemoRow[]): boolean {
  return rows.some((row) => row.result === "FAIL");
}
