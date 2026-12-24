import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { fetchWatchAddress } from "../src/blockbook.js";
import { setLocale } from "../src/i18n.js";
import { deriveAddress } from "../src/keys.js";
import { mountShell } from "../src/shell.js";
import { fromHex } from "../src/transaction.js";

const keys = JSON.parse(readFileSync(new URL("../src/pearl-v1.5.5.json", import.meta.url)));
const seed = fromHex(keys.seedHex);
const ADDRESS = deriveAddress(seed, 0, 0);

async function until(check, attempts = 100) {
  for (let i = 0; i < attempts && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  return Boolean(check());
}
const offline = (address) => fetchWatchAddress(address, { fetchImpl: async () => { throw new TypeError("offline"); } });
const holding = (balance) => async (address) => (address === ADDRESS
  ? { balance, txCount: 1, activity: [] }
  : { balance: 0n, txCount: 0, activity: [] });

async function openHome(t, { fetchAddress, locale = "en", waitReady = true }) {
  const { document } = parseHTML(readFileSync(new URL("../src/popup.html", import.meta.url), "utf8"));
  const previous = globalThis.document;
  globalThis.document = document;
  t.after(() => { globalThis.document = previous; setLocale("en"); });
  const ui = { fetchAddress, calls: [], unlocked: true };
  const app = mountShell(document, {
    vault: {
      get status() { return { exists: true, unlocked: ui.unlocked, ready: true }; },
      async init() {},
      async address(branch, index) { return deriveAddress(seed, branch, index); },
      async clearSendAuth() { ui.calls.push("clearSendAuth"); },
      lock() { ui.calls.push("lock"); ui.unlocked = false; },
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
      async getLocale() { return locale; },
    },
    fetchAddress: (address, options) => ui.fetchAddress(address, options),
    async fetchUtxos() { return []; },
    async fetchPearlUsdSpot() { return { amount: "2", scaled: 2n, scale: 0, source: "coinbase" }; },
    broadcaster: {},
    async copyText() {},
    async drawQr() {},
  });
  setLocale(locale);
  // `ready` also waits for the first home query, so a gated query must not wait for it.
  if (waitReady) await app.ready;
  ui.document = document;
  ui.$ = (id) => document.getElementById(id);
  ui.press = (key, target = document) => {
    const event = new document.defaultView.Event("keydown", { bubbles: true, cancelable: true });
    event.key = key;
    target.dispatchEvent(event);
    return event;
  };
  return ui;
}

test("activity shows a loading state, never an empty one, until the first answer", async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const ui = await openHome(t, {
    waitReady: false,
    async fetchAddress(address) { await gate; return holding(500_000_000n)(address); },
  });
  assert.equal(await until(() => ui.$("homeTx").querySelector(".activity-skel")), true);
  assert.doesNotMatch(ui.$("homeTx").textContent, /No records yet/);
  ui.document.querySelector('#bottomNav [data-tab="screen-activity"]').click();
  assert.equal(await until(() => ui.$("activityList").querySelector(".activity-skel")), true);
  release();
  assert.equal(await until(() => /No activity yet/.test(ui.$("activityList").textContent)), true);
  assert.equal(ui.$("activityList").querySelector(".activity-skel"), null);
});

for (const [locale, reason, fiat] of [
  ["en", /Can’t reach the indexer.*not zero/, "Total value unavailable"],
  ["zh", /连不上索引节点.*不代表是 0/, "总价值暂时查不到"],
]) {
  test(`a failed balance query is explained in ${locale} and can be retried`, async (t) => {
    const ui = await openHome(t, { fetchAddress: offline, locale });
    assert.equal(await until(() => reason.test(ui.$("homeTx").textContent)), true, ui.$("homeTx").textContent);
    assert.equal(ui.$("homeFiat").textContent, fiat);
    assert.equal(ui.$("homeBalance").classList.contains("skel"), false);
    if (locale === "en") assert.doesNotMatch(ui.$("homeTx").textContent, /[\u4e00-\u9fff]/);

    ui.document.querySelector('#bottomNav [data-tab="screen-activity"]').click();
    const title = locale === "en" ? "Cannot load activity" : "暂时看不到活动";
    assert.equal(await until(() => ui.$("activityList").querySelector("strong")?.textContent === title), true);

    ui.document.querySelector('#bottomNav [data-tab="screen-home"]').click();
    assert.equal(await until(() => reason.test(ui.$("homeTx").textContent)), true);
    ui.fetchAddress = holding(500_000_000n);
    ui.$("homeTx").querySelector("button").click();
    assert.equal(await until(() => ui.$("homeBalance").textContent === "5"), true);
    assert.equal(await until(() => /\$10\.00/.test(ui.$("homeFiat").textContent)), true);
  });
}

test("a long balance steps down in size", async (t) => {
  const ui = await openHome(t, { fetchAddress: holding(12_345_612_345_678n) });
  assert.equal(await until(() => ui.$("homeBalance").textContent === "123,456.12345678"), true);
  assert.equal(ui.$("homeBalance").classList.contains("is-long"), false);
  ui.fetchAddress = holding(123_456_712_345_678n);
  ui.document.querySelector('#bottomNav [data-tab="screen-home"]').click();
  assert.equal(await until(() => ui.$("homeBalance").textContent === "1,234,567.12345678"), true);
  assert.equal(ui.$("homeBalance").classList.contains("is-long"), true);
});

test("lock now ends the password-free window before locking", async (t) => {
  const ui = await openHome(t, { fetchAddress: holding(500_000_000n) });
  assert.equal(await until(() => ui.$("homeBalance").textContent === "5"), true);
  ui.$("lockNow").click();
  assert.equal(await until(() => ui.$("screen-lock").hidden === false), true);
  assert.deepEqual(ui.calls.slice(0, 2), ["clearSendAuth", "lock"]);
});

test("a sheet blocks the page behind it and closes on Escape", async (t) => {
  const ui = await openHome(t, { fetchAddress: holding(500_000_000n) });
  assert.equal(await until(() => ui.$("homeBalance").textContent === "5"), true);
  const body = ui.document.querySelector(".wallet > .body");
  ui.document.querySelector('#bottomNav [data-tab="screen-settings"]').click();
  ui.$("removeVault").click();
  const sheet = ui.$("screen-remove");
  assert.equal(sheet.hidden, false);
  assert.equal(sheet.getAttribute("role"), "dialog");
  assert.equal(ui.$(sheet.getAttribute("aria-labelledby")).textContent, "Delete current wallet");
  assert.equal(body.inert, true);
  const event = ui.press("Escape");
  assert.equal(event.defaultPrevented, true);
  assert.equal(sheet.hidden, true);
  assert.equal(body.inert, false);
});

test("every checked option is a radio inside a named group", () => {
  const { document } = parseHTML(readFileSync(new URL("../src/popup.html", import.meta.url), "utf8"));
  const options = [...document.querySelectorAll("button[aria-checked]")];
  assert.ok(options.length > 10);
  for (const option of options) {
    assert.equal(option.getAttribute("role"), "radio");
    const group = option.closest('[role="radiogroup"]') || document.querySelector(`[role="radiogroup"][aria-owns="${option.id}"]`);
    assert.ok(group?.getAttribute("aria-label"), option.outerHTML.slice(0, 120));
  }
});

test("package and manifest versions match", () => {
  const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
  const { version } = read("../src/manifest.json");
  assert.equal(read("../package.json").version, version);
  assert.equal(read("../package-lock.json").version, version);
  assert.equal(read("../package-lock.json").packages[""].version, version);
});
