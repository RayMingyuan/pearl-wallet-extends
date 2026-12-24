import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { deriveAddress } from "../src/keys.js";
import { decodeTransaction, fromHex, taprootScript } from "../src/transaction.js";
import { mountShell } from "../src/shell.js";
import { setLocale } from "../src/i18n.js";

const keys = JSON.parse(readFileSync(new URL("../src/pearl-v1.5.5.json", import.meta.url)));
const seed = fromHex(keys.seedHex);
const ADDRESS = deriveAddress(seed, 0, 0);
const payA = deriveAddress(seed, 0, 2);
const payB = deriveAddress(seed, 0, 3);

function fundedUtxo(address, value = 5_000_000) {
  const amount = Buffer.alloc(8);
  amount.writeBigUInt64LE(BigInt(value));
  const raw = `0200000001${"11".repeat(32)}0000000000ffffffff01${amount.toString("hex")}22${taprootScript(address)}00000000`;
  return {
    txid: decodeTransaction(raw).txid,
    vout: 0,
    value: String(value),
    confirmations: 6,
    prevTxHex: raw,
  };
}

function mount(document, book, { fetchUtxos, estimateFees } = {}) {
  return mountShell(document, {
    vault: {
      get status() { return { exists: true, unlocked: true, ready: true }; },
      async init() {},
      async address(branch, index) {
        return deriveAddress(seed, branch, index);
      },
      subscribe() { return () => {}; },
    },
    storage: {
      async getVault() { return { version: 2 }; },
      async getBook() { return book; },
      async setBook() {},
      async getIdle() { return null; },
    },
    async fetchAddress() { return { balance: 0n, activity: [] }; },
    async fetchUtxos(address) { return fetchUtxos ? fetchUtxos(address) : []; },
    estimateFees: estimateFees || (async () => ({ menu: { slow: 1, standard: 2, fast: 3 }, fallback: false })),
    broadcaster: {},
    async copyText() {},
    async drawQr() {},
  });
}

test("batch pay is a send mode and a bad line blocks review", async () => {
  setLocale("en");
  const html = readFileSync(new URL("../src/popup.html", import.meta.url), "utf8");
  assert.equal(html.includes("https://"), false);
  assert.match(html, /id="goBatch"/);
  assert.match(html, /id="batchExport"/);
  const { document } = parseHTML(html);
  const previous = globalThis.document;
  globalThis.document = document;
  try {
    const app = mount(document, {
      current: "d0",
      items: [{ id: "d0", name: "Main", kind: "derived", account: 0, address: ADDRESS, receiveIndex: 0, changeIndex: 0 }],
    });
    await app.ready;
    document.getElementById("goBatch").click();
    for (let i = 0; i < 40 && document.getElementById("screen-send").hidden; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(document.getElementById("screen-send").hidden, false);
    assert.equal(document.getElementById("sendBatch").hidden, false);
    assert.equal(document.getElementById("sendSingle").hidden, true);
    const list = document.getElementById("batchList");
    list.value = `${payA}, 1.25, alice\n${payB}, 0.5\nnot-an-address, 1`;
    list.dispatchEvent(new document.defaultView.Event("input"));
    assert.equal(document.getElementById("batchMore").hasAttribute("open"), false);
    assert.equal(document.getElementById("batchModeRegular").getAttribute("aria-selected"), "true");
    assert.equal(document.getElementById("batchFixedField").hidden, true);
    assert.equal(document.getElementById("batchSplitField").hidden, true);
    assert.equal(document.getElementById("batchDropHint").hidden, true);
    assert.match(document.getElementById("batchSummary").textContent, /2/);
    assert.match(document.getElementById("batchSummary").textContent, /1\.75/);
    assert.match(document.getElementById("batchSummary").textContent, /PEARL/);
    assert.match(document.getElementById("batchIssues").textContent, /Line 3/);
    assert.equal(document.getElementById("batchIssuesWrap").hidden, false);
    assert.equal(document.getElementById("toConfirm").disabled, true);
    list.value = `${payA}, 1.25, alice\n${payB}, 0.5`;
    list.dispatchEvent(new document.defaultView.Event("input"));
    assert.equal(document.getElementById("toConfirm").disabled, false);
    list.value = `${payA}, 1.25, alice\n${payB}`;
    list.dispatchEvent(new document.defaultView.Event("input"));
    assert.equal(document.getElementById("toConfirm").disabled, false);
    assert.match(document.getElementById("batchIssues").textContent, /Skipped 1/);
    document.getElementById("batchModeFixed").click();
    assert.equal(document.getElementById("batchFixedField").hidden, false);
    assert.equal(document.getElementById("toConfirm").disabled, true);
    document.getElementById("batchEach").value = "1";
    document.getElementById("batchEach").dispatchEvent(new document.defaultView.Event("input"));
    assert.equal(document.getElementById("toConfirm").disabled, false);
    assert.match(document.getElementById("batchSummary").textContent, /2/);
    document.getElementById("sendModeSingle").click();
    assert.equal(document.getElementById("sendSingle").hidden, false);
    assert.equal(document.getElementById("sendBatch").hidden, true);
  } finally {
    globalThis.document = previous;
  }
});

test("review shows one transaction before anything is signed", async () => {
  setLocale("en");
  const { document } = parseHTML(readFileSync(new URL("../src/popup.html", import.meta.url), "utf8"));
  const previous = globalThis.document;
  globalThis.document = document;
  try {
    const app = mount(document, {
      current: "d0",
      items: [{ id: "d0", name: "Main", kind: "derived", account: 0, address: ADDRESS, receiveIndex: 0, changeIndex: 0 }],
    }, {
      fetchUtxos(address) {
        return address === ADDRESS ? [fundedUtxo(ADDRESS)] : [];
      },
    });
    await app.ready;
    document.getElementById("goBatch").click();
    for (let i = 0; i < 40 && document.getElementById("screen-send").hidden; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const list = document.getElementById("batchList");
    list.value = `${payA}, 0.01, alice\n${payB}, 0.02, bob`;
    list.dispatchEvent(new document.defaultView.Event("input"));
    document.getElementById("toConfirm").click();
    for (let i = 0; i < 50 && document.getElementById("screen-batch-review").hidden; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(document.getElementById("screen-batch-review").hidden, false);
    assert.match(document.getElementById("batchReviewSummary").textContent, /2 recipients/);
    assert.match(document.getElementById("batchReviewSummary").textContent, /1 on-chain/);
    assert.match(document.getElementById("batchReviewList").textContent, /alice/);
    assert.match(document.getElementById("batchReviewList").textContent, /bob/);
    assert.equal(document.getElementById("batchReviewSend").disabled, false);
  } finally {
    globalThis.document = previous;
  }
});

test("watch-only accounts cannot open batch pay", async () => {
  setLocale("en");
  const { document } = parseHTML(readFileSync(new URL("../src/popup.html", import.meta.url), "utf8"));
  const app = mount(document, {
    current: "w1",
    items: [{ id: "w1", name: "Watch", kind: "watch", address: ADDRESS }],
  });
  await app.ready;
  document.getElementById("goBatch").click();
  assert.equal(document.getElementById("screen-send").hidden, true);
  assert.match(document.getElementById("toast").textContent, /watch-only|Watch-only|view-only|cannot|not available/i);
});
