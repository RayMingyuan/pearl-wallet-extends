import { sha256 } from "@noble/hashes/sha2.js";
import { formatGrains } from "./amount.js";
import { err, unpackMessage } from "./i18n.js";
import { validatePearlAddress } from "./address.js";
import {
  buildBatchDraft,
  DUST_GRAIN,
  estimateVsize,
  MAX_BATCH_RECIPIENTS,
  MAX_INPUTS,
  parsePrlAmount,
} from "./transaction.js";

export const MAX_BATCH_LINES = 2000;
export const BATCH_PAID_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const BATCH_RUN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const HEADER_WORD = /^(address|addr|recipient|to|地址|收款地址|收款人|amount|amt|value|金额|数量|label|memo|note|备注|名称|name|comment)$/i;
const FUNDING_KEYS = new Set([
  "err.tx.insufficientFunds",
  "err.tx.feeAboveCap",
  "err.tx.noMatureUtxo",
  "err.tx.inputTotalOverflow",
]);

function hex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function splitDelimited(line, sep) {
  const fields = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') { current += '"'; i += 1; }
        else quoted = false;
      } else current += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) { fields.push(current.trim()); current = ""; }
    else current += ch;
  }
  fields.push(current.trim());
  return fields;
}

function splitLine(line) {
  const trimmed = line.trim();
  let fields;
  if (trimmed.includes("\t")) fields = splitDelimited(trimmed, "\t");
  else if (trimmed.includes(";") && !trimmed.includes(",")) fields = splitDelimited(trimmed, ";");
  else if (trimmed.includes(",")) fields = splitDelimited(trimmed, ",");
  else {
    const bits = trimmed.split(/\s+/);
    fields = bits.length <= 2 ? bits : [bits[0], bits[1], bits.slice(2).join(" ")];
  }
  if (fields.length > 3) fields = [fields[0], fields[1], fields.slice(2).join(", ")];
  return fields;
}

function cleanAmount(raw) {
  let text = String(raw ?? "").trim().replace(/\s+/g, "").replace(/pearl$/i, "");
  if (/^\d{1,3}(,\d{3})+(\.\d{1,8})?$/.test(text)) text = text.replace(/,/g, "");
  return text;
}

function looksLikeHeader(fields) {
  return fields.length >= 2 && fields.every((field) => HEADER_WORD.test(field));
}

function clipLabel(value) {
  const text = String(value ?? "").trim().replace(/\s+/g, " ");
  return text.length > 64 ? text.slice(0, 64) : text;
}

export function batchFeeCeiling(feeRate) {
  const rate = Number.isInteger(feeRate) && feeRate >= 1 && feeRate <= 10000 ? feeRate : 1;
  const vsize = estimateVsize(MAX_INPUTS, MAX_BATCH_RECIPIENTS + 1);
  let grains = BigInt(vsize) * BigInt(rate) * 4n;
  if (grains < 5_000_000n) grains = 5_000_000n;
  return formatGrains(grains);
}

export function estimateBatchFee(recipientCount, feeRate) {
  if (!Number.isInteger(recipientCount) || recipientCount < 1) return 0n;
  if (!Number.isInteger(feeRate) || feeRate < 1) return 0n;
  let fee = 0n;
  let left = recipientCount;
  while (left > 0) {
    const count = Math.min(MAX_BATCH_RECIPIENTS, left);
    fee += BigInt(estimateVsize(1, count + 1)) * BigInt(feeRate);
    left -= count;
  }
  return fee;
}

function blocking(line, code, vars) {
  return { line, code, vars: vars || {} };
}

const ADDRESS_ISSUES = {
  "err.addr.checksum": "addr-checksum",
  "err.addr.mixedCase": "addr-mixed",
  "err.addr.badChars": "addr-chars",
  "err.addr.hrpMismatch": "bad-address",
};
function addressIssue(checked) {
  if (checked.ok) return "addr-invalid";
  return ADDRESS_ISSUES[unpackMessage(checked.error)?.key] || "addr-invalid";
}

function amountText(raw) {
  const text = cleanAmount(raw);
  if (!text) return "";
  try {
    parsePrlAmount(text);
    return text;
  } catch {
    return null;
  }
}

