import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { deriveAddress } from "../src/keys.js";
import { decodeTransaction, fromHex, taprootScript } from "../src/transaction.js";
import { mountShell } from "../src/shell.js";
import { packMessage, setLocale } from "../src/i18n.js";

const keys = JSON.parse(readFileSync(new URL("../src/pearl-v1.5.5.json", import.meta.url)));
const seed = fromHex(keys.seedHex);
const ADDRESS = deriveAddress(seed, 0, 0);
const payA = deriveAddress(seed, 0, 2);
const payB = deriveAddress(seed, 0, 3);
const TXID = "ab".repeat(32);
const PASSWORD = "public-test-password-123";

function fundedUtxo(address, value = 500_000_000) {
  const amount = Buffer.alloc(8);
  amount.writeBigUInt64LE(BigInt(value));
  const raw = `0200000001${"11".repeat(32)}0000000000ffffffff01${amount.toString("hex")}22${taprootScript(address)}00000000`;
  return { txid: decodeTransaction(raw).txid, vout: 0, value: String(value), confirmations: 6, prevTxHex: raw };
}
async function until(check, attempts = 100) {
  for (let i = 0; i < attempts && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  return check();
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

/** Opens the send screen with a mock vault. `grace` is the password-free window. */
async function openSend(t, { grace = false, sign } = {}) {
  setLocale("en");
  const { document } = parseHTML(readFileSync(new URL("../src/popup.html", import.meta.url), "utf8"));
  const previous = globalThis.document;
  globalThis.document = document;
  t.after(() => { globalThis.document = previous; });
  const calls = { signed: [], direct: 0, review: 0, grace };
  const app = mountShell(document, {
    vault: {
      get status() { return { exists: true, unlocked: true, ready: true }; },
      async init() {},
      async address(branch, index) { return deriveAddress(seed, branch, index); },
      async sendAuthStatus() { return { active: calls.grace }; },
      async verifyPassword(password) {
        if (password !== PASSWORD) throw new Error(packMessage("err.vault.wrongPassword"));
      },
      async signTransaction(draft, password) {
        calls.signed.push({ draft, password });
        if (sign) return sign();
        return { txid: TXID, rawHex: "00" };
      },
      subscribe() { return () => {}; },
    },
    storage: {
      async getVault() { return { version: 2 }; },
      async getBook() {
        return {
          current: "d0",
          items: [{ id: "d0", name: "Main", kind: "derived", account: 0, address: ADDRESS, receiveIndex: 0, changeIndex: 0, gapLimit: 1 }],
        };
      },
      async setBook() {},
      async getIdle() { return null; },
    },
    async fetchAddress(address) {
      return address === ADDRESS ? { balance: 500_000_000n, txCount: 1, activity: [] } : { balance: 0n, txCount: 0, activity: [] };
    },
    async fetchUtxos(address) { return address === ADDRESS ? [fundedUtxo(ADDRESS)] : []; },
    async estimateFees() { return { menu: { slow: 1, standard: 2, fast: 3 }, fallback: false }; },
    broadcaster: {
      async submit() { return { status: "broadcast", txid: TXID, confirmations: 0, endpoint: "", network: "Pearl mainnet" }; },
    },
    async copyText() {},
    async drawQr() {},
  });
  await app.ready;
  const $ = (id) => document.getElementById(id);
  const fill = (id, value) => {
    $(id).value = value;
    $(id).dispatchEvent(new document.defaultView.Event("input", { bubbles: true }));
  };
  const enter = (id) => {
    const event = new document.defaultView.Event("keydown", { bubbles: true, cancelable: true });
    event.key = "Enter";
    $(id).dispatchEvent(event);
  };
  assert.equal(await until(() => $("homeBalance").textContent === "5"), true);
  $("goSend").click();
  assert.equal(await until(() => $("screen-send").hidden === false), true);
  $("sendDirect").addEventListener("click", () => { calls.direct += 1; });
  $("toConfirm").addEventListener("click", () => { calls.review += 1; });
  return { $, fill, enter, calls, document };
}
async function fillSingle(ui) {
  ui.fill("sendTo", payA);
  ui.fill("sendAmount", "1.5");
  assert.equal(await until(() => ui.$("sendDirect").disabled === false), true);
}

test("Enter in the address field never sends, even while the password is skipped", async (t) => {
  const ui = await openSend(t, { grace: true });
  await fillSingle(ui);
  ui.enter("sendTo");
  await settle();
  assert.equal(ui.calls.direct, 0);
  assert.equal(ui.calls.signed.length, 0);
  assert.equal(ui.$("screen-send").hidden, false);
  assert.equal(ui.$("screen-unlock").hidden, true);
});

test("Enter in the amount, fee, and batch fields goes to review once", async (t) => {
  const ui = await openSend(t, { grace: true });
  await fillSingle(ui);
  ui.enter("sendAmount");
  assert.equal(await until(() => ui.$("screen-confirm").hidden === false), true);
  assert.equal(ui.calls.review, 1);

  ui.document.querySelector("#screen-confirm [data-back]").click();
  ui.fill("customRate", "3");
  ui.enter("customRate");
  assert.equal(await until(() => ui.$("screen-confirm").hidden === false), true);
  assert.equal(ui.calls.review, 2);

  ui.document.querySelector("#screen-confirm [data-back]").click();
  ui.$("sendModeBatch").click();
  ui.$("batchModeFixed").click();
  ui.fill("batchList", `${payA}\n${payB}`);
  ui.fill("batchEach", "1");
  ui.enter("batchEach");
  assert.equal(await until(() => ui.$("screen-batch-review").hidden === false), true);
  assert.equal(ui.calls.direct, 0);
  assert.equal(ui.calls.signed.length, 0);
});

test("review is the primary action and send now is secondary", async (t) => {
  const ui = await openSend(t);
  assert.equal(ui.$("toConfirm").classList.contains("primary"), true);
  assert.equal(ui.$("sendDirect").classList.contains("primary"), false);
});

test("send now shows recipient, amount, and fee with the password field", async (t) => {
  const ui = await openSend(t);
  await fillSingle(ui);
  ui.$("sendDirect").click();
  assert.equal(await until(() => ui.$("screen-unlock").hidden === false), true);
  assert.equal(ui.$("unlockSummary").hidden, false);
  assert.equal(ui.$("unlockAddr").textContent, payA);
  assert.match(ui.$("unlockAmount").textContent, /^1\.5 PEARL$/);
  assert.match(ui.$("unlockFee").textContent, /^0\.\d+ PEARL$/);
  assert.match(ui.$("unlockTotal").textContent, /^1\.5\d+ PEARL$/);
  assert.equal(ui.$("unlockPwBlock").hidden, false);
  assert.equal(ui.calls.signed.length, 0);
});

test("send now inside the password-free window still needs one confirmation", async (t) => {
  const ui = await openSend(t, { grace: true });
  await fillSingle(ui);
  ui.$("sendDirect").click();
  assert.equal(await until(() => ui.$("screen-unlock").hidden === false), true);
  await settle();
  assert.equal(ui.calls.signed.length, 0);
  assert.equal(ui.$("unlockPwBlock").hidden, true);
  assert.equal(ui.$("unlockTitle").textContent, "Confirm send");
  assert.equal(ui.$("unlockAddr").textContent, payA);
  ui.$("signBtn").click();
  assert.equal(await until(() => ui.$("statusDetail").textContent === TXID), true);
  assert.equal(ui.calls.signed.length, 1);
  assert.equal(ui.calls.signed[0].draft.destination, payA);
});

test("a window that expires on the confirmation sheet falls back to the password", async (t) => {
  const ui = await openSend(t, { grace: true });
  await fillSingle(ui);
  ui.$("sendDirect").click();
  assert.equal(await until(() => ui.$("screen-unlock").hidden === false), true);
  ui.calls.grace = false;
  ui.$("signBtn").click();
  assert.equal(await until(() => ui.$("unlockPwBlock").hidden === false), true);
  assert.equal(ui.$("unlockTitle").textContent, "Enter password");
  assert.equal(ui.calls.signed.length, 0);
});

test("a reviewed payment inside the window signs without a second sheet", async (t) => {
  const ui = await openSend(t, { grace: true });
  await fillSingle(ui);
  ui.$("toConfirm").click();
  assert.equal(await until(() => ui.$("screen-confirm").hidden === false), true);
  ui.$("confirmSend").click();
  assert.equal(await until(() => ui.$("statusDetail").textContent === TXID), true);
  assert.equal(ui.calls.signed.length, 1);
});

test("batch send now shows how many people and the total", async (t) => {
  const ui = await openSend(t);
  ui.$("sendModeBatch").click();
  ui.fill("batchList", `${payA}, 1, alice\n${payB}, 0.5, bob`);
  assert.equal(await until(() => ui.$("sendDirect").disabled === false), true);
  ui.$("sendDirect").click();
  assert.equal(await until(() => ui.$("screen-unlock").hidden === false), true);
  assert.match(ui.$("unlockTo").textContent, /2 recipients/);
  assert.equal(ui.$("unlockAddr").hidden, true);
  assert.match(ui.$("unlockAmount").textContent, /^1\.5 PEARL$/);
});

test("a wrong password says so on the sheet and keeps the summary", async (t) => {
  const ui = await openSend(t);
  await fillSingle(ui);
  ui.$("sendDirect").click();
  assert.equal(await until(() => ui.$("screen-unlock").hidden === false), true);
  ui.$("unlockPw").value = "not-the-password";
  ui.$("signBtn").click();
  assert.equal(await until(() => ui.$("unlockError").textContent !== ""), true);
  assert.match(ui.$("unlockError").textContent, /password/i);
  assert.equal(ui.$("screen-unlock").hidden, false);
  assert.equal(ui.$("unlockAddr").textContent, payA);
  assert.equal(ui.calls.signed.length, 0);
});

test("batch rows can shrink, so amounts and txid buttons stay on screen", () => {
  const css = readFileSync(new URL("../src/popup.css", import.meta.url), "utf8");
  assert.match(css, /\.batch-scroll\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
});

test("sending everything says the fee comes out of the amount", async (t) => {
  const ui = await openSend(t);
  assert.equal(ui.$("maxHint").hidden, true);
  ui.fill("sendTo", payA);
  ui.$("maxBtn").click();
  assert.equal(ui.$("maxHint").hidden, false);
  ui.$("toConfirm").click();
  assert.equal(await until(() => ui.$("screen-confirm").hidden === false), true);
  ui.document.querySelector("#screen-confirm [data-back]").click();
  ui.fill("sendAmount", "1");
  assert.equal(ui.$("maxHint").hidden, true);
  assert.equal(ui.$("sendAmount").classList.contains("is-long"), false);
  ui.fill("sendAmount", "1234567.12345678");
  assert.equal(ui.$("sendAmount").classList.contains("is-long"), true);
});
