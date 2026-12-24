import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { mountShell } from "../src/shell.js";

const ADDRESS = "prl1psayn40fkp3f3szxztahxwszhyjfxe3u9tqxycujd6q2zcw4uc99sm7r4na";
const CHANGE = "prl1pya7e4s6kl2tpf5awz34687j6cngw0lgrqd3qq927w2qzusxmgcgs4yad5m";
const STALE_ADDRESS = "prl1p3g3gq6f2mzke7f2vru90ep9erp9e6sgumrxw8akytd45s2zzctwsacrerl";

test("an already unlocked vault opens home, and a second unlock tap does not show an error", async () => {
  const { document } = parseHTML(readFileSync(new URL("../src/popup.html", import.meta.url), "utf8"));
  let unlocked = false;
  const writes = [];
  const vault = {
    get status() { return { exists: true, unlocked, ready: true }; },
    async init() {},
    async unlock() {
      if (unlocked) throw new Error("保管库已经解锁");
      unlocked = true;
    },
    lock() { unlocked = false; },
    address() { return ADDRESS; },
    subscribe() { return () => {}; },
  };
  const storage = {
    async getVault() { return { version: 2 }; },
    async setVault(value) { writes.push(value); },
    async getBook() { return null; },
    async setBook() {},
    async getIdle() { return null; },
  };
  const app = mountShell(document, {
    vault,
    storage,
    async fetchAddress() { return { balance: 0n, activity: [], activityError: null }; },
    async fetchUtxos() { return []; },
    broadcaster: {},
    async copyText() {},
    async drawQr() {},
  });
  await app.ready;
  assert.equal(document.getElementById("screen-lock").hidden, false);

  document.getElementById("lockPw").value = "public-test-password-123";
  document.getElementById("lockUnlock").click();
  for (let i = 0; i < 40 && document.getElementById("screen-home").hidden; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(document.getElementById("screen-home").hidden, false);
  assert.equal(document.getElementById("lockError").textContent, "");
  assert.equal(document.getElementById("lockError").textContent.includes("保管库已经解锁"), false);
  assert.equal(document.getElementById("homeAddr").textContent, ADDRESS);

  for (let i = 0; i < 80 && document.getElementById("lockUnlock").dataset.busy === "1"; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  document.getElementById("screen-home").hidden = true;
  document.getElementById("screen-lock").hidden = false;
  document.getElementById("lockPw").value = "public-test-password-123";
  document.getElementById("lockUnlock").click();
  for (let i = 0; i < 40 && document.getElementById("screen-home").hidden; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(document.getElementById("screen-home").hidden, false);
  assert.equal(document.getElementById("screen-lock").hidden, true);
  assert.equal(document.getElementById("lockError").textContent, "");
  assert.equal(document.getElementById("lockError").textContent.includes("保管库已经解锁"), false);
  assert.equal(writes.length, 0);
});

test("the lock screen starts balance and price queries before unlock", async () => {
  const { document } = parseHTML(readFileSync(new URL("../src/popup.html", import.meta.url), "utf8"));
  let unlocked = false;
  let addressCalls = 0;
  let priceCalls = 0;
  let releaseFetch = () => {};
  const fetchGate = new Promise((resolve) => { releaseFetch = resolve; });
  const vault = {
    get status() { return { exists: true, unlocked, ready: true }; },
    async init() {},
    async unlock() { unlocked = true; },
    lock() { unlocked = false; },
    address() { return ADDRESS; },
    subscribe() { return () => {}; },
  };
  const storage = {
    async getVault() { return { version: 2 }; },
    async setVault() {},
    async getBook() {
      return {
        current: "w1",
        items: [{ id: "w1", name: "Watch", kind: "watch", address: ADDRESS }],
      };
    },
    async setBook() {},
    async getIdle() { return null; },
  };
  const app = mountShell(document, {
    vault,
    storage,
    async fetchAddress() {
      addressCalls += 1;
      await fetchGate;
      return { balance: 100_000_000n, activity: [], activityError: null };
    },
    async fetchUtxos() { return []; },
    async fetchPearlUsdSpot() {
      priceCalls += 1;
      return { amount: "1.25", scaled: 125n, scale: 2, source: "coinbase" };
    },
    broadcaster: {},
    async copyText() {},
    async drawQr() {},
  });
  await app.ready;
  assert.equal(document.getElementById("screen-lock").hidden, false);
  assert.equal(priceCalls, 1);
  assert.equal(addressCalls, 1);

  document.getElementById("lockPw").value = "public-test-password-123";
  document.getElementById("lockUnlock").click();
  releaseFetch();
  for (let i = 0; i < 40 && document.getElementById("screen-home").hidden; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(document.getElementById("screen-home").hidden, false);
  assert.equal(document.getElementById("homeBalance").textContent, "1");
  assert.equal(addressCalls, 1);
  assert.match(document.getElementById("homeFiat").textContent, /\$1\.25/);
});

test("a locked derived wallet prefetches price only and does not block the gap scan", async () => {
  const { document } = parseHTML(readFileSync(new URL("../src/popup.html", import.meta.url), "utf8"));
  let unlocked = false;
  let lockedFetches = 0;
  let gapStarted = false;
  let releaseScan = () => {};
  const scanGate = new Promise((resolve) => { releaseScan = resolve; });
  const seen = [];
  const sample = setInterval(() => {
    const text = document.getElementById("homeBalance").textContent;
    if (seen[seen.length - 1] !== text) seen.push(text);
  }, 5);
  const vault = {
    get status() { return { exists: true, unlocked, ready: true }; },
    async init() {},
    async unlock() { unlocked = true; },
    lock() { unlocked = false; },
    async address(branch, index) {
      if (branch === 0 && index === 0) return ADDRESS;
      if (branch === 1 && index === 0) return CHANGE;
      return `${ADDRESS}-${branch}-${index}`;
    },
    subscribe() { return () => {}; },
  };
  const storage = {
    async getVault() { return { version: 2 }; },
    async setVault() {},
    async getBook() {
      return {
        current: "d0",
        items: [{
          id: "d0", name: "Account 1", kind: "derived", account: 0,
          address: ADDRESS, receiveIndex: 0, changeIndex: 0, gapLimit: 2,
        }],
      };
    },
    async setBook() {},
    async getMeta() { return null; },
    async setMeta() {},
    async getIdle() { return null; },
  };
  const app = mountShell(document, {
    vault,
    storage,
    async fetchAddress(address) {
      if (!unlocked) {
        lockedFetches += 1;
        await scanGate;
      }
      if (address !== ADDRESS && address !== CHANGE) {
        gapStarted = true;
        await scanGate;
      }
      if (address === ADDRESS) return { balance: 100_000_000n, txCount: 1, activity: [] };
      if (address === CHANGE) return { balance: 200_000_000n, txCount: 1, activity: [] };
      return { balance: 0n, txCount: 0, activity: [] };
    },
    async fetchUtxos() { return []; },
    async fetchPearlUsdSpot() {
      return { amount: "1.25", scaled: 125n, scale: 2, source: "coinbase" };
    },
    broadcaster: {},
    async copyText() {},
    async drawQr() {},
  });
  try {
    await app.ready;
    assert.equal(document.getElementById("screen-lock").hidden, false);
    assert.equal(lockedFetches, 0);

    document.getElementById("lockPw").value = "public-test-password-123";
    document.getElementById("lockUnlock").click();
    for (let i = 0; i < 40 && !gapStarted; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(gapStarted, true);
    assert.equal(lockedFetches, 0);
    assert.equal(document.getElementById("screen-home").hidden, false);
    assert.equal(document.getElementById("homeBalance").textContent, "Loading…");

    releaseScan();
    for (let i = 0; i < 80 && document.getElementById("homeBalance").textContent !== "3"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(document.getElementById("homeBalance").textContent, "3");
    assert.equal(seen.includes("1"), false);
  } finally {
    clearInterval(sample);
    releaseScan();
  }
});

test("a lock-screen balance query cannot overwrite the send form after unlock", async () => {
  const { document } = parseHTML(readFileSync(new URL("../src/popup.html", import.meta.url), "utf8"));
  let unlocked = false;
  let lockedFetches = 0;
  let releaseLocked = () => {};
  const lockedGate = new Promise((resolve) => { releaseLocked = resolve; });
  const draft = {
    v: 1,
    at: Date.now(),
    screen: "screen-send",
    flow: "send",
    sendTo: ADDRESS,
    sendAmount: "1",
    sendMax: false,
    fee: "standard",
    custom: false,
    customRate: "",
  };
  const vault = {
    get status() { return { exists: true, unlocked, ready: true }; },
    async init() {},
    async unlock() { unlocked = true; },
    lock() { unlocked = false; },
    async address(branch, index) {
      if (branch === 0 && index === 0) return ADDRESS;
      if (branch === 1 && index === 0) return CHANGE;
      return `${ADDRESS}-${branch}-${index}`;
    },
    subscribe() { return () => {}; },
  };
  const app = mountShell(document, {
    vault,
    storage: {
      async getVault() { return { version: 2 }; },
      async setVault() {},
      async getBook() {
        return {
          current: "d0",
          items: [{
            id: "d0", name: "Account 1", kind: "derived", account: 0,
            address: ADDRESS, receiveIndex: 0, changeIndex: 0, gapLimit: 1,
          }],
        };
      },
      async setBook() {},
      async getIdle() { return null; },
      async getPopupDraft() { return draft; },
      async setPopupDraft() {},
      async clearPopupDraft() {},
    },
    async fetchAddress(address) {
      if (!unlocked) {
        lockedFetches += 1;
        await lockedGate;
        return { balance: 100_000_000n, txCount: 1, activity: [] };
      }
      if (address === ADDRESS) return { balance: 500_000_000n, txCount: 1, activity: [] };
      return { balance: 0n, txCount: 0, activity: [] };
    },
    async fetchUtxos() { return []; },
    async fetchPearlUsdSpot() {
      return { amount: "1.25", scaled: 125n, scale: 2, source: "coinbase" };
    },
    broadcaster: {},
    async copyText() {},
    async drawQr() {},
  });
  await app.ready;
  assert.equal(document.getElementById("screen-lock").hidden, false);
  assert.equal(lockedFetches, 0);

  document.getElementById("lockPw").value = "public-test-password-123";
  document.getElementById("lockUnlock").click();
  for (let i = 0; i < 80 && document.getElementById("availLine").textContent !== "Available 5 PEARL"; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(document.getElementById("availLine").textContent, "Available 5 PEARL");
  releaseLocked();
  await new Promise((resolve) => setTimeout(resolve, 40));
  document.querySelector('.amt-pct[data-pct="100"]').click();
  assert.equal(document.getElementById("sendAmount").value, "5");
  assert.equal(app.state.balance, 500_000_000n);
});

test("second mnemonic wallet is refused while a vault already exists", async () => {
  const { document } = parseHTML(readFileSync(new URL("../src/popup.html", import.meta.url), "utf8"));
  const previousDocument = globalThis.document;
  globalThis.document = document;
  let unlocked = false;
  let prepared = 0;
  let saved = 0;
  try {
    const vault = {
      get status() { return { exists: true, unlocked, ready: true }; },
      async init() {},
      async unlock() { unlocked = true; },
      lock() { unlocked = false; },
      address() { return ADDRESS; },
      async save() {
        saved += 1;
        throw new Error("已有保管库，请先解锁；不会覆盖");
      },
      subscribe() { return () => {}; },
    };
    const storage = {
      async getVault() { return { version: 2 }; },
      async setVault() {},
      async getBook() { return null; },
      async setBook() {},
      async getIdle() { return null; },
      async prepareAddLocalWallet() { prepared += 1; },
    };
    const app = mountShell(document, {
      vault,
      storage,
      async fetchAddress() { return { balance: 0n, activity: [], activityError: null }; },
      async fetchUtxos() { return []; },
      broadcaster: {},
      async copyText() {},
      async drawQr() {},
    });
    await app.ready;

    document.getElementById("lockPw").value = "public-test-password-123";
    document.getElementById("lockUnlock").click();
    for (let i = 0; i < 40 && document.getElementById("screen-home").hidden; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(document.getElementById("addMenuImport"), null);
    assert.equal(document.getElementById("chooseKey"), null);
    document.getElementById("importKind").value = "mnemonic";
    document.getElementById("importText").value = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    document.getElementById("importNext").click();
    for (let i = 0; i < 20; i += 1) {
      if (document.getElementById("importError").textContent) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(prepared, 0);
    assert.equal(saved, 0);
    assert.match(document.getElementById("importError").textContent, /one phrase vault|一个安装只保留一个助记词/);
    assert.equal(document.getElementById("screen-done").hidden, true);
  } finally {
    globalThis.document = previousDocument;
  }
});

test("settings can delete current wallet with explicit second click", async () => {
  const { document } = parseHTML(readFileSync(new URL("../src/popup.html", import.meta.url), "utf8"));
  let unlocked = false;
  let exists = true;
  let removed = 0;
  let savedBook = null;
  const vault = {
    get status() { return { exists, unlocked, ready: true }; },
    async init() {},
    async unlock() { unlocked = true; },
    lock() { unlocked = false; },
    async remove() { removed += 1; exists = false; unlocked = false; },
    address() { return ADDRESS; },
    subscribe() { return () => {}; },
  };
  const storage = {
    async getVault() { return exists ? { version: 2 } : null; },
    async setVault() {},
    async getBook() { return null; },
    async setBook(book) { savedBook = structuredClone(book); },
    async getIdle() { return null; },
  };
  const app = mountShell(document, {
    vault,
    storage,
    async fetchAddress() { return { balance: 0n, activity: [], activityError: null }; },
    async fetchUtxos() { return []; },
    broadcaster: {},
    async copyText() {},
    async drawQr() {},
  });
  await app.ready;
  document.getElementById("lockPw").value = "public-test-password-123";
  document.getElementById("lockUnlock").click();
  for (let i = 0; i < 40 && document.getElementById("screen-home").hidden; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  document.querySelector('#bottomNav button[data-tab="screen-settings"]').click();
  for (let i = 0; i < 20 && document.getElementById("screen-settings").hidden; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  document.getElementById("removeVault").click();
  assert.equal(removed, 0);
  assert.equal(document.getElementById("screen-remove").hidden, false);
  document.getElementById("confirmRemove").click();
  assert.equal(removed, 0);
  document.getElementById("removePw").value = "public-test-password-123";
  document.getElementById("confirmRemove").click();
  for (let i = 0; i < 20 && document.getElementById("screen-welcome").hidden; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(removed, 1);
  assert.equal(document.getElementById("screen-welcome").hidden, false);
  assert.deepEqual(savedBook, { current: "d0", items: [] });
});

test("home header matches vault receive even when the local book still has a stale 0/0 address", async () => {
  const { document } = parseHTML(readFileSync(new URL("../src/popup.html", import.meta.url), "utf8"));
  const previousDocument = globalThis.document;
  globalThis.document = document;
  let unlocked = false;
  let book = {
    current: "d0",
    items: [{
      id: "d0",
      name: "Account 1",
      kind: "derived",
      account: 0,
      address: STALE_ADDRESS,
      receiveIndex: 0,
      changeIndex: 0,
      gapLimit: 20,
    }],
  };
  const vault = {
    get status() { return { exists: true, unlocked, ready: true }; },
    async init() {},
    async unlock() { unlocked = true; },
    lock() { unlocked = false; },
    address(_branch = 0, _index = 0, _account = 0) { return ADDRESS; },
    projectedBook(current = null) {
      return {
        current: current || "d0",
        items: [{
          id: "d0",
          name: "Account 1",
          kind: "derived",
          account: 0,
          address: ADDRESS,
          receiveIndex: 0,
          changeIndex: 0,
          gapLimit: 20,
        }],
      };
    },
    async noteBook(next) { book = structuredClone(next); },
    subscribe() { return () => {}; },
  };
  const storage = {
    async getVault() { return { version: 2 }; },
    async setVault() {},
    async getBook() { return structuredClone(book); },
    async setBook(next) { book = structuredClone(next); },
    async getIdle() { return null; },
  };
  let copied = "";
  const app = mountShell(document, {
    vault,
    storage,
    async fetchAddress() { throw new Error("连不上索引节点"); },
    async fetchUtxos() { return []; },
    broadcaster: {},
    async copyText(value) { copied = value; },
    async drawQr() {},
  });
  await app.ready;
  document.getElementById("lockPw").value = "public-test-password-123";
  document.getElementById("lockUnlock").click();
  for (let i = 0; i < 40 && document.getElementById("screen-home").hidden; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  for (let i = 0; i < 40 && document.getElementById("homeAddr").textContent !== ADDRESS; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(document.getElementById("homeAddr").textContent, ADDRESS);
  assert.equal(document.getElementById("switchAddr").textContent, `${ADDRESS.slice(0, 6)}…${ADDRESS.slice(-4)}`);
  assert.equal(book.items[0].address, ADDRESS);

  document.getElementById("copySwitch").click();
  for (let i = 0; i < 20 && !copied; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(copied, ADDRESS);

  try {
    document.getElementById("accountSwitch").click();
    for (let i = 0; i < 40 && document.getElementById("accountSheet").hidden; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const sheetAddr = document.querySelector("#accountList small")?.textContent || "";
    assert.equal(sheetAddr, `${ADDRESS.slice(0, 6)}…${ADDRESS.slice(-4)}`);
    assert.equal(sheetAddr.includes("rerl"), false);
  } finally {
    globalThis.document = previousDocument;
  }
});