export function interpretBatchList(text, {
  network = "Pearl mainnet",
  each = "",
  split = "",
  merge = false,
  mode = "regular",
} = {}) {
  const amountMode = mode === "fixed" || mode === "split" ? mode : "regular";
  const source = typeof text === "string" ? text.replace(/^\uFEFF/, "") : "";
  const lines = source.split(/\r\n|\n|\r/);
  const blockingIssues = [];
  const warnings = [];
  const notes = [];
  const parsed = [];
  let headerSeen = false;
  let dataLines = 0;

  const eachText = amountMode === "fixed" ? cleanAmount(each) : "";
  const splitText = amountMode === "split" ? cleanAmount(split) : "";

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const fields = splitLine(trimmed);
    if (!headerSeen && parsed.length === 0 && looksLikeHeader(fields)) {
      headerSeen = true;
      continue;
    }
    dataLines += 1;
    if (dataLines > MAX_BATCH_LINES) {
      blockingIssues.push(blocking(0, "too-many", { max: MAX_BATCH_LINES }));
      break;
    }
    const line = index + 1;
    if (trimmed.length > 400) {
      parsed.push({ line, sourceLines: [line], address: fields[0] || "", amount: "", grains: null, label: "", error: "bad-line", flags: [] });
      blockingIssues.push(blocking(line, "bad-line"));
      continue;
    }
    const addressRaw = fields[0] || "";
    let amountRaw = "";
    let labelSource = fields[2] || "";
    if (fields.length > 1) {
      const parsedAmount = amountText(fields[1]);
      if (parsedAmount == null && amountMode !== "regular") {
        amountRaw = "";
        labelSource = fields.slice(1).join(", ");
      } else {
        amountRaw = parsedAmount == null ? cleanAmount(fields[1]) : parsedAmount;
      }
    }
    const label = clipLabel(labelSource);
    const checked = validatePearlAddress(addressRaw, network);
    if (!checked.ok || checked.witnessVersion !== 1) {
      const issue = addressIssue(checked);
      parsed.push({ line, sourceLines: [line], address: addressRaw.trim(), amount: amountRaw, grains: null, label, error: issue, flags: [] });
      blockingIssues.push(blocking(line, issue));
      continue;
    }
    parsed.push({
      line,
      sourceLines: [line],
      address: checked.address,
      amount: amountRaw,
      grains: null,
      label,
      error: "",
      flags: [],
    });
  }

  const addressRows = parsed.filter((row) => !row.error);
  let splitAmounts = null;
  let shared = null;
  if (amountMode === "split") {
    if (!splitText) {
      if (addressRows.length) blockingIssues.push(blocking(0, "need-split"));
    } else {
      try {
        const total = parsePrlAmount(splitText);
        if (!addressRows.length) throw err("err.tx.batchEmpty");
        if (total / BigInt(addressRows.length) < DUST_GRAIN) {
          blockingIssues.push(blocking(0, "split-dust", { count: addressRows.length }));
        } else {
          const eachGrain = total / BigInt(addressRows.length);
          let remainder = total - eachGrain * BigInt(addressRows.length);
          splitAmounts = addressRows.map(() => eachGrain);
          splitAmounts[splitAmounts.length - 1] += remainder;
          if (remainder !== 0n) {
            notes.push({ code: "remainder", vars: { amount: formatGrains(remainder), line: addressRows[addressRows.length - 1].line } });
          }
        }
      } catch (error) {
        if (error?.key !== "err.tx.batchEmpty") blockingIssues.push(blocking(0, "bad-amount"));
      }
    }
  } else if (amountMode === "fixed") {
    if (!eachText) {
      if (addressRows.length) blockingIssues.push(blocking(0, "need-each"));
    } else {
      try { shared = parsePrlAmount(eachText); }
      catch { blockingIssues.push(blocking(0, "bad-amount")); }
    }
    if (shared != null && shared < DUST_GRAIN) {
      blockingIssues.push(blocking(0, "dust"));
      for (const row of addressRows) row.error = "dust";
    }
  }

  let skipped = 0;
  for (let i = 0; i < addressRows.length; i += 1) {
    const row = addressRows[i];
    if (row.error) continue;
    let grains = null;
    if (amountMode === "split") {
      if (!splitAmounts) continue;
      grains = splitAmounts[i];
    } else if (amountMode === "fixed") {
      if (shared == null) continue;
      grains = shared;
    } else if (row.amount) {
      try { grains = parsePrlAmount(row.amount); }
      catch { row.error = "bad-amount"; }
    } else {
      row.error = "skipped";
      skipped += 1;
      continue;
    }
    if (row.error) {
      blockingIssues.push(blocking(row.line, row.error));
      continue;
    }
    if (grains < DUST_GRAIN) {
      row.error = "dust";
      blockingIssues.push(blocking(row.line, "dust"));
      continue;
    }
    row.grains = grains;
    row.amount = formatGrains(grains);
  }
  if (skipped) notes.push({ code: "skipped", vars: { count: skipped } });

  const valid = addressRows.filter((row) => !row.error && row.grains != null);
  if (!merge) {
    const firstByAddress = new Map();
    for (const row of valid) {
      const previous = firstByAddress.get(row.address);
      if (previous != null) {
        row.flags.push("duplicate");
        warnings.push({ line: row.line, code: "duplicate", vars: { other: previous } });
      } else firstByAddress.set(row.address, row.line);
    }
  }

  let payable = valid;
  if (merge) {
    const grouped = new Map();
    let merged = 0;
    for (const row of valid) {
      const found = grouped.get(row.address);
      if (!found) {
        grouped.set(row.address, { ...row, sourceLines: [...row.sourceLines], flags: row.flags.filter((flag) => flag !== "duplicate") });
        continue;
      }
      merged += 1;
      found.grains += row.grains;
      found.amount = formatGrains(found.grains);
      found.sourceLines.push(...row.sourceLines);
      if (row.label && row.label !== found.label) {
        const joined = found.label ? `${found.label}; ${row.label}` : row.label;
        found.label = clipLabel(joined);
      }
    }
    payable = [...grouped.values()];
    if (merged) notes.push({ code: "merged", vars: { count: merged } });
  }

  const amounts = payable.map((row) => row.grains).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = amounts.length ? amounts[Math.floor((amounts.length - 1) / 2)] : 0n;
  const huge = 100_000n * 100_000_000n;
  for (const row of payable) {
    const outlier = row.grains >= huge || (amounts.length >= 4 && mid > 0n && row.grains >= mid * 100n);
    if (outlier) {
      row.flags.push("large");
      warnings.push({ line: row.line, code: "large", vars: { amount: row.amount } });
    }
  }

  const total = payable.reduce((sum, row) => sum + row.grains, 0n);
  return {
    rows: parsed,
    payable,
    blocking: blockingIssues,
    warnings,
    notes,
    total,
  };
}

