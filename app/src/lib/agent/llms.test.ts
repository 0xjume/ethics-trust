import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { llmsFullTxt, llmsTxt } from "./llms.ts";

describe("llms.txt", () => {
  it("names the testnet contract, the deposit path, and the verify links", () => {
    const text = llmsTxt();
    assert.match(text, /^# Keyless Trust/);
    assert.match(text, /m10\.keyless-trust-dev-54ef71\.testnet/);
    assert.match(text, /v1\.signer-prod\.testnet/);
    assert.match(text, /Solana devnet/);
    assert.match(text, /NEAR testnet/);
    assert.match(text, /Mainnet is refused/);
    assert.match(text, /trust\/<id>\/in\/<pubkey>/);
    assert.match(text, /register\(trust_id, solana_pubkey\)/);
    assert.match(text, /0\.005 NEAR/);
    assert.match(text, /request_refund/);
    assert.match(text, /request_distribute/);
    assert.match(text, /https:\/\/trust\.ethics\.ltd\/verify/);
    assert.match(text, /https:\/\/trust\.ethics\.ltd\/llms-full\.txt/);
    assert.match(text, /https:\/\/trust\.ethics\.ltd\/api\/mcp/);
    assert.match(text, /https:\/\/github\.com\/0xjume\/ethics-trust\/blob\/main\/README\.md/);
    assert.match(text, /DthW5Pdxa6gKYFfLSc9RQSvdff2u2iFXYLPv7zReZnoK/);
    assert.match(text, /Your own Solana wallet signs that transfer/);
    assert.equal(text.includes("private_key"), false);
    assert.equal(text.includes("mainnet.near.org"), false);
  });

  it("expands the tool list in llms-full.txt", () => {
    const text = llmsFullTxt();
    for (const name of [
      "list_trusts",
      "get_trust",
      "get_contribution_instructions",
      "get_refund_or_claim_status",
      "verify_trust",
    ]) {
      assert.match(text, new RegExp(name));
    }
    assert.match(text, /rpc\.testnet\.fastnear\.com/);
    assert.match(text, /20 seconds/);
    assert.match(text, /pnpm --filter @keyless-trust\/app mcp/);
  });
});
