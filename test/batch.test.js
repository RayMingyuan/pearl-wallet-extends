import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { deriveAddress } from "../src/keys.js";
import { createVault } from "../src/vault.js";
import {
  batchFingerprint,
  batchResultCsv,
  formatUnpaidList,
  interpretBatchList,
  normalizePaid,
  paidOverlap,
  planBatchDrafts,
  rememberPaid,
  BATCH_PAID_TTL_MS,
} from "../src/batch.js";
import {
  buildBatchDraft,
  decodeTransaction,
  DUST_GRAIN,
  finalizeTransaction,
  fromHex,
  taprootScript,
  validateDraft,
} from "../src/transaction.js";
import { speak, t } from "../src/i18n.js";

const keys = JSON.parse(readFileSync(new URL("../src/pearl-v1.5.5.json", import.meta.url)));
const seed = fromHex(keys.seedHex);
const receive0 = deriveAddress(seed, 0, 0);
const payA = deriveAddress(seed, 0, 2);
const payB = deriveAddress(seed, 0, 3);
const payC = deriveAddress(seed, 0, 4);
const change = deriveAddress(seed, 1, 0);

function syntheticUtxo(value, { nonce = 1, address = receive0, confirmations = 120 } = {}) {
  const amount = Buffer.alloc(8);
  amount.writeBigUInt64LE(BigInt(value));
  const outpoint = nonce.toString(16).padStart(2, "0").repeat(32).slice(0, 64) + "00000000";
  const raw = `0200000001${outpoint}00ffffffff01${amount.toString("hex")}22${taprootScript(address)}00000000`;
  return { txid: decodeTransaction(raw).txid, vout: 0, value: String(value), confirmations, prevTxHex: raw, address };
}

function errLike(pattern) {
  return (error) => {
    assert.match(speak(error, "en"), pattern);
    return true;
  };
}

test("batch list accepts the ecosystem separators, headers, comments and labels", () => {
  const text = [
    "# payroll",
    "address,amount,label",
    `${payA}, 1.50, alice`,
    `${payB};2;bob`,
    `${payC}\t0.00000333\t"carol, jr"`,
    "",
    `${payA} 1 extra note`,
  ].join("\n");
  const parsed = interpretBatchList(text);
  assert.equal(parsed.blocking.length, 0);
  assert.equal(parsed.payable.length, 4);
  assert.equal(parsed.payable[0].amount, "1.5");
  assert.equal(parsed.payable[0].label, "alice");
  assert.equal(parsed.payable[0].line, 3);
  assert.equal(parsed.payable[2].label, "carol, jr");
  assert.equal(parsed.payable[2].amount, "0.00000333");
  assert.equal(parsed.payable[3].label, "extra note");
  assert.equal(parsed.warnings.some((issue) => issue.code === "duplicate"), true);
});

test("batch list reports dust, bad lines and a shared amount or even split", () => {
  const dust = interpretBatchList(`${payA}, 0.00000332`);
  assert.equal(dust.blocking.some((issue) => issue.code === "dust"), true);
  assert.equal(dust.payable.length, 0);

  const skipped = interpretBatchList(`${payA}, 1\n${payB}`);
  assert.equal(skipped.blocking.length, 0);
  assert.equal(skipped.payable.length, 1);
  assert.equal(skipped.payable[0].address, payA);
  assert.equal(skipped.notes.some((note) => note.code === "skipped" && note.vars.count === 1), true);

  const shared = interpretBatchList(`${payA}, 5, alice\n${payB}`, { mode: "fixed", each: "0.5" });
  assert.equal(shared.blocking.length, 0);
  assert.equal(shared.payable.length, 2);
  assert.equal(shared.payable[0].amount, "0.5");
  assert.equal(shared.payable[0].label, "alice");
  assert.equal(shared.total, 100_000_000n);
  const needEach = interpretBatchList(`${payA}\n${payB}`, { mode: "fixed" });
  assert.equal(needEach.blocking.some((issue) => issue.code === "need-each"), true);

  const split = interpretBatchList(`${payA}, 9\n${payB}\n${payC}`, { mode: "split", split: "1" });
  assert.equal(split.blocking.length, 0);
  assert.deepEqual(split.payable.map((row) => row.amount), ["0.33333333", "0.33333333", "0.33333334"]);
  assert.equal(split.notes.some((note) => note.code === "remainder"), true);
  assert.equal(split.payable.reduce((sum, row) => sum + row.grains, 0n), 100_000_000n);
  const labeled = interpretBatchList(`${payA}, alice`, { mode: "split", split: "1" });
  assert.equal(labeled.payable[0].label, "alice");
  assert.equal(labeled.payable[0].amount, "1");

  const tooSmall = interpretBatchList(`${payA}\n${payB}`, { mode: "split", split: "0.00000333" });
  assert.equal(tooSmall.blocking.some((issue) => issue.code === "split-dust"), true);
  const needSplit = interpretBatchList(payA, { mode: "split" });
  assert.equal(needSplit.blocking.some((issue) => issue.code === "need-split"), true);
});

