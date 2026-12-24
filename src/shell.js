import { validatePearlAddress } from "./address.js";
import { formatGrains, formatGrainsCompact } from "./amount.js";
import { applyLatestSpendHint, mergeActivityGroups, presentActivity } from "./activity.js";
import { fetchFeeMenu } from "./blockbook-fees.js";
import { formatSpotCaption, formatUsdTotal } from "./pearl-price.js";
import { addressLooksUsed, scanChain } from "./account-scan.js";
import { deriveAddress, generateMnemonic, secretToSeed } from "./keys.js";
import {
  defaultNetworkPrefs, NETWORK_MAINNET, NETWORK_TESTNET, normalizeNetworkPrefs,
} from "./network-prefs.js";
import { DONATION_ADDRESS } from "./donation.js";
import { createSpendGuard } from "./spend-guard.js";
import { buildDraft, parsePrlAmount } from "./transaction.js";
import { mountBatchFlow } from "./batch-flow.js";
import { MIN_PASSWORD_LENGTH, UNIFORM_PASSWORD_MIN_LENGTH, isShortUniformPassword } from "./password-policy.js";
import {
  t, applyDom, getLocale, setLocale, normalizeLocale, DEFAULT_LOCALE,
  speak, unpackMessage, packMessage, err,
} from "./i18n.js";
import { IDLE_MIN_LIMIT, idleMinutes, isIdlePreset } from "./vault-directory.js";
import { sanitizePopupDraft } from "./popup-draft.js";
import { explorerTxUrl } from "./networks.js";

function must(document, id) {
  const element = document.getElementById(id);
  if (!element) throw err("err.internal.missingDomNode", { id });
  return element;
}

const NS = "http://www.w3.org/2000/svg";
const PENCIL = "M4 20h4L18 10l-4-4L4 16v4zM13.5 6.5l4 4";
const TRASH = "M5 7h14M9 7V5h6v2M8 7l1 12h6l1-12";

function svgIcon(d) {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(NS, "path");
  path.setAttribute("d", d);
  svg.append(path);
  return svg;
}

function validateBook(book) {
  if (!book || !Array.isArray(book.items)) return { current: "d0", items: [] };
  const items = [];
  for (const item of book.items) {
    if (!item || typeof item !== "object" || typeof item.id !== "string") continue;
    if (!["derived", "watch", "key"].includes(item.kind)) continue;
    if (item.kind === "watch" || item.kind === "key") {
      if (typeof item.address !== "string" || !item.address) continue;
      items.push({
        id: item.id,
        name: typeof item.name === "string" && item.name ? item.name.slice(0, 24) : (item.kind === "key" ? t("account.importedKey") : t("account.watchAddress")),
        kind: item.kind,
        address: item.address,
      });
      continue;
    }
    if (!Number.isInteger(item.account) || item.account < 0) continue;
    items.push({
      id: item.id,
      name: typeof item.name === "string" && item.name ? item.name.slice(0, 24) : t("account.number", { n: item.account + 1 }),
      kind: "derived",
      account: item.account,
      address: typeof item.address === "string" ? item.address : "",
      receiveIndex: Number.isInteger(item.receiveIndex) && item.receiveIndex >= 0 ? item.receiveIndex : 0,
      changeIndex: Number.isInteger(item.changeIndex) && item.changeIndex >= 0 ? item.changeIndex : 0,
      receiveDescriptor: item.receiveDescriptor,
      changeDescriptor: item.changeDescriptor,
      gapLimit: Number.isInteger(item.gapLimit) ? item.gapLimit : 20,
    });
  }
  const current = items.some((item) => item.id === book.current) ? book.current : (items[0]?.id || "d0");
  return { current, items };
}

export function derivedSearchLimit(item, floor = 0) {
  return Math.max(item?.receiveIndex || 0, item?.changeIndex || 0, floor, 20) + 20;
}

export function swapNetworkCursors(items, buckets, fromNetwork, toNetwork) {
  const nextBuckets = { ...(buckets || {}) };
  const from = { ...(nextBuckets[fromNetwork] || {}) };
  for (const item of items || []) {
    if (item?.kind !== "derived") continue;
    from[item.id] = {
      receiveNext: item.receiveIndex || 0,
      changeNext: item.changeIndex || 0,
    };
  }
  nextBuckets[fromNetwork] = from;
  const to = nextBuckets[toNetwork] || {};
  const updated = (items || []).map((item) => {
    if (item?.kind !== "derived") return item;
    const saved = to[item.id];
    return {
      ...item,
      receiveIndex: Number.isInteger(saved?.receiveNext) && saved.receiveNext >= 0 ? saved.receiveNext : 0,
      changeIndex: Number.isInteger(saved?.changeNext) && saved.changeNext >= 0 ? saved.changeNext : 0,
    };
  });
  return { items: updated, buckets: nextBuckets };
}

