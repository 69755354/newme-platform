// OS -> Google Sheets + NAS incremental push (S28). Pure helpers only: no network, no disk, no clock.
// The worker (scripts/os-drive-nas-sync.mjs) wires these to Supabase, the Sheets API and the NAS helper.
// Rules these functions enforce for the sheets the sales team types in:
//   - a write is a single named cell or a whole OS-owned row, never anything else (guardSheets);
//   - rows are never deleted, rows that do not match are reported, never created (planCtwaColumnX);
//   - a second run on unchanged data plans zero writes (plan functions only report differences);
//   - a run that plans more writes than the cap writes nothing (assertWithinCap).
import { isDeepStrictEqual } from "node:util";
import { META_IDS_HEADER } from "./meta-ids-export.mjs";
import { normalizeWhatsAppPhoneKey } from "./whatsapp-ctwa.mjs";

export const DEFAULTS = Object.freeze({
  metaSheetId: "1f3AuUBbp7Gw7ncFbcQ9K4olwFT_v1BeyO5OdoAA8Bdw",
  salesSheetId: "118T8lf6RUemAz9YQezJ-sez4DaOtv1P6sxInpucDH8g",
  salesTab: "Home-owners",
  phoneColumn: "P",
  phoneHeader: "phone",
  clidColumn: "X",
  clidHeader: "meta_wa_ctwa_clid",
  registerAppend: false,
  registerSheetId: "1t8ZbfF8hmv51KcNfWuwLPPII1IGMc6AWJgfxlCAew7w", // sales allocation file (S29 SOURCES.lead_register)
  registerTab: "Lead Register",
  registerHeaderRow: 5,
  registerMaxAppend: 30,
  maxWrites: 200,
  maxRequests: 40,
  overlapSeconds: 120,
  pendingDays: 14,
});

export class SyncError extends Error {
  constructor(code, message) { super(message ?? code); this.code = code; }
}

// ---------- small text helpers ----------
const cell = (v) => (v === null || v === undefined ? "" : String(v));