export function planBatchDrafts({
  utxos, recipients, sourceAddress, sourcePath, changeAddress, changeIndex,
  feeRate, network = "Pearl mainnet", maxPerTx = MAX_BATCH_RECIPIENTS,
}) {
  if (!Array.isArray(recipients) || !recipients.length) throw err("err.tx.batchEmpty");
  const cap = Math.min(MAX_BATCH_RECIPIENTS, maxPerTx);
  if (!Number.isInteger(cap) || cap < 1) throw err("err.tx.batchTooMany");
  const maxFee = batchFeeCeiling(feeRate);
  const base = { utxos, sourceAddress, sourcePath, changeAddress, changeIndex, feeRate, maxFee, network };
  const parts = [];
  let offset = 0;
  let pool = Array.isArray(utxos) ? utxos.slice() : [];
  while (offset < recipients.length) {
    const window = recipients.slice(offset, offset + cap).map((row) => ({ address: row.address, amount: row.amount }));
    const fit = takePrefix(window, pool, base);
    if (!fit.count) return { parts, paidCount: offset, error: fit.error };
    parts.push({ draft: fit.draft, count: fit.count });
    const used = new Set(fit.draft.inputs.map((input) => `${input.txid}:${input.vout}`));
    pool = pool.filter((utxo) => !used.has(`${utxo.txid}:${utxo.vout}`));
    offset += fit.count;
  }
  return { parts, paidCount: offset, error: null };
}