export function mountShell(document, {
  vault, storage, fetchAddress, fetchUtxos, broadcaster, estimateFees = fetchFeeMenu,
  copyText, drawQr, mainnetStore = null, spendGuard = createSpendGuard({ storage }),
  fetchPearlUsdSpot = null,
  networkPrefs: initialNetworkPrefs = null,
  applyNetworkPrefs = null,
  indexerOrigin = () => "https://blockbook.pearlresearch.ai",
}) {
  const q = (id) => must(document, id);
  const ACTIVITY_DATA_MISSING = packMessage("err.activity.dataMissing");

  function kindBadgeLabel(kind) {
    if (kind === "watch") return t("account.kind.watchPrefix").replace(/\s*·\s*$/, "").trim();
    if (kind === "key") return t("account.kind.keyPrefix").replace(/\s*·\s*$/, "").trim();
    return "";
  }

  function passwordUserMessage(message, fallbackKey) {
    const unpacked = unpackMessage(message || "");
    if (unpacked?.key && /^err\.vault\.(wrongPassword|passwordWrong)/.test(unpacked.key)) {
      return t("toast.passwordWrong");
    }
    const m = message || "";
    if (/密码/.test(m) && (/不正确|错误/.test(m) || m.includes("密码错误"))) return t("toast.passwordWrong");
    const spoken = speak(message);
    return spoken || (fallbackKey ? t(fallbackKey) : "");
  }

  function paintLocaleChrome() {
    applyDom(document);
    const locale = getLocale();
    for (const btn of [q("langEn"), q("langZh")]) {
      const on = btn.dataset.locale === locale;
      btn.setAttribute("aria-pressed", on ? "true" : "false");
      btn.classList.toggle("is-active", on);
    }
  }

  async function persistLocale(next) {
    const locale = normalizeLocale(next);
    setLocale(locale);
    paintLocaleChrome();
    paintNetChrome();
    paintRemove();
    paintAppVersion();
    paintUpdateBanner();
    paintIdle?.();
    paintFiat?.();
    paintBalance?.();
    paintAccount(currentItem());
    if (Array.isArray(state.rows) && state.rows.length) {
      state.rows = presentActivity(state.rows);
    }
    if (Array.isArray(state.rows)) {
      renderActivity(q("homeTx"), state.rows.slice(0, 4), "screen-home");
      renderActivity(q("activityList"), state.rows, "screen-activity");
    }
    const sendScreen = state.screen === "screen-send";
    if (sendScreen) {
      if (state.feeNote) {
        state.feeNote = feeNoteForMenu({ fallback: state.feeFallback, menu: state.rates });
        paintFeesReady();
      } else {
        paintFeesLoading();
      }
      paintCustomFeeEst();
      paintAvailLine();
      syncSendCompose();
      resetSendActionLabels();
      batchFlow?.paint();
    }
    if (state.screen === "screen-batch-review" || state.screen === "screen-batch-result") {
      batchFlow?.paint();
    }
    try { if (storage.setLocale) await storage.setLocale(locale); } catch {}
  }

  const screens = [...document.querySelectorAll(".screen")];
  let reads = new AbortController();
  // Home gap in flight. Send awaits this instead of spending a stale cursor or starting a second scan.
  let homeCoverageWork = Promise.resolve();
  // Cursor-window sum is not the wallet total. Hold the hero on "loading" until the gap scan lands.
  let homeBalancePending = false;
  // In-flight estimatefee. Review waits so a fast click cannot sign the cold preset.
  let feeWork = Promise.resolve();
  let batchFlow = null;
  let captureDraft = false;
  let draftWrite = Promise.resolve();
  const DRAFT_FORGET = new Set([
    "screen-welcome", "screen-home", "screen-done", "screen-activity", "screen-receive",
    "screen-settings", "screen-privacy", "screen-donate", "screen-rename", "screen-idle",
    "screen-addresses",
    "screen-accounts-preview",
    "screen-structure",
  ]);
  let readGeneration = 0;
  // Balance/price started while the lock screen is up. openHome reuses it instead of aborting it.
  let homeEpoch = 0;
  let homeWarm = null;
  let priceTask = null;
  let priceAbort = null;
  function beginReads() {
    readGeneration += 1;
    reads.abort();
    reads = new AbortController();
  }
  // Coin selection must not abort the home gap scan (that forced a second 10s+ rescan).
  let sendReads = new AbortController();
  function beginSendReads() {
    sendReads.abort();
    sendReads = new AbortController();
  }
  function stopReads() {
    reads.abort();
    sendReads.abort();
    priceAbort?.abort();
    homeWarm?.controller.abort();
  }
  function readAddress(address) {
    return fetchAddress(address, { signal: reads.signal });
  }
  const SHEETS = ["screen-add-account", "screen-unlock", "screen-account-pw", "screen-remove"];
  let sheetOpener = null;
  /** The page behind a sheet or drawer must not take focus or clicks. */
  function syncPageInert() {
    const on = SHEETS.some((id) => !q(id).hidden) || !q("accountScrim").hidden || !q("recvPickScrim").hidden;
    for (const id of ["topBar", "bottomNav"]) q(id).inert = on;
    const body = document.querySelector(".wallet > .body");
    if (body) body.inert = on;
  }
  function openSheet(id, focusId) {
    // Read the opener before the page turns inert, because that drops its focus.
    if (q(id).hidden) sheetOpener = document.activeElement || null;
    q(id).hidden = false;
    syncPageInert();
    try { q(focusId).focus(); } catch { /* The test environment may have no focus. */ }
  }
  function closeSheet(id, { restoreFocus = true } = {}) {
    if (q(id).hidden) return;
    q(id).hidden = true;
    syncPageInert();
    const opener = sheetOpener;
    sheetOpener = null;
    if (!restoreFocus) return;
    try { opener?.focus?.(); } catch { /* The opener may be gone. */ }
  }
  const INDEX_FRESH_MS = 60_000;
  const state = {
    screen: "screen-welcome", flow: "create", password: "", mnemonic: "", mnemonicWords: 12, secret: "", fee: "fast",
    rates: { slow: 1, standard: 10, fast: 100 }, feeFallback: false, feeNote: "", custom: false, draft: null, txid: "",
    updatePendingVersion: "",
    book: { current: "d0", items: [] }, hidden: false, busy: false, balance: null,
    homeFailed: null, // The error that left the balance unknown, or null.
    rows: [], activityError: "", pendingAdd: "", pendingWatch: "", idleMin: 5,
    cursorBuckets: {},
    savedBook: { current: "d0", items: [] },
    cursorFresh: Object.create(null),
    homeCache: Object.create(null),
    // Temporary receive-page index only; home/copy always stay on the first receive address (0/0).
    tempReceiveIndex: null,
    // "local" | "scan" | null — which temporary path last painted the Receive page.
    tempReceiveSource: null,
    // Locally observed used receive addresses (no indexer round-trip on "new address").
    usedReceiveByAccount: Object.create(null),
    pearlUsd: null,
    priceStatus: "idle",
    sendMax: false,
    sendMode: "single",
    batchPlan: null,
    batchResult: null,
    networkPrefs: initialNetworkPrefs ? normalizeNetworkPrefs(initialNetworkPrefs) : defaultNetworkPrefs(),
    netDraft: null,
    netCustomOpen: false,
    idleCustomOpen: false,
    structureAccountId: "",
  };
  function activeNetwork() {
    return state.networkPrefs.networkId || NETWORK_MAINNET;
  }
  function checkAddress(value) {
    return validatePearlAddress(value, activeNetwork());
  }
  function currentIndexerOrigin() {
    try { return indexerOrigin() || state.networkPrefs.origin; }
    catch { return state.networkPrefs.origin; }
  }

  function clearSecrets() {
    state.password = "";
    state.mnemonic = "";
    state.secret = "";
    for (const id of ["lockPw", "sheetPw", "unlockPw", "seedPw", "oldPw", "newPw", "newPw2", "pw1", "pw2", "removePw"]) {
      const el = document.getElementById(id);
      if (el) el.value = "";
    }
  }

  function show(id) {
    if (state.screen === "screen-secret" && id !== "screen-secret") {
      state.secret = "";
      q("seedGrid").replaceChildren();
      q("seedGrid").hidden = true;
      q("seedReveal").hidden = true;
      q("seedPw").value = "";
      if (q("seedGate")) q("seedGate").hidden = false;
      if (q("seedPanel")) q("seedPanel").hidden = true;
      note("seedError", "");
    }
    if (id === "screen-welcome" && vault.status.exists && !vault.status.unlocked) id = "screen-lock";
    state.screen = id;
    for (const screen of screens) screen.hidden = screen.id !== id;
    for (const sheetId of ["screen-unlock", "screen-account-pw", "screen-remove"]) closeSheet(sheetId, { restoreFocus: false });
    const showTop = id === "screen-home" || id === "screen-activity" || id === "screen-settings";
    q("topBar").hidden = !showTop;
    q("bottomNav").hidden = !["screen-home", "screen-activity", "screen-settings", "screen-receive"].includes(id);
    const tab = id === "screen-receive" ? "screen-home" : id;
    document.querySelectorAll("#bottomNav button").forEach((button) => {
      const on = button.dataset.tab === tab;
      button.classList.toggle("active", on);
      if (on) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });
    const scroller = document.querySelector(".body");
    if (scroller) scroller.scrollTop = 0;
    paintRemove();
    sheet(false);
    if (id === "screen-activity") renderActivity(q("activityList"), state.rows, "screen-activity");
    if (id === "screen-settings") paintSettings();
    if (id === "screen-accounts-preview") void paintAccountsPreview();
    if (id === "screen-idle") paintIdle();
    if (id === "screen-rename" && currentItem()) q("renameInput").value = currentItem().name;
    if (id !== "screen-receive") pickSheet(false);
    rememberDraft();
  }

  function sheet(open) {
    const dialog = q("accountSheet");
    const modal = typeof dialog.showModal === "function";
    if (open) {
      pickSheet(false);
      dialog.hidden = false;
      if (modal) {
        if (!dialog.open) dialog.showModal();
        q("accountScrim").hidden = true;
      } else {
        q("accountScrim").hidden = false;
        syncPageInert();
      }
      return;
    }
    if (modal && dialog.open) dialog.close();
    dialog.hidden = true;
    q("accountScrim").hidden = true;
    syncPageInert();
  }
  function pickSheet(open) {
    const dialog = q("recvPickSheet");
    if (!dialog) return;
    const modal = typeof dialog.showModal === "function";
    if (open) {
      sheet(false);
      dialog.hidden = false;
      if (modal) {
        if (!dialog.open) dialog.showModal();
        q("recvPickScrim").hidden = true;
      } else {
        q("recvPickScrim").hidden = false;
        syncPageInert();
      }
      return;
    }
    if (modal && dialog.open) dialog.close();
    dialog.hidden = true;
    q("recvPickScrim").hidden = true;
    syncPageInert();
  }

  function toast(message) {
    const el = q("toast");
    el.hidden = false;
    el.textContent = message;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.hidden = true; }, 1600);
  }
  function setLockHint(message) {
    const el = q("lockHint");
    el.textContent = message || "";
    el.hidden = !message;
  }
  const invalidFields = {
    pwError: ["pw1", "pw2"],
    importError: ["importText"],
    watchError: ["watchInput"],
    lockError: ["lockPw"],
    whoError: ["sendTo"],
    amtError: ["sendAmount"],
    seedError: ["seedPw"],
    unlockError: ["unlockPw"],
    sheetPwError: ["sheetPw"],
    pwChangeError: ["oldPw", "newPw", "newPw2"],
    removeError: ["removePw"],
  };
  function note(id, message) {
    q(id).textContent = message;
    for (const fieldId of invalidFields[id] || []) {
      const field = q(fieldId);
      if (message) field.setAttribute("aria-invalid", "true");
      else field.removeAttribute("aria-invalid");
    }
  }

  function shake(el) {
    el.classList.remove("shake");
    void el.offsetWidth;
    el.classList.add("shake");
  }

  function rememberSavedBook() {
    state.savedBook = validateBook(JSON.parse(JSON.stringify(state.book)));
  }
  async function loadBook() {
    state.book = validateBook(await storage.getBook());
    rememberSavedBook();
    if (storage.getIdle) {
      const saved = await storage.getIdle();
      state.idleMin = idleMinutes(saved);
    }
    if (storage.getMeta) {
      try {
        const meta = await storage.getMeta();
        if (meta?.cursorsByNetwork && typeof meta.cursorsByNetwork === "object") {
          state.cursorBuckets = meta.cursorsByNetwork;
          const active = state.cursorBuckets[activeNetwork()] || {};
          for (const item of state.book.items) {
            if (item.kind !== "derived") continue;
            const saved = active[item.id];
            if (!saved) continue;
            if (Number.isInteger(saved.receiveNext) && saved.receiveNext >= 0) item.receiveIndex = saved.receiveNext;
            if (Number.isInteger(saved.changeNext) && saved.changeNext >= 0) item.changeIndex = saved.changeNext;
          }
          rememberSavedBook();
        }
        if (meta?.cursors && typeof meta.cursors === "object") {
          for (const item of state.book.items) {
            const cursor = meta.cursors[item.id];
            if (!cursor || item.kind !== "derived") continue;
            if (Number.isInteger(cursor.receiveNext) && cursor.receiveNext >= 0) {
              item.receiveIndex = Math.max(item.receiveIndex || 0, cursor.receiveNext);
            }
            if (Number.isInteger(cursor.changeNext) && cursor.changeNext >= 0) {
              item.changeIndex = Math.max(item.changeIndex || 0, cursor.changeNext);
            }
          }
        }
      } catch { /* Keep the book when meta is corrupt. */ }
    }
  }
  async function saveBook(password) {
    const next = validateBook(state.book);
    const previous = state.savedBook;
    try {
      if (vault.status.unlocked && typeof vault.noteBook === "function") {
        await vault.noteBook(next, password);
      }
    } catch (error) {
      state.book = validateBook(JSON.parse(JSON.stringify(previous)));
      throw error;
    }
    state.book = next;
    rememberSavedBook();
    const remembered = swapNetworkCursors(state.book.items, state.cursorBuckets, activeNetwork(), activeNetwork());
    state.cursorBuckets = remembered.buckets;
    await storage.setBook(state.book);
    if (storage.getMeta && storage.setMeta) {
      try {
        const meta = (await storage.getMeta()) || {
          schemaVersion: 2,
          activeAccountId: state.book.current,
          idleMinutes: state.idleMin,
          networkId: activeNetwork(),
          vaultGeneration: 1,
        };
        const cursors = { ...(meta.cursors || {}) };
        for (const item of state.book.items) {
          if (item.kind !== "derived") continue;
          cursors[item.id] = {
            receiveNext: item.receiveIndex || 0,
            changeNext: item.changeIndex || 0,
          };
        }
        await storage.setMeta({
          ...meta,
          schemaVersion: 2,
          activeAccountId: state.book.current,
          idleMinutes: state.idleMin,
          networkId: activeNetwork(),
          cursors,
          cursorsByNetwork: state.cursorBuckets,
        });
      } catch { /* A failed public-cursor write does not block the book. */ }
    }
  }
  async function syncBookFromVault() {
    if (!vault.status.unlocked || typeof vault.projectedBook !== "function") return;
    try {
      const previousCurrent = state.book.current;
      const projected = validateBook(await vault.projectedBook(state.book.current));
      const byId = new Map(state.book.items.map((item) => [item.id, item]));
      for (const item of projected.items) {
        const prev = byId.get(item.id);
        if (item.kind === "derived" && prev?.kind === "derived") {
          if (prev.name) item.name = prev.name;
          // projectedBook already re-derives 0/0 for the active network. Keep that address.
          // Only merge cursor watermarks from the local book so a stale local address cannot win.
          item.receiveIndex = Math.max(item.receiveIndex || 0, prev.receiveIndex || 0);
          item.changeIndex = Math.max(item.changeIndex || 0, prev.changeIndex || 0);
        }
      }
      // Local-only rows the sealed vault does not own: derived drafts not yet committed, and all watch addresses.
      for (const item of state.book.items) {
        if (item.kind === "derived" && !projected.items.some((entry) => entry.id === item.id)) {
          projected.items.push(item);
        }
      }
      const watches = [];
      const seenWatch = new Set();
      const takeWatch = (item) => {
        if (!item || item.kind !== "watch" || typeof item.address !== "string" || !item.address) return;
        const key = item.id || item.address;
        if (seenWatch.has(key) || seenWatch.has(item.address)) return;
        seenWatch.add(key);
        seenWatch.add(item.address);
        watches.push({
          id: item.id || `w${item.address}`,
          name: item.name || t("account.watchAddress"),
          kind: "watch",
          address: item.address,
        });
      };
      for (const item of state.book.items) takeWatch(item);
      // Older installs sealed watch rows inside the vault; lift them into the plaintext book once.
      if (typeof vault.directory === "function") {
        try {
          const directory = await vault.directory();
          for (const item of directory?.watch || []) {
            takeWatch({
              id: item.id,
              name: item.name,
              kind: "watch",
              address: item.address,
            });
          }
        } catch { /* Ignore legacy watch migration failures. */ }
      }
      projected.items.push(...watches);
      if (previousCurrent && projected.items.some((item) => item.id === previousCurrent)) {
        projected.current = previousCurrent;
      }
      state.book = validateBook(projected);
      await saveBook();
    } catch { /* If the directory cannot be read, keep using the book. */ }
  }
  function discoveryPaths(item) {
    const account = item.account ?? 0;
    const receiveEnd = Math.max(0, Number.isInteger(item.receiveIndex) ? item.receiveIndex : 0);
    const changeEnd = Math.max(0, Number.isInteger(item.changeIndex) ? item.changeIndex : 0);
    const paths = [];
    for (let index = 0; index <= receiveEnd; index += 1) paths.push({ branch: 0, index, account });
    for (let index = 0; index <= changeEnd; index += 1) paths.push({ branch: 1, index, account });
    return paths;
  }
  function pushUniqueAddress(list, seen, address) {
    if (!address || typeof address !== "string" || seen.has(address)) return;
    seen.add(address);
    list.push(address);
  }
  async function readPersistedScanAddresses(itemId) {
    if (!itemId || !storage.getMeta) return [];
    try {
      const meta = await storage.getMeta();
      const listed = meta?.homeScan?.[itemId];
      return Array.isArray(listed) ? listed.filter((address) => typeof address === "string" && address) : [];
    } catch {
      return [];
    }
  }
  async function persistScanAddresses(itemId, addresses) {
    if (!itemId || !storage.getMeta || !storage.setMeta || !Array.isArray(addresses)) return;
    try {
      const meta = (await storage.getMeta()) || {};
      const homeScan = { ...(meta.homeScan || {}), [itemId]: [...new Set(addresses.filter(Boolean))] };
      await storage.setMeta({ ...meta, homeScan });
    } catch { /* A failed scan-address write does not block the home screen. */ }
  }
  function usedReceiveKey(itemId) {
    return `${activeNetwork()}::${itemId || ""}`;
  }
  const usedReceivePersistTail = Object.create(null);
  function rememberUsedReceive(itemId, address, { persist = false } = {}) {
    if (!itemId || !address || typeof address !== "string") return false;
    const key = usedReceiveKey(itemId);
    const bucket = state.usedReceiveByAccount[key] || new Set();
    const grew = !bucket.has(address);
    bucket.add(address);
    state.usedReceiveByAccount[key] = bucket;
    // Queue durable writes so overlapping gap-scan persists cannot clobber each other.
    if (persist && grew) enqueueUsedReceivePersist(itemId);
    return grew;
  }
  function enqueueUsedReceivePersist(itemId) {
    if (!itemId) return Promise.resolve();
    const prev = usedReceivePersistTail[itemId] || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => persistUsedReceiveAddresses(itemId));
    usedReceivePersistTail[itemId] = next.catch(() => {});
    return next;
  }
  async function flushUsedReceivePersists(itemId) {
    if (!itemId) return;
    await (usedReceivePersistTail[itemId] || Promise.resolve()).catch(() => {});
    await persistUsedReceiveAddresses(itemId);
  }
  async function readPersistedUsedReceiveAddresses(itemId) {
    if (!itemId || !storage.getMeta) return [];
    try {
      const meta = await storage.getMeta();
      const byNetwork = meta?.usedReceive?.[activeNetwork()];
      const listed = byNetwork?.[itemId];
      return Array.isArray(listed) ? listed.filter((address) => typeof address === "string" && address) : [];
    } catch {
      return [];
    }
  }
  async function persistUsedReceiveAddresses(itemId) {
    if (!itemId || !storage.getMeta || !storage.setMeta) return;
    try {
      const key = usedReceiveKey(itemId);
      const memory = [...(state.usedReceiveByAccount[key] || [])];
      const meta = (await storage.getMeta()) || {};
      const usedReceive = { ...(meta.usedReceive || {}) };
      const byNetwork = { ...(usedReceive[activeNetwork()] || {}) };
      const merged = new Set([...(byNetwork[itemId] || []), ...memory]);
      byNetwork[itemId] = [...merged];
      usedReceive[activeNetwork()] = byNetwork;
      await storage.setMeta({ ...meta, usedReceive });
      state.usedReceiveByAccount[key] = merged;
    } catch { /* A failed used-receive write does not block receive. */ }
  }
  async function localUsedReceiveAddresses(itemId) {
    const key = usedReceiveKey(itemId);
    const bucket = state.usedReceiveByAccount[key] || new Set();
    for (const address of await readPersistedUsedReceiveAddresses(itemId)) bucket.add(address);
    state.usedReceiveByAccount[key] = bucket;
    return bucket;
  }
  // address → path memo; unknown peers used to re-walk dozens of vault RPCs on every send/home refresh.
  const derivedPathCache = new Map();
  function derivedPathCacheKey(item, address) {
    return `${activeNetwork()}::${item?.account ?? 0}::${address || ""}`;
  }
  function clearDerivedPathCache() {
    derivedPathCache.clear();
  }
  async function pathForDerivedAddress(item, address, floor = 0) {
    if (!item || item.kind !== "derived" || !vault.address || !address) return null;
    const key = derivedPathCacheKey(item, address);
    if (derivedPathCache.has(key)) return derivedPathCache.get(key);
    const account = item.account ?? 0;
    const limit = derivedSearchLimit(item, floor);
    for (let index = 0; index <= limit; index += 1) {
      for (const branch of [0, 1]) {
        try {
          if (await vault.address(branch, index, account) === address) {
            const path = { branch, index, account };
            derivedPathCache.set(key, path);
            return path;
          }
        } catch { /* Skip a path that cannot be derived. */ }
      }
    }
    derivedPathCache.set(key, null);
    return null;
  }
  // Home balance, activity, and send UTXOs share one address set, so change does not show up on only one of them.
  async function listWalletPeerAddresses(item) {
    const list = [];
    const seen = new Set();
    pushUniqueAddress(list, seen, item.address);
    const cached = readHomeCache(item.id);
    pushUniqueAddress(list, seen, cached?.receive);
    if (Array.isArray(cached?.scanAddresses)) {
      for (const address of cached.scanAddresses) pushUniqueAddress(list, seen, address);
    }
    for (const address of await readPersistedScanAddresses(item.id)) {
      pushUniqueAddress(list, seen, address);
    }
    if (mainnetStore?.getLatestSpendHintForAddress && item.address) {
      try {
        const hint = await mainnetStore.getLatestSpendHintForAddress(item.address);
        pushUniqueAddress(list, seen, hint?.sourceAddress);
        pushUniqueAddress(list, seen, hint?.changeAddress);
      } catch { /* Continue when the hint is missing. */ }
    }
    if (mainnetStore?.getLatestAddressGroupForAddress && item.address) {
      try {
        const group = await mainnetStore.getLatestAddressGroupForAddress(item.address);
        for (const address of group || []) pushUniqueAddress(list, seen, address);
      } catch { /* If the address group cannot be read, keep the book addresses. */ }
    }
    return list;
  }
  async function resolveWalletCoverage(item, { refresh = false } = {}) {
    if (!item?.address) return { entries: new Map(), addresses: [] };
    const chains = ["receive", "change"];
    // Skip a second full gap scan when the send/home page just refreshed the same cursors.
    if (refresh && item.kind === "derived" && vault.status.unlocked && !indexesFresh(item, chains)) {
      await refreshIndexes(item, { chains });
    }
    const peers = await listWalletPeerAddresses(item);
    const entries = new Map();
    if (item.kind === "derived" && vault.status.unlocked && vault.address) {
      // Cursor window first (cheap). Only path-search peers that are not already covered.
      let cursorDirty = false;
      const paintDerived = async () => {
        const derived = await Promise.all(discoveryPaths(item).map(async (path) => {
          try { return [await vault.address(path.branch, path.index, path.account), path]; }
          catch { return null; }
        }));
        for (const row of derived) {
          if (row) entries.set(row[0], row[1]);
        }
      };
      await paintDerived();
      const missing = peers.filter((address) => !entries.has(address));
      if (missing.length) {
        const found = await Promise.all(
          missing.map(async (address) => [address, await pathForDerivedAddress(item, address, 0)]),
        );
        for (const [address, path] of found) {
          if (!path) continue;
          entries.set(address, path);
          if (path.branch === 0) {
            const next = Math.max(item.receiveIndex || 0, path.index);
            if (next !== (item.receiveIndex || 0)) { item.receiveIndex = next; cursorDirty = true; }
          } else {
            const next = Math.max(item.changeIndex || 0, path.index);
            if (next !== (item.changeIndex || 0)) { item.changeIndex = next; cursorDirty = true; }
          }
        }
        if (cursorDirty) {
          await paintDerived();
          try { await saveBook(); } catch { /* A failed cursor write does not block the flow. */ }
        }
      }
    } else {
      for (const address of peers) entries.set(address, null);
      if (!entries.has(item.address)) entries.set(item.address, null);
    }
    return { entries, addresses: [...entries.keys()] };
  }
  async function mergeWalletActivity(groups, hintAddresses = []) {
    let merged = mergeActivityGroups(groups);
    if (!mainnetStore?.getLatestSpendHintForAddress) return merged;
    const seen = new Set();
    for (const address of hintAddresses) {
      if (!address || seen.has(address)) continue;
      seen.add(address);
      try {
        const hint = await mainnetStore.getLatestSpendHintForAddress(address);
        if (hint) merged = applyLatestSpendHint(merged, hint);
      } catch { /* If the hint is missing, keep the indexer result. */ }
    }
    return merged;
  }
  async function loadWalletSnapshot(item, { refresh = true, extraAddresses = [], persist = true, signal = null, epoch = null, commit = true } = {}) {
    // Capture the controller that started this call. beginReads() replaces `reads`, so a
    // later check of the global signal would miss the abort and commit a partial sum.
    // A lock-screen warm-up passes its own signal and epoch so unlock does not cancel it.
    const generation = readGeneration;
    const activeSignal = signal || reads.signal;
    const stopIfStale = () => {
      const dropped = epoch == null ? generation !== readGeneration : epoch !== homeEpoch;
      if (activeSignal.aborted || dropped) {
        throw new DOMException(t("error.queryAborted"), "AbortError");
      }
    };
    stopIfStale();
    const { entries, addresses } = await resolveWalletCoverage(item, { refresh });
    stopIfStale();
    const scan = [...addresses];
    const seen = new Set(scan);
    for (const address of extraAddresses) {
      if (!address || seen.has(address)) continue;
      seen.add(address);
      scan.push(address);
      if (!entries.has(address)) entries.set(address, null);
    }
    const snaps = await Promise.all(scan.map(async (address) => {
      stopIfStale();
      try {
        return { ok: true, address, snap: await fetchAddress(address, { signal: activeSignal }) };
      } catch (error) {
        const dropped = epoch == null ? generation !== readGeneration : epoch !== homeEpoch;
        if (error?.name === "AbortError" || activeSignal.aborted || dropped) {
          throw error?.name === "AbortError" ? error : new DOMException(t("error.queryAborted"), "AbortError");
        }
        return { ok: false, address, error };
      }
    }));
    stopIfStale();
    const ok = snaps.filter((entry) => entry.ok);
    if (!ok.length) throw snaps[0]?.error || new Error(t("error.queryFailed"));
    let balance = 0n;
    const groups = [];
    let activityError = "";
    let usedGrew = false;
    for (const entry of ok) {
      balance += entry.snap.balance ?? 0n;
      if (entry.snap.activityError) activityError = entry.snap.activityError;
      groups.push(entry.snap.activity || []);
      if (item.kind === "derived" && addressLooksUsed(entry.snap)) {
        usedGrew = rememberUsedReceive(item.id, entry.address) || usedGrew;
      }
    }
    const hintAddresses = [item.address, ...scan];
    const rows = presentActivity(await mergeWalletActivity(groups, hintAddresses));
    const receive = (await defaultReceiveAddress(item)) || item.address;
    // A tab switch aborts this signal. Do not store or publish the addresses that happened to return.
    stopIfStale();
    // Preview paints (gap scan still pending) must not overwrite the durable home cache with a partial total.
    if (persist) {
      writeHomeCache(item.id, {
        balance,
        rows,
        activityError,
        receive,
        scanAddresses: scan,
      });
      await persistScanAddresses(item.id, scan);
      if (usedGrew) await flushUsedReceivePersists(item.id);
    }
    if (commit) {
      stopIfStale();
      state.balance = balance;
      state.rows = rows;
      state.activityError = activityError;
    }
    return { balance, rows, activityError, receive, scanAddresses: scan, entries };
  }
  async function collectSendUtxos(item, { refresh = true } = {}) {
    // Send coin selection only needs the derivation cursor window — not a full peer path walk.
    const chains = ["receive", "change"];
    if (refresh && item.kind === "derived" && vault.status.unlocked && !indexesFresh(item, chains)) {
      await refreshIndexes(item, { chains });
    }
    const entries = new Map();
    if (item.kind === "derived" && vault.status.unlocked && vault.address) {
      const derived = await Promise.all(discoveryPaths(item).map(async (path) => {
        try { return [await vault.address(path.branch, path.index, path.account), path]; }
        catch { return null; }
      }));
      for (const row of derived) {
        if (row) entries.set(row[0], row[1]);
      }
    }
    const targets = [...entries.entries()];
    if (sendReads.signal.aborted) throw new DOMException(t("error.queryAborted"), "AbortError");
    const batches = await Promise.all(targets.map(async ([address, path]) => {
      if (sendReads.signal.aborted) throw new DOMException(t("error.queryAborted"), "AbortError");
      const found = await fetchUtxos(address, { signal: sendReads.signal, network: activeNetwork() });
      return found.map((utxo) => ({ ...utxo, address, path }));
    }));
    return { collected: batches.flat(), addresses: [...entries.keys()] };
  }
  /** Refresh pinned sends and drop locks once they confirm or fail. */
  async function settleSpendLocks() {
    if (typeof spendGuard.list !== "function" || typeof broadcaster?.refresh !== "function") return;
    let locks = [];
    try { locks = await spendGuard.list(); }
    catch { return; }
    const txids = [...new Set(locks.map((item) => item.txid).filter((txid) => /^[0-9a-f]{64}$/.test(txid)))];
    if (!txids.length) return;
    await Promise.all(txids.map(async (txid) => {
      if (reads.signal.aborted) throw new DOMException(t("error.queryAborted"), "AbortError");
      try {
        const record = await broadcaster.refresh(txid);
        if (record.status === "failed"
          || (record.status === "broadcast" && Number(record.confirmations) > 0)) {
          await spendGuard.releaseTxid(txid);
        }
      } catch { /* Keep the pin until a later settle. */ }
    }));
  }
  async function cacheHomeAfterSpend(item, draft, txid) {
    if (!item?.id || !draft) return;
    const extras = [];
    const seenExtras = new Set();
    pushUniqueAddress(extras, seenExtras, draft.sourceAddress);
    pushUniqueAddress(extras, seenExtras, draft.changeAddress);
    for (const input of draft.inputs || []) pushUniqueAddress(extras, seenExtras, input.address);
    let balance = 0n;
    let rows = [];
    let activityError = "";
    let receive = item.address;
    let scan = extras;
    try {
      const snapshot = await loadWalletSnapshot(item, { refresh: false, extraAddresses: extras });
      balance = snapshot.balance;
      rows = snapshot.rows;
      activityError = snapshot.activityError;
      receive = snapshot.receive;
      scan = snapshot.scanAddresses;
    } catch { /* When the indexer lags, fall back to the local send hint. */ }
    let merged = rows.map((row) => ({
      txid: row.txid,
      direction: row.direction,
      amount: row.amount,
      confirmations: row.confirmations,
      time: row.time,
    }));
    const lower = typeof txid === "string" ? txid.toLowerCase() : "";
    if (lower && !merged.some((row) => row.txid === lower)) {
      const payment = typeof draft.payment === "bigint" ? draft.payment : BigInt(draft.payment);
      merged = [{
        txid: lower,
        direction: "out",
        amount: payment,
        confirmations: 0,
        time: Math.floor(Date.now() / 1000),
      }, ...merged];
    } else if (lower && draft.payment != null) {
      try {
        merged = applyLatestSpendHint(merged, {
          txid: lower,
          payment: String(draft.payment),
          fee: String(draft.fee ?? 0),
        });
      } catch { /* ignore */ }
    }
    rows = presentActivity(merged);
    writeHomeCache(item.id, {
      balance,
      rows,
      activityError,
      receive: receive || item.address,
      scanAddresses: scan,
    });
    await persistScanAddresses(item.id, scan);
    state.balance = balance;
    state.rows = rows;
    state.activityError = activityError;
  }
  function currentItem() {
    return state.book.items.find((item) => item.id === state.book.current) || state.book.items[0] || null;
  }
  function pretty(grains, { compact = false } = {}) {
    const raw = compact ? formatGrainsCompact(grains) : formatGrains(grains);
    const neg = raw.startsWith("-");
    const body = neg ? raw.slice(1) : raw;
    const [whole, fraction] = body.split(".");
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return `${neg ? "-" : ""}${fraction ? `${grouped}.${fraction}` : grouped}`;
  }
  function money(grains) {
    const n = typeof grains === "bigint" ? grains : BigInt(grains);
    return `${pretty(n)} PEARL`;
  }
  function moneyCompact(grains) {
    const n = typeof grains === "bigint" ? grains : BigInt(grains);
    return `${pretty(n, { compact: true })} PEARL`;
  }
  // The send-page fee cards estimate a fixed 180 vB. The review page settles the fee from the real vsize.
  const FEE_ESTIMATE_VB = 180n;
  function feeEstimateLabel(rateGrainPerVb) {
    const grains = BigInt(rateGrainPerVb) * FEE_ESTIMATE_VB;
    return t("fee.estimate", { amount: formatGrains(grains) });
  }
  function ago(unix) {
    if (unix == null) return t("time.notInBlock");
    const delta = Math.max(0, Math.floor(Date.now() / 1000 - unix));
    if (delta < 60) return t("time.justNow");
    if (delta < 3600) return t("time.minutesAgo", { n: Math.floor(delta / 60) });
    if (delta < 86400) return t("time.hoursAgo", { n: Math.floor(delta / 3600) });
    return t("time.daysAgo", { n: Math.floor(delta / 86400) });
  }
  function shortAddr(address) {
    return `${address.slice(0, 6)}…${address.slice(-4)}`;
  }
  function addressReady() {
    const value = q("sendTo").value.trim();
    if (!value) {
      note("whoError", "");
      q("whoOk").hidden = true;
      return false;
    }
    const parsed = checkAddress(value);
    if (parsed.ok) {
      note("whoError", "");
      q("whoOk").hidden = false;
      return true;
    }
    q("whoOk").hidden = true;
    note("whoError", spokenAddress(parsed.error));
    return false;
  }
  function amountReady() {
    const amount = q("sendAmount").value.trim().replace(/,/g, "");
    if (!amount) {
      if (!state.sendMax) note("amtError", "");
      return false;
    }
    if (state.sendMax) {
      note("amtError", "");
      return state.balance != null;
    }
    if (!/^(?:\d+|\d+\.\d{1,8})$/.test(amount)) {
      note("amtError", t("send.amtDecimals"));
      return false;
    }
    try {
      const grains = parsePrlAmount(amount);
      if (state.balance != null && grains > state.balance) {
        note("amtError", t("send.insufficient"));
        return false;
      }
      note("amtError", "");
      return true;
    } catch {
      note("amtError", t("send.amtDecimals"));
      return false;
    }
  }
  function syncSendCompose() {
    q("maxHint").hidden = state.sendMax !== true;
    q("sendAmount").classList.toggle("is-long", q("sendAmount").value.length > 13);
    if (state.sendMode === "batch") {
      const ok = batchFlow ? batchFlow.ready() : false;
      q("toConfirm").disabled = !ok;
      const sendDirect = q("sendDirect");
      if (sendDirect) sendDirect.disabled = !ok;
      return;
    }
    const ok = addressReady() && amountReady();
    q("toConfirm").disabled = !ok;
    const sendDirect = q("sendDirect");
    if (sendDirect) sendDirect.disabled = !ok;
  }
  function resetSendActionLabels() {
    q("toConfirm").textContent = t("action.review");
    const sendDirect = q("sendDirect");
    if (sendDirect) sendDirect.textContent = t("action.sendDirect");
  }
  /** Wipe compose fields after a successful broadcast so the next send starts blank. */
  function clearSendCompose() {
    q("sendTo").value = "";
    q("sendAmount").value = "";
    q("customRate").value = "";
    state.sendMax = false;
    state.custom = false;
    state.fee = "fast";
    state.draft = null;
    note("whoError", "");
    note("amtError", "");
    note("sendError", "");
    q("whoOk").hidden = true;
    if (q("feeCustom")) q("feeCustom").open = false;
    markAmountQuick(null);
    markFeeChoice(false);
    paintCustomFeeEst();
    resetSendActionLabels();
    syncSendCompose();
  }
  function setSendActionsBusy(busy) {
    const sendDirect = q("sendDirect");
    if (busy) {
      q("toConfirm").disabled = true;
      q("toConfirm").textContent = t("send.preparing");
      if (sendDirect) {
        sendDirect.disabled = true;
        sendDirect.textContent = t("send.preparing");
      }
      return;
    }
    resetSendActionLabels();
    syncSendCompose();
  }
  function setSendBusy(on, messageKey = "send.busy.prepare") {
    const el = q("sendBusy");
    if (!el) return;
    el.hidden = !on;
    el.setAttribute("aria-hidden", on ? "false" : "true");
    if (on) {
      const text = q("sendBusyText");
      if (text) text.textContent = t(messageKey);
    }
  }
  function sendAmountValue() {
    return state.sendMax ? "MAX" : q("sendAmount").value.trim().replace(/,/g, "");
  }
  function paintFeeSelected() {
    const el = q("feeSelected");
    if (!el) return;
    const loading = document.querySelector(".fees")?.classList.contains("is-loading");
    if (loading && !state.feeNote) {
      el.classList.add("is-loading");
      el.textContent = t("fee.querying");
      if (state.sendMode === "batch") batchFlow?.paint();
      return;
    }
    el.classList.remove("is-loading");
    let rate = null;
    if (state.custom) rate = customRateValue();
    else rate = state.rates[state.fee];
    if (rate == null) {
      el.textContent = "";
      if (state.sendMode === "batch") batchFlow?.paint();
      return;
    }
    el.textContent = t("fee.selected", {
      rate: Number(rate),
      amount: formatGrains(BigInt(rate) * FEE_ESTIMATE_VB),
    });
    if (state.sendMode === "batch") batchFlow?.paint();
  }
  function paintFeesLoading() {
    const fees = document.querySelector(".fees");
    fees?.classList.add("is-loading");
    fees?.setAttribute("aria-busy", "true");
    q("feeNote").textContent = t("fee.loadingNote");
    paintFeeSelected();
  }
  function paintFeesReady() {
    const fees = document.querySelector(".fees");
    fees?.classList.remove("is-loading");
    fees?.removeAttribute("aria-busy");
    q("feeNote").textContent = state.feeNote;
    paintFeeSelected();
  }
  function feeNoteForMenu(fees) {
    if (fees?.fallback) return t("fee.note.fallback");
    const { slow, standard, fast } = fees?.menu || state.rates;
    if (slow === standard && standard !== fast) return t("fee.note.tied");
    return t("fee.note.live");
  }
  async function refreshFeeMenu({ paint = true } = {}) {
    const run = (async () => {
      try {
        const fees = await estimateFees();
        state.rates = fees.menu;
        state.feeFallback = Boolean(fees.fallback);
        state.feeNote = feeNoteForMenu(fees);
      } catch {
        state.feeFallback = true;
        state.feeNote = t("fee.note.fallback");
      }
      if (paint && state.screen === "screen-send") paintFeesReady();
    })();
    feeWork = run.catch(() => {});
    return run;
  }
  function warmFeeMenu() {
    void refreshFeeMenu({ paint: state.screen === "screen-send" });
  }
  function fillAddress(el, address) {
    el.replaceChildren();
    const groups = address.match(/.{1,4}/g) || [];
    groups.forEach((group, index) => {
      const piece = document.createElement("b");
      if (index < 2 || index >= groups.length - 2) piece.className = "edge";
      piece.textContent = group;
      el.append(piece);
    });
  }
  function spokenAddress(error) {
    if (!error) return "";
    const unpacked = unpackMessage(error);
    if (unpacked?.key?.startsWith("err.addr.")) {
      if (unpacked.key === "err.addr.mixedCase") return t("addr.mixedCase");
      if (unpacked.key === "err.addr.checksum") return t("addr.checksum");
      if (unpacked.key === "err.addr.badChars") return t("addr.badChars");
      if (unpacked.key === "err.addr.hrpMismatch") {
        return activeNetwork() === NETWORK_TESTNET ? t("addr.wrongNetworkTestnet") : t("addr.wrongNetworkMainnet");
      }
      if (unpacked.key === "err.addr.enterFirst") return t("addr.enterFirst");
      return speak(error);
    }
    if (error.includes("大小写")) return t("addr.mixedCase");
    if (error.includes("校验失败") || error.includes("手打")) return t("addr.checksum");
    if (error.includes("字符")) return t("addr.badChars");
    if (error.includes("网络")) {
      return activeNetwork() === NETWORK_TESTNET ? t("addr.wrongNetworkTestnet") : t("addr.wrongNetworkMainnet");
    }
    if (error.includes("请输入")) return t("addr.enterFirst");
    return t("addr.invalid");
  }

  function vaultAlreadyUnlocked(error) {
    if (!(error instanceof Error)) return false;
    const unpacked = unpackMessage(error.message);
    if (unpacked?.key === "err.vault.alreadyUnlocked") return true;
    return error.message.includes("已经解锁");
  }

  function renderWords(target, words, masked) {
    const grid = q(target);
    grid.replaceChildren();
    words.forEach((word, index) => {
      const span = document.createElement("span");
      const mark = document.createElement("b");
      mark.textContent = String(index + 1);
      span.append(mark, document.createTextNode(masked ? "••••" : word));
      grid.append(span);
    });
    grid.hidden = false;
  }

  function arrowIcon(direction) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", direction === "up" ? "M12 19V5M7 10l5-5 5 5" : "M12 5v14M7 14l5 5 5-5");
    svg.append(path);
    return svg;
  }

  function activityRow(tx, back) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = `tx ${tx.direction}`;
    const icon = document.createElement("i");
    icon.className = `mark ${tx.direction}`;
    icon.append(arrowIcon(tx.direction === "out" ? "up" : "down"));
    const main = document.createElement("div");
    main.className = "body-copy";
    const title = document.createElement("div");
    title.className = "t";
    title.textContent = tx.title;
    const when = document.createElement("div");
    when.className = "s";
    when.textContent = `${ago(tx.time)} · ${tx.confirmLabel}`;
    main.append(title, when);
    const amt = document.createElement("div");
    amt.className = `amt ${tx.direction}`;
    const sign = tx.direction === "out" ? "−" : tx.direction === "in" ? "+" : "";
    const num = document.createElement("span");
    num.className = "n";
    num.textContent = `${sign}${pretty(tx.amount, { compact: true })}`;
    const unit = document.createElement("span");
    unit.className = "u";
    unit.textContent = "PEARL";
    amt.append(num, unit);
    row.append(icon, main, amt);
    row.addEventListener("click", () => openTx(tx, back));
    return row;
  }

  function emptyGlyph() {
    const glyph = document.createElement("div");
    glyph.className = "activity-empty-glyph";
    glyph.setAttribute("aria-hidden", "true");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "M8 7h8M8 12h8M8 17h5M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z");
    svg.append(path);
    glyph.append(svg);
    return glyph;
  }

  function statusLine(target, message, action, options = {}) {
    const rich = options.rich === true || target.id === "activityList";
    const box = document.createElement("div");
    box.className = rich ? "activity-empty" : "empty";
    if (rich) box.append(emptyGlyph());
    if (rich) {
      const title = document.createElement("strong");
      title.textContent = options.title || t("activity.empty.title");
      box.append(title);
    }
    const text = document.createElement("p");
    text.textContent = message;
    box.append(text);
    if (action) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = rich ? "btn ghost" : "btn text";
      button.textContent = action.label;
      button.addEventListener("click", action.onClick);
      box.append(button);
    }
    target.replaceChildren(box);
  }

  function renderActivity(target, rows, back) {
    target.replaceChildren();
    if (!rows.length && state.homeFailed && state.balance == null) {
      const onActivity = target.id === "activityList";
      const message = speak(state.homeFailed) || t("error.queryFailed");
      statusLine(
        target,
        onActivity ? message : t("home.status.queryFailNotZero", { message }),
        { label: t("action.retry"), onClick: () => { void (onActivity ? openActivity() : openHome()); } },
        onActivity ? { title: t("activity.empty.failedTitle") } : {},
      );
      return;
    }
    if (!rows.length && (state.balance == null || homeBalancePending)) {
      const box = document.createElement("div");
      box.className = "activity-skel";
      box.setAttribute("role", "status");
      box.setAttribute("aria-label", t("activity.loading"));
      for (let i = 0; i < 3; i += 1) box.append(document.createElement("i"));
      target.append(box);
      return;
    }
    if (!rows.length) {
      const failed = state.activityError && state.activityError !== ACTIVITY_DATA_MISSING;
      const onActivity = target.id === "activityList";
      statusLine(
        target,
        failed
          ? speak(state.activityError)
          : onActivity
            ? t("activity.empty.hint")
            : t("activity.empty.noRecords"),
        failed
          ? null
          : onActivity
            ? { label: t("activity.action.receive"), onClick: () => q("goReceive").click() }
            : back === "screen-home"
              ? { label: t("activity.action.receive"), onClick: () => q("goReceive").click() }
              : null,
        onActivity ? { rich: true, title: failed ? t("activity.empty.failedTitle") : t("activity.empty.title") } : {},
      );
      return;
    }
    for (const tx of rows) target.append(activityRow(tx, back));
  }

  function paintFiat() {
    const el = q("homeFiat");
    const spot = q("homeSpot");
    if (!el) return;
    const hasPrice = Boolean(state.pearlUsd?.amount);
    const waiting = homeBalancePending
      || state.balance == null
      || state.priceStatus === "loading"
      || (state.priceStatus === "idle" && !hasPrice);
    const paintSpot = (mode) => {
      if (!spot) return;
      if (mode === "hide") {
        spot.hidden = true;
        spot.textContent = "";
        return;
      }
      spot.hidden = false;
      spot.textContent = formatSpotCaption(state.pearlUsd, { prefix: t("home.spotPrefix") });
    };
    // Eye only masks PEARL total + fiat valuation; spot quote stays public.
    if (state.hidden) {
      el.hidden = false;
      el.textContent = "••••";
      if (waiting || !hasPrice || state.priceStatus === "error") paintSpot("hide");
      else {
        try { paintSpot("show"); }
        catch { paintSpot("hide"); }
      }
      return;
    }
    if (state.homeFailed && state.balance == null) {
      el.hidden = false;
      el.textContent = t("home.fiat.unknown");
      paintSpot("hide");
      return;
    }
    if (waiting) {
      el.hidden = false;
      el.textContent = t("home.fiat.loading");
      paintSpot("hide");
      return;
    }
    if (!hasPrice || state.priceStatus === "error") {
      el.hidden = false;
      el.textContent = t("home.fiat.noQuote");
      paintSpot("hide");
      return;
    }
    try {
      el.hidden = false;
      el.textContent = formatUsdTotal(state.balance, state.pearlUsd);
      paintSpot("show");
    } catch {
      el.hidden = false;
      el.textContent = t("home.fiat.noQuote");
      paintSpot("hide");
    }
  }
  function paintBalance() {
    const button = q("hideBalance");
    button.setAttribute("aria-pressed", state.hidden ? "true" : "false");
    button.setAttribute("aria-label", state.hidden ? t("home.showBalance") : t("home.hideBalance"));
    const eyeOn = button.querySelector(".eye-on");
    const eyeOff = button.querySelector(".eye-off");
    if (eyeOn && eyeOff) {
      eyeOn.hidden = state.hidden;
      eyeOff.hidden = !state.hidden;
    }
    const el = q("homeBalance");
    el.classList.remove("is-long", "is-xlong");
    if (state.hidden) {
      el.textContent = "••••";
      el.classList.remove("skel");
      paintFiat();
      return;
    }
    if (state.homeFailed && state.balance == null) {
      el.textContent = t("home.balance.unknown");
      el.classList.remove("skel");
      paintFiat();
      return;
    }
    if (state.balance == null || homeBalancePending) {
      el.textContent = t("home.balance.loading");
      el.classList.add("skel");
      paintFiat();
      return;
    }
    el.classList.remove("skel");
    // Home uses full PEARL precision (8 decimals), matching the desktop wallet.
    const text = pretty(state.balance);
    el.textContent = text;
    if (text.length > 19) el.classList.add("is-xlong");
    else if (text.length > 16) el.classList.add("is-long");
    paintFiat();
  }
  const PRICE_FRESH_MS = 60_000;
  let priceRefreshSeq = 0;
  async function refreshPearlUsd() {
    if (typeof fetchPearlUsdSpot !== "function") {
      state.pearlUsd = null;
      state.priceStatus = "error";
      paintFiat();
      return null;
    }
    if (state.pearlUsd?.amount && Date.now() - (state.pearlUsd.at || 0) < PRICE_FRESH_MS) {
      state.priceStatus = "ready";
      paintFiat();
      return state.pearlUsd;
    }
    if (priceTask) return priceTask;
    const controller = new AbortController();
    priceAbort = controller;
    const seq = ++priceRefreshSeq;
    state.priceStatus = "loading";
    paintFiat();
    priceTask = (async () => {
    try {
      const spot = await fetchPearlUsdSpot({ signal: controller.signal });
      if (seq !== priceRefreshSeq || controller.signal.aborted) return null;
      state.pearlUsd = {
        amount: spot.amount,
        scaled: spot.scaled,
        scale: spot.scale,
        source: spot.source,
        at: Date.now(),
      };
      state.priceStatus = "ready";
      paintFiat();
      return state.pearlUsd;
    } catch (error) {
      if (error?.name === "AbortError" || controller.signal.aborted || seq !== priceRefreshSeq) {
        if (seq === priceRefreshSeq && state.priceStatus === "loading" && !state.pearlUsd?.amount) {
          state.priceStatus = "idle";
        }
        return null;
      }
      if (!state.pearlUsd?.amount) {
        state.pearlUsd = null;
        state.priceStatus = "error";
      } else {
        state.priceStatus = "ready";
      }
      paintFiat();
      return state.pearlUsd;
    } finally {
      if (priceAbort === controller) priceAbort = null;
      priceTask = null;
    }
    })();
    return priceTask;
  }

  function paintAccount(item) {
    q("switchName").textContent = item?.name || t("account.default");
    const kind = q("accountKind");
    const limit = q("sendLimit");
    const sendable = item?.kind === "derived";
    q("goSend").disabled = !sendable;
    if (item?.kind === "watch") {
      kind.hidden = false;
      kind.textContent = kindBadgeLabel("watch");
      limit.hidden = false;
      limit.textContent = t("home.limit.watch");
    } else if (item?.kind === "key") {
      kind.hidden = false;
      kind.textContent = kindBadgeLabel("key");
      limit.hidden = false;
      limit.textContent = t("home.limit.key");
    } else {
      kind.hidden = true;
      kind.textContent = "";
      limit.hidden = true;
      limit.textContent = "";
    }
  }

  function paintRemove() {
    const label = q("removeVault").querySelector(".row-label");
    if (label) label.textContent = t("settings.removeVault");
  }
  function activeNetProfile(prefs = state.networkPrefs) {
    if (prefs.indexerMode === "custom") return "custom";
    return prefs.networkId === NETWORK_TESTNET ? "testnet" : "mainnet";
  }
  function paintNetChrome() {
    const profile = activeNetProfile();
    const short = profile === "custom" ? t("net.custom") : profile === "testnet" ? t("net.testnet") : t("net.mainnet");
    const hint = q("netRowHint");
    if (hint) hint.textContent = short;
    const homeLabel = q("netDotLabel");
    if (homeLabel) homeLabel.textContent = short;
    const welcomeLabel = q("welcomeNetLabel");
    if (welcomeLabel) welcomeLabel.textContent = short;
  }
  function openNetwork(from) {
    q("screen-network").querySelector("[data-back]").dataset.back = from;
    state.netDraft = { ...state.networkPrefs };
    state.netCustomOpen = false;
    paintNetworkScreen();
    show("screen-network");
  }
  function paintNetworkScreen() {
    const prefs = state.networkPrefs;
    const draft = state.netDraft || { ...prefs };
    state.netDraft = draft;
    const active = activeNetProfile(prefs);
    for (const button of q("netPresetList").querySelectorAll("[data-profile]")) {
      button.setAttribute("aria-checked", button.dataset.profile === active ? "true" : "false");
    }
    const customOn = prefs.indexerMode === "custom";
    const summary = q("netCustomSummary");
    summary.hidden = !customOn;
    summary.setAttribute("aria-checked", active === "custom" ? "true" : "false");
    if (customOn) {
      q("netCustomTitle").textContent = prefs.networkId === NETWORK_TESTNET ? t("network.customTitleTestnet") : t("network.customTitleMainnet");
      q("netCustomHost").textContent = prefs.origin || `${prefs.host}${prefs.port ? `:${prefs.port}` : ""}`;
    }
    const editing = !!state.netCustomOpen;
    q("netCustomFields").hidden = !editing;
    q("netCustomToggle").textContent = editing ? t("network.collapseCustom") : (customOn ? t("network.editCustom") : t("network.addCustom"));
    for (const button of q("netCustomChainChoices").querySelectorAll("[data-net]")) {
      button.setAttribute("aria-checked", button.dataset.net === draft.networkId ? "true" : "false");
    }
    for (const button of q("netSchemeChoices").querySelectorAll("[data-scheme]")) {
      button.setAttribute("aria-checked", button.dataset.scheme === (draft.scheme || "https") ? "true" : "false");
    }
    if (editing) {
      q("netHost").value = draft.host || "";
      q("netPort").value = draft.port || "";
    }
    const httpHint = q("netHttpHint");
    const showHttp = editing && (draft.scheme || "https") === "http";
    httpHint.hidden = !showHttp;
    httpHint.textContent = showHttp ? t("network.httpCleartext") : "";
    note("netError", "");
  }
  async function commitNetworkDraft(draft) {
    if (typeof applyNetworkPrefs !== "function") throw new Error(t("net.cannotSavePrefs"));
    const prevNetwork = state.networkPrefs.networkId;
    const prevOrigin = state.networkPrefs.origin;
    const next = await applyNetworkPrefs(draft);
    state.networkPrefs = normalizeNetworkPrefs(next);
    state.netDraft = { ...state.networkPrefs };
    const changed = prevNetwork !== state.networkPrefs.networkId || prevOrigin !== state.networkPrefs.origin;
    if (changed) {
      await rederiveAfterNetworkChange({
        chainChanged: prevNetwork !== state.networkPrefs.networkId,
        previousNetwork: prevNetwork,
      });
    }
    paintNetChrome();
    note("netError", "");
    if (!vault.status.unlocked && vault.status.exists && prevNetwork !== state.networkPrefs.networkId) {
      toast(t("toast.networkSwitchLocked"));
      show("screen-lock");
      return;
    }
    if (prevNetwork !== state.networkPrefs.networkId) {
      toast(t("toast.networkRederived"));
    } else if (state.networkPrefs.indexerMode === "custom") {
      toast(t("toast.networkCustomSaved"));
    } else {
      toast(t("toast.networkSwitched"));
    }
    const back = q("screen-network").querySelector("[data-back]")?.dataset.back;
    if (!vault.status.exists) {
      show(back === "screen-welcome" ? "screen-welcome" : "screen-settings");
      return;
    }
    const canBrowse = vault.status.unlocked || Boolean(currentItem()?.address);
    if (prevNetwork !== state.networkPrefs.networkId && canBrowse) {
      await openHome();
      return;
    }
    if (back === "screen-activity" && canBrowse) {
      await openActivity();
      return;
    }
    if (back === "screen-home" && canBrowse) {
      await openHome();
      return;
    }
    if (back === "screen-settings") {
      show("screen-settings");
      return;
    }
    if (canBrowse) await openHome();
    else show("screen-settings");
  }
  function donationConfigured() {
    return typeof DONATION_ADDRESS === "string" && /^prl1[a-z0-9]+$/i.test(DONATION_ADDRESS.trim());
  }
  function paintDonateScreen() {
    const address = donationConfigured() ? DONATION_ADDRESS.trim() : "";
    q("donateBlurb").textContent = t("donate.blurb");
    q("donateAddress").textContent = address || t("donate.noAddress");
    q("copyDonate").disabled = !address;
    q("donateHint").textContent = t("donate.hint");
  }
  const UPDATE_PENDING_KEY = "pearlUpdatePending";
  function readAppVersion() {
    try {
      const version = globalThis.chrome?.runtime?.getManifest?.()?.version;
      return typeof version === "string" && version.trim() ? version.trim() : "";
    } catch {
      return "";
    }
  }
  function paintAppVersion() {
    const version = readAppVersion();
    const appVersion = q("appVersion");
    if (appVersion) appVersion.textContent = version || "—";
  }
  function paintUpdateBanner() {
    const banner = q("updateBanner");
    const text = q("updateBannerText");
    if (!banner || !text) return;
    const pending = state.updatePendingVersion;
    if (!pending) {
      banner.hidden = true;
      text.textContent = "";
      return;
    }
    banner.hidden = false;
    text.textContent = t("update.banner", { version: pending });
  }
  async function loadPendingUpdate() {
    const session = globalThis.chrome?.storage?.session;
    if (!session?.get) return;
    try {
      const got = await session.get(UPDATE_PENDING_KEY);
      const version = got?.[UPDATE_PENDING_KEY];
      if (typeof version === "string" && version.trim()) {
        state.updatePendingVersion = version.trim();
      }
    } catch { /* Session storage may be unavailable in tests. */ }
  }
  async function rememberPendingUpdate(version) {
    if (typeof version !== "string" || !version.trim()) return;
    state.updatePendingVersion = version.trim();
    paintUpdateBanner();
    try {
      await globalThis.chrome?.storage?.session?.set?.({ [UPDATE_PENDING_KEY]: state.updatePendingVersion });
    } catch { /* Ignore session write failures. */ }
  }
  function noteUpdateHint(message) {
    const el = q("updateHint");
    if (!el) return;
    el.hidden = !message;
    el.textContent = message || "";
  }
  async function checkForExtensionUpdate() {
    const runtime = globalThis.chrome?.runtime;
    if (typeof runtime?.requestUpdateCheck !== "function") {
      noteUpdateHint(t("update.unavailable"));
      return;
    }
    noteUpdateHint(t("update.checking"));
    try {
      const result = await runtime.requestUpdateCheck();
      const status = typeof result === "string" ? result : result?.status;
      const version = typeof result === "object" && result ? result.version : "";
      if (status === "no_update") {
        noteUpdateHint(t("update.noUpdate"));
        return;
      }
      if (status === "throttled") {
        noteUpdateHint(t("update.throttled"));
        return;
      }
      if (status === "update_available") {
        if (version) await rememberPendingUpdate(version);
        noteUpdateHint(t("update.available"));
        return;
      }
      noteUpdateHint(t("update.checkFailed"));
    } catch {
      noteUpdateHint(t("update.checkFailed"));
    }
  }
  function installUpdateListeners() {
    const runtime = globalThis.chrome?.runtime;
    if (typeof runtime?.onUpdateAvailable?.addListener === "function") {
      runtime.onUpdateAvailable.addListener((details) => {
        void rememberPendingUpdate(details?.version);
        if (state.screen === "screen-settings") {
          noteUpdateHint("");
          paintUpdateBanner();
        } else {
          toast(t("update.banner", { version: details?.version || "" }));
        }
      });
    }
  }
  const WATCH_BLOCKED_SETTINGS = ["viewSeed", "openPw", "openIdle", "openAddresses", "openAccountsPreview", "removeVault"];
  function watchAccountSelected() {
    return currentItem()?.kind === "watch";
  }
  function paintSettings() {
    const idle = q("idleValue");
    if (idle) idle.textContent = t("idle.value", { min: state.idleMin });
    const blocked = watchAccountSelected();
    for (const id of WATCH_BLOCKED_SETTINGS) {
      const el = q(id);
      if (!el) continue;
      el.disabled = blocked;
      if (blocked) {
        el.setAttribute("data-i18n-title", "settings.watchDisabled");
        el.title = t("settings.watchDisabled");
      } else {
        el.removeAttribute("data-i18n-title");
        el.removeAttribute("title");
      }
    }
    paintNetChrome();
    paintRemove();
    paintAppVersion();
    paintUpdateBanner();
    void loadPendingUpdate().then(() => {
      if (state.screen === "screen-settings") paintUpdateBanner();
    });
  }
  function itemUsableOnActiveNetwork(item) {
    if (!item) return false;
    if (item.kind === "derived") return true;
    return Boolean(item.address && checkAddress(item.address).ok);
  }
  function preferUsableCurrent() {
    if (itemUsableOnActiveNetwork(currentItem())) return;
    const next = (state.book.items || []).find((item) => itemUsableOnActiveNetwork(item));
    state.book.current = next?.id || state.book.items[0]?.id || "d0";
  }
  async function rederiveAfterNetworkChange({ chainChanged = true, previousNetwork = "" } = {}) {
    clearHomeCache();
    clearCursorFresh();
    dropHomeWarm();
    if (!chainChanged) {
      await saveBook();
      return;
    }
    const swapped = swapNetworkCursors(state.book.items, state.cursorBuckets, previousNetwork || activeNetwork(), activeNetwork());
    state.cursorBuckets = swapped.buckets;
    state.book.items = swapped.items;
    // Watch/key rows are plaintext bookmarks — never drop them on a chain switch just because
    // the HRP does not match. Park the active selection onto a usable account instead.
    if (!vault.status.unlocked) {
      // Derivation requires an unlock. Clear derived addresses so an old-chain address is not shown on the new indexer.
      for (const item of state.book.items) {
        if (item.kind === "derived") item.address = "";
      }
      preferUsableCurrent();
      await saveBook();
      return;
    }
    for (const item of state.book.items) {
      if (item.kind !== "derived") continue;
      item.address = await vault.address(0, 0, item.account);
    }
    preferUsableCurrent();
    await saveBook();
  }

  function openTx(tx, back, network = activeNetwork()) {
    const amount = typeof tx.amount === "bigint" ? tx.amount : BigInt(tx.amount || 0);
    state.txView = {
      txid: String(tx.txid || "").toLowerCase(),
      direction: tx.direction === "in" || tx.direction === "out" ? tx.direction : "self",
      amount: (amount < 0n ? -amount : amount).toString(),
      time: Number.isInteger(tx.time) ? tx.time : null,
      confirmations: Number.isInteger(tx.confirmations) ? tx.confirmations : null,
      back: back === "screen-home" ? "screen-home" : "screen-activity",
      network,
    };
    q("screen-tx").querySelector("[data-back]").dataset.back = state.txView.back;
    q("txTitle").textContent = tx.title;
    const hero = q("txHero");
    hero.classList.remove("in", "out", "self");
    hero.classList.add(tx.direction === "in" || tx.direction === "out" || tx.direction === "self" ? tx.direction : "self");
    const mark = q("txMark");
    mark.replaceChildren(arrowIcon(tx.direction === "out" ? "up" : "down"));
    const sign = tx.direction === "out" ? "−" : tx.direction === "in" ? "+" : "";
    q("txAmount").textContent = `${sign}${pretty(tx.amount)}`;
    q("txState").textContent = tx.confirmDetail || tx.confirmLabel;
    q("txWhen").textContent = tx.time == null ? t("time.notInBlock") : `${ago(tx.time)} · ${tx.timeLabel}`;
    const txidText = String(tx.txid || "").trim().toLowerCase();
    q("txId").textContent = tx.txid;
    const viewTxDetail = q("viewTxDetail");
    const explorerUrl = explorerTxUrl(state.txView.network, txidText);
    viewTxDetail.hidden = !explorerUrl;
    if (explorerUrl) viewTxDetail.dataset.url = explorerUrl;
    else delete viewTxDetail.dataset.url;
    show("screen-tx");
  }

  function warmStillMatches(item) {
    return Boolean(
      homeWarm && item
      && homeWarm.itemId === item.id
      && homeWarm.address === item.address
      && homeWarm.network === activeNetwork(),
    );
  }
  function dropHomeWarm() {
    homeWarm?.controller.abort();
    homeEpoch += 1;
    homeWarm = null;
  }
  function startHomeWarm() {
    const item = currentItem();
    // A derived total needs the unlocked vault for change and later indexes. Querying the
    // book address while locked cannot fill the hero, and waiting on it delays the gap scan.
    if (!item?.address || item.kind === "derived" || !checkAddress(item.address).ok) return;
    if (warmStillMatches(item)) return;
    const cached = readHomeCache(item.id);
    if (cached?.balance != null && Array.isArray(cached.rows)) return;
    homeWarm?.controller.abort();
    const epoch = ++homeEpoch;
    const controller = new AbortController();
    const network = activeNetwork();
    const address = item.address;
    const promise = loadWalletSnapshot(item, {
      refresh: false,
      persist: false,
      commit: false,
      signal: controller.signal,
      epoch,
    }).catch(() => null);
    homeWarm = { itemId: item.id, address, network, controller, epoch, promise };
  }
  async function primeHomeBeforeUnlock() {
    const item = currentItem();
    if (item?.id && !readHomeCache(item.id)) {
      try {
        const restored = await restoreHomeSnapshot(item.id);
        if (restored) state.homeCache[item.id] = restored;
      } catch { /* A missing snapshot must not block the lock screen. */ }
    }
    void refreshPearlUsd();
    startHomeWarm();
  }

  /** Home and activity show balances and history, so a locked vault always goes back to the lock screen. */
  function redirectIfLocked() {
    if (!vault.status.exists || vault.status.unlocked) return false;
    // The user chose to leave the remembered page. Do not reopen it after the password.
    void forgetDraft();
    setLockHint("");
    show("screen-lock");
    return true;
  }
  async function openHome() {
    if (redirectIfLocked()) return;
    beginReads();
    const generation = readGeneration;
    try { await settleSpendLocks(); } catch { /* Pin settle must not block the home paint. */ }
    if (vault.status.unlocked) await syncBookFromVault();
    if (!currentItem() && vault.status.unlocked) {
      try { await ensureDerived(0); } catch { /* With no account list yet, use the derived address from the unlock. */ }
    }
    let item = currentItem();
    if (item?.kind === "derived" && vault.status.unlocked) {
      try {
        const expected = await vault.address(0, 0, item.account);
        if (!item.address || item.address !== expected) {
          item.address = expected;
          await saveBook();
        }
      } catch { /* The empty check below still runs. */ }
      item = currentItem();
    }
    if (item?.address && !checkAddress(item.address).ok) {
      if (!vault.status.unlocked && vault.status.exists) {
        toast(t("toast.networkMismatch"));
        show("screen-lock");
        return;
      }
    }
    if (!item) {
      show(vault.status.unlocked ? "screen-home" : (vault.status.exists ? "screen-lock" : "screen-welcome"));
      return;
    }
    if (!item.address) {
      state.balance = null;
      state.homeFailed = null;
      state.rows = [];
      paintBalance();
      q("switchAddr").textContent = "";
      q("homeAddr").textContent = "";
      paintAccount(item);
      show("screen-home");
      statusLine(q("homeTx"), vault.status.unlocked
        ? t("home.status.noAddress")
        : t("home.status.networkUnlock"), {
        label: vault.status.unlocked ? t("action.retry") : t("action.unlock"),
        onClick: () => {
          if (vault.status.unlocked) openHome();
          else show("screen-lock");
        },
      });
      q("homeBalance").classList.remove("skel");
      q("homeBalance").textContent = state.hidden ? "••••" : t("home.balance.unknown");
      q("homeFiat").textContent = t("home.fiat.unknown");
      return;
    }
    // Home chip is always the first receive address (0/0), never a temporary receive-page address.
    const headerAddr = (await defaultReceiveAddress(item)) || item.address;
    q("switchAddr").textContent = shortAddr(headerAddr || "");
    q("homeAddr").textContent = headerAddr || "";
    paintAccount(item);
    const derivedRefresh = item.kind === "derived" && vault.status.unlocked;
    let cached = readHomeCache(item.id);
    if (!(cached && cached.balance != null && Array.isArray(cached.rows))) {
      const restored = await restoreHomeSnapshot(item.id);
      if (generation !== readGeneration || currentItem()?.id !== item.id) return;
      if (restored) {
        state.homeCache[item.id] = restored;
        cached = restored;
      }
    }
    const hasCache = Boolean(cached && cached.balance != null && Array.isArray(cached.rows));
    // The gap scan is the derived total. Abort a lock-screen query so it cannot finish
    // later and publish a book-address balance over the one Send is using.
    if (derivedRefresh || (homeWarm && !warmStillMatches(item))) dropHomeWarm();
    // A derived wallet still has a gap scan ahead. Do not treat a missing cache as a real total.
    homeBalancePending = !hasCache && derivedRefresh;
    state.homeFailed = null;
    if (hasCache) applyHomeCache(cached);
    else {
      state.balance = null;
      state.rows = [];
      state.activityError = "";
      paintBalance();
      renderActivity(q("homeTx"), [], "screen-home");
    }
    show("screen-home");
    warmFeeMenu();
    // Cache first when present. Balance paints before gap rescan and before the USD quote.
    setHomeSoftRefresh(hasCache);
    const paintHomeSnapshot = (snapshot) => {
      homeBalancePending = false;
      state.balance = snapshot.balance;
      state.rows = snapshot.rows;
      state.activityError = snapshot.activityError || "";
      q("switchAddr").textContent = shortAddr(snapshot.receive);
      q("homeAddr").textContent = snapshot.receive;
      paintBalance();
      paintAvailLine(snapshot.balance);
      if (state.screen === "screen-send") syncSendCompose();
      renderActivity(q("homeTx"), snapshot.rows.slice(0, 4), "screen-home");
    };
    try {
      // The cursor window is not the wallet total: later change addresses often hold the rest.
      // Keep that sum for Send, but do not paint it on the home hero while a gap scan is still coming.
      if (!hasCache) {
        let warmed = null;
        if (warmStillMatches(item)) {
          try { warmed = await homeWarm.promise; } catch { warmed = null; }
        }
        const quick = warmed || await loadWalletSnapshot(item, { refresh: false, persist: !derivedRefresh });
        if (!quick) throw new Error(t("error.queryFailed"));
        if (generation !== readGeneration || currentItem()?.id !== item.id) return;
        if (derivedRefresh) {
          homeBalancePending = true;
          paintBalance();
          renderActivity(q("homeTx"), [], "screen-home");
        } else {
          writeHomeCache(item.id, {
            balance: quick.balance,
            rows: quick.rows,
            activityError: quick.activityError,
            receive: quick.receive,
            scanAddresses: quick.scanAddresses,
          });
          paintHomeSnapshot(quick);
        }
      }
      // Quote after balance is on screen; fiat stays on "loading" until the spot returns.
      void refreshPearlUsd();
      if (derivedRefresh) {
        const coverage = loadWalletSnapshot(item, { refresh: true });
        homeCoverageWork = coverage.then(() => {}).catch(() => {});
        const snapshot = await coverage;
        if (generation !== readGeneration || currentItem()?.id !== item.id) return;
        paintHomeSnapshot(snapshot);
      } else if (hasCache) {
        const snapshot = await loadWalletSnapshot(item, { refresh: false });
        if (generation !== readGeneration || currentItem()?.id !== item.id) return;
        paintHomeSnapshot(snapshot);
      }
      setHomeSoftRefresh(false);
    } catch (error) {
      setHomeSoftRefresh(false);
      if (error?.name === "AbortError" || reads.signal.aborted) return;
      if (homeBalancePending && state.balance != null) {
        homeBalancePending = false;
        paintBalance();
        renderActivity(q("homeTx"), (state.rows || []).slice(0, 4), "screen-home");
      }
      if (hasCache || state.balance != null) {
        toast(speak(error) || t("toast.refreshFailBalance"));
        return;
      }
      homeBalancePending = false;
      state.homeFailed = error || new Error(t("error.queryFailed"));
      paintBalance();
      renderActivity(q("homeTx"), [], "screen-home");
    }
  }

  async function openActivity() {
    if (redirectIfLocked()) return;
    const item = currentItem();
    show("screen-activity");
    if (!item?.address) {
      statusLine(q("activityList"), t("home.noAddressList"));
      return;
    }
    state.homeFailed = null;
    renderActivity(q("activityList"), state.rows || [], "screen-activity");
    beginReads();
    const generation = readGeneration;
    try {
      const snapshot = await loadWalletSnapshot(item, {
        refresh: item.kind === "derived" && vault.status.unlocked,
      });
      if (generation !== readGeneration || currentItem()?.id !== item.id) return;
      homeBalancePending = false;
      paintBalance();
      q("availLine").textContent = t("home.avail", { amount: pretty(snapshot.balance) });
      renderActivity(q("activityList"), snapshot.rows, "screen-activity");
    } catch (error) {
      if (error?.name === "AbortError" || reads.signal.aborted) return;
      if (state.rows?.length) {
        toast(speak(error) || t("toast.activityRefreshFail"));
        return;
      }
      if (state.balance == null) {
        homeBalancePending = false;
        state.homeFailed = error || new Error(t("error.queryFailed"));
        paintBalance();
        renderActivity(q("activityList"), [], "screen-activity");
        return;
      }
      statusLine(q("activityList"), speak(error) || t("error.queryFailed"), {
        label: t("action.retry"),
        onClick: () => { openActivity(); },
      }, { title: t("activity.empty.failedTitle") });
    }
  }

  async function ensureDerived(account) {
    if (!vault.status.unlocked) throw new Error(t("unlock.required"));
    const address = await vault.address(0, 0, account);
    let item = state.book.items.find((entry) => entry.kind === "derived" && entry.account === account);
    if (!item) {
      item = {
        id: `d${account}`, name: t("account.number", { n: account + 1 }), kind: "derived", account, address,
        receiveIndex: 0, changeIndex: 0, gapLimit: 20,
      };
      state.book.items.push(item);
    } else item.address = address;
    if (typeof vault.describe === "function") {
      try {
        const described = await vault.describe(account);
        item.receiveDescriptor = described.receiveDescriptor;
        item.changeDescriptor = described.changeDescriptor;
      } catch { /* Descriptors are optional. */ }
    }
    state.book.current = item.id;
    await saveBook();
    return item;
  }

  function askPassword(kind) {
    state.pendingAdd = kind;
    sheet(false);
    q("sheetPw").value = "";
    note("sheetPwError", "");
    openSheet("screen-account-pw", "sheetPw");
  }

  // Sensitive actions go through here: verify the password when already unlocked, otherwise unlock. Do not treat "already unlocked" as a wrong password.
  async function ensureUnlockedWithPassword(password) {
    if (vault.status.unlocked && typeof vault.verifyPassword === "function") {
      await vault.verifyPassword(password);
      return;
    }
    try {
      await vault.unlock(password);
    } catch (error) {
      if (!(error instanceof Error && vaultAlreadyUnlocked(error))) throw error;
      if (typeof vault.verifyPassword === "function") await vault.verifyPassword(password);
    }
  }

  async function bookDriftedFromVault() {
    if (typeof vault.directory !== "function") return false;
    try {
      const directory = await vault.directory();
      const have = new Set((directory.accounts || []).map((account) => account.account));
      return state.book.items.some((item) => item.kind === "derived" && !have.has(item.account));
    } catch { return false; }
  }
  async function persistBookIfDrifted(password) {
    if (!await bookDriftedFromVault()) return;
    if (typeof vault.noteBook === "function") {
      await vault.noteBook(state.book);
      return;
    }
    if (!password || typeof vault.commitBook !== "function") return;
    await vault.commitBook(password, state.book);
  }
  async function smallerHasHistory(account) {
    const item = state.book.items.find((entry) => entry.kind === "derived" && entry.account === account);
    const receiveEnd = Math.max(0, item?.receiveIndex || 0);
    const changeEnd = Math.max(0, item?.changeIndex || 0);
    const paths = [];
    for (let index = 0; index <= receiveEnd; index += 1) paths.push([0, index]);
    for (let index = 0; index <= changeEnd; index += 1) paths.push([1, index]);
    if (!paths.length) paths.push([0, 0]);
    for (const [branch, index] of paths) {
      try {
        if (reads.signal.aborted) throw new DOMException(t("error.queryAborted"), "AbortError");
        const snap = await readAddress(await vault.address(branch, index, account));
        if (addressLooksUsed(snap)) return true;
      } catch (error) {
        if (error?.name === "AbortError") throw error;
      }
    }
    return false;
  }
  async function previousAccountsLackHistory() {
    const used = state.book.items.filter((item) => item.kind === "derived").map((item) => item.account);
    const next = used.length ? Math.max(...used) + 1 : 0;
    for (let account = 0; account < next; account += 1) {
      if (!await smallerHasHistory(account)) return true;
    }
    return false;
  }
  function showAddAccountWarn() {
    openSheet("screen-add-account", "cancelAddAccount");
  }
  function hideAddAccountWarn() {
    closeSheet("screen-add-account");
  }
  async function beginDerived({ skipWarn = false } = {}) {
    if (!skipWarn && await previousAccountsLackHistory()) {
      showAddAccountWarn();
      return;
    }
    hideAddAccountWarn();
    await finishDerived();
  }
  async function finishDerived() {
    const used = state.book.items.filter((item) => item.kind === "derived").map((item) => item.account);
    const next = used.length ? Math.max(...used) + 1 : 0;
    const previous = state.book.current;
    const created = !state.book.items.some((entry) => entry.kind === "derived" && entry.account === next);
    let item;
    try {
      item = await ensureDerived(next);
      if (typeof vault.noteBook !== "function") {
        if (!state.password || typeof vault.commitBook !== "function") throw new Error(t("unlock.addNeedsPassword"));
        await vault.commitBook(state.password, state.book);
      }
    } catch (error) {
      if (created && item) {
        state.book.items = state.book.items.filter((entry) => entry.id !== item.id);
        state.book.current = state.book.items.some((entry) => entry.id === previous) ? previous : (state.book.items[0]?.id || "d0");
        try { await saveBook(); } catch { /* If rolling the book back fails, still throw the original error. */ }
      }
      throw error;
    }
    state.password = "";
    await openHome();
    toast(t("toast.accountAdded"));
  }

  function paintImportKind(kind) {
    const next = kind === "hex" ? "hex" : "mnemonic";
    q("importKind").value = next;
    q("importTitle").textContent = next === "hex" ? t("import.titleHex") : t("import.titleMnemonic");
    q("importText").placeholder = next === "hex" ? t("import.placeholderHex") : t("import.placeholderMnemonic");
    for (const [id, value] of [["kindMnemonic", "mnemonic"], ["kindHex", "hex"]]) {
      q(id).setAttribute("aria-checked", value === next ? "true" : "false");
    }
  }

  function paintIdle() {
    const preset = isIdlePreset(state.idleMin);
    for (const button of q("idlePresetList").querySelectorAll("[data-idle]")) {
      button.setAttribute("aria-checked", Number(button.dataset.idle) === state.idleMin ? "true" : "false");
    }
    const summary = q("idleCustomSummary");
    summary.hidden = preset;
    summary.setAttribute("aria-checked", preset ? "false" : "true");
    if (!preset) {
      q("idleCustomTitle").textContent = t("idle.value", { min: state.idleMin });
      q("idleCustomHost").textContent = t("idle.customTitle");
    }
    const editing = !!state.idleCustomOpen;
    q("idleCustomFields").hidden = !editing;
    q("idleCustomToggle").textContent = editing
      ? t("idle.customToggleCollapse")
      : (preset ? t("idle.customMinutes") : t("idle.customToggleEdit"));
    if (editing) {
      q("idleCustomMin").value = String(state.idleMin);
    }
    q("idleNote").textContent = t("idle.note", { min: state.idleMin });
    note("idleError", "");
    const idle = q("idleValue");
    if (idle) idle.textContent = t("idle.value", { min: state.idleMin });
  }
  async function commitIdleMinutes(min) {
    const next = idleMinutes(min);
    if (next !== Number(min)) throw new Error(t("idle.rangeError", { min: IDLE_MIN_LIMIT.min, max: IDLE_MIN_LIMIT.max }));
    state.idleMin = next;
    state.idleCustomOpen = false;
    if (storage.setIdle) await storage.setIdle(next);
    paintIdle();
    paintSettings();
    toast(t("toast.idleSaved"));
  }

  async function blockIfVault() {
    const present = vault.status.exists || (await storage.getVault()) != null;
    if (!present) return false;
    state.mnemonic = "";
    state.password = "";
    state.secret = "";
    q("pw1").value = "";
    q("pw2").value = "";
    q("importText").value = "";
    note("verifyError", "");
    q("wordGrid").hidden = true;
    setLockHint(t("lock.hint.resumePassword"));
    void forgetDraft();
    show("screen-lock");
    return true;
  }
  function resetPasswordScreen() {
    q("pw1").type = "password";
    q("pw2").type = "password";
    for (const id of ["togglePw1", "togglePw2"]) {
      q(id).setAttribute("aria-pressed", "false");
      q(id).setAttribute("aria-label", t("password.show"));
    }
    note("pwError", "");
    paintPasswordStrength();
  }
  function paintMnemonicLength() {
    const words = state.mnemonicWords === 24 ? 24 : 12;
    state.mnemonicWords = words;
    for (const button of q("mnemonicLengthChoices").querySelectorAll("[data-words]")) {
      button.setAttribute("aria-checked", Number(button.dataset.words) === words ? "true" : "false");
    }
    q("noticeNote").textContent = t("notice.note", { words });
  }
  function verifyWordIndexes(wordCount) {
    if (wordCount === 24) return [2, 11, 23];
    return [2, 6, 11];
  }
  q("langEn").addEventListener("click", () => { void persistLocale("en"); });
  q("langZh").addEventListener("click", () => { void persistLocale("zh"); });
  async function startCreate(back = "screen-welcome") {
    state.pendingAdd = "";
    if (await blockIfVault()) return;
    q("screen-password").querySelector("[data-back]").dataset.back = back;
    state.flow = "create";
    state.mnemonicWords = 12;
    resetPasswordScreen();
    show("screen-password");
  }
  async function startImport(back = "screen-welcome") {
    state.pendingAdd = "";
    if (await blockIfVault()) return;
    q("screen-import").querySelector("[data-back]").dataset.back = back;
    state.flow = "import";
    show("screen-import");
  }
  q("createWallet").addEventListener("click", () => { void startCreate("screen-welcome"); });
  q("importWallet").addEventListener("click", () => { void startImport("screen-welcome"); });
  q("watchWallet").addEventListener("click", async () => {
    state.pendingAdd = "";
    if (await blockIfVault()) return;
    state.flow = "watch";
    q("screen-watch").querySelector("[data-back]").dataset.back = "screen-welcome";
    show("screen-watch");
  });
  document.querySelectorAll("[data-back]").forEach((button) => button.addEventListener("click", () => {
    const target = button.dataset.back;
    // A reopened popup can land on a remembered page before home or activity has loaded.
    // Showing those screens alone leaves the initial "loading" text in place.
    if (target === "screen-home") openHome();
    else if (target === "screen-activity") openActivity();
    else show(target);
  }));
  function paintPasswordStrength() {
    const value = q("pw1").value;
    const length = value.length;
    const mixed = /[A-Za-z]/.test(value) && /\d/.test(value);
    const symbol = /[^A-Za-z0-9]/.test(value);
    const score = !length ? 0 : Math.min(100, Math.round(length / 16 * 70) + (mixed ? 15 : 0) + (symbol ? 15 : 0));
    let level = "empty";
    let text = t("password.strength.empty", { min: MIN_PASSWORD_LENGTH });
    if (length) {
      if (length < MIN_PASSWORD_LENGTH) {
        level = "weak";
        text = t("password.strength.short", { remaining: MIN_PASSWORD_LENGTH - length });
      } else if (isShortUniformPassword(value)) {
        level = "weak";
        text = t("password.strength.uniform", { min: UNIFORM_PASSWORD_MIN_LENGTH });
      } else if (length >= 16 || (length >= 12 && mixed && symbol)) {
        level = "strong";
        text = t("password.strength.strong");
      } else {
        level = "ok";
        text = mixed ? t("password.strength.okMixed") : t("password.strength.okLetters");
      }
    }
    q("meterBar").style.width = `${score}%`;
    q("pwMeter").dataset.level = level;
    const strength = q("strengthText");
    strength.dataset.level = level;
    strength.textContent = text;
  }
  function paintPasswordMatch() {
    const first = q("pw1").value;
    const second = q("pw2").value;
    if (!second) {
      note("pwError", "");
      return;
    }
    note("pwError", first === second ? "" : t("password.mismatch"));
  }
  function bindPasswordToggle(buttonId, inputId) {
    q(buttonId).addEventListener("click", () => {
      const input = q(inputId);
      const button = q(buttonId);
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      button.setAttribute("aria-pressed", show ? "true" : "false");
      button.setAttribute("aria-label", show ? t("password.hide") : t("password.show"));
    });
  }
  bindPasswordToggle("togglePw1", "pw1");
  bindPasswordToggle("togglePw2", "pw2");
  q("pw1").addEventListener("input", () => {
    paintPasswordStrength();
    paintPasswordMatch();
    rememberDraft();
  });
  q("pw2").addEventListener("input", () => {
    paintPasswordMatch();
    rememberDraft();
  });
  q("ackRisk").addEventListener("change", () => rememberDraft());
  q("ackHand").addEventListener("change", () => rememberDraft());
  q("pwNext").addEventListener("click", async () => {
    const first = q("pw1").value;
    const second = q("pw2").value;
    if (first.length < MIN_PASSWORD_LENGTH) {
      note("pwError", t("password.tooShortDot", { min: MIN_PASSWORD_LENGTH }));
      shake(q("pw1"));
      return;
    }
    if (isShortUniformPassword(first)) {
      note("pwError", t("password.uniformShort", { min: UNIFORM_PASSWORD_MIN_LENGTH }));
      shake(q("pw1"));
      return;
    }
    if (first !== second) { note("pwError", t("password.mismatchDot")); shake(q("pw2")); return; }
    // Record the password before awaiting. Otherwise a test or a double click can advance before the password is stored.
    state.password = first;
    note("pwError", "");
    if (await blockIfVault()) return;
    if (state.flow === "create") {
      state.mnemonicWords = 12;
      q("ackRisk").checked = false;
      note("noticeError", "");
      paintMnemonicLength();
      show("screen-notice");
    } else {
      show("screen-import-entry");
    }
  });
  q("mnemonicLengthChoices").addEventListener("click", (event) => {
    const button = event.target.closest("[data-words]");
    if (!button) return;
    state.mnemonicWords = Number(button.dataset.words) === 24 ? 24 : 12;
    paintMnemonicLength();
    rememberDraft();
  });
  q("noticeNext").addEventListener("click", async () => {
    if (await blockIfVault()) return;
    if (!q("ackRisk").checked) { note("noticeError", t("notice.ackRequired")); return; }
    const words = state.mnemonicWords === 24 ? 24 : 12;
    state.mnemonic = generateMnemonic(globalThis.crypto, { words });
    q("wordGrid").hidden = true;
    q("revealWords").hidden = false;
    q("copyWords").disabled = true;
    q("ackHand").checked = false;
    note("wordError", "");
    show("screen-mnemonic");
  });
  q("revealWords").addEventListener("click", () => {
    renderWords("wordGrid", state.mnemonic.split(" "), false);
    q("revealWords").hidden = true;
    q("copyWords").disabled = false;
    rememberDraft();
  });
  q("copyWords").addEventListener("click", () => copyText(state.mnemonic).then(() => {
    toast(t("toast.copiedClipboardClear"));
    setTimeout(() => {
      copyText("").catch(() => {});
    }, 30000);
  }));
  function paintVerifyScreen() {
    const words = state.mnemonic.split(" ");
    const indexes = verifyWordIndexes(words.length);
    q("verifyHint").textContent = t("verify.hint", { list: indexes.map((i) => i + 1).join(getLocale() === "zh" ? "、" : ", ") });
    const box = q("verifyFields");
    box.replaceChildren();
    const slots = document.createElement("div");
    slots.className = "slots";
    const inputs = [];
    for (const index of indexes) {
      const input = document.createElement("input");
      input.dataset.index = String(index);
      input.hidden = true;
      const slot = document.createElement("button");
      slot.type = "button";
      slot.className = "slot";
      slot.textContent = t("verify.slot", { n: index + 1 });
      slot.addEventListener("click", () => {
        if (!input.value) return;
        const chip = [...box.querySelectorAll(".chip-word")].find((item) => item.disabled && item.dataset.word === input.value);
        if (chip) chip.disabled = false;
        input.value = "";
        slot.textContent = t("verify.slot", { n: index + 1 });
        slot.classList.remove("filled");
      });
      inputs.push({ input, slot, index });
      slots.append(slot);
      box.append(input);
    }
    box.append(slots);
    const pool = document.createElement("div");
    pool.className = "chips";
    words.map((word, index) => ({ word, index })).sort((a, b) => a.index % 5 - b.index % 5).forEach((item) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "chip-word";
      chip.dataset.word = item.word;
      chip.textContent = item.word;
      chip.addEventListener("click", () => {
        const next = inputs.find((entry) => !entry.input.value);
        if (!next) return;
        next.input.value = item.word;
        next.slot.textContent = item.word;
        next.slot.classList.add("filled");
        chip.disabled = true;
        note("verifyError", "");
      });
      pool.append(chip);
    });
    box.append(pool);
    note("verifyError", "");
    show("screen-verify");
  }
  q("mnemonicNext").addEventListener("click", async () => {
    if (await blockIfVault()) return;
    if (q("wordGrid").hidden || !q("ackHand").checked) { note("wordError", t("mnemonic.handCopyRequired")); return; }
    paintVerifyScreen();
  });
  q("verifyNext").addEventListener("click", async () => {
    if (await blockIfVault()) return;
    const words = state.mnemonic.split(" ");
    const inputs = [...q("verifyFields").querySelectorAll("input")];
    const wrong = inputs.filter((input) => input.value.trim().toLowerCase() !== words[Number(input.dataset.index)]);
    if (wrong.length) {
      note("verifyError", t("verify.wrong"));
      shake(q("verifyFields"));
      return;
    }
    try {
      await vault.save("mnemonic", state.mnemonic, state.password);
      state.mnemonic = "";
      state.password = "";
      q("pw1").value = "";
      q("pw2").value = "";
      await ensureDerived(0);
      q("doneText").textContent = t("done.created", { name: currentItem().name });
      show("screen-done");
    } catch (error) { note("verifyError", speak(error)); }
  });
  q("chooseMnemonic").addEventListener("click", () => {
    paintImportKind("mnemonic");
    state.flow = "import";
    q("importSeg").hidden = false;
    resetPasswordScreen();
    show("screen-password");
  });
  q("chooseHex").addEventListener("click", () => {
    paintImportKind("hex");
    state.flow = "import";
    q("importSeg").hidden = false;
    resetPasswordScreen();
    show("screen-password");
  });
  q("kindMnemonic").addEventListener("click", () => {
    paintImportKind("mnemonic");
    rememberDraft();
  });
  q("kindHex").addEventListener("click", () => {
    paintImportKind("hex");
    rememberDraft();
  });
  q("importText").addEventListener("input", () => {
    const value = q("importText").value.trim();
    const kind = q("importKind").value;
    if (!value) { note("importError", ""); return; }
    if (kind === "mnemonic") {
      const count = value.split(/\s+/).length;
      note("importError", count === 12 || count === 24 ? "" : t("import.wordCount"));
    } else {
      note("importError", /^[0-9a-fA-F]+$/.test(value) && value.length % 2 === 0 && value.length >= 32 && value.length <= 128
        ? ""
        : t("import.hexInvalid"));
    }
    rememberDraft();
  });
  q("importNext").addEventListener("click", async () => {
    try {
      if (q("importKind").value === "key") {
        throw new Error(t("import.unsupportedKey"));
      }
      if (vault.status.exists) {
        throw new Error(t("import.vaultExists"));
      }
      await vault.save(q("importKind").value, q("importText").value, state.password);
      await ensureDerived(0);
      q("importText").value = "";
      clearSecrets();
      state.pendingAdd = "";
      await saveBook();
      show("screen-done");
    } catch (error) { note("importError", speak(error)); shake(q("importText")); }
  });
  q("enterWallet").addEventListener("click", () => openHome());
  async function removeWatchAccount(item) {
    if (!item || item.kind !== "watch") return;
    const wasCurrent = state.book.current === item.id;
    state.book.items = state.book.items.filter((entry) => entry.id !== item.id);
    if (wasCurrent) state.book.current = state.book.items[0]?.id || "d0";
    if (item.id && state.homeCache) delete state.homeCache[item.id];
    if (item.id && state.cursorFresh) delete state.cursorFresh[item.id];
    await saveBook();
    toast(t("toast.watchRemoved"));
    if (!state.book.items.length) {
      sheet(false);
      if (vault.status.unlocked) {
        await syncBookFromVault();
        if (state.book.items.length) {
          await openHome();
          return;
        }
      }
      show(vault.status.exists ? (vault.status.unlocked ? "screen-welcome" : "screen-lock") : "screen-welcome");
      return;
    }
    paintAccountSheet();
    if (wasCurrent) await openHome();
  }
  function peekReceiveAddress(item) {
    if (!item) return "";
    if (item.kind !== "derived" || !vault.status.unlocked) return item.address || "";
    const cached = readHomeCache(item.id)?.receive;
    if (cached) return cached;
    try {
      const got = vault.address(0, 0, item.account ?? 0);
      if (got && typeof got.then !== "function") return got;
    } catch { /* Fall back to the book address. */ }
    return item.address || "";
  }
  function paintAccountSheet() {
    const list = q("accountList");
    list.replaceChildren();
    for (const item of state.book.items) {
      const row = document.createElement("div");
      row.className = `acct${item.id === state.book.current ? " on" : ""}`;
      const pick = document.createElement("button");
      pick.type = "button";
      pick.className = "acct-main";
      const mark = document.createElement("i");
      if (item.id === state.book.current) mark.append(svgIcon("M5 12.5 10 17l9-10"));
      const name = document.createElement("b");
      name.textContent = item.name;
      const addr = document.createElement("small");
      const kindLabel = item.kind === "watch" ? t("account.kind.watchPrefix") : item.kind === "key" ? t("account.kind.keyPrefix") : "";
      // Same address the home chip / copy use: current receive, not a stale book 0/0.
      const shown = peekReceiveAddress(item);
      addr.textContent = shown ? `${kindLabel}${shortAddr(shown)}` : kindLabel;
      const meta = document.createElement("span");
      meta.append(name, addr);
      pick.append(mark, meta);
      pick.addEventListener("click", async () => {
        state.book.current = item.id;
        await saveBook();
        sheet(false);
        await openHome();
      });
      const tools = document.createElement("div");
      tools.className = "acct-tools";
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "icon";
      edit.setAttribute("aria-label", t("accounts.renameAria"));
      edit.append(svgIcon(PENCIL));
      edit.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (row.querySelector(".name-edit")) return;
        // Keep the input outside acct-main (a <button>). Nested inputs inside buttons
        // blur/activate unpredictably when the user selects or taps text.
        const input = document.createElement("input");
        input.type = "text";
        input.value = item.name;
        input.maxLength = 24;
        input.className = "name-edit";
        input.setAttribute("aria-label", t("accounts.nameAria"));
        pick.hidden = true;
        row.insertBefore(input, tools);
        let cancel = false;
        let closed = false;
        const restore = () => {
          if (closed) return;
          closed = true;
          input.remove();
          pick.hidden = false;
        };
        input.addEventListener("keydown", (keyEvent) => {
          if (keyEvent.key === "Enter") { keyEvent.preventDefault(); input.blur(); }
          if (keyEvent.key === "Escape") { cancel = true; input.blur(); }
        });
        input.addEventListener("click", (clickEvent) => clickEvent.stopPropagation());
        input.addEventListener("pointerdown", (pointerEvent) => pointerEvent.stopPropagation());
        input.addEventListener("blur", () => {
          if (cancel) { restore(); return; }
          const next = input.value.trim().slice(0, 24);
          const previous = item.name;
          restore();
          if (!next || next === previous) return;
          item.name = next;
          name.textContent = next;
          if (currentItem()?.id === item.id) q("switchName").textContent = next;
          void saveBook().then(() => toast(t("toast.nameSaved"))).catch(() => {
            item.name = previous;
            name.textContent = previous;
            if (currentItem()?.id === item.id) q("switchName").textContent = previous;
          });
        });
        // Focus without select-all so a selection gesture cannot race the blur/save path.
        const focusEdit = () => {
          input.focus();
          const caret = input.value.length;
          try { input.setSelectionRange(caret, caret); } catch { /* Some hosts reject setSelectionRange. */ }
        };
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(focusEdit);
        else queueMicrotask(focusEdit);
      });
      tools.append(edit);
      if (item.kind === "watch") {
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "icon warn";
        remove.setAttribute("aria-label", t("accounts.removeWatchAria"));
        remove.append(svgIcon(TRASH));
        remove.addEventListener("click", async () => {
          if (remove.dataset.armed !== "1") {
            remove.dataset.armed = "1";
            remove.classList.add("armed");
            remove.setAttribute("aria-label", t("accounts.removeWatchConfirmAria"));
            clearTimeout(Number(remove.dataset.timer || 0));
            remove.dataset.timer = String(setTimeout(() => {
              remove.dataset.armed = "";
              remove.classList.remove("armed");
              remove.setAttribute("aria-label", t("accounts.removeWatchAria"));
            }, 4000));
            toast(t("toast.removeWatchConfirm"));
            return;
          }
          clearTimeout(Number(remove.dataset.timer || 0));
          try {
            await removeWatchAccount(item);
          } catch (error) {
            toast(error instanceof Error ? speak(error) : t("toast.removeFailed"));
          }
        });
        tools.append(remove);
      }
      row.append(pick, tools);
      list.append(row);
    }
    paintAccountActions();
  }
  function paintAccountActions() {
    const hasVault = vault.status.exists === true;
    q("addDerived").hidden = !hasVault;
    q("sheetCreate").hidden = hasVault;
    q("sheetImport").hidden = hasVault;
    const hint = q("accountSheetHint");
    const key = hasVault ? "accounts.addHint" : "accounts.noVaultHint";
    hint.setAttribute("data-i18n", key);
    hint.textContent = t(key);
  }
  q("accountSwitch").addEventListener("click", () => {
    paintAccountSheet();
    sheet(true);
  });
  q("closeAccounts").addEventListener("click", () => sheet(false));
  q("accountScrim").addEventListener("click", () => sheet(false));
  q("accountSheet").addEventListener("close", () => {
    q("accountSheet").hidden = true;
    q("accountScrim").hidden = true;
    syncPageInert();
  });
  q("accountSheet").addEventListener("click", (event) => {
    if (event.target === q("accountSheet")) sheet(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const openId = SHEETS.find((id) => !q(id).hidden);
    if (openId) {
      // Chrome closes the whole popup on Escape unless the page handles it.
      event.preventDefault();
      if (state.busy) return;
      if (openId === "screen-remove") closeRemoveSheet();
      else closeSheet(openId);
      return;
    }
    if (!q("recvPickSheet").hidden) {
      pickSheet(false);
      return;
    }
    if (!q("accountSheet").hidden) sheet(false);
  });
  // Arrow keys move between options without choosing one: some choices save or ask for permission at once.
  document.addEventListener("keydown", (event) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    const current = step && event.target?.closest?.('[role="radio"]');
    const group = current?.closest('[role="radiogroup"]');
    if (!group) return;
    const options = [...group.querySelectorAll('[role="radio"]')].filter((item) => !item.disabled && !item.hidden);
    event.preventDefault();
    options[(options.indexOf(current) + step + options.length) % options.length]?.focus();
  });
  q("closeRecvPick").addEventListener("click", () => pickSheet(false));
  q("recvPickScrim").addEventListener("click", () => pickSheet(false));
  q("recvPickSheet").addEventListener("close", () => {
    q("recvPickSheet").hidden = true;
    q("recvPickScrim").hidden = true;
    syncPageInert();
  });
  q("recvPickSheet").addEventListener("click", (event) => {
    if (event.target === q("recvPickSheet")) pickSheet(false);
  });
  q("addDerived").addEventListener("click", async () => {
    try {
      if (!vault.status.exists) return;
      if (!vault.status.unlocked) { askPassword("derived"); return; }
      sheet(false);
      await beginDerived();
    } catch (error) { toast(speak(error)); }
  });
  q("sheetCreate").addEventListener("click", () => {
    sheet(false);
    void startCreate("screen-home");
  });
  q("sheetImport").addEventListener("click", () => {
    sheet(false);
    void startImport("screen-home");
  });
  q("addMenuWatch").addEventListener("click", () => {
    q("screen-watch").querySelector("[data-back]").dataset.back = "screen-home";
    sheet(false);
    show("screen-watch");
  });
  q("closeAddAccount").addEventListener("click", () => hideAddAccountWarn());
  q("cancelAddAccount").addEventListener("click", () => hideAddAccountWarn());
  q("confirmAddAccount").addEventListener("click", async () => {
    if (q("confirmAddAccount").dataset.busy === "1") return;
    q("confirmAddAccount").dataset.busy = "1";
    try {
      await beginDerived({ skipWarn: true });
    } catch (error) {
      toast(error instanceof Error ? speak(error) : t("toast.addFailed"));
    } finally {
      q("confirmAddAccount").dataset.busy = "";
    }
  });
  q("closeAccountPw").addEventListener("click", () => closeSheet("screen-account-pw"));
  q("sheetPwNext").addEventListener("click", async () => {
    const password = q("sheetPw").value;
    try {
      await ensureUnlockedWithPassword(password);
      state.password = password;
      q("sheetPw").value = "";
      note("sheetPwError", "");
      closeSheet("screen-account-pw");
      if (state.pendingAdd === "derived") await beginDerived();
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      const spoken = passwordUserMessage(message, "toast.addFailed");
      if (q("screen-account-pw").hidden) toast(spoken);
      else {
        note("sheetPwError", spoken);
        shake(q("screen-account-pw"));
      }
    }
  });
  q("renameAccount").addEventListener("click", async () => {
    const item = currentItem();
    const name = q("renameInput").value.trim();
    if (!item || !name) return;
    item.name = name.slice(0, 24);
    await saveBook();
    q("switchName").textContent = item.name;
    toast(t("toast.renamed"));
  });
  function indexesFresh(item, chains, maxAge = INDEX_FRESH_MS) {
    if (!item?.id) return false;
    const stamp = state.cursorFresh[item.id];
    if (!stamp) return false;
    const now = Date.now();
    return chains.every((chain) => Number.isFinite(stamp[chain]) && now - stamp[chain] < maxAge);
  }
  function markIndexesFresh(item, chains) {
    if (!item?.id || !chains.length) return;
    const stamp = state.cursorFresh[item.id] || Object.create(null);
    const now = Date.now();
    for (const chain of chains) stamp[chain] = now;
    state.cursorFresh[item.id] = stamp;
  }
  function clearCursorFresh() {
    state.cursorFresh = Object.create(null);
    clearDerivedPathCache();
  }
  function clearHomeCache() {
    // After locking, drop the balance cache but keep the latest scanned addresses, so a missing change address does not turn the balance into 0 after signing.
    const next = Object.create(null);
    for (const [id, cached] of Object.entries(state.homeCache || {})) {
      if (!cached || !Array.isArray(cached.scanAddresses) || !cached.scanAddresses.length) continue;
      next[id] = {
        scanAddresses: [...cached.scanAddresses],
        receive: cached.receive || "",
        at: cached.at || Date.now(),
      };
    }
    state.homeCache = next;
    state.tempReceiveIndex = null;
    state.tempReceiveSource = null;
    clearPersistedHomeSnapshots();
  }
  function readHomeCache(itemId) {
    return itemId ? state.homeCache[itemId] || null : null;
  }
  function writeHomeCache(itemId, payload) {
    if (!itemId) return;
    const stored = { ...payload, at: Date.now() };
    state.homeCache[itemId] = stored;
    enqueueHomeSnapshot(itemId, stored);
  }
  function packHomeSnapshot(payload) {
    if (payload?.balance == null) return null;
    let balance;
    try { balance = BigInt(payload.balance); }
    catch { return null; }
    if (balance < 0n) return null;
    const rows = [];
    for (const row of (payload.rows || []).slice(0, 40)) {
      if (!row || typeof row.txid !== "string" || !/^[0-9a-fA-F]{64}$/.test(row.txid)) continue;
      let amount;
      try { amount = BigInt(row.amount); }
      catch { continue; }
      rows.push({
        txid: row.txid.toLowerCase(),
        direction: row.direction === "in" || row.direction === "out" ? row.direction : "self",
        amount: amount.toString(),
        confirmations: Number.isInteger(row.confirmations) ? row.confirmations : null,
        time: Number.isInteger(row.time) ? row.time : null,
      });
    }
    return {
      balance: balance.toString(),
      rows,
      activityError: typeof payload.activityError === "string" ? payload.activityError : "",
      receive: typeof payload.receive === "string" ? payload.receive : "",
      scanAddresses: (payload.scanAddresses || []).filter((address) => typeof address === "string"),
      at: Date.now(),
    };
  }
  function unpackHomeSnapshot(raw) {
    if (!raw || typeof raw.balance !== "string" || !/^\d+$/.test(raw.balance)) return null;
    let balance;
    try { balance = BigInt(raw.balance); }
    catch { return null; }
    const rows = [];
    for (const row of raw.rows || []) {
      if (!row || typeof row.txid !== "string" || typeof row.amount !== "string" || !/^\d+$/.test(row.amount)) continue;
      rows.push({
        txid: row.txid,
        direction: row.direction === "in" || row.direction === "out" ? row.direction : "self",
        amount: BigInt(row.amount),
        confirmations: Number.isInteger(row.confirmations) ? row.confirmations : null,
        time: Number.isInteger(row.time) ? row.time : null,
      });
    }
    return {
      balance,
      rows: presentActivity(rows),
      activityError: typeof raw.activityError === "string" ? raw.activityError : "",
      receive: typeof raw.receive === "string" ? raw.receive : "",
      scanAddresses: Array.isArray(raw.scanAddresses) ? raw.scanAddresses.filter((address) => typeof address === "string") : [],
      at: Number.isFinite(raw.at) ? raw.at : Date.now(),
    };
  }
  let homeSnapshotWrite = Promise.resolve();
  function enqueueHomeSnapshot(itemId, payload) {
    if (typeof storage.getHomeSnapshots !== "function" || typeof storage.setHomeSnapshots !== "function") return;
    const network = activeNetwork();
    const packed = packHomeSnapshot(payload);
    if (!packed) return;
    homeSnapshotWrite = homeSnapshotWrite.then(async () => {
      const all = (await storage.getHomeSnapshots()) || {};
      const bucket = { ...(all?.[network] && typeof all[network] === "object" ? all[network] : {}) };
      bucket[itemId] = packed;
      await storage.setHomeSnapshots({ ...all, [network]: bucket });
    }).catch(() => {});
  }
  async function restoreHomeSnapshot(itemId) {
    if (!itemId || typeof storage.getHomeSnapshots !== "function") return null;
    try {
      const all = await storage.getHomeSnapshots();
      return unpackHomeSnapshot(all?.[activeNetwork()]?.[itemId]);
    } catch {
      return null;
    }
  }
  function clearPersistedHomeSnapshots() {
    if (typeof storage.setHomeSnapshots !== "function") return;
    const network = activeNetwork();
    homeSnapshotWrite = homeSnapshotWrite.then(async () => {
      const all = (await storage.getHomeSnapshots?.()) || {};
      if (!all?.[network]) return;
      const next = { ...all };
      delete next[network];
      await storage.setHomeSnapshots(next);
    }).catch(() => {});
  }
  function applyHomeCache(cached) {
    if (!cached || cached.balance == null || !Array.isArray(cached.rows)) return false;
    state.balance = cached.balance;
    state.rows = cached.rows;
    state.activityError = cached.activityError || "";
    if (cached.receive) {
      q("switchAddr").textContent = shortAddr(cached.receive);
      q("homeAddr").textContent = cached.receive;
    }
    paintBalance();
    q("availLine").textContent = t("home.avail", { amount: pretty(cached.balance) });
    renderActivity(q("homeTx"), state.rows.slice(0, 4), "screen-home");
    return true;
  }
  function setHomeSoftRefresh(on) {
    q("balanceCard")?.classList.toggle("soft-refresh", Boolean(on));
  }
  async function refreshIndexes(item, options = {}) {
    if (!item || item.kind !== "derived" || !vault.status.unlocked || !vault.address) return item;
    const chains = options.chains || ["receive", "change"];
    const scanned = [];
    const prevReceive = Number.isInteger(item.receiveIndex) ? item.receiveIndex : 0;
    const prevChange = Number.isInteger(item.changeIndex) ? item.changeIndex : 0;
    const gap = item.gapLimit || 20;
    const jobs = [];
    if (chains.includes("receive")) {
      jobs.push((async () => {
        const receive = await scanChain(
          (index) => addressWasUsed(0, index, item.account),
          gap,
          prevReceive,
        );
        if (reads.signal.aborted) throw new DOMException(t("error.queryAborted"), "AbortError");
        // A failed or timed-out scan must not look fresh — that blocked a retry for 60s.
        if (!receive.scanned) return;
        // Never rewind past an intentionally issued receive cursor (desktop-like rotation).
        item.receiveIndex = Math.max(prevReceive, receive.next);
        scanned.push("receive");
      })());
    }
    if (chains.includes("change")) {
      jobs.push((async () => {
        const change = await scanChain(
          (index) => addressWasUsed(1, index, item.account),
          gap,
          prevChange,
        );
        if (reads.signal.aborted) throw new DOMException(t("error.queryAborted"), "AbortError");
        if (!change.scanned) return;
        item.changeIndex = Math.max(prevChange, change.next);
        scanned.push("change");
      })());
    }
    await Promise.all(jobs);
    if (typeof vault.describe === "function") {
      try {
        const described = await vault.describe(item.account ?? 0);
        item.receiveDescriptor = described.receiveDescriptor;
        item.changeDescriptor = described.changeDescriptor;
        item.gapLimit = 20;
      } catch { /* If a descriptor cannot be built, leave the address on the previous cursor. */ }
    }
    await saveBook();
    markIndexesFresh(item, scanned);
    return item;
  }
  async function addressWasUsed(branch, index, account) {
    if (reads.signal.aborted) throw new DOMException(t("error.queryAborted"), "AbortError");
    const address = await vault.address(branch, index, account);
    const snap = await readAddress(address);
    if (addressLooksUsed(snap)) {
      const owner = state.book.items.find((entry) => entry.kind === "derived" && (entry.account ?? 0) === (account ?? 0));
      if (owner) rememberUsedReceive(owner.id, address, { persist: true });
      return true;
    }
    // Empty addresses may still carry activityError when history JSON is missing. A zero balance and
    // zero tx count means unused — throwing here used to freeze changeIndex at 0 after import.
    if (snap.activityError) {
      const emptyBalance = snap.balance == null || snap.balance === 0n || snap.balance === 0 || snap.balance === "0";
      const emptyTxs = !Number.isInteger(snap.txCount) || snap.txCount === 0;
      if (!(emptyBalance && emptyTxs)) throw new Error(snap.activityError);
    }
    return false;
  }
  async function defaultReceiveAddress(item) {
    if (!item) return "";
    if (item.kind !== "derived" || !vault.status.unlocked) return item.address || "";
    try { return await vault.address(0, 0, item.account ?? 0); }
    catch { return item.address || ""; }
  }
  function paintReceiveChrome(item, { temporary = false, source = null, scanning = false } = {}) {
    const canRotate = item?.kind === "derived" && vault.status.unlocked;
    const hintKey = source === "scan"
      ? "receive.tempHintScan"
      : source === "pick"
        ? "receive.tempHintPick"
        : "receive.tempHintLocal";
    q("recvTools").hidden = !canRotate;
    q("recvTempHint").hidden = !temporary || scanning;
    if (temporary && !scanning) {
      q("recvTempHint").textContent = t(hintKey);
      q("recvTempHint").setAttribute("data-i18n", hintKey);
    }
    q("recvScanHint").hidden = !scanning;
    q("newRecv").disabled = scanning;
    q("newRecvScan").disabled = scanning;
    q("pickRecv").disabled = scanning;
    q("newRecvScan").classList.toggle("is-loading", scanning);
    q("newRecvScan").setAttribute("aria-busy", scanning ? "true" : "false");
  }
  async function listKnownReceiveAddresses(item) {
    if (!item) return [];
    if (item.kind !== "derived") {
      return item.address ? [{ index: null, address: item.address, tags: ["default"] }] : [];
    }
    if (!vault.status.unlocked || !vault.address) return [];
    const account = item.account ?? 0;
    const used = await localUsedReceiveAddresses(item.id);
    const end = Math.max(0, item.receiveIndex || 0, state.tempReceiveIndex || 0);
    const byAddress = new Map();
    for (let index = 0; index <= end; index += 1) {
      try {
        const address = await vault.address(0, index, account);
        const tags = [];
        if (index === 0) tags.push("default");
        if (used.has(address)) tags.push("used");
        byAddress.set(address, { branch: 0, index, address, tags });
      } catch { /* Skip a path that cannot be derived. */ }
    }
    for (const address of used) {
      if (byAddress.has(address)) continue;
      try {
        const path = await pathForDerivedAddress(item, address, end + 20);
        if (!path || path.branch !== 0) continue;
        const tags = [];
        if (path.index === 0) tags.push("default");
        tags.push("used");
        byAddress.set(address, { branch: 0, index: path.index, address, tags });
      } catch { /* Keep going if one used address cannot be remapped. */ }
    }
    return [...byAddress.values()].sort((a, b) => (a.index ?? 1e9) - (b.index ?? 1e9));
  }
  function addressRowTitle(row) {
    if (row.branch === 1 && Number.isInteger(row.index)) return t("structure.changeIndex", { n: row.index });
    if (row.branch === 0 && Number.isInteger(row.index)) return t("structure.receiveIndex", { n: row.index });
    if (Number.isInteger(row.index)) return t("addresses.tag.index", { n: row.index });
    return t("addresses.tag.default");
  }
  function addressTagLabel(tag) {
    if (tag === "default") return t("addresses.tag.default");
    if (tag === "used") return t("addresses.tag.used");
    if (tag === "change") return t("addresses.tag.change");
    return tag;
  }
  function renderReceiveAddressRows(listEl, rows, { onSelect = null, showCopy = true } = {}) {
    listEl.replaceChildren();
    for (const row of rows) {
      const card = document.createElement("div");
      card.className = "addr-row";
      const main = document.createElement(onSelect ? "button" : "div");
      if (onSelect) {
        main.type = "button";
        main.className = "addr-row-main";
        main.addEventListener("click", () => onSelect(row));
      } else {
        main.className = "addr-row-main";
      }
      const title = document.createElement("b");
      title.textContent = addressRowTitle(row);
      const addr = document.createElement("small");
      addr.textContent = row.address;
      const tags = document.createElement("div");
      tags.className = "addr-row-tags";
      for (const tag of row.tags || []) {
        const chip = document.createElement("span");
        chip.className = `addr-tag${tag === "used" || tag === "change" ? " used" : ""}`;
        chip.textContent = addressTagLabel(tag);
        tags.append(chip);
      }
      main.append(title, addr, tags);
      card.append(main);
      if (showCopy) {
        const copy = document.createElement("button");
        copy.type = "button";
        copy.className = "icon";
        copy.setAttribute("aria-label", t("addresses.copyAria"));
        copy.append(svgIcon("M8 8h10v10H8zM6 6h10v2H8v8H6z"));
        copy.addEventListener("click", (event) => {
          event.stopPropagation();
          copyText(row.address).then(() => toast(t("toast.addressCopied")));
        });
        card.append(copy);
      }
      listEl.append(card);
    }
  }
  async function listAccountStructure(item) {
    if (!item) return { receive: [], change: [] };
    if (item.kind !== "derived") {
      const single = item.address
        ? [{ branch: 0, index: null, address: item.address, tags: ["default"] }]
        : [];
      return { receive: single, change: [] };
    }
    if (!vault.status.unlocked || !vault.address) return { receive: [], change: [] };
    const account = item.account ?? 0;
    const used = await localUsedReceiveAddresses(item.id);
    const receiveEnd = Math.max(0, item.receiveIndex || 0, state.tempReceiveIndex || 0);
    const changeEnd = Math.max(0, item.changeIndex || 0);
    const receive = [];
    const change = [];
    for (let index = 0; index <= receiveEnd; index += 1) {
      try {
        const address = await vault.address(0, index, account);
        const tags = [];
        if (index === 0) tags.push("default");
        if (used.has(address)) tags.push("used");
        receive.push({ branch: 0, index, address, tags });
      } catch { /* Skip. */ }
    }
    for (let index = 0; index <= changeEnd; index += 1) {
      try {
        const address = await vault.address(1, index, account);
        const tags = ["change"];
        if (used.has(address)) tags.push("used");
        change.push({ branch: 1, index, address, tags });
      } catch { /* Skip. */ }
    }
    return { receive, change };
  }
  function structureTargetItem() {
    const id = state.structureAccountId;
    if (id) {
      const found = (state.book.items || []).find((item) => item.id === id);
      if (found) return found;
    }
    return currentItem();
  }
  function previewKindLabel(kind) {
    if (kind === "watch") return t("preview.kind.watch");
    if (kind === "key") return t("preview.kind.key");
    return t("preview.kind.derived");
  }
  async function paintAccountsPreview() {
    const list = q("accountsPreviewList");
    const empty = q("accountsPreviewEmpty");
    list.replaceChildren();
    // Account preview is the mnemonic HD model only. Watch-only rows live in the
    // plaintext book and are managed from the account drawer, not this overview.
    const items = (state.book.items || []).filter((item) => item.kind === "derived" || item.kind === "key");
    empty.hidden = items.length > 0;
    empty.textContent = t("preview.empty");
    for (const item of items) {
      const card = document.createElement("div");
      card.className = "addr-row preview-row";
      const main = document.createElement("button");
      main.type = "button";
      main.className = "addr-row-main";
      main.setAttribute("aria-label", t("preview.openStructureAria"));
      const title = document.createElement("b");
      title.textContent = item.name || t("account.default");
      const addr = document.createElement("small");
      addr.textContent = peekReceiveAddress(item) || item.address || "—";
      const tags = document.createElement("div");
      tags.className = "addr-row-tags";
      const kindChip = document.createElement("span");
      kindChip.className = "addr-tag";
      kindChip.textContent = previewKindLabel(item.kind);
      tags.append(kindChip);
      if (item.id === state.book.current) {
        const currentChip = document.createElement("span");
        currentChip.className = "addr-tag used";
        currentChip.textContent = t("preview.current");
        tags.append(currentChip);
      }
      main.append(title, addr, tags);
      main.addEventListener("click", () => { void openAccountStructure(item.id); });
      const chev = document.createElement("span");
      chev.className = "preview-chev";
      chev.setAttribute("aria-hidden", "true");
      chev.append(svgIcon("m9 6 6 6-6 6"));
      card.append(main, chev);
      list.append(card);
    }
  }
  async function openAccountsPreview() {
    if (watchAccountSelected()) return;
    show("screen-accounts-preview");
    await paintAccountsPreview();
  }
  async function paintAccountStructure() {
    const item = structureTargetItem();
    const receiveList = q("structureReceiveList");
    const changeList = q("structureChangeList");
    const receiveEmpty = q("structureReceiveEmpty");
    const changeEmpty = q("structureChangeEmpty");
    const error = q("structureError");
    const accountName = q("structureAccountName");
    note("structureError", "");
    receiveList.replaceChildren();
    changeList.replaceChildren();
    receiveEmpty.hidden = true;
    changeEmpty.hidden = true;
    if (accountName) {
      accountName.textContent = item
        ? t("structure.accountLabel", { name: item.name || t("account.default") })
        : "";
    }
    const scanBtn = q("structureScan");
    if (!item) {
      if (scanBtn) scanBtn.hidden = true;
      receiveEmpty.hidden = false;
      receiveEmpty.textContent = t("addresses.empty");
      return;
    }
    if (item.kind !== "derived") {
      if (scanBtn) scanBtn.hidden = true;
      receiveEmpty.hidden = false;
      receiveEmpty.textContent = t("structure.watchOnly");
      if (item.address) {
        renderReceiveAddressRows(receiveList, [{
          branch: 0, index: null, address: item.address, tags: ["default"],
        }], { showCopy: true });
        receiveEmpty.hidden = true;
      }
      return;
    }
    if (scanBtn) scanBtn.hidden = false;
    if (!vault.status.unlocked) {
      receiveEmpty.hidden = false;
      receiveEmpty.textContent = t("structure.unlockRequired");
      return;
    }
    const { receive, change } = await listAccountStructure(item);
    if (!receive.length) {
      receiveEmpty.hidden = false;
      receiveEmpty.textContent = t("structure.receiveEmpty");
    } else {
      renderReceiveAddressRows(receiveList, receive, { showCopy: true });
    }
    if (!change.length) {
      changeEmpty.hidden = false;
      changeEmpty.textContent = t("structure.changeEmpty");
    } else {
      renderReceiveAddressRows(changeList, change, { showCopy: true });
    }
    error.textContent = "";
  }
  async function openAccountStructure(accountId) {
    state.structureAccountId = accountId || currentItem()?.id || "";
    show("screen-structure");
    setStructureScanning(false);
    await paintAccountStructure();
  }
  function setStructureScanning(on) {
    const btn = q("structureScan");
    btn.disabled = on;
    btn.classList.toggle("is-loading", on);
    btn.setAttribute("aria-busy", on ? "true" : "false");
    q("structureScanHint").hidden = !on;
  }
  async function scanAccountStructure() {
    const item = structureTargetItem();
    if (!item || item.kind !== "derived" || !vault.status.unlocked) {
      toast(t("structure.unlockRequired"));
      return;
    }
    setStructureScanning(true);
    note("structureError", "");
    beginReads();
    try {
      if (state.cursorFresh[item.id]) {
        delete state.cursorFresh[item.id].receive;
        delete state.cursorFresh[item.id].change;
      }
      await refreshIndexes(item, { chains: ["receive", "change"] });
      if (reads.signal.aborted) return;
      await paintAccountStructure();
    } catch (error) {
      if (error?.name === "AbortError") return;
      note("structureError", error instanceof Error ? speak(error) : t("error.queryFailed"));
    } finally {
      setStructureScanning(false);
    }
  }
  async function openAddressManager() {
    if (watchAccountSelected()) return;
    const item = currentItem();
    show("screen-addresses");
    const list = q("addressManageList");
    const empty = q("addressManageEmpty");
    list.replaceChildren();
    empty.hidden = true;
    if (item?.kind === "derived" && !vault.status.unlocked) {
      empty.hidden = false;
      empty.textContent = t("addresses.unlockRequired");
      return;
    }
    const rows = await listKnownReceiveAddresses(item);
    if (!rows.length) {
      empty.hidden = false;
      empty.textContent = t("addresses.empty");
      return;
    }
    empty.hidden = true;
    renderReceiveAddressRows(list, rows, { showCopy: true });
  }
  async function openReceivePicker() {
    const item = currentItem();
    if (!item || item.kind !== "derived" || !vault.status.unlocked) return;
    const rows = await listKnownReceiveAddresses(item);
    const list = q("recvPickList");
    renderReceiveAddressRows(list, rows, {
      showCopy: false,
      onSelect: async (row) => {
        pickSheet(false);
        if (!row?.address || state.screen !== "screen-receive") return;
        if (Number.isInteger(row.index)) {
          state.tempReceiveIndex = row.index;
          item.receiveIndex = Math.max(item.receiveIndex || 0, row.index);
          void saveBook().catch(() => {});
        }
        await paintReceive(row.address, { temporary: true, source: "pick" });
        toast(t("toast.receivePicked"));
      },
    });
    pickSheet(true);
  }
  async function paintReceive(address, { temporary = false, source = null, scanning = false } = {}) {
    state.receiveAddress = address;
    if (!temporary) state.tempReceiveSource = null;
    else if (source) state.tempReceiveSource = source;
    fillAddress(q("recvAddr"), address);
    paintReceiveChrome(currentItem(), {
      temporary,
      source: source || state.tempReceiveSource,
      scanning,
    });
    try {
      await drawQr(q("qr-canvas"), address);
      note("qr-error", "");
    } catch {
      note("qr-error", t("qr.fail"));
    }
  }
  async function pickTemporaryReceiveIndex(item, { used } = {}) {
    const floor = Math.max(1, Number.isInteger(item.receiveIndex) ? item.receiveIndex : 0);
    const prevTemp = Number.isInteger(state.tempReceiveIndex) ? state.tempReceiveIndex : 0;
    let next = Math.max(floor, prevTemp + 1);
    const account = item.account ?? 0;
    const known = used || await localUsedReceiveAddresses(item.id);
    const limit = next + Math.max(item.gapLimit || 20, 20);
    while (next < limit) {
      const candidate = await vault.address(0, next, account);
      if (!known.has(candidate)) break;
      next += 1;
    }
    return next;
  }
  async function issueTemporaryReceive(item) {
    if (!item || item.kind !== "derived" || !vault.status.unlocked) {
      return (await defaultReceiveAddress(item)) || item?.address || "";
    }
    // Local-only: never wait on a gap scan here (that was multi-second on indexer RTT).
    // Skip addresses this install already observed as used (home/gap cache), still no network I/O.
    const next = await pickTemporaryReceiveIndex(item);
    state.tempReceiveIndex = next;
    item.receiveIndex = Math.max(item.receiveIndex || 0, next);
    const address = await vault.address(0, next, item.account ?? 0);
    void saveBook().catch(() => {});
    return address;
  }
  async function issueTemporaryReceiveFromChain(item) {
    if (!item || item.kind !== "derived" || !vault.status.unlocked) {
      return (await defaultReceiveAddress(item)) || item?.address || "";
    }
    beginReads();
    // Always hit the indexer gap scan for this explicit user action.
    if (state.cursorFresh[item.id]) delete state.cursorFresh[item.id].receive;
    await refreshIndexes(item, { chains: ["receive"] });
    if (reads.signal.aborted) throw new DOMException(t("error.queryAborted"), "AbortError");
    const account = item.account ?? 0;
    const used = await localUsedReceiveAddresses(item.id);
    let next = await pickTemporaryReceiveIndex(item, { used });
    const limit = next + Math.max(item.gapLimit || 20, 20);
    let found = false;
    while (next < limit) {
      if (reads.signal.aborted) throw new DOMException(t("error.queryAborted"), "AbortError");
      if (!(await addressWasUsed(0, next, account))) {
        found = true;
        break;
      }
      const address = await vault.address(0, next, account);
      rememberUsedReceive(item.id, address, { persist: true });
      used.add(address);
      next += 1;
    }
    await flushUsedReceivePersists(item.id);
    if (!found) throw new Error(t("receive.scanExhausted"));
    state.tempReceiveIndex = next;
    item.receiveIndex = Math.max(item.receiveIndex || 0, next);
    await saveBook();
    return vault.address(0, next, account);
  }
  q("goReceive").addEventListener("click", async () => {
    try {
      const item = currentItem();
      if (!item) return;
      // Re-entering Receive always resets to the fixed first address.
      state.tempReceiveIndex = null;
      state.tempReceiveSource = null;
      show("screen-receive");
      if (item.kind !== "derived" || !vault.status.unlocked) {
        await paintReceive(item.address || "", { temporary: false });
        return;
      }
      const address = (await defaultReceiveAddress(item)) || item.address || "";
      await paintReceive(address, { temporary: false });
    } catch (error) {
      if (error?.name === "AbortError") return;
      if (q("screen-receive").hidden) show("screen-receive");
      note("qr-error", error instanceof Error ? speak(error) : t("receive.openFail"));
    }
  });
  q("newRecv").addEventListener("click", async () => {
    try {
      const item = currentItem();
      if (!item || item.kind !== "derived" || !vault.status.unlocked) return;
      if (q("newRecvScan").classList.contains("is-loading")) return;
      const address = await issueTemporaryReceive(item);
      if (state.screen !== "screen-receive") return;
      await paintReceive(address, { temporary: true, source: "local" });
      toast(t("toast.newReceiveAddrLocal"));
    } catch (error) {
      if (error?.name === "AbortError") return;
      note("qr-error", error instanceof Error ? speak(error) : t("receive.openFail"));
    }
  });
  q("newRecvScan").addEventListener("click", async () => {
    const item = currentItem();
    if (!item || item.kind !== "derived" || !vault.status.unlocked) return;
    if (q("newRecvScan").classList.contains("is-loading")) return;
    paintReceiveChrome(item, {
      temporary: Boolean(state.tempReceiveIndex),
      source: state.tempReceiveSource,
      scanning: true,
    });
    try {
      const address = await issueTemporaryReceiveFromChain(item);
      if (reads.signal.aborted || state.screen !== "screen-receive") return;
      await paintReceive(address, { temporary: true, source: "scan" });
      toast(t("toast.newReceiveAddrScan"));
    } catch (error) {
      paintReceiveChrome(item, {
        temporary: Boolean(state.tempReceiveIndex),
        source: state.tempReceiveSource,
        scanning: false,
      });
      if (error?.name === "AbortError") return;
      note("qr-error", error instanceof Error ? speak(error) : t("receive.openFail"));
    }
  });
  q("pickRecv").addEventListener("click", async () => {
    try {
      if (q("newRecvScan").classList.contains("is-loading")) return;
      await openReceivePicker();
    } catch (error) {
      note("qr-error", error instanceof Error ? speak(error) : t("receive.openFail"));
    }
  });
  q("copySwitch").addEventListener("click", async (event) => {
    event.stopPropagation();
    const item = currentItem();
    if (item) copyText((await defaultReceiveAddress(item)) || item.address).then(() => toast(t("toast.addressCopied")));
  });
  q("copyRecv").addEventListener("click", () => copyText(state.receiveAddress || currentItem().address).then(() => toast(t("toast.addressCopied"))));
  q("copyTx").addEventListener("click", () => copyText(q("statusDetail").textContent).then(() => toast(t("toast.txidCopied"))));
  q("viewTx").addEventListener("click", () => {
    const url = q("viewTx").dataset.url;
    if (url) openExternal(url, t("toast.openLinkManual"));
  });
  q("copyTxDetail").addEventListener("click", () => copyText(q("txId").textContent).then(() => toast(t("toast.txidCopied"))));
  q("viewTxDetail").addEventListener("click", () => {
    const url = q("viewTxDetail").dataset.url;
    if (url) openExternal(url, t("toast.openLinkManual"));
  });
  q("statusHome").addEventListener("click", () => openHome());
  q("homeActivityAll").addEventListener("click", () => openActivity());
  function paintAvailLine(balance = state.balance) {
    if (balance == null) {
      q("availLine").textContent = t("home.avail.loading");
      return;
    }
    q("availLine").textContent = t("home.avail", { amount: pretty(balance) });
  }
  async function presentSend() {
    const item = currentItem();
    note("whoError", "");
    note("amtError", "");
    note("sendError", "");
    q("whoOk").hidden = true;
    // Prefer in-memory / home-cache total immediately — never block the send form on a gap rescan.
    const cached = item?.id ? readHomeCache(item.id) : null;
    if (state.balance == null && cached?.balance != null) {
      state.balance = cached.balance;
      if (Array.isArray(cached.rows)) state.rows = cached.rows;
    }
    paintAvailLine();
    resetSendActionLabels();
    markAmountQuick(state.sendMax ? 100 : null);
    syncSendCompose();
    if (state.feeNote) paintFeesReady();
    else paintFeesLoading();
    markFeeChoice(state.custom);
    paintCustomFeeEst();
    batchFlow?.syncMode();
    show("screen-send");
    try { (state.sendMode === "batch" ? q("batchList") : q("sendTo")).focus(); } catch { /* The test environment may have no focus. */ }
    void (async () => {
      if (!item?.address) return;
      // Wait for the home gap already in flight, then re-read. Opening send must not race it
      // and paint a stale total over the cursor the scan just advanced.
      await homeCoverageWork.catch(() => {});
      if (currentItem()?.id !== item.id) return;
      try {
        const snapshot = await loadWalletSnapshot(item, { refresh: false });
        if (!reads.signal.aborted && state.screen === "screen-send" && currentItem()?.id === item.id) {
          paintAvailLine(snapshot.balance);
          syncSendCompose();
        }
      } catch (error) {
        if (error?.name === "AbortError" || reads.signal.aborted) return;
        if (state.balance == null) q("availLine").textContent = t("home.avail.unavailable");
      }
    })();
    void refreshFeeMenu({ paint: true });
  }
  q("goSend").addEventListener("click", async () => {
    const item = currentItem();
    if (!item || item.kind === "watch") {
      toast(t("toast.watchNoSend"));
      return;
    }
    if (item.kind === "key") {
      toast(t("toast.keyNoSend"));
      return;
    }
    state.sendMode = "single";
    state.sendMax = false;
    await presentSend();
  });
  q("goBatch").addEventListener("click", async () => {
    const item = currentItem();
    if (!item || item.kind === "watch") {
      toast(t("toast.watchNoSend"));
      return;
    }
    if (item.kind === "key") {
      toast(t("toast.keyNoSend"));
      return;
    }
    state.sendMode = "batch";
    await presentSend();
  });
  q("sendTo").addEventListener("input", () => {
    syncSendCompose();
    rememberDraft();
  });
  q("sendTo").addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    try { q("sendAmount").focus(); } catch { /* ignore */ }
  });
  q("sendAmount").addEventListener("input", () => {
    state.sendMax = false;
    markAmountQuick(null);
    syncSendCompose();
    rememberDraft();
  });
  q("sendAmount").addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    if (!q("toConfirm").disabled) q("toConfirm").click();
  });
  function customRateValue() {
    const raw = q("customRate").value.trim();
    if (!/^\d+$/.test(raw)) return null;
    const rate = Number(raw);
    if (!Number.isInteger(rate) || rate < 1 || rate > 10000) return null;
    return rate;
  }
  function paintCustomFeeEst() {
    const el = q("customFeeEst");
    const rate = customRateValue();
    if (rate == null) {
      el.hidden = true;
      el.textContent = "";
      return;
    }
    el.hidden = false;
    el.textContent = feeEstimateLabel(rate);
  }
  function markFeeChoice(custom) {
    document.querySelectorAll(".fee").forEach((item) => {
      item.setAttribute("aria-checked", !custom && item.dataset.fee === state.fee ? "true" : "false");
    });
  }
  function selectedRate() {
    if (state.custom) {
      const rate = customRateValue();
      if (rate == null) throw new Error(t("send.customRateRange"));
      return rate;
    }
    return state.rates[state.fee];
  }
  document.querySelectorAll(".fee").forEach((button) => button.addEventListener("click", () => {
    state.fee = button.dataset.fee;
    state.custom = false;
    q("feeCustom").open = false;
    markFeeChoice(false);
    paintFeeSelected();
    rememberDraft();
  }));
  q("customFee").addEventListener("click", () => {
    if (customRateValue() != null) {
      state.custom = true;
      markFeeChoice(true);
    }
    paintCustomFeeEst();
    paintFeeSelected();
    rememberDraft();
  });
  q("customRate").addEventListener("input", () => {
    if (!q("customRate").value.trim()) {
      state.custom = false;
      markFeeChoice(false);
    } else {
      state.custom = true;
      markFeeChoice(true);
    }
    paintCustomFeeEst();
    paintFeeSelected();
    rememberDraft();
  });
  function markAmountQuick(pct) {
    document.querySelectorAll(".amt-pct").forEach((button) => {
      button.classList.toggle("is-active", pct != null && Number(button.dataset.pct) === pct);
    });
  }
  function applyAmountPercent(pct) {
    if (state.balance == null) {
      toast(t("send.balanceLoading"));
      return;
    }
    if (pct === 100) {
      state.sendMax = true;
      q("sendAmount").value = formatGrains(state.balance);
    } else {
      state.sendMax = false;
      q("sendAmount").value = formatGrains((state.balance * BigInt(pct)) / 100n);
    }
    markAmountQuick(pct);
    syncSendCompose();
    rememberDraft();
  }
  document.querySelectorAll(".amt-pct").forEach((button) => {
    button.addEventListener("click", () => {
      const pct = Number(button.dataset.pct);
      if (![25, 50, 75, 100].includes(pct)) return;
      applyAmountPercent(pct);
    });
  });
  async function loadSpendable(item) {
    if (!vault.status.unlocked) throw new Error(t("send.unlockFirst"));
    await homeCoverageWork.catch(() => {});
    if (item.kind === "derived" && vault.status.unlocked && !indexesFresh(item, ["receive", "change"])) {
      await refreshIndexes(item, { chains: ["receive", "change"] });
    }
    beginSendReads();
    const spendSettle = settleSpendLocks();
    const utxoWait = collectSendUtxos(item, { refresh: false });
    const [, , { collected }] = await Promise.all([feeWork, spendSettle, utxoWait]);
    if (collected.length > 100) throw new Error(t("send.utxoCap"));
    const spendable = typeof spendGuard.excludeLocked === "function"
      ? await spendGuard.excludeLocked(collected)
      : collected;
    if (!spendable.length) {
      if (collected.length) throw err("err.spend.pendingConflict");
      if (state.balance != null && state.balance > 0n) throw new Error(t("send.balanceNoUtxo"));
      throw new Error(t("send.noUtxo"));
    }
    await spendGuard.assertAvailable(spendable);
    return spendable;
  }
  async function reserveChangeAddress(item, forbidden) {
    let changeIndex = Number.isInteger(item.changeIndex) ? item.changeIndex : 0;
    let change = await vault.address(1, changeIndex, item.account);
    for (let step = 0; step < 40 && forbidden.has(change); step += 1) {
      changeIndex += 1;
      change = await vault.address(1, changeIndex, item.account);
    }
    if (forbidden.has(change)) throw new Error(t("send.noChangeAddr"));
    if (changeIndex !== (Number.isInteger(item.changeIndex) ? item.changeIndex : 0)) {
      item.changeIndex = changeIndex;
      await saveBook();
    }
    return { address: change, index: changeIndex };
  }
  async function prepareSendDraft() {
    const item = currentItem();
    syncSendCompose();
    const parsed = checkAddress(q("sendTo").value);
    if (!parsed.ok) {
      note("whoError", spokenAddress(parsed.error));
      q("whoOk").hidden = true;
      shake(q("sendTo"));
      show("screen-send");
      return false;
    }
    const amount = sendAmountValue();
    if (amount !== "MAX" && !/^(?:\d+|\d+\.\d{1,8})$/.test(amount)) {
      note("amtError", t("send.enterAmountOrMax"));
      shake(q("sendAmount"));
      show("screen-send");
      return false;
    }
    if (item.kind === "watch") { note("sendError", t("send.watchNoSend")); show("screen-send"); return false; }
    if (item.kind === "key") { note("sendError", t("send.keyNoSendDetail")); show("screen-send"); return false; }
    setSendActionsBusy(true);
    setSendBusy(true, "send.busy.prepare");
    try {
      const spendable = await loadSpendable(item);
      const occupied = new Set(spendable.map((utxo) => utxo.address).filter(Boolean));
      if (occupied.has(parsed.address)) throw new Error(t("send.selfPay"));
      const forbidden = new Set(occupied);
      forbidden.add(parsed.address);
      const change = await reserveChangeAddress(item, forbidden);
      state.draft = buildDraft({
        utxos: spendable,
        sourceAddress: item.address,
        sourcePath: { branch: 0, index: 0, account: item.account },
        destination: parsed.address, changeAddress: change.address, changeIndex: change.index,
        amount: sendAmountValue(),
        feeRate: selectedRate(), maxFee: "0.1",
        network: activeNetwork(),
      });
      fillAddress(q("confirmAddr"), state.draft.destination);
      q("confirmAmount").textContent = money(state.draft.payment);
      q("confirmFee").textContent = money(state.draft.fee);
      q("confirmTotal").textContent = money(BigInt(state.draft.payment) + BigInt(state.draft.fee));
      fillAddress(q("confirmChange"), state.draft.changeAddress);
      q("confirmChangeAmt").textContent = money(state.draft.change);
      note("sendError", "");
      setSendActionsBusy(false);
      return true;
    } catch (error) {
      setSendActionsBusy(false);
      if (error?.name === "AbortError") return false;
      const message = error instanceof Error ? speak(error) : t("send.draftFail");
      note("sendError", message.includes(t("send.noUtxo")) && state.balance != null && state.balance > 0n
        ? t("send.balanceNoUtxo")
        : message);
      show("screen-send");
      return false;
    } finally {
      setSendBusy(false);
    }
  }
  batchFlow = mountBatchFlow({
    q, t, state, show, toast, note, speak, shake, copyText, document,
    currentItem, money, activeNetwork, selectedRate,
    loadSpendable, reserveChangeAddress,
    vault, broadcaster, spendGuard, storage, mainnetStore,
    saveBook, cacheHomeAfterSpend, openHome, openExternal, requestSendAuth,
    syncSendCompose, setSendBusy, setSendActionsBusy, explorerTxUrl,
    rememberDraft,
  });
  q("toConfirm").addEventListener("click", async () => {
    if (state.sendMode === "batch") {
      if (!(await batchFlow.prepare())) return;
      batchFlow.showReview();
      return;
    }
    if (!(await prepareSendDraft())) return;
    show("screen-confirm");
  });
  q("sendDirect").addEventListener("click", async () => {
    if (state.sendMode === "batch") {
      if (!(await batchFlow.prepare())) return;
      if (batchFlow.needsAck()) {
        batchFlow.showReview();
        return;
      }
      await requestSendAuth({ reviewed: false });
      return;
    }
    if (!(await prepareSendDraft())) return;
    await requestSendAuth({ reviewed: false });
  });
  const SEND_AUTH_PRESETS = [5, 15, 30];
  let unlockWithGrace = false;
  function paintSendAuthOptions() {
    const remember = q("sendAuthRemember");
    const minsBox = q("sendAuthMins");
    if (!remember || !minsBox) return;
    const on = remember.checked === true;
    minsBox.hidden = !on;
    let selected = Number(minsBox.querySelector("[aria-checked='true']")?.dataset?.mins);
    if (!SEND_AUTH_PRESETS.includes(selected)) selected = 5;
    for (const button of minsBox.querySelectorAll(".send-auth-min")) {
      const preset = Number(button.dataset.preset || button.dataset.mins);
      button.dataset.mins = String(preset);
      button.disabled = false;
      button.hidden = false;
      button.textContent = t("unlock.sendAuthMin", { n: preset });
      button.setAttribute("aria-checked", preset === selected ? "true" : "false");
    }
  }
  function selectedSendAuthMinutes() {
    const raw = Number(q("sendAuthMins")?.querySelector("[aria-checked='true']")?.dataset?.mins);
    return SEND_AUTH_PRESETS.includes(raw) ? raw : 5;
  }
  /** The sheet is the last look before signing, so it always says who gets paid and how much. */
  function paintUnlockSummary() {
    const batch = state.sendMode === "batch" ? batchFlow?.planTotals() : null;
    const draft = state.draft;
    q("unlockSummary").hidden = !batch && !draft;
    q("unlockAddr").hidden = Boolean(batch);
    q("unlockTo").textContent = batch ? batch.title : t("confirm.recipient");
    q("unlockAmountLabel").textContent = batch ? t("batch.reviewPay") : t("confirm.amount");
    if (batch) {
      q("unlockAddr").replaceChildren();
      q("unlockAmount").textContent = money(batch.payment);
      q("unlockFee").textContent = money(batch.fee);
      q("unlockTotal").textContent = money(batch.debit);
      return;
    }
    if (!draft) return;
    fillAddress(q("unlockAddr"), draft.destination || "");
    q("unlockAmount").textContent = money(draft.payment);
    q("unlockFee").textContent = money(draft.fee);
    q("unlockTotal").textContent = money(BigInt(draft.payment) + BigInt(draft.fee));
  }
  function openUnlockForSend({ grace = false, error = "" } = {}) {
    unlockWithGrace = grace;
    q("unlockTitle").textContent = t(grace ? "unlock.confirmTitle" : "unlock.title");
    q("unlockPwBlock").hidden = grace;
    paintUnlockSummary();
    note("unlockError", error);
    const remember = q("sendAuthRemember");
    if (remember) remember.checked = false;
    paintSendAuthOptions();
    // Without a password, keep focus off the send button so a repeated Enter cannot confirm it.
    openSheet("screen-unlock", grace ? "closeUnlock" : "unlockPw");
  }
  async function sendGraceActive() {
    if (typeof vault.sendAuthStatus !== "function") return false;
    try { return (await vault.sendAuthStatus())?.active === true; }
    catch { return false; }
  }
  /** `reviewed` means a review page already showed the recipient, amount, and fee. */
  async function requestSendAuth({ reviewed = true } = {}) {
    if (!(await sendGraceActive())) {
      openUnlockForSend();
      return;
    }
    if (reviewed) void signAndSend({ useGrace: true });
    else openUnlockForSend({ grace: true });
  }
  q("closeUnlock").addEventListener("click", () => closeSheet("screen-unlock"));
  q("sendAuthRemember")?.addEventListener("change", () => paintSendAuthOptions());
  q("sendAuthMins")?.addEventListener("click", (event) => {
    const button = event.target.closest(".send-auth-min");
    if (!button || button.disabled) return;
    for (const item of q("sendAuthMins").querySelectorAll(".send-auth-min")) {
      item.setAttribute("aria-checked", item === button ? "true" : "false");
    }
  });

  function paintBroadcast(view) {
    const status = ["broadcasting", "broadcast", "failed", "unknown"].includes(view?.status) ? view.status : "unknown";
    const rawId = typeof view?.txid === "string" ? view.txid.trim().toLowerCase() : "";
    const id = /^[0-9a-f]{64}$/.test(rawId) ? rawId : "";
    state.broadcastView = {
      status,
      txid: id,
      confirmations: Number.isInteger(view?.confirmations) && view.confirmations >= 0 ? view.confirmations : null,
      endpoint: typeof view?.endpoint === "string" ? view.endpoint : "",
      failText: id ? "" : (typeof view?.failText === "string" ? view.failText : ""),
      network: typeof view?.network === "string" ? view.network : activeNetwork(),
    };
    state.txid = id;
    q("statusState").textContent = status === "broadcasting" ? t("status.broadcasting")
      : status === "broadcast" ? t("status.sent")
        : status === "failed" ? t("status.failed")
          : t("status.unknown");
    q("statusDetail").textContent = id;
    const card = q("statusCard");
    if (card) card.hidden = !id;
    const viewTx = q("viewTx");
    const explorerUrl = explorerTxUrl(state.broadcastView.network, id);
    viewTx.hidden = !explorerUrl;
    if (explorerUrl) viewTx.dataset.url = explorerUrl;
    else delete viewTx.dataset.url;
    q("bumpConf").hidden = !id;
    q("statusOrb").classList.toggle("is-failed", status === "failed");
    if (status === "broadcasting") q("confText").textContent = t("status.notYetSent");
    else if (state.broadcastView.failText) q("confText").textContent = state.broadcastView.failText;
    else q("confText").textContent = state.broadcastView.confirmations > 0
      ? t("status.confirmCount", { n: state.broadcastView.confirmations })
      : t("status.pendingConfirm");
  }

  async function signAndSend({ password, useGrace = false, rememberMins = 0 } = {}) {
    if (state.busy) return;
    const batching = state.sendMode === "batch" && state.batchPlan;
    if (!state.draft && !batching) throw new Error(t("send.noDraft"));
    state.busy = true;
    q("confirmSend").disabled = true;
    q("signBtn").disabled = true;
    let overlayShown = false;
    try {
      if (!useGrace && (password == null || password === "")) {
        openUnlockForSend();
        return;
      }
      setSendBusy(true, "send.busy.sign");
      overlayShown = true;
      if (!useGrace) {
        await ensureUnlockedWithPassword(password);
        state.password = password;
      }
      if (batching) {
        closeSheet("screen-unlock", { restoreFocus: false });
        await batchFlow.broadcast({
          password: useGrace ? "" : password,
          useGrace,
          rememberMins: useGrace ? 0 : rememberMins,
        });
        return;
      }
      await spendGuard.assertAvailable(state.draft.inputs);
      closeSheet("screen-unlock", { restoreFocus: false });
      setSendBusy(true, "send.busy.broadcast");
      paintBroadcast({ status: "broadcasting" });
      show("screen-status");
      const signed = await vault.signTransaction(
        state.draft,
        useGrace ? "" : password,
        { rememberMins: useGrace ? 0 : rememberMins },
      );
      const record = await broadcaster.submit({ draft: state.draft, signed, confirmedTxid: signed.txid });
      state.txid = record.txid;
      const spent = currentItem();
      if (record.status === "failed"
        || (record.status === "broadcast" && Number(record.confirmations) > 0)) {
        await spendGuard.releaseTxid(record.txid);
      } else if (record.status === "unknown" || record.status === "broadcast") {
        await spendGuard.pin(state.draft.inputs, { txid: record.txid, status: record.status });
      }
      if (record.status !== "failed" && spent?.kind === "derived" && Number.isInteger(state.draft.changeIndex)) {
        spent.changeIndex = Math.max(spent.changeIndex || 0, state.draft.changeIndex + 1);
        // Change UTXOs may appear after this spend — force the next review to rescan change.
        if (state.cursorFresh?.[spent.id]) delete state.cursorFresh[spent.id].change;
        try { await saveBook(); } catch { /* A failed cursor write does not block the result page. */ }
      }
      if (mainnetStore?.rememberLatest) {
        try {
          await mainnetStore.rememberLatest(state.draft.sourceAddress, record.txid, {
            payment: state.draft.payment,
            fee: state.draft.fee,
            sourceAddress: state.draft.sourceAddress,
            changeAddress: state.draft.changeAddress,
          });
        } catch { /* A failed hint index does not block the result page. */ }
      }
      if (record.status !== "failed" && spent) {
        try { await cacheHomeAfterSpend(spent, state.draft, record.txid); }
        catch { /* A failed home-cache write does not block the result page. */ }
      }
      paintBroadcast({
        status: record.status,
        txid: record.txid,
        confirmations: record.confirmations,
        endpoint: record.endpoint || "",
        network: record.network,
      });
      // Keep failed attempts' form for retry; a landed broadcast must not reopen the old payment.
      if (record.status !== "failed") clearSendCompose();
      await rememberDraft();
      clearSecrets();
    } catch (error) {
      if (useGrace && typeof vault.clearSendAuth === "function") {
        try { await vault.clearSendAuth(); } catch { /* ignore */ }
      }
      if (q("screen-status").hidden === false && q("statusDetail").textContent === "") {
        paintBroadcast({ status: "failed", failText: speak(error) });
        await rememberDraft();
      }
      const message = error instanceof Error ? error.message : "";
      const unpacked = unpackMessage(message);
      const needsUnlock = Boolean(
        unpacked?.key && /unlock|password|Password|wrongPassword/i.test(unpacked.key),
      ) || /解锁|密码/.test(speak(error)) || /解锁|密码/.test(message);
      const failText = passwordUserMessage(message, "toast.sendFailed");
      if (/^[0-9a-f]{64}$/.test(q("statusDetail").textContent) === false) {
        if (useGrace || needsUnlock || password != null) {
          openUnlockForSend({ error: failText });
          shake(q("screen-unlock"));
        } else {
          toast(failText);
          show("screen-confirm");
        }
      }
    } finally {
      if (overlayShown) setSendBusy(false);
      state.password = "";
      state.busy = false;
      q("confirmSend").disabled = false;
      q("signBtn").disabled = false;
      q("unlockPw").value = "";
    }
  }

  q("confirmSend").addEventListener("click", () => {
    void requestSendAuth();
  });
  q("signBtn").addEventListener("click", async () => {
    if (unlockWithGrace) {
      // The window may have run out while the sheet was open.
      if (await sendGraceActive()) void signAndSend({ useGrace: true });
      else openUnlockForSend();
      return;
    }
    const remember = q("sendAuthRemember")?.checked === true;
    void signAndSend({
      password: q("unlockPw").value,
      rememberMins: remember ? selectedSendAuthMinutes() : 0,
    });
  });
  q("bumpConf").addEventListener("click", async () => {
    const record = await broadcaster.refresh(state.txid);
    paintBroadcast({
      status: record.status,
      txid: state.txid,
      confirmations: record.confirmations,
      endpoint: state.broadcastView?.endpoint || "",
      network: state.broadcastView?.network,
    });
    if (record.status === "broadcast" && record.confirmations > 0) {
      await spendGuard.releaseTxid(state.txid);
    }
    if (record.status === "failed") await spendGuard.releaseTxid(state.txid);
    await rememberDraft();
  });
  q("viewSeed").addEventListener("click", () => {
    if (watchAccountSelected()) return;
    note("seedError", "");
    q("seedPw").value = "";
    q("seedGate").hidden = false;
    q("seedPanel").hidden = true;
    q("seedReveal").hidden = true;
    q("seedGrid").hidden = true;
    q("seedGrid").replaceChildren();
    state.secret = "";
    show("screen-secret");
  });
  q("seedUnlock").addEventListener("click", async () => {
    if (q("seedUnlock").dataset.busy === "1") return;
    q("seedUnlock").dataset.busy = "1";
    try {
      const password = q("seedPw").value;
      await ensureUnlockedWithPassword(password);
      const body = await vault.mnemonic(password);
      q("seedPw").value = "";
      if (!body) { note("seedError", t("seed.notMnemonic")); return; }
      state.secret = body;
      note("seedError", "");
      q("seedGate").hidden = true;
      q("seedPanel").hidden = false;
      renderWords("seedGrid", body.split(" "), true);
      q("seedReveal").hidden = false;
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      note("seedError", passwordUserMessage(message, "seed.openFail"));
      shake(q("seedPw"));
    } finally {
      q("seedUnlock").dataset.busy = "";
    }
  });
  q("seedReveal").addEventListener("click", () => {
    if (!state.secret) return;
    renderWords("seedGrid", state.secret.split(" "), false);
    q("seedReveal").hidden = true;
  });
  q("openPw").addEventListener("click", () => {
    if (watchAccountSelected()) return;
    note("pwChangeError", "");
    show("screen-pwchange");
  });
  q("openIdle").addEventListener("click", () => {
    if (watchAccountSelected()) return;
    state.idleCustomOpen = false;
    paintIdle();
    show("screen-idle");
  });
  q("openNet").addEventListener("click", () => openNetwork("screen-settings"));
  q("welcomeNet").addEventListener("click", () => openNetwork("screen-welcome"));
  q("netDot").addEventListener("click", () => {
    const from = state.screen;
    openNetwork(from === "screen-activity" || from === "screen-settings" ? from : "screen-home");
  });
  q("openPrivacy").addEventListener("click", () => show("screen-privacy"));
  q("openDonate").addEventListener("click", () => {
    paintDonateScreen();
    show("screen-donate");
  });
  function openExternal(url, failToast) {
    try {
      if (globalThis.chrome?.tabs?.create) {
        chrome.tabs.create({ url });
        return;
      }
    } catch { /* Outside the extension, fall through to the open below. */ }
    try {
      globalThis.open(url, "_blank", "noopener,noreferrer");
    } catch {
      toast(failToast || t("toast.openLinkManual"));
    }
  }
  q("openSite").addEventListener("click", () => {
    openExternal("https://pearla.net", t("toast.openSiteManual"));
  });
  q("openSource").addEventListener("click", () => {
    openExternal("https://github.com/RayMingyuan/pearl-wallet-extends", t("toast.openSourceManual"));
  });
  q("checkUpdate").addEventListener("click", () => {
    void checkForExtensionUpdate();
  });
  q("reloadForUpdate").addEventListener("click", () => {
    try {
      globalThis.chrome?.runtime?.reload?.();
    } catch {
      toast(t("update.checkFailed"));
    }
  });
  installUpdateListeners();
  q("copyDonate").addEventListener("click", async () => {
    if (!donationConfigured()) {
      toast(t("toast.donateNotConfigured"));
      return;
    }
    try {
      await copyText(DONATION_ADDRESS.trim());
      toast(t("toast.donateCopied"));
    } catch {
      toast(t("toast.copyFailManual"));
    }
  });
  q("openRename").addEventListener("click", () => show("screen-rename"));
  q("openAddresses").addEventListener("click", () => { void openAddressManager(); });
  q("openAccountsPreview").addEventListener("click", () => { void openAccountsPreview(); });
  q("structureScan").addEventListener("click", () => { void scanAccountStructure(); });
  q("netPresetList").addEventListener("click", async (event) => {
    const button = event.target.closest("[data-profile]");
    if (!button || button.dataset.busy === "1") return;
    const profile = button.dataset.profile;
    if (profile !== "mainnet" && profile !== "testnet") return;
    button.dataset.busy = "1";
    try {
      state.netCustomOpen = false;
      await commitNetworkDraft({
        networkId: profile === "testnet" ? NETWORK_TESTNET : NETWORK_MAINNET,
        indexerMode: "default",
      });
    } catch (error) {
      note("netError", error instanceof Error ? speak(error) : t("net.failSwitch"));
    } finally {
      button.dataset.busy = "";
    }
  });
  q("netCustomSummary").addEventListener("click", async () => {
    if (state.networkPrefs.indexerMode !== "custom") return;
    if (activeNetProfile() === "custom") {
      state.netCustomOpen = true;
      state.netDraft = { ...state.networkPrefs };
      paintNetworkScreen();
      rememberDraft();
      return;
    }
    try {
      await commitNetworkDraft({ ...state.networkPrefs, indexerMode: "custom" });
    } catch (error) {
      note("netError", error instanceof Error ? speak(error) : t("net.failSwitch"));
    }
  });
  q("netCustomToggle").addEventListener("click", () => {
    state.netCustomOpen = !state.netCustomOpen;
    if (state.netCustomOpen) {
      state.netDraft = {
        networkId: state.networkPrefs.networkId || NETWORK_MAINNET,
        indexerMode: "custom",
        scheme: state.networkPrefs.indexerMode === "custom" ? (state.networkPrefs.scheme || "https") : "https",
        host: state.networkPrefs.indexerMode === "custom" ? (state.networkPrefs.host || "") : "",
        port: state.networkPrefs.indexerMode === "custom" ? (state.networkPrefs.port || "") : "",
      };
    }
    paintNetworkScreen();
    rememberDraft();
  });
  q("netCustomChainChoices").addEventListener("click", (event) => {
    const button = event.target.closest("[data-net]");
    if (!button) return;
    state.netDraft = {
      ...(state.netDraft || state.networkPrefs),
      networkId: button.dataset.net,
      indexerMode: "custom",
    };
    paintNetworkScreen();
    rememberDraft();
  });
  q("netSchemeChoices").addEventListener("click", (event) => {
    const button = event.target.closest("[data-scheme]");
    if (!button) return;
    state.netDraft = {
      ...(state.netDraft || state.networkPrefs),
      scheme: button.dataset.scheme,
      indexerMode: "custom",
    };
    paintNetworkScreen();
    rememberDraft();
  });
  q("netHost").addEventListener("input", () => rememberDraft());
  q("netPort").addEventListener("input", () => rememberDraft());
  q("saveNetwork").addEventListener("click", async () => {
    if (q("saveNetwork").dataset.busy === "1") return;
    q("saveNetwork").dataset.busy = "1";
    try {
      const draft = {
        ...(state.netDraft || state.networkPrefs),
        indexerMode: "custom",
        host: q("netHost").value.trim(),
        port: q("netPort").value.trim(),
      };
      state.netCustomOpen = false;
      await commitNetworkDraft(draft);
    } catch (error) {
      note("netError", error instanceof Error ? speak(error) : t("net.failSave"));
    } finally {
      q("saveNetwork").dataset.busy = "";
    }
  });
  q("idlePresetList").addEventListener("click", async (event) => {
    const button = event.target.closest("[data-idle]");
    if (!button || button.dataset.busy === "1") return;
    button.dataset.busy = "1";
    try {
      await commitIdleMinutes(Number(button.dataset.idle));
    } catch (error) {
      note("idleError", error instanceof Error ? speak(error) : t("net.failSave"));
    } finally {
      button.dataset.busy = "";
    }
  });
  q("idleCustomSummary").addEventListener("click", () => {
    if (isIdlePreset(state.idleMin)) return;
    state.idleCustomOpen = true;
    paintIdle();
  });
  q("idleCustomToggle").addEventListener("click", () => {
    state.idleCustomOpen = !state.idleCustomOpen;
    paintIdle();
  });
  q("saveIdleCustom").addEventListener("click", async () => {
    if (q("saveIdleCustom").dataset.busy === "1") return;
    q("saveIdleCustom").dataset.busy = "1";
    try {
      const raw = q("idleCustomMin").value.trim();
      const min = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isInteger(min)) {
        throw new Error(t("idle.rangeError", { min: IDLE_MIN_LIMIT.min, max: IDLE_MIN_LIMIT.max }));
      }
      await commitIdleMinutes(min);
    } catch (error) {
      note("idleError", error instanceof Error ? speak(error) : t("net.failSave"));
    } finally {
      q("saveIdleCustom").dataset.busy = "";
    }
  });
  q("lockNow").addEventListener("click", async () => {
    clearSecrets();
    // Auto-lock keeps the password-free window. An explicit lock ends it, so the seed is wiped too.
    if (typeof vault.clearSendAuth === "function") {
      try { await vault.clearSendAuth(); } catch { /* Lock anyway. */ }
    }
    vault.lock();
    setLockHint("");
    show("screen-lock");
  });
  function closeRemoveSheet() {
    closeSheet("screen-remove");
    q("removePw").value = "";
    note("removeError", "");
  }
  q("removeVault").addEventListener("click", () => {
    if (watchAccountSelected()) return;
    closeRemoveSheet();
    openSheet("screen-remove", "removePw");
  });
  q("closeRemove").addEventListener("click", closeRemoveSheet);
  q("cancelRemove").addEventListener("click", closeRemoveSheet);
  q("confirmRemove").addEventListener("click", async () => {
    if (q("confirmRemove").dataset.busy === "1") return;
    const password = q("removePw").value;
    if (!password) {
      note("removeError", t("settings.removeNeedPassword"));
      shake(q("removePw"));
      return;
    }
    q("confirmRemove").dataset.busy = "1";
    try {
      await ensureUnlockedWithPassword(password);
      await vault.remove(password);
      state.book = { current: "d0", items: [] };
      await saveBook();
      closeRemoveSheet();
      show("screen-welcome");
      toast(t("toast.vaultRemoved"));
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      note("removeError", passwordUserMessage(message, "settings.removeNeedPassword"));
      shake(q("removePw"));
    } finally {
      q("confirmRemove").dataset.busy = "";
    }
  });
  q("lockUnlock").addEventListener("click", async () => {
    if (q("lockUnlock").dataset.busy === "1") return;
    q("lockUnlock").dataset.busy = "1";
    try {
      const password = q("lockPw").value;
      if (!vault.status.unlocked) await vault.unlock(password);
      note("lockError", "");
      await syncBookFromVault();
      await persistBookIfDrifted(password);
      q("lockPw").value = "";
      state.password = "";
      await resumeDraftOrHome();
    } catch (error) {
      if (error instanceof Error && vaultAlreadyUnlocked(error)) {
        note("lockError", "");
        q("lockPw").value = "";
        state.password = "";
        await syncBookFromVault();
        await resumeDraftOrHome();
        return;
      }
      const message = error instanceof Error ? error.message : "";
      note("lockError", passwordUserMessage(message, "seed.openFail"));
      shake(q("lockCard"));
    } finally {
      q("lockUnlock").dataset.busy = "";
    }
  });
  q("changePw").addEventListener("click", async () => {
    const current = q("oldPw").value;
    const next = q("newPw").value;
    const again = q("newPw2").value;
    if (next.length < MIN_PASSWORD_LENGTH) {
      note("pwChangeError", t("pwchange.newTooShort", { min: MIN_PASSWORD_LENGTH }));
      shake(q("newPw"));
      return;
    }
    if (isShortUniformPassword(next)) {
      note("pwChangeError", t("password.uniformShort", { min: UNIFORM_PASSWORD_MIN_LENGTH }));
      shake(q("newPw"));
      return;
    }
    if (next !== again) { note("pwChangeError", t("pwchange.mismatch")); shake(q("newPw2")); return; }
    if (next === current) { note("pwChangeError", t("pwchange.sameAsCurrent")); shake(q("newPw")); return; }
    try {
      await vault.changePassword(current, next);
      note("pwChangeError", "");
      clearSecrets();
      toast(t("toast.passwordUpdated"));
      show("screen-settings");
    } catch (error) {
      note("pwChangeError", error instanceof Error ? speak(error) : t("pwchange.fail"));
      shake(q("oldPw"));
    }
  });
  async function finishWatch(password) {
    const parsed = checkAddress(state.pendingWatch);
    if (!parsed.ok) throw new Error(spokenAddress(parsed.error));
    const id = `w${Date.now()}`;
    state.book.items.push({ id, name: t("account.watchAddress"), kind: "watch", address: parsed.address });
    state.book.current = id;
    await saveBook(password);
    state.pendingWatch = "";
    q("watchInput").value = "";
    await openHome();
  }
  q("saveWatch").addEventListener("click", async () => {
    if (q("saveWatch").dataset.busy === "1") return;
    const parsed = checkAddress(q("watchInput").value);
    if (!parsed.ok) { note("watchError", spokenAddress(parsed.error)); return; }
    state.pendingWatch = parsed.address;
    // Watch-only rows live in prlAccountBook only — never require the vault password.
    q("saveWatch").dataset.busy = "1";
    try {
      note("watchError", "");
      await finishWatch();
    } catch (error) {
      note("watchError", error instanceof Error ? speak(error) : t("toast.addFailed"));
    } finally {
      q("saveWatch").dataset.busy = "";
    }
  });
  q("watchInput").addEventListener("input", () => {
    const value = q("watchInput").value.trim();
    if (!value) { note("watchError", ""); rememberDraft(); return; }
    const parsed = checkAddress(value);
    note("watchError", parsed.ok ? "" : spokenAddress(parsed.error));
    rememberDraft();
  });
  document.querySelectorAll("#bottomNav button").forEach((button) => button.addEventListener("click", () => {
    if (button.dataset.tab === "screen-home") openHome();
    else if (button.dataset.tab === "screen-activity") openActivity();
    else show(button.dataset.tab);
  }));
  q("hideBalance").addEventListener("click", () => { state.hidden = !state.hidden; paintBalance(); });
  document.addEventListener("keydown", (event) => {
    // A field that handled Enter itself (address, amount) must not also press the primary button.
    if (event.defaultPrevented) return;
    if (event.key !== "Enter" || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey || event.isComposing) return;
    const target = event.target;
    if (!target || typeof target.closest !== "function") return;
    const tag = target.tagName;
    if (tag === "TEXTAREA" || tag === "BUTTON" || tag === "A" || tag === "SUMMARY") return;
    const screen = target.closest(".screen, .sheet-screen");
    if (!screen || screen.hidden) return;
    const button = screen.querySelector(".btn.primary");
    if (!button || button.disabled) return;
    event.preventDefault();
    button.click();
  });
  if (typeof vault.subscribe === "function") {
    vault.subscribe((event) => {
      if (event !== "lock") return;
      stopReads();
      clearSecrets();
      clearCursorFresh();
      clearHomeCache();
      state.balance = null;
      state.rows = [];
      state.activityError = "";
      state.pearlUsd = null;
      state.priceStatus = "idle";
      const quiet = ["screen-status", "screen-welcome", "screen-done", "screen-lock", "screen-password", "screen-notice", "screen-mnemonic", "screen-verify", "screen-import", "screen-import-entry"];
      if (quiet.includes(state.screen)) return;
      setLockHint("");
      show("screen-lock");
    });
  }
  // Closing the popup destroys the page. Hand the unfinished form to the offscreen document first, and leave locking to the idle timer.
  // Otherwise coming back from copying an address or mnemonic drops straight to the home screen.
  if (globalThis.chrome?.runtime?.id && typeof globalThis.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "hidden") return;
      rememberDraft();
      stopReads();
    });
    globalThis.addEventListener("pagehide", () => {
      rememberDraft();
      stopReads();
    });
  }

  function collectDraft() {
    const screen = state.screen;
    if (screen === "screen-send" || screen === "screen-confirm" || screen === "screen-batch-review") {
      return {
        v: 1,
        at: Date.now(),
        screen: "screen-send",
        flow: "send",
        sendTo: q("sendTo").value,
        sendAmount: q("sendAmount").value,
        sendMax: state.sendMax === true,
        sendMode: state.sendMode === "batch" ? "batch" : "single",
        batchList: q("batchList").value,
        batchEach: q("batchEach").value,
        batchSplit: q("batchSplit").value,
        batchMerge: q("batchMerge").checked === true,
        batchAmountMode: q("batchModeFixed").getAttribute("aria-selected") === "true"
          ? "fixed"
          : q("batchModeSplit").getAttribute("aria-selected") === "true" ? "split" : "regular",
        fee: state.fee,
        custom: state.custom === true,
        customRate: q("customRate").value,
      };
    }
    if (screen === "screen-batch-result" && state.batchResult) {
      return { v: 1, at: Date.now(), screen, flow: "batch-result" };
    }
    if (screen === "screen-status" && state.broadcastView) {
      const view = state.broadcastView;
      return {
        v: 1, at: Date.now(), screen, flow: "status", status: view.status, txid: view.txid,
        confirmations: view.confirmations, endpoint: view.endpoint, failText: view.failText, network: view.network,
      };
    }
    if (screen === "screen-tx" && state.txView?.txid) {
      const view = state.txView;
      return {
        v: 1, at: Date.now(), screen, flow: "tx", txid: view.txid, direction: view.direction,
        amount: view.amount, time: view.time, confirmations: view.confirmations, back: view.back, network: view.network,
      };
    }
    if (screen === "screen-network" && state.netCustomOpen) {
      const draft = state.netDraft || {};
      return {
        v: 1, at: Date.now(), screen, flow: "network",
        networkId: draft.networkId, scheme: draft.scheme,
        host: q("netHost").value, port: q("netPort").value,
      };
    }
    if (screen === "screen-secret") return { v: 1, at: Date.now(), screen, flow: "secret" };
    if (screen === "screen-pwchange") return { v: 1, at: Date.now(), screen, flow: "pwchange" };
    const setup = screen === "screen-password" || screen === "screen-notice" || screen === "screen-mnemonic"
      || screen === "screen-verify" || screen === "screen-import" || screen === "screen-import-entry"
      || screen === "screen-watch";
    if (!setup) return null;
    const vaultReady = vault.status?.exists === true;
    const keepMnemonic = !vaultReady && (screen === "screen-mnemonic" || screen === "screen-verify");
    return {
      v: 1,
      at: Date.now(),
      screen,
      flow: state.flow === "import" || state.flow === "watch" || state.flow === "create" ? state.flow : "create",
      password: vaultReady ? "" : (state.password || ""),
      mnemonic: keepMnemonic ? state.mnemonic : "",
      mnemonicWords: state.mnemonicWords === 24 ? 24 : 12,
      wordsRevealed: keepMnemonic && q("wordGrid").hidden === false,
      ackRisk: q("ackRisk").checked === true,
      ackHand: q("ackHand").checked === true,
      importKind: q("importKind").value === "hex" ? "hex" : "mnemonic",
      importText: vaultReady ? "" : q("importText").value,
      pw1: vaultReady ? "" : q("pw1").value,
      pw2: vaultReady ? "" : q("pw2").value,
      watchInput: q("watchInput").value,
    };
  }
  function rememberDraft() {
    if (!captureDraft) return Promise.resolve();
    const payload = collectDraft();
    const forget = !payload && (DRAFT_FORGET.has(state.screen) || (state.screen === "screen-network" && !state.netCustomOpen));
    if (!payload && !forget) return draftWrite;
    if (payload && typeof storage.setPopupDraft !== "function") return draftWrite;
    if (!payload && typeof storage.clearPopupDraft !== "function") return draftWrite;
    draftWrite = draftWrite.then(() => (
      payload ? storage.setPopupDraft(payload) : storage.clearPopupDraft()
    )).catch(() => {});
    return draftWrite;
  }
  function forgetDraft() {
    if (typeof storage.clearPopupDraft !== "function") return Promise.resolve();
    draftWrite = draftWrite.then(() => storage.clearPopupDraft()).catch(() => {});
    return draftWrite;
  }
  function canResumeSend() {
    const item = currentItem();
    return !!item && item.kind !== "watch" && item.kind !== "key";
  }
  async function applySendDraft(draft) {
    state.sendMode = draft.sendMode === "batch" ? "batch" : "single";
    batchFlow?.restoreComposer({
      amountMode: draft.batchAmountMode,
      list: draft.batchList || "",
      each: draft.batchEach || "",
      split: draft.batchSplit || "",
      merge: draft.batchMerge === true,
    });
    q("sendTo").value = draft.sendTo || "";
    q("sendAmount").value = draft.sendAmount || "";
    q("customRate").value = draft.customRate || "";
    state.fee = draft.fee === "slow" || draft.fee === "standard" ? draft.fee : "fast";
    state.custom = draft.custom === true;
    state.sendMax = draft.sendMax === true;
    if (q("feeCustom")) q("feeCustom").open = state.custom;
    await presentSend();
  }
  function applySetupDraft(draft) {
    state.flow = draft.flow === "import" || draft.flow === "watch" ? draft.flow : "create";
    state.password = draft.password || "";
    state.mnemonic = draft.mnemonic || "";
    state.mnemonicWords = draft.mnemonicWords === 24 ? 24 : 12;
    q("pw1").value = draft.pw1 || "";
    q("pw2").value = draft.pw2 || "";
    q("ackRisk").checked = draft.ackRisk === true;
    q("ackHand").checked = draft.ackHand === true;
    if (draft.screen === "screen-import" || draft.screen === "screen-import-entry" || draft.screen === "screen-password") {
      paintImportKind(draft.importKind === "hex" ? "hex" : "mnemonic");
    }
    q("importText").value = draft.importText || "";
    q("watchInput").value = draft.watchInput || "";
    paintPasswordStrength();
    paintMnemonicLength();
    if ((draft.screen === "screen-mnemonic" || draft.screen === "screen-verify") && !state.mnemonic) {
      show("screen-notice");
      return;
    }
    if (draft.screen === "screen-mnemonic" || draft.screen === "screen-verify") {
      if (draft.wordsRevealed || draft.screen === "screen-verify") {
        renderWords("wordGrid", state.mnemonic.split(" "), false);
        q("revealWords").hidden = true;
        q("copyWords").disabled = false;
      } else {
        q("wordGrid").replaceChildren();
        q("wordGrid").hidden = true;
        q("revealWords").hidden = false;
        q("copyWords").disabled = true;
      }
      note("wordError", "");
      if (draft.screen === "screen-verify") {
        paintVerifyScreen();
        return;
      }
    }
    if (draft.screen === "screen-import-entry") q("importSeg").hidden = false;
    show(draft.screen);
  }
  function applyPageDraft(draft) {
    if (draft.flow === "status") {
      paintBroadcast(draft);
      show("screen-status");
      return;
    }
    if (draft.flow === "tx") {
      const [row] = presentActivity([{
        txid: draft.txid,
        direction: draft.direction,
        amount: BigInt(draft.amount || "0"),
        time: draft.time,
        confirmations: draft.confirmations,
      }]);
      openTx(row, draft.back, draft.network);
      return;
    }
    if (draft.flow === "network") {
      state.netCustomOpen = true;
      state.netDraft = {
        networkId: draft.networkId,
        indexerMode: "custom",
        scheme: draft.scheme,
        host: draft.host,
        port: draft.port,
      };
      paintNetworkScreen();
      show("screen-network");
      return;
    }
    if (draft.flow === "secret" || draft.flow === "pwchange") {
      if (watchAccountSelected()) {
        show("screen-settings");
        return;
      }
    }
    if (draft.flow === "secret") {
      state.secret = "";
      q("seedPw").value = "";
      q("seedGate").hidden = false;
      q("seedPanel").hidden = true;
      q("seedReveal").hidden = true;
      q("seedGrid").hidden = true;
      q("seedGrid").replaceChildren();
      note("seedError", "");
      show("screen-secret");
      return;
    }
    q("oldPw").value = "";
    q("newPw").value = "";
    q("newPw2").value = "";
    note("pwChangeError", "");
    show("screen-pwchange");
  }
  async function restorePopupDraft(draft, present) {
    if (!draft) return false;
    if (draft.flow === "send") {
      if (!present || !canResumeSend()) {
        await forgetDraft();
        return false;
      }
      if (!vault.status.unlocked) {
        show("screen-lock");
        return true;
      }
      await applySendDraft(draft);
      return true;
    }
    if (draft.flow === "status" || draft.flow === "tx" || draft.flow === "batch-result") {
      if (!present) {
        await forgetDraft();
        return false;
      }
      // The broadcast status page only has a public txid. These two show recipients and amounts.
      if (draft.flow !== "status" && !vault.status.unlocked) {
        show("screen-lock");
        return true;
      }
      if (draft.flow === "batch-result") {
        const restored = await batchFlow?.restoreResult?.();
        if (restored) return true;
        await forgetDraft();
        return false;
      }
      applyPageDraft(draft);
      return true;
    }
    if (draft.flow === "network" || draft.flow === "secret" || draft.flow === "pwchange") {
      if (!present) {
        await forgetDraft();
        return false;
      }
      if (!vault.status.unlocked) {
        show("screen-lock");
        return true;
      }
      applyPageDraft(draft);
      return true;
    }
    if (draft.screen === "screen-watch") {
      q("watchInput").value = draft.watchInput || "";
      show("screen-watch");
      return true;
    }
    if (present) {
      await forgetDraft();
      return false;
    }
    applySetupDraft(draft);
    return true;
  }
  async function resumeDraftOrHome() {
    let raw = null;
    try {
      if (typeof storage.getPopupDraft === "function") raw = await storage.getPopupDraft();
    } catch { raw = null; }
    const draft = sanitizePopupDraft(raw);
    if (draft?.flow === "send" && vault.status.unlocked && canResumeSend()) {
      await applySendDraft(draft);
      return;
    }
    if (draft?.flow === "batch-result" && vault.status.unlocked) {
      const restored = await batchFlow?.restoreResult?.();
      if (restored) return;
    }
    if (draft && vault.status.unlocked && (draft.flow === "status" || draft.flow === "tx" || draft.flow === "network" || draft.flow === "secret" || draft.flow === "pwchange")) {
      applyPageDraft(draft);
      return;
    }
    await openHome();
  }

  const ready = (async () => {
  try {
    if (storage.getLocale) {
      const savedLocale = await storage.getLocale();
      if (savedLocale) setLocale(normalizeLocale(savedLocale));
      else setLocale(DEFAULT_LOCALE);
    } else setLocale(DEFAULT_LOCALE);
    paintLocaleChrome();
  } catch {
    setLocale(DEFAULT_LOCALE);
    paintLocaleChrome();
  }
    paintAppVersion();
    await loadPendingUpdate();
    paintUpdateBanner();
    try {
      await vault.init();
    } catch (error) {
      if (vault.status.exists) {
        q("boot-state").hidden = true;
        setLockHint(t("lock.hint.vaultReadFailed"));
        note("lockError", speak(error));
        show("screen-lock");
        return;
      }
      throw error;
    }
    await loadBook();
    paintNetChrome();
    await primeHomeBeforeUnlock();
    let rawDraft = null;
    try {
      if (typeof storage.getPopupDraft === "function") rawDraft = await storage.getPopupDraft();
    } catch { rawDraft = null; }
    const savedDraft = sanitizePopupDraft(rawDraft);
    if (rawDraft && !savedDraft) await forgetDraft();
    q("boot-state").hidden = true;
    let present = vault.status.exists;
    if (!present) {
      await new Promise((resolve) => setTimeout(resolve, 80));
      present = (await storage.getVault()) != null;
    }
    captureDraft = true;
    if (await restorePopupDraft(savedDraft, present)) return;
    if (present) show(vault.status.unlocked ? "screen-home" : "screen-lock");
    else if (currentItem()) show("screen-home");
    else show("screen-welcome");
    if ((vault.status.unlocked || !present) && currentItem()) await openHome();
  })();
  return { ready, state };
}

export { deriveAddress, secretToSeed };