test("merging duplicates sums amounts and keeps both source lines", () => {
  const merged = interpretBatchList(`${payA}, 1, alice\n${payB}, 2\n${payA}, 0.5, bonus`, { merge: true });
  assert.equal(merged.payable.length, 2);
  const combined = merged.payable.find((row) => row.address === payA);
  assert.equal(combined.amount, "1.5");
  assert.deepEqual(combined.sourceLines, [1, 3]);
  assert.match(combined.label, /alice/);
  assert.match(combined.label, /bonus/);
  assert.equal(merged.warnings.some((issue) => issue.code === "duplicate"), false);
  assert.equal(merged.notes.some((note) => note.code === "merged"), true);
});

test("one confirmed coin pays many outputs, and a second transaction cannot spend the change yet", () => {
  const utxo = syntheticUtxo(5_000_000);
  const recipients = [
    { address: payA, amount: "0.01" },
    { address: payB, amount: "0.02" },
  ];
  const planned = planBatchDrafts({
    utxos: [utxo],
    recipients,
    sourceAddress: receive0,
    sourcePath: { branch: 0, index: 0, account: 0 },
    changeAddress: change,
    changeIndex: 0,
    feeRate: 1,
    network: "Pearl mainnet",
  });
  assert.equal(planned.parts.length, 1);
  assert.equal(planned.paidCount, 2);
  const draft = planned.parts[0].draft;
  assert.equal(draft.kind, "batch");
  assert.equal(draft.outputs.length, 3);
  assert.equal(draft.outputs[0].address, payA);
  assert.equal(draft.outputs[1].address, payB);
  assert.equal(BigInt(draft.payment) + BigInt(draft.change) + BigInt(draft.fee), BigInt(draft.total));
  assert.equal(BigInt(draft.fee), BigInt(draft.vsize));
  assert.deepEqual(validateDraft(draft), draft);
  assert.throws(() => validateDraft({ ...draft, fee: "1" }), errLike(/changed/i));

  const split = planBatchDrafts({
    utxos: [utxo],
    recipients,
    sourceAddress: receive0,
    sourcePath: { branch: 0, index: 0, account: 0 },
    changeAddress: change,
    changeIndex: 0,
    feeRate: 1,
    maxPerTx: 1,
  });
  assert.equal(split.parts.length, 1);
  assert.equal(split.paidCount, 1);

  const funded = planBatchDrafts({
    utxos: [syntheticUtxo(500_000, { nonce: 1 }), syntheticUtxo(500_000, { nonce: 2 })],
    recipients: [
      { address: payA, amount: "0.001" },
      { address: payB, amount: "0.001" },
    ],
    sourceAddress: receive0,
    sourcePath: { branch: 0, index: 0, account: 0 },
    changeAddress: change,
    changeIndex: 0,
    feeRate: 1,
    maxPerTx: 1,
  });
  assert.equal(funded.parts.length, 2);
  assert.notEqual(funded.parts[0].draft.inputs[0].txid, funded.parts[1].draft.inputs[0].txid);
});