function takePrefix(recipients, utxos, base) {
  const attempt = (count) => buildBatchDraft({ ...base, utxos, recipients: recipients.slice(0, count) });
  try {
    return { count: recipients.length, draft: attempt(recipients.length) };
  } catch (error) {
    if (!FUNDING_KEYS.has(error?.key)) throw error;
  }
  let best = null;
  let lastError = null;
  let lo = 1;
  let hi = recipients.length - 1;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    try {
      best = { count: mid, draft: attempt(mid) };
      lo = mid + 1;
    } catch (error) {
      if (!FUNDING_KEYS.has(error?.key)) throw error;
      lastError = error;
      hi = mid - 1;
    }
  }
  return best || { count: 0, error: lastError };
}

export function batchFingerprint(network, address, amount) {
  return hex(sha256(new TextEncoder().encode(`${network}\n${address}\n${amount}`)));
}

export function normalizePaid(list, now = Date.now()) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item || typeof item.id !== "string" || !/^[0-9a-f]{64}$/.test(item.id)) continue;
    if (typeof item.at !== "number" || !Number.isFinite(item.at)) continue;
    if (item.at > now + 60_000 || now - item.at > BATCH_PAID_TTL_MS) continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push({ id: item.id, at: item.at });
  }
  return out.slice(-4000);
}

export function rememberPaid(existing, fingerprints, now = Date.now()) {
  const next = normalizePaid(existing, now);
  const seen = new Set(next.map((item) => item.id));
  for (const id of fingerprints || []) {
    if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    next.push({ id, at: now });
  }
  return next.slice(-4000);
}

export function paidOverlap(existing, fingerprints, now = Date.now()) {
  const live = new Set(normalizePaid(existing, now).map((item) => item.id));
  return (fingerprints || []).filter((id) => live.has(id));
}

function csvCell(value) {
  let text = value == null ? "" : String(value);
  if (/^[=+\-@]/.test(text)) text = `'${text}`;
  if (/[",\n\r]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
  return text;
}

export function batchResultCsv(rows) {
  const header = "line,address,amount,label,txid,vout,status,source_lines";
  const body = (rows || []).map((row) => [
    row.line ?? "",
    row.address ?? "",
    row.amount ?? "",
    row.label ?? "",
    row.txid ?? "",
    row.vout ?? "",
    row.status ?? "",
    Array.isArray(row.sourceLines) ? row.sourceLines.join(" ") : (row.line ?? ""),
  ].map(csvCell).join(","));
  return `\uFEFF${[header, ...body].join("\n")}\n`;
}

export function formatUnpaidList(rows) {
  return (rows || [])
    .filter((row) => row.status === "unpaid" || row.status === "failed" || row.status === "skipped")
    .map((row) => (row.label ? `${row.address}, ${row.amount}, ${row.label}` : `${row.address}, ${row.amount}`))
    .join("\n");
}

const ROW_STATUS = new Set(["unpaid", "broadcast", "failed", "unknown", "skipped"]);

export function sanitizeBatchRun(value, now = Date.now()) {
  if (!value || value.v !== 1 || !Array.isArray(value.rows)) return null;
  if (typeof value.at !== "number" || !Number.isFinite(value.at)) return null;
  if (value.at > now + 60_000 || now - value.at > BATCH_RUN_TTL_MS) return null;
  const network = value.network === "Pearl testnet" ? "Pearl testnet" : "Pearl mainnet";
  const rows = [];
  for (const row of value.rows.slice(0, MAX_BATCH_LINES)) {
    if (!row || typeof row.address !== "string" || typeof row.amount !== "string") continue;
    const txid = typeof row.txid === "string" && /^[0-9a-f]{64}$/.test(row.txid) ? row.txid : "";
    const status = ROW_STATUS.has(row.status) ? row.status : "unpaid";
    const sourceLines = Array.isArray(row.sourceLines)
      ? row.sourceLines.filter((line) => Number.isInteger(line) && line > 0 && line < 100000).slice(0, 50)
      : [];
    rows.push({
      line: Number.isInteger(row.line) ? row.line : 0,
      sourceLines,
      address: row.address.slice(0, 120),
      amount: row.amount.slice(0, 40),
      label: typeof row.label === "string" ? row.label.slice(0, 64) : "",
      txid,
      vout: typeof row.vout === "string" && /^\d+$/.test(row.vout) ? row.vout : "",
      status: txid ? status : (status === "broadcast" || status === "unknown" ? "unpaid" : status),
    });
  }
  if (!rows.length) return null;
  return { v: 1, at: value.at, network, rows };
}
