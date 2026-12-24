import {
  batchFingerprint,
  batchResultCsv,
  formatUnpaidList,
  interpretBatchList,
  paidOverlap,
  planBatchDrafts,
  rememberPaid,
  sanitizeBatchRun,
} from "./batch.js";

const TEMPLATE = "address,amount,label\n# prl1…, 1.5, alice\n";

function shortAddr(address) {
  if (typeof address !== "string" || address.length < 18) return address || "";
  return `${address.slice(0, 8)}…${address.slice(-6)}`;
}

export function mountBatchFlow({
  q, t, state, show, toast, note, speak, shake, copyText, document,
  currentItem, money, activeNetwork, selectedRate,
  loadSpendable, reserveChangeAddress,
  vault, broadcaster, spendGuard, storage, mainnetStore,
  saveBook, cacheHomeAfterSpend, openHome,   openExternal, requestSendAuth,
  syncSendCompose, setSendBusy, setSendActionsBusy, explorerTxUrl,
  rememberDraft,
}) {
  const doc = document;
  let preview = interpretBatchList("");
  let savedRun = null;
  let amountMode = "regular";

  function el(tag, className, text) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function readPreview() {
    return interpretBatchList(q("batchList").value, {
      network: activeNetwork(),
      mode: amountMode,
      each: amountMode === "fixed" ? q("batchEach").value : "",
      split: amountMode === "split" ? q("batchSplit").value : "",
      merge: q("batchMerge").checked === true,
    });
  }

  function ready() {
    return state.sendMode === "batch" && preview.payable.length > 0 && preview.blocking.length === 0;
  }

  function issueText(issue) {
    const code = !issue.line && (issue.code === "bad-amount" || issue.code === "dust")
      ? `${issue.code}List`
      : issue.code;
    return t(`batch.issue.${code}`, { line: issue.line, ...issue.vars });
  }

  function paintIssues() {
    const list = q("batchIssues");
    list.replaceChildren();
    const dupes = preview.warnings.filter((issue) => issue.code === "duplicate");
    const items = [
      ...preview.blocking.map((issue) => ({ issue, kind: "bad" })),
      ...preview.warnings.filter((issue) => issue.code !== "duplicate").map((issue) => ({ issue, kind: "warn" })),
      ...preview.notes.map((issue) => ({ issue, kind: "note" })),
    ];
    const wrap = q("batchIssuesWrap");
    const title = q("batchIssuesTitle");
    wrap.hidden = items.length === 0;
    const blockingCount = preview.blocking.length;
    wrap.classList.toggle("is-note", blockingCount === 0);
    title.hidden = blockingCount === 0;
    title.textContent = blockingCount ? t("batch.issuesTitle", { n: blockingCount }) : "";
    const shown = items.slice(0, 4);
    for (const item of shown) {
      const key = item.kind === "note" ? `batch.note.${item.issue.code}` : null;
      const text = key ? t(key, item.issue.vars) : issueText(item.issue);
      list.append(el("li", item.kind, text));
    }
    if (items.length > shown.length) {
      list.append(el("li", "note", t("batch.moreIssues", { n: items.length - shown.length })));
    }
    const merged = q("batchMerge").checked === true;
    const callout = q("batchDupeCallout");
    callout.hidden = merged || dupes.length === 0;
    q("batchDupeText").textContent = dupes.length ? t("batch.dupeCallout", { n: dupes.length }) : "";
  }

  function paintMode() {
    for (const [id, mode] of [["batchModeRegular", "regular"], ["batchModeFixed", "fixed"], ["batchModeSplit", "split"]]) {
      q(id).setAttribute("aria-selected", amountMode === mode ? "true" : "false");
    }
    q("batchFixedField").hidden = amountMode !== "fixed";
    q("batchSplitField").hidden = amountMode !== "split";
    const hintKey = `batch.modeHint.${amountMode}`;
    const hint = q("batchModeHint");
    hint.setAttribute("data-i18n", hintKey);
    hint.textContent = t(hintKey);
    const placeholderKey = amountMode === "regular" ? "batch.placeholder" : "batch.placeholderAddress";
    const list = q("batchList");
    list.setAttribute("data-i18n-placeholder", placeholderKey);
    list.placeholder = t(placeholderKey);
  }

  function paintSummary() {
    const summary = q("batchSummary");
    const hasText = Boolean(q("batchList").value.trim() || q("batchEach").value.trim() || q("batchSplit").value.trim());
    const hasList = Boolean(q("batchList").value.trim());
    q("batchDropHint").hidden = hasList;
    q("batchModeHint").hidden = !hasList;
    if (!hasText) {
      summary.hidden = true;
      summary.replaceChildren();
      return;
    }
    summary.hidden = false;
    summary.replaceChildren();
    const count = el("div", "batch-stat");
    count.append(el("b", "", String(preview.payable.length)), el("span", "", t("batch.statReady")));
    const totalText = preview.total > 0n ? money(preview.total).replace(/ PEARL$/, "") : "0";
    const total = el("div", "batch-stat");
    total.append(el("b", "", totalText), el("span", "", "PEARL"));
    summary.append(count, total);
  }

  function paintResume() {
    const button = q("batchResume");
    button.hidden = !savedRun;
  }

  function rowMeta(row) {
    const bits = [shortAddr(row.address)];
    if (row.label) bits.push(row.label);
    if (row.flags?.includes("large")) bits.push(t("batch.flag.large"));
    if (row.flags?.includes("duplicate")) bits.push(t("batch.flag.duplicate"));
    if (row.sourceLines?.length > 1) bits.push(t("batch.flag.merged", { lines: row.sourceLines.join(", ") }));
    return bits.join(" · ");
  }

  function paintReview() {
    const plan = state.batchPlan;
    const box = q("batchReviewList");
    const summary = q("batchReviewSummary");
    box.replaceChildren();
    if (!plan) {
      summary.textContent = "";
      return;
    }
    const paid = plan.rows.filter((row) => row.included);
    const uncovered = plan.rows.filter((row) => !row.included);
    const fee = plan.parts.reduce((sum, part) => sum + BigInt(part.draft.fee), 0n);
    const debit = plan.parts.reduce((sum, part) => sum + BigInt(part.draft.payment) + BigInt(part.draft.fee), 0n);
    summary.replaceChildren();
    summary.append(el("p", "batch-lead", plan.parts.length === 1
      ? t("batch.reviewCountOne", { count: paid.length })
      : t("batch.reviewCount", { count: paid.length, txs: plan.parts.length })));
    if (plan.parts.length > 1) summary.append(el("p", "hint", t("batch.reviewManyTx", { txs: plan.parts.length })));
    if (uncovered.length) summary.append(el("p", "hint warn", t("batch.reviewUncovered", { count: uncovered.length })));
    const sums = el("div", "summary");
    const addSum = (label, value) => {
      const line = el("div", "sum");
      line.append(el("span", "", label), el("b", "", value));
      sums.append(line);
    };
    addSum(t("batch.reviewPay"), money(plan.parts.reduce((sum, part) => sum + BigInt(part.draft.payment), 0n)));
    addSum(t("batch.reviewFee"), money(fee));
    const totalLine = el("div", "sum total");
    totalLine.append(el("span", "", t("batch.reviewDebit")), el("b", "", money(debit)));
    sums.append(totalLine);
    summary.append(sums);

    const large = paid.some((row) => row.flags?.includes("large"));
    const replay = plan.replayCount > 0;
    q("batchLargeRow").hidden = !large;
    q("batchReplayRow").hidden = !replay;
    if (replay) q("batchReplayText").textContent = t("batch.replayWarn", { count: plan.replayCount });
    const send = q("batchReviewSend");
    send.textContent = uncovered.length ? t("batch.payPrefix", { n: paid.length }) : t("confirm.signSend");
    send.disabled = (large && q("batchLargeAck").checked !== true) || (replay && q("batchReplayAck").checked !== true);

    for (const row of plan.rows) {
      const item = el("div", `batch-row${row.flags?.includes("large") ? " is-large" : ""}`);
      item.append(el("span", "batch-who", rowMeta(row)), el("b", "", row.amount));
      if (!row.included) item.append(el("small", "warn", t("batch.status.unpaid")));
      box.append(item);
    }
  }

  function paintResult() {
    const result = state.batchResult;
    const summary = q("batchResultSummary");
    const list = q("batchResultList");
    list.replaceChildren();
    if (!result) {
      summary.textContent = "";
      return;
    }
    if (result.phase) summary.textContent = result.phase;
    const counts = { broadcast: 0, unpaid: 0, failed: 0, unknown: 0, skipped: 0 };
    for (const row of result.rows) counts[row.status] = (counts[row.status] || 0) + 1;
    const unpaid = counts.unpaid + counts.failed + counts.skipped;
    if (!result.phase) {
      const parts = [t("batch.resultPaid", { n: counts.broadcast })];
      if (unpaid) parts.push(t("batch.resultUnpaid", { n: unpaid }));
      if (counts.unknown) parts.push(t("batch.resultUnknown", { n: counts.unknown }));
      summary.textContent = parts.join(" · ");
    }
    q("batchUnknownHint").hidden = counts.unknown === 0;
    q("batchCopyUnpaid").hidden = unpaid === 0;
    q("batchPayUnpaid").hidden = unpaid === 0;

    const seen = new Set();
    for (const row of result.rows) {
      if (!row.txid || seen.has(row.txid)) continue;
      seen.add(row.txid);
      const head = el("div", "batch-tx");
      head.append(el("span", "mono", row.txid));
      const copy = el("button", "btn text tiny", t("batch.copyTx"));
      copy.type = "button";
      copy.addEventListener("click", () => copyText(row.txid).then(() => toast(t("batch.copied"))));
      head.append(copy);
      const url = explorerTxUrl(result.network, row.txid);
      if (url) {
        const view = el("button", "btn text tiny", t("batch.viewTx"));
        view.type = "button";
        view.addEventListener("click", () => openExternal(url, t("toast.openLinkManual")));
        head.append(view);
      }
      list.append(head);
    }
    for (const row of result.rows) {
      const item = el("div", "batch-row");
      const who = row.txid ? `${rowMeta(row)} · ${t("batch.vout", { n: row.vout || "0" })}` : rowMeta(row);
      item.append(el("span", "batch-who", who), el("b", "", row.amount));
      item.append(el("small", row.status === "broadcast" ? "ok" : "warn", t(`batch.status.${row.status}`)));
      list.append(item);
    }
  }

  function paint() {
    if (state.sendMode === "batch") preview = readPreview();
    paintMode();
    paintSummary();
    paintIssues();
    paintResume();
    if (state.screen === "screen-batch-review") paintReview();
    if (state.screen === "screen-batch-result") paintResult();
    syncSendCompose();
  }

  function syncMode() {
    const batch = state.sendMode === "batch";
    q("sendModeSingle").setAttribute("aria-selected", batch ? "false" : "true");
    q("sendModeBatch").setAttribute("aria-selected", batch ? "true" : "false");
    q("sendSingle").hidden = batch;
    q("sendBatch").hidden = !batch;
    if (!batch) state.batchPlan = null;
    paint();
  }

  function needsAck(plan = state.batchPlan) {
    if (!plan) return false;
    const paid = plan.rows.filter((row) => row.included);
    const uncovered = plan.rows.some((row) => !row.included);
    return uncovered || paid.some((row) => row.flags?.includes("large")) || plan.replayCount > 0;
  }

  /** Totals for the signing sheet. Only the lines this round actually pays are counted. */
  function planTotals(plan = state.batchPlan) {
    if (!plan?.parts?.length) return null;
    const count = plan.rows.filter((row) => row.included).length;
    const payment = plan.parts.reduce((sum, part) => sum + BigInt(part.draft.payment), 0n);
    const fee = plan.parts.reduce((sum, part) => sum + BigInt(part.draft.fee), 0n);
    const title = plan.parts.length === 1
      ? t("batch.reviewCountOne", { count })
      : t("batch.reviewCount", { count, txs: plan.parts.length });
    return { title, payment, fee, debit: payment + fee };
  }

  function showReview() {
    q("batchLargeAck").checked = false;
    q("batchReplayAck").checked = false;
    show("screen-batch-review");
    paint();
  }

  async function loadPaid() {
    if (typeof storage.getBatchPaid !== "function") return [];
    try { return await storage.getBatchPaid(); }
    catch { return []; }
  }

  async function prepare() {
    preview = readPreview();
    paintSummary();
    paintIssues();
    if (!ready()) {
      shake(q("batchList"));
      show("screen-send");
      return false;
    }
    const item = currentItem();
    if (!item || item.kind === "watch" || item.kind === "key") return false;
    setSendActionsBusy(true);
    setSendBusy(true, "send.busy.prepare");
    try {
      const spendable = await loadSpendable(item);
      const forbidden = new Set(spendable.map((utxo) => utxo.address).filter(Boolean));
      for (const row of preview.payable) forbidden.add(row.address);
      const change = await reserveChangeAddress(item, forbidden);
      let planned;
      try {
        planned = planBatchDrafts({
          utxos: spendable,
          recipients: preview.payable,
          sourceAddress: item.address,
          sourcePath: { branch: 0, index: 0, account: item.account },
          changeAddress: change.address,
          changeIndex: change.index,
          feeRate: selectedRate(),
          network: activeNetwork(),
        });
      } catch (error) {
        note("sendError", speak(error));
        show("screen-send");
        return false;
      }
      if (!planned.parts.length) {
        note("sendError", planned.error ? speak(planned.error) : t("batch.noneFit"));
        show("screen-send");
        return false;
      }
      const rows = preview.payable.map((row, index) => ({
        line: row.line,
        sourceLines: row.sourceLines,
        address: row.address,
        amount: row.amount,
        label: row.label,
        flags: row.flags.slice(),
        included: index < planned.paidCount,
        status: "unpaid",
        txid: "",
        vout: "",
      }));
      const fingerprints = rows.filter((row) => row.included).map((row) => batchFingerprint(activeNetwork(), row.address, row.amount));
      const replay = paidOverlap(await loadPaid(), fingerprints);
      state.draft = null;
      state.batchPlan = {
        parts: planned.parts,
        rows,
        replayCount: replay.length,
        network: activeNetwork(),
        accountId: item.id,
      };
      note("sendError", "");
      return true;
    } catch (error) {
      if (error?.name === "AbortError") return false;
      const message = error instanceof Error ? speak(error) : t("send.draftFail");
      note("sendError", message.includes(t("send.noUtxo")) && state.balance != null && state.balance > 0n
        ? t("send.balanceNoUtxo")
        : message);
      show("screen-send");
      return false;
    } finally {
      setSendActionsBusy(false);
      setSendBusy(false);
    }
  }

  function resultRowsFromPlan(plan) {
    return plan.rows.map((row) => ({
      line: row.line,
      sourceLines: row.sourceLines,
      address: row.address,
      amount: row.amount,
      label: row.label,
      flags: row.flags,
      status: row.included ? "unpaid" : "unpaid",
      txid: "",
      vout: "",
      included: row.included,
    }));
  }

  async function persistResult(result) {
    const saved = sanitizeBatchRun({ v: 1, at: result.at, network: result.network, rows: result.rows });
    savedRun = saved;
    if (saved && typeof storage.setBatchRun === "function") {
      try { await storage.setBatchRun(saved); } catch { /* Export still works from memory. */ }
    }
  }

  function restoreComposer(next = {}) {
    amountMode = next.amountMode === "fixed" || next.amountMode === "split" ? next.amountMode : "regular";
    q("batchList").value = typeof next.list === "string" ? next.list : "";
    q("batchEach").value = typeof next.each === "string" ? next.each : "";
    q("batchSplit").value = typeof next.split === "string" ? next.split : "";
    q("batchMerge").checked = next.merge === true;
    state.batchPlan = null;
  }

  function clearComposer() {
    q("batchList").value = "";
    q("batchEach").value = "";
    q("batchSplit").value = "";
    q("batchMerge").checked = false;
    amountMode = "regular";
    state.batchPlan = null;
    preview = interpretBatchList("");
  }

  async function broadcast({ password, useGrace, rememberMins }) {
    const plan = state.batchPlan;
    if (!plan?.parts?.length) throw new Error(t("send.noDraft"));
    const rows = resultRowsFromPlan(plan);
    const result = {
      v: 1,
      at: Date.now(),
      network: plan.network,
      phase: "",
      rows,
    };
    const item = currentItem();
    let started = false;
    const markRest = (fromPart, status) => {
      for (let i = fromPart; i < plan.parts.length; i += 1) {
        const part = plan.parts[i];
        for (let vout = 0; vout < part.count; vout += 1) {
          const row = rows[part.offset + vout];
          if (row && row.status === "unpaid") row.status = status;
        }
      }
    };
    // Offsets follow list order. planBatchDrafts only pays a prefix.
    let cursor = 0;
    for (const part of plan.parts) {
      part.offset = cursor;
      cursor += part.count;
    }

    for (let index = 0; index < plan.parts.length; index += 1) {
      const part = plan.parts[index];
      result.phase = t("batch.progress", { n: index + 1, total: plan.parts.length });
      if (started) {
        show("screen-batch-result");
        paint();
      }
      const busy = q("sendBusyText");
      if (busy) busy.textContent = result.phase;
      let signed;
      try {
        await spendGuard.assertAvailable(part.draft.inputs);
        signed = await vault.signTransaction(
          part.draft,
          useGrace ? "" : password,
          { rememberMins: useGrace ? 0 : rememberMins },
        );
      } catch (error) {
        if (!started) throw error;
        for (let vout = 0; vout < part.count; vout += 1) rows[part.offset + vout].status = "failed";
        markRest(index + 1, "skipped");
        result.phase = "";
        result.error = speak(error);
        await persistResult(result);
        show("screen-batch-result");
        paint();
        return;
      }
      started = true;
      state.batchResult = result;
      show("screen-batch-result");
      for (let vout = 0; vout < part.count; vout += 1) {
        const row = rows[part.offset + vout];
        row.status = "unknown";
        row.txid = signed.txid;
        row.vout = String(vout);
      }
      result.phase = t("batch.progress", { n: index + 1, total: plan.parts.length });
      await persistResult(result);
      paint();
      let record;
      try {
        record = await broadcaster.submit({ draft: part.draft, signed, confirmedTxid: signed.txid });
      } catch {
        record = { status: "unknown", txid: signed.txid, confirmations: 0, network: plan.network };
      }
      const status = record?.status === "broadcast" || record?.status === "failed" ? record.status : "unknown";
      for (let vout = 0; vout < part.count; vout += 1) rows[part.offset + vout].status = status;
      if (status === "failed" || (status === "broadcast" && Number(record.confirmations) > 0)) {
        try { await spendGuard.releaseTxid(record.txid || signed.txid); } catch { /* keep going */ }
      } else {
        try { await spendGuard.pin(part.draft.inputs, { txid: signed.txid, status }); } catch { /* keep going */ }
      }
      if (status !== "failed" && item?.kind === "derived" && Number.isInteger(part.draft.changeIndex)) {
        item.changeIndex = Math.max(item.changeIndex || 0, part.draft.changeIndex + 1);
        if (state.cursorFresh?.[item.id]) delete state.cursorFresh[item.id].change;
        try { await saveBook(); } catch { /* cursor write must not hide the result */ }
      }
      if (status !== "failed" && item) {
        try { await cacheHomeAfterSpend(item, part.draft, signed.txid); } catch { /* ignore */ }
      }
      if (mainnetStore?.rememberLatest && status !== "failed") {
        try {
          await mainnetStore.rememberLatest(part.draft.sourceAddress, signed.txid, {
            payment: part.draft.payment,
            fee: part.draft.fee,
            sourceAddress: part.draft.sourceAddress,
            changeAddress: part.draft.changeAddress,
          });
        } catch { /* ignore */ }
      }
      await persistResult(result);
      if (status !== "broadcast") {
        markRest(index + 1, "skipped");
        break;
      }
    }
    result.phase = "";
    const paidIds = rows
      .filter((row) => row.status === "broadcast")
      .map((row) => batchFingerprint(result.network, row.address, row.amount));
    if (paidIds.length && typeof storage.getBatchPaid === "function" && typeof storage.setBatchPaid === "function") {
      try {
        const next = rememberPaid(await storage.getBatchPaid(), paidIds, result.at);
        await storage.setBatchPaid(next);
      } catch { /* the replay warning is best-effort */ }
    }
    state.batchPlan = null;
    const allPaid = rows.every((row) => row.status === "broadcast");
    if (allPaid) clearComposer();
    await persistResult(result);
    show("screen-batch-result");
    paint();
  }

  function downloadCsv(result) {
    const csv = batchResultCsv(result.rows);
    try {
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = doc.createElement("a");
      link.href = url;
      const stamp = new Date(result.at);
      const pad = (n) => String(n).padStart(2, "0");
      link.download = `pearla-batch-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast(t("batch.exported"));
    } catch {
      copyText(csv).then(() => toast(t("batch.copied")));
    }
  }

  async function readFile(file) {
    if (!file) return;
    if (file.size > 1_500_000) {
      note("sendError", t("batch.fileBig"));
      return;
    }
    let text = "";
    try { text = await file.text(); }
    catch {
      note("sendError", t("batch.fileRead"));
      return;
    }
    if (text.startsWith("PK")) {
      note("sendError", t("batch.fileSheet"));
      return;
    }
    if (!text.trim()) {
      note("sendError", t("batch.fileEmpty"));
      return;
    }
    q("batchList").value = text.replace(/^\uFEFF/, "");
    state.batchPlan = null;
    note("sendError", "");
    paint();
    rememberDraft?.();
    toast(t("batch.imported", { name: file.name || "CSV" }));
  }

  q("sendModeSingle").addEventListener("click", () => {
    state.sendMode = "single";
    syncMode();
    rememberDraft?.();
  });
  q("sendModeBatch").addEventListener("click", () => {
    state.sendMode = "batch";
    syncMode();
    rememberDraft?.();
  });
  for (const [id, mode] of [["batchModeRegular", "regular"], ["batchModeFixed", "fixed"], ["batchModeSplit", "split"]]) {
    q(id).addEventListener("click", () => {
      if (amountMode === mode) return;
      amountMode = mode;
      state.batchPlan = null;
      note("sendError", "");
      paint();
      rememberDraft?.();
      if (mode === "fixed") q("batchEach").focus();
      if (mode === "split") q("batchSplit").focus();
    });
  }
  for (const id of ["batchList", "batchEach", "batchSplit"]) {
    q(id).addEventListener("input", () => {
      state.batchPlan = null;
      note("sendError", "");
      paint();
      rememberDraft?.();
    });
  }
  q("batchMerge").addEventListener("change", () => {
    state.batchPlan = null;
    paint();
    rememberDraft?.();
  });
  q("batchImport").addEventListener("click", () => q("batchFile").click());
  q("batchFile").addEventListener("change", () => {
    const file = q("batchFile").files?.[0];
    q("batchFile").value = "";
    void readFile(file);
  });
  q("batchCard").addEventListener("dragover", (event) => {
    event.preventDefault();
    q("batchCard").classList.add("is-drag");
  });
  q("batchCard").addEventListener("dragleave", () => q("batchCard").classList.remove("is-drag"));
  q("batchCard").addEventListener("drop", (event) => {
    event.preventDefault();
    q("batchCard").classList.remove("is-drag");
    void readFile(event.dataTransfer?.files?.[0]);
  });
  q("batchMergeNow").addEventListener("click", () => {
    q("batchMerge").checked = true;
    state.batchPlan = null;
    paint();
    rememberDraft?.();
  });
  q("batchTemplate").addEventListener("click", () => {
    copyText(TEMPLATE).then(() => toast(t("batch.templateCopied")));
  });
  q("batchLargeAck").addEventListener("change", paintReview);
  q("batchReplayAck").addEventListener("change", paintReview);
  q("batchReviewSend").addEventListener("click", () => {
    if (q("batchReviewSend").disabled) return;
    void requestSendAuth();
  });
  q("batchExport").addEventListener("click", () => {
    if (state.batchResult) downloadCsv(state.batchResult);
  });
  q("batchCopyUnpaid").addEventListener("click", () => {
    const text = formatUnpaidList(state.batchResult?.rows || []);
    if (!text) return;
    copyText(text).then(() => toast(t("batch.copied")));
  });
  q("batchPayUnpaid").addEventListener("click", () => {
    const text = formatUnpaidList(state.batchResult?.rows || []);
    if (!text) return;
    q("batchList").value = text;
    q("batchEach").value = "";
    q("batchSplit").value = "";
    amountMode = "regular";
    state.sendMode = "batch";
    state.batchPlan = null;
    show("screen-send");
    syncMode();
  });
  q("batchResultHome").addEventListener("click", () => openHome());
  async function restoreResult() {
    if (typeof storage.getBatchRun !== "function") return false;
    let saved = null;
    try { saved = sanitizeBatchRun(await storage.getBatchRun()); }
    catch { saved = null; }
    if (!saved) return false;
    savedRun = saved;
    state.batchResult = { ...saved, phase: "" };
    show("screen-batch-result");
    paint();
    return true;
  }

  q("batchResume").addEventListener("click", () => {
    if (!savedRun) return;
    state.batchResult = { ...savedRun, phase: "" };
    show("screen-batch-result");
    paint();
  });

  if (typeof storage.getBatchRun === "function") {
    storage.getBatchRun().then((value) => {
      savedRun = sanitizeBatchRun(value);
      paintResume();
    }).catch(() => {});
  }

  return { paint, syncMode, ready, prepare, needsAck, planTotals, showReview, broadcast, clearComposer, restoreComposer, restoreResult };
}