export function columnLetter(index) { // 0 -> A
  let n = index + 1; let s = "";
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}
export function columnIndex(letters) { // A -> 0
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Quote a tab name for A1 notation: 'Home-owners'!X5 (apostrophes doubled). */
export const a1Tab = (tab) => `'${String(tab).replace(/'/g, "''")}'`;

/** Last 4 digits only, for reports. Phone numbers never appear in logs, reports or NAS records. */
export function maskPhone(raw) {
  const d = cell(raw).replace(/\D/g, "");
  return d.length >= 4 ? `***${d.slice(-4)}` : "***";
}

// ---------- phone keys ----------
/**
 * Sheet phone cells look like "p:+971585677181", "+9715...", "050 123 4567" or several numbers in one cell
 * separated by / , ; or a newline. Returns every valid key found (usually one).
 */
export function phoneKeysFromCell(raw) {
  const text = cell(raw).trim();
  if (!text) return [];
  const keys = [];
  for (const part of text.split(/[\/,;\n]+/)) {
    const key = normalizeWhatsAppPhoneKey(part.replace(/^\s*p\s*:/i, ""));
    if (key && !keys.includes(key)) keys.push(key);
  }
  return keys;
}
export const phoneKey = (raw) => phoneKeysFromCell(raw)[0] ?? null;

// ---------- backoff ----------
export const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
export const isRetryableStatus = (status) => RETRYABLE_STATUS.has(status);

/** Equal-jitter exponential backoff: half fixed, half random. attempt starts at 0. */
export function backoffDelayMs(attempt, { baseMs = 500, capMs = 30_000, rand = Math.random } = {}) {
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt));
  return Math.round(ceiling / 2 + rand() * (ceiling / 2));
}
/** Retry-After header (seconds or HTTP date) in ms, or null. */
export function retryAfterMs(value, now = Date.now()) {
  if (value === null || value === undefined || value === "") return null;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

// ---------- write guard ----------
const MAX_INSERT_ROWS = 60;
/**
 * Wrap a sheets client so that only the named writes can happen. policy[spreadsheetId] = {
 *   tab: allowed tab name (null = any), cells: RegExp for the A1 part of every written range, minRow, append: bool }.
 * A spreadsheet that is not in the policy cannot be written at all. Reads pass through untouched.
 */
export function guardSheets(sheets, policy) {
  const check = (id, range, kind) => {
    const rule = policy[id];
    if (!rule) throw new SyncError("write_blocked", `write to spreadsheet ${id.slice(0, 6)}... is not allowed`);
    if (kind === "append" && !rule.append) throw new SyncError("write_blocked", "append is not allowed on this spreadsheet");
    const bang = range.lastIndexOf("!");
    const tab = bang < 0 ? null : range.slice(0, bang).replace(/^'|'$/g, "").replace(/''/g, "'");
    const a1 = bang < 0 ? range : range.slice(bang + 1);
    if (rule.tab && tab !== rule.tab) throw new SyncError("write_blocked", `write outside tab ${rule.tab}`);
    if (!rule.cells.test(a1)) throw new SyncError("write_blocked", `write range ${a1} is outside the allowed cells`);
    const rows = [...a1.matchAll(/(\d+)/g)].map((m) => Number(m[1]));
    if (kind !== "append" && (!rows.length || rows.some((r) => r < (rule.minRow ?? 2)))) throw new SyncError("write_blocked", "write touches the header row or has no row");
  };
  return {
    ...sheets,
    getValues: (...a) => sheets.getValues(...a),
    batchGetValues: (...a) => sheets.batchGetValues(...a),
    getFirstSheetTitle: (...a) => sheets.getFirstSheetTitle(...a),
    batchUpdateValues(id, data) {
      if (policy[id]?.appendOnly) { // Lead Register: single cells of the write columns on rows this run chose (empty rows below the last used row)
        const rule = policy[id];
        for (const d of data) {
          const bang = d.range.lastIndexOf("!"); const tab = d.range.slice(0, bang).replace(/^'|'$/g, "").replace(/''/g, "'"); const m = /^([A-Z]{1,2})(\d+)$/.exec(d.range.slice(bang + 1));
          if (tab !== rule.tab || !m || !rule.writeCols.has(m[1]) || !rule.writeRows.has(Number(m[2])) || Number(m[2]) < rule.minRow || d.values?.length !== 1 || d.values[0]?.length !== 1) throw new SyncError("write_blocked", "register write outside the allowed new-row cells");
        }
        return sheets.batchUpdateValues(id, data);
      }
      for (const d of data) check(id, d.range, "update"); return sheets.batchUpdateValues(id, data); },
    appendValues(id, range, values) { check(id, range, "append"); return sheets.appendValues(id, range, values); },
    getSheetId: (...a) => sheets.getSheetId(...a),
    getCells: (...a) => sheets.getCells(...a),
    /**
     * Format and note requests have their own door: each op must fall on a cell that is already allowed for writing
     * (rule.formatCells), or be the one header note on the OS-owned sheet. Nothing else can reach the format API.
     */
    batchUpdateCells(id, tab, ops) {
      const rule = policy[id];
      if (!rule || !rule.formatCells) throw new SyncError("write_blocked", "format requests are not allowed on this spreadsheet");
      if (rule.tab && tab !== rule.tab) throw new SyncError("write_blocked", `format outside tab ${rule.tab}`);
      for (const op of ops) {
        // append-only sheet: colour + note on rows this run appended, never a value and never a whole-row format
        if (rule.appendOnly) {
          if (op.kind !== "cell" || op.value !== undefined) throw new SyncError("write_blocked", "append-only sheet: only colour and note on cells are allowed");
          if (!rule.formatRows || !rule.formatRows.has(op.row) || !rule.writeCols.has(columnLetter(op.col))) throw new SyncError("write_blocked", `format on row ${op.row} is not a row appended by this program`);
        }
        const kinds = { cell: ["row", "col", "value", "bg", "note"], rowbg: ["row", "c1", "c2", "bg"], headernote: ["row", "col", "note"] };
        if (!kinds[op.kind]) throw new SyncError("write_blocked", "unknown format request");
        if (Object.keys(op).some((k) => k !== "kind" && !kinds[op.kind].includes(k))) throw new SyncError("write_blocked", "unexpected field in format request");
        if (op.kind === "headernote") {
          if (!rule.headerNote || op.row !== 1 || op.col !== 0) throw new SyncError("write_blocked", "header note is only allowed on A1 of the OS-owned sheet");
          continue;
        }
        const cols = op.kind === "cell" ? [op.col] : [op.c1, op.c2];
        for (const c of cols) if (!rule.formatCells.test(`${columnLetter(c)}${op.row}`)) throw new SyncError("write_blocked", `format on ${columnLetter(c)}${op.row} is outside the allowed cells`);
        if (op.row < (rule.minRow ?? 2)) throw new SyncError("write_blocked", "format touches the header row");
        if (op.kind === "cell" && op.value !== undefined && !rule.cells.test(`${columnLetter(op.col)}${op.row}`) && !rule.formatCells.test(`${columnLetter(op.col)}${op.row}`)) throw new SyncError("write_blocked", "value outside allowed cells");
      }
      return sheets.batchUpdateCells(id, tab, ops);
    },
    getTabLayout: (...a) => sheets.getTabLayout(...a),
    /** Append-only register: table, protection and conditional formats may only grow downwards, up to rule.growTo. Nothing else about them can change. */
    extendTabLayout(id, tab, ops) {
      const rule = policy[id]; const block = (why) => { throw new SyncError("write_blocked", why); };
      if (!rule?.appendOnly || tab !== rule.tab) block("layout changes are not allowed on this spreadsheet");
      const grows = (b, a) => { const { endRowIndex: be, ...br } = b ?? {}; const { endRowIndex: ae, ...ar } = a ?? {}; return Number.isInteger(be) && Number.isInteger(ae) && ae >= be && (ae === be || ae <= rule.growTo) && isDeepStrictEqual(br, ar); };
      for (const op of ops) {
        if (op.kind === "table" || op.kind === "protected") { if (!op.id || !grows(op.before, op.after)) block("layout range may only grow downwards"); continue; }
        if (op.kind !== "cf" || !Number.isInteger(op.index)) block("unknown layout request");
        const { ranges: rb = [], ...restB } = op.before ?? {}; const { ranges: ra = [], ...restA } = op.after ?? {};
        if (!isDeepStrictEqual(restB, restA) || !rb.length || rb.length !== ra.length || !rb.every((r, i) => grows(r, ra[i]))) block("conditional format may only grow downwards");
      }
      return sheets.extendTabLayout(id, tab, ops);
    },
    /** Append-only register: blank rows only directly after the row the worker just checked to be the table's last one with nothing below it (nothing can be moved). */
    async insertBlankRows(id, tab, { after, count }) {
      const rule = policy[id];
      if (!rule?.appendOnly || tab !== rule.tab || !Number.isInteger(after) || after !== rule.insertAfter || after < rule.minRow - 1 || !Number.isInteger(count) || count < 1 || count > MAX_INSERT_ROWS) throw new SyncError("write_blocked", "row insert outside the end of the register table");
      const res = await sheets.insertBlankRows(id, tab, { after, count });
      for (let r = after + 1; r <= after + count; r++) rule.insertedRows.add(r); // only after a clear answer: these rows did not exist before this run
      return res;
    },
    /** Append-only register: values may be emptied only on rows this very run inserted (a table copies formulas of its last row into them). Never an existing row. */
    clearInsertedRows(id, tab, { from, to }) {
      const rule = policy[id];
      if (!rule?.appendOnly || tab !== rule.tab || !Number.isInteger(from) || !Number.isInteger(to) || from > to || to - from >= MAX_INSERT_ROWS || from < rule.minRow) throw new SyncError("write_blocked", "row clear outside the rows inserted by this run");
      for (let r = from; r <= to; r++) if (!rule.insertedRows.has(r)) throw new SyncError("write_blocked", "row clear outside the rows inserted by this run");
      return sheets.clearInsertedRows(id, tab, { from, to });
    },
    /** Append-only register: the date format goes only on date columns of rows this run chose. */
    formatDateCells(id, tab, cells, pattern) {
      const rule = policy[id];
      if (!rule?.appendOnly || tab !== rule.tab || !cells.every((c) => rule.writeRows.has(c.row) && c.row >= rule.minRow && rule.dateCols.has(columnLetter(c.col)))) throw new SyncError("write_blocked", "date format outside the new-row date cells");
      return sheets.formatDateCells(id, tab, cells, pattern);
    },
  };
}

/**
 * Lead Register: no values.append. Values go cell by cell with values.update, only on writeRows (the empty rows below the last used row,
 * chosen and re-checked empty by the worker) and writeCols (the 8 intake columns); formatting only on the same rows/columns. Nothing existing is editable. minRow keeps the header and the banner out.
 */
export function buildRegisterPolicy({ registerSheetId, registerTab, registerHeaderRow }) {
  return { [registerSheetId]: { tab: registerTab, cells: /^$^/, formatCells: /^[A-Z]{1,2}\d+$/, minRow: registerHeaderRow + 1, append: false, appendOnly: true, formatRows: new Set(), writeRows: new Set(), writeCols: new Set(), dateCols: new Set(), growTo: 0, insertAfter: null, insertedRows: new Set() } };
}

export function buildWritePolicy({ metaSheetId, metaTab, salesSheetId, salesTab, clidColumn, registerSheetId = null, registerTab = null, registerHeaderRow = 5 }) {
  const width = columnLetter(META_IDS_HEADER.length - 1);
  return {
    ...(registerSheetId && ![metaSheetId, salesSheetId].includes(registerSheetId) ? buildRegisterPolicy({ registerSheetId, registerTab, registerHeaderRow }) : {}),
    [metaSheetId]: { tab: metaTab, cells: new RegExp(`^A\\d+(:${width}\\d+)?$|^A(:${width})?$`), formatCells: new RegExp(`^[A-${width}]\\d+$`), headerNote: true, minRow: 2, append: true },
    // Sales sheet: exactly one cell of exactly one column, no appends, no header row.
    [salesSheetId]: { tab: salesTab, cells: new RegExp(`^${clidColumn}\\d+$`), formatCells: new RegExp(`^${clidColumn}\\d+$`), minRow: 2, append: false },
  };
}

// ---------- Meta IDs sheet: keyed upsert ----------
export const metaRowKey = (r) => `${cell(r.lead_ref)}|${cell(r.meta_id_type)}|${cell(r.meta_id)}`;
export const metaValues = (row) => META_IDS_HEADER.map((k) => cell(row[k]));

export function checkMetaHeader(sheetValues) {
  const head = (sheetValues?.[0] ?? []).map((v) => cell(v).trim());
  const ok = META_IDS_HEADER.every((name, i) => head[i] === name);
  if (!ok) throw new SyncError("meta_header_mismatch", "Meta IDs sheet header row does not match META_IDS_HEADER; refusing to write");
}

/**
 * sheetValues: the A:O grid read from the sheet (row 1 = header). osRows: objects from buildMetaIdRows.
 * Returns {updates:[{row, values, previous}], appends:[values], unchanged, duplicateSheetKeys, firstEmptyRow}.
 * Nothing in the result deletes or blanks a sheet row.
 */
export function planMetaIdsUpsert(sheetValues, osRows) {
  checkMetaHeader(sheetValues);
  const index = new Map(); let duplicateSheetKeys = 0;
  for (let i = 1; i < sheetValues.length; i++) {
    const r = sheetValues[i] ?? [];
    if (!cell(r[0]) && !cell(r[2]) && !cell(r[3])) continue;
    const key = `${cell(r[0])}|${cell(r[2])}|${cell(r[3])}`; // lead_ref | meta_id_type | meta_id
    if (index.has(key)) { duplicateSheetKeys++; continue; }
    index.set(key, i);
  }
  const wanted = new Map();
  for (const row of osRows) wanted.set(metaRowKey(row), row);
  const updates = []; const appends = []; let unchanged = 0;
  for (const [key, row] of wanted) {
    const values = metaValues(row);
    const at = index.get(key);
    if (at === undefined) { appends.push(values); continue; }
    const current = META_IDS_HEADER.map((_, c) => cell(sheetValues[at]?.[c]));
    if (current.some((v, c) => v !== values[c])) updates.push({ row: at + 1, values, previous: current });
    else unchanged++;
  }
  return { updates, appends, unchanged, duplicateSheetKeys };
}

// ---------- Sales sheet: column X only ----------
/**
 * phoneCol / clidCol: arrays from reading the whole P and X columns (index 0 = row 1). Finds the header row in
 * the first 10 rows and refuses to continue unless P is 'phone' and X is 'meta_wa_ctwa_clid' on the same row.
 */
export function locateSalesColumns(phoneCol, clidCol, cfg = DEFAULTS) {
  for (let r = 0; r < Math.min(10, Math.max(phoneCol.length, clidCol.length)); r++) {
    if (cell(phoneCol[r]).trim().toLowerCase() === cfg.phoneHeader && cell(clidCol[r]).trim() === cfg.clidHeader) return r;
  }
  throw new SyncError("sales_header_mismatch", `Home-owners columns ${cfg.phoneColumn}/${cfg.clidColumn} do not carry headers ${cfg.phoneHeader}/${cfg.clidHeader}; refusing to write`);
}

/**
 * leads: [{lead_ref, phone, ctwa_clid, created_at}] (OS side). Returns
 * {writes:[{row, value, lead_ref}], unchanged, unmatched:[{lead_ref, reason}], ambiguous:[{lead_ref, rows}], ambiguousDestination:[{lead_ref, row}], manual:[{lead_ref, row, edited, current}], conflicts}.
 * A cell is written only when it is empty or still holds the value this program wrote earlier for that lead (owned[lead_ref]);
 * anything else was typed by a person: skipped and reported, never overwritten.
 * Only ever plans a cell in the clid column of a data row; rows that do not match are reported, never created.
 */
export function planCtwaColumnX(phoneCol, clidCol, leads, cfg = DEFAULTS, owned = {}) {
  const headerRow = locateSalesColumns(phoneCol, clidCol, cfg);
  const byKey = new Map();
  for (let r = headerRow + 1; r < phoneCol.length; r++) {
    for (const key of phoneKeysFromCell(phoneCol[r])) {
      if (!byKey.has(key)) byKey.set(key, new Set());
      byKey.get(key).add(r);
    }
  }
  // one id per phone: the earliest lead's click id (the first click is the one OS keeps)
  const perPhone = new Map(); const unmatched = []; let conflicts = 0;
  for (const lead of leads) {
    if (!cell(lead.ctwa_clid)) continue;
    const key = phoneKey(lead.phone);
    if (!key) { unmatched.push({ lead_ref: lead.lead_ref, reason: "no_phone" }); continue; }
    const seen = perPhone.get(key);
    if (!seen) { perPhone.set(key, lead); continue; }
    if (seen.ctwa_clid !== lead.ctwa_clid) conflicts++;
    if (Date.parse(lead.created_at ?? "") < Date.parse(seen.created_at ?? "")) perPhone.set(key, lead);
  }
  const writes = []; const ambiguous = []; const ambiguousDestination = []; let unchanged = 0; const manual = [];
  // first decide which sheet row each phone's lead would write to, then look at rows that two different leads aim at
  const byRow = new Map();
  for (const [key, lead] of perPhone) {
    const rows = [...(byKey.get(key) ?? [])];
    if (rows.length === 0) { unmatched.push({ lead_ref: lead.lead_ref, reason: "no_row" }); continue; }
    if (rows.length > 1) { ambiguous.push({ lead_ref: lead.lead_ref, rows: rows.length }); continue; }
    if (!byRow.has(rows[0])) byRow.set(rows[0], []);
    byRow.get(rows[0]).push(lead);
  }
  for (const [row, aimed] of byRow) {
    // one cell cannot hold two different ids: a phone cell with two numbers that belong to different leads
    if (new Set(aimed.map((l) => l.ctwa_clid)).size > 1) { for (const l of aimed) ambiguousDestination.push({ lead_ref: l.lead_ref, row: row + 1 }); continue; }
    const lead = aimed.sort((x, y) => String(x.lead_ref).localeCompare(String(y.lead_ref)))[0];
    const current = cell(clidCol[row]).trim();
    if (current === lead.ctwa_clid) { unchanged++; continue; }
    if (current && current !== owned[lead.lead_ref]) {
      manual.push({ lead_ref: lead.lead_ref, row: row + 1, edited: owned[lead.lead_ref] !== undefined, current });
      continue;
    }
    writes.push({ row: row + 1, value: lead.ctwa_clid, lead_ref: lead.lead_ref });
  }
  writes.sort((a, b) => a.row - b.row);
  return { writes, unchanged, unmatched, ambiguous, ambiguousDestination, manual, conflicts };
}

// ---------- provenance marks (blue fill + note on every cell the program writes; people's cells are never formatted) ----------
export const BLUE = Object.freeze({ red: 0.85, green: 0.92, blue: 1 });   // written by OS
export const HEADER_NOTE = "本表全部由 OS 自动写入，请勿手改";
export const dubaiStamp = (ms) => new Date(ms + 4 * 3_600_000).toISOString().slice(0, 16).replace("T", " ");
/** Short, phone-free label of a lead: first 7 characters of the public reference, then stars. */
export const maskRef = (ref) => `${cell(ref).slice(0, 7)}****`;
export const noteWritten = (ms, ref) => `OS 同步 迪拜时间 ${dubaiStamp(ms)}｜来源：OS｜线索 ${maskRef(ref)}`;
export const noteUpdated = (ms, last) => `OS 更新 迪拜时间 ${dubaiStamp(ms)}｜上次 ${last ?? "首次"}`;

/** What read-back must find for each op: [{row, col, value?, bg?, note?}] (rowbg is checked on its first cell). */
export function expectedFromOps(ops) {
  return ops.map((o) => o.kind === "rowbg" ? { row: o.row, col: o.c1, bg: o.bg }
    : o.kind === "headernote" ? { row: o.row, col: o.col, note: o.note } : { row: o.row, col: o.col, value: o.value, bg: o.bg, note: o.note });
}
const near = (a, b) => Math.abs((a ?? 0) - (b ?? 0)) < 0.01;
const sameBg = (a, b) => near(a?.red, b?.red) && near(a?.green, b?.green) && near(a?.blue, b?.blue);
/** expected: expectedFromOps(); actual: [{value, bg, note}] in the same order. Returns the expected entries that differ. */
export function diffCellReadBack(expected, actual) {
  return expected.filter((e, i) => {
    const a = actual[i] ?? {};
    if (e.value !== undefined && cell(a.value) !== cell(e.value)) return true;
    if (e.bg !== undefined && !sameBg(a.bg, e.bg)) return true;
    if (e.note !== undefined && cell(a.note) !== e.note) return true;
    return false;
  });
}

// ---------- caps and verification ----------
export function assertWithinCap(planned, max) {
  if (!Number.isInteger(max) || max < 0) throw new SyncError("bad_cap", "max-writes must be a non-negative integer");
  if (planned > max) throw new SyncError("cap_exceeded", `planned ${planned} writes, above the cap of ${max}; nothing was written`);
}

/** expected/actual: arrays of {range, values}. Returns the ranges whose content differs (trailing blanks ignored). */
export function diffReadBack(expected, actual) {
  const trim = (rows) => (rows ?? []).map((r) => { const c = r.map(cell); while (c.length && c[c.length - 1] === "") c.pop(); return c; });
  const bad = [];
  for (let i = 0; i < expected.length; i++) {
    const want = trim(expected[i].values); const got = trim(actual[i]?.values ?? actual[i]);
    if (JSON.stringify(want) !== JSON.stringify(got)) bad.push(expected[i].range);
  }
  return bad;
}

// ---------- state ----------
export function emptyState() {
  return { version: 1, leads_cursor: null, events_cursor: null, pending_ctwa: {}, last_ok_at: null, last_run_at: null,
    consecutive_failures: 0, nas_uploaded: {}, x_written: {}, x_manual_marked: {}, meta_times: {}, meta_header_noted: false, pending_meta_format: {}, register_watermark: null, register_pending: {}, register_appended_total: 0 };
}
export function normalizeState(raw) {
  const base = emptyState();
  if (!raw || typeof raw !== "object") return base;
  return { ...base, ...raw, pending_ctwa: raw.pending_ctwa && typeof raw.pending_ctwa === "object" ? raw.pending_ctwa : {},
    nas_uploaded: raw.nas_uploaded && typeof raw.nas_uploaded === "object" ? raw.nas_uploaded : {},
    x_written: raw.x_written && typeof raw.x_written === "object" ? raw.x_written : {},
    x_manual_marked: raw.x_manual_marked && typeof raw.x_manual_marked === "object" ? raw.x_manual_marked : {},
    meta_times: raw.meta_times && typeof raw.meta_times === "object" ? raw.meta_times : {},
    pending_meta_format: raw.pending_meta_format && typeof raw.pending_meta_format === "object" ? raw.pending_meta_format : {},
    register_pending: raw.register_pending && typeof raw.register_pending === "object" ? raw.register_pending : {} };
}
/** Query lower bound: cursor minus the overlap, so a late-committing row is never skipped. Null = full read. */
export function sinceFromCursor(cursor, overlapSeconds = DEFAULTS.overlapSeconds) {
  const ms = Date.parse(cursor ?? "");
  return Number.isFinite(ms) ? new Date(ms - overlapSeconds * 1000).toISOString() : null;
}
export const maxIso = (...values) => {
  let best = null;
  for (const v of values) { const ms = Date.parse(v ?? ""); if (Number.isFinite(ms) && (best === null || ms > best)) best = ms; }
  return best === null ? null : new Date(best).toISOString();
};
/** Alert on the 3rd consecutive failure and then every 36th (3 hours at 5 minutes), not on every failed run. */
export const shouldAlert = (n) => n === 3 || (n > 3 && n % 36 === 0);

export function dubaiDay(ms) { return new Date(ms + 4 * 3_600_000).toISOString().slice(0, 10).replace(/-/g, ""); }

// ---------- CSV (for the nightly NAS file) ----------
export function parseCsv(text) {
  const rows = []; let row = []; let f = ""; let q = false;
  const t = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(f); f = ""; }
    else if (c === "\n") { row.push(f); rows.push(row); row = []; f = ""; }
    else if (c !== "\r") f += c;
  }
  if (f !== "" || row.length) { row.push(f); rows.push(row); }
  return rows;
}