test("vault signs a batch draft and each output keeps its amount", async (t) => {
  let record;
  const vault = createVault({
    storage: { async getVault() { return record; }, async setVault(value) { record = value; } },
    locks: { request(_name, _options, work) { return work(); } },
  });
  t.after(() => vault.lock());
  await vault.init();
  await vault.save("hex", keys.seedHex, "public-transaction-test-password");
  const draft = buildBatchDraft({
    utxos: [{ ...syntheticUtxo(5_000_000), path: { branch: 0, index: 0, account: 0 } }],
    sourceAddress: receive0,
    sourcePath: { branch: 0, index: 0, account: 0 },
    changeAddress: change,
    changeIndex: 0,
    recipients: [
      { address: payA, amount: "0.01" },
      { address: payB, amount: "0.02" },
    ],
    feeRate: 1,
    maxFee: "0.1",
  });
  const signed = vault.signTransaction(draft);
  const decoded = decodeTransaction(signed.rawHex);
  assert.equal(decoded.txid, signed.txid);
  assert.equal(decoded.outputs[0].value, draft.outputs[0].value);
  assert.equal(decoded.outputs[0].script, taprootScript(payA));
  assert.equal(decoded.outputs[1].value, draft.outputs[1].value);
  assert.equal(decoded.outputs[1].script, taprootScript(payB));
  assert.ok(BigInt(draft.payment) >= DUST_GRAIN);
  const resigned = finalizeTransaction(validateDraft(draft), decoded.witnesses.map(([signature]) => fromHex(signature)));
  assert.equal(resigned.txid, signed.txid);
});

test("result csv keeps a txid per line and neutralises spreadsheet formulas", () => {
  const csv = batchResultCsv([
    { line: 2, address: payA, amount: "1.5", label: "=cmd", txid: "ab".repeat(32), vout: "0", status: "broadcast", sourceLines: [2] },
    { line: 3, address: payB, amount: "2", label: 'bob "b"', txid: "", vout: "", status: "unpaid", sourceLines: [3, 4] },
  ]);
  assert.equal(csv.charCodeAt(0), 0xfeff);
  assert.match(csv, /line,address,amount,label,txid,vout,status,source_lines/);
  assert.match(csv, /'=cmd/);
  assert.match(csv, /"bob ""b"""/);
  assert.match(csv, new RegExp(payA));
  assert.equal(formatUnpaidList([
    { address: payA, amount: "1", label: "", status: "broadcast" },
    { address: payB, amount: "2", label: "bob", status: "skipped" },
    { address: payC, amount: "3", label: "", status: "unknown" },
  ]), `${payB}, 2, bob`);
});

test("replay fingerprints expire after 90 days and ignore the address itself", () => {
  const id = batchFingerprint("Pearl mainnet", payA, "1.5");
  assert.equal(id, batchFingerprint("Pearl mainnet", payA, "1.5"));
  assert.notEqual(id, batchFingerprint("Pearl testnet", payA, "1.5"));
  assert.equal(id.includes(payA), false);
  const now = 1_700_000_000_000;
  const kept = rememberPaid([{ id, at: now - 1000 }, { id: "zz", at: now }], [id], now);
  assert.equal(kept.length, 1);
  assert.deepEqual(paidOverlap(kept, [id], now), [id]);
  assert.deepEqual(paidOverlap(kept, [id], now + BATCH_PAID_TTL_MS + 1), []);
  assert.equal(normalizePaid([{ id: "ab".repeat(32), at: now + 120_000 }], now).length, 0);
});

test("a bad address says what is wrong with it", () => {
  const last = receive0.at(-1);
  const typo = `${receive0.slice(0, -1)}${last === "q" ? "p" : "q"}`;
  const code = (address, network) => interpretBatchList(`${address}, 1`, { network }).blocking.map((issue) => issue.code);
  assert.deepEqual(code(typo), ["addr-checksum"]);
  assert.deepEqual(code(receive0.slice(0, -4)), ["addr-checksum"]);
  assert.deepEqual(code(`P${receive0.slice(1)}`), ["addr-mixed"]);
  assert.deepEqual(code(`${receive0.slice(0, -1)}b`), ["addr-chars"]);
  assert.deepEqual(code(receive0, "Pearl testnet"), ["bad-address"]);
  assert.deepEqual(code("hello"), ["addr-invalid"]);
  for (const issue of ["addr-checksum", "addr-mixed", "addr-chars", "addr-invalid", "bad-address"]) {
    for (const locale of ["en", "zh"]) assert.match(t(`batch.issue.${issue}`, { line: 7 }, locale), /7/);
  }
});