// ---------- reconcile ----------
/** Compares OS rows with the sheet grid and (optionally) the latest nightly CSV rows. Counts and lead_refs only. */
export function reconcileMetaIds(osRows, sheetValues, nasRows) {
  const plan = planMetaIdsUpsert(sheetValues, osRows);
  const osKeys = new Set(osRows.map(metaRowKey));
  let sheetRows = 0; let extraInSheet = 0;
  for (let i = 1; i < sheetValues.length; i++) {
    const r = sheetValues[i] ?? [];
    if (!cell(r[0]) && !cell(r[2]) && !cell(r[3])) continue;
    sheetRows++;
    if (!osKeys.has(`${cell(r[0])}|${cell(r[2])}|${cell(r[3])}`)) extraInSheet++;
  }
  const out = { os_rows: osRows.length, sheet_rows: sheetRows, missing_in_sheet: plan.appends.length, outdated_in_sheet: plan.updates.length,
    extra_in_sheet: extraInSheet, duplicate_sheet_keys: plan.duplicateSheetKeys };
  if (nasRows) {
    const keys = new Set(); const header = nasRows[0] ?? [];
    const at = (n) => header.indexOf(n);
    for (let i = 1; i < nasRows.length; i++) keys.add(`${cell(nasRows[i][at("lead_ref")])}|${cell(nasRows[i][at("meta_id_type")])}|${cell(nasRows[i][at("meta_id")])}`);
    out.nas_rows = keys.size;
    out.nas_not_in_os = [...keys].filter((k) => !osKeys.has(k)).length;
    out.os_not_in_nas = [...osKeys].filter((k) => !keys.has(k)).length; // expected > 0 for rows created since the nightly file
  }
  out.drift = out.missing_in_sheet > 0 || out.outdated_in_sheet > 0 || out.duplicate_sheet_keys > 0 || (out.nas_not_in_os ?? 0) > 0;
  return out;
}

export function formatReport({ day, mode, meta, ctwa, health, notes = [] }) {
  const lines = [`NewMe OS -> Drive/NAS reconcile ${day} (${mode})`, ""];
  if (meta) {
    lines.push("Meta ID registry (OS vs sheet vs latest nightly file)");
    for (const [k, v] of Object.entries(meta)) lines.push(`  ${k}: ${v}`);
    lines.push("");
  }
  if (ctwa) {
    lines.push("Click-to-WhatsApp ids vs sales sheet column X (counts only)");
    for (const [k, v] of Object.entries(ctwa)) lines.push(`  ${k}: ${Array.isArray(v) ? v.length : v}`);
    lines.push("");
  }
  if (health) { lines.push("Worker health"); for (const [k, v] of Object.entries(health)) lines.push(`  ${k}: ${v}`); lines.push(""); }
  for (const n of notes) lines.push(n);
  return `${lines.join("\n").trimEnd()}\n`;
}
