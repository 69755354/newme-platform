// Lead Register append (S28 extension). Fake Sheets + fake OS reader: no network, no database, no Drive access.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { META_IDS_HEADER } from "../../src/lib/meta-ids-export.mjs";
import { SyncError, BLUE, DEFAULTS, buildWritePolicy, columnIndex, columnLetter, guardSheets } from "../../src/lib/os-drive-sync.mjs";
import { REGISTER_HEADER, WRITE_COLUMNS, DATE_PATTERN, rowFields, planRegisterLayout, stampToSerial, startTimingText, masterLeadId, selectRegisterCandidates, checkRegisterHeader } from "../../src/lib/os-register-append.mjs";
import { buildIndexes, decideChange } from "../../src/lib/drive-sync.mjs";
import { SOURCES, buildChanges, toTab } from "../../scripts/lib/drive-sync-sources.mjs";
import { createIo, parseArgs, runRegisterIdBackfill, runRegisterTimingBackfill, runSync } from "../../scripts/os-drive-nas-sync.mjs";

const META = DEFAULTS.metaSheetId; const SALES = DEFAULTS.salesSheetId; const REG = DEFAULTS.registerSheetId;
const A1 = /^([A-Z]+)(\d*)(?::([A-Z]+)(\d*))?$/;

/** In-memory spreadsheets. grids[id] = array of rows (strings). Records every write range. */
function fakeSheets(grids, titles = { [META]: "Registry", [SALES]: "Home-owners" }) {
  const writes = []; let requests = 0; const fmt = {}; const inject = { append: null, layout: null, insert: 0 }; const dateFmt = {}; const raw = {};
  const layout = { tables: [], protectedRanges: [], conditionalFormats: [] };
  const parse = (range) => {
    const bang = range.lastIndexOf("!"); const a1 = range.slice(bang + 1);
    const m = a1.match(A1); const c1 = columnIndex(m[1]); const c2 = columnIndex(m[3] ?? m[1]);
    const r1 = m[2] ? Number(m[2]) : 1; const r2 = m[3] !== undefined ? (m[4] ? Number(m[4]) : Infinity) : (m[2] ? r1 : Infinity);
    return { c1, c2, r1, r2 };
  };
  const read = (id, range) => {
    const { c1, c2, r1, r2 } = parse(range); const g = grids[id]; const out = [];
    for (let r = r1; r <= Math.min(r2, g.length); r++) { const row = []; for (let c = c1; c <= c2; c++) row.push(g[r - 1]?.[c] ?? ""); while (row.length && row[row.length - 1] === "") row.pop(); out.push(row); }
    return out;
  };
  const put = (id, range, values) => {
    const { c1, r1 } = parse(range); const g = grids[id];
    values.forEach((vals, i) => { while (g.length < r1 + i) g.push([]); vals.forEach((v, j) => { raw[`${id}:${r1 + i},${c1 + j}`] = v;
      // like Sheets: a number in a cell with the date format reads back as the formatted date, else as a bare number
      g[r1 + i - 1][c1 + j] = typeof v === "number" && dateFmt[`${id}:${r1 + i},${c1 + j}`] ? new Date(Math.round((v - 25569) * 86_400_000)).toISOString().slice(0, 16).replace("T", " ") : String(v); }); });
  };
  return {
    writes, grids, fmt, inject, layout, raw, dateFmt, layoutCalls: [], get requestCount() { return requests; },
    async getFirstSheetTitle(id) { requests++; return titles[id]; },
    async getValues(id, range) { requests++; return read(id, range); },
    async batchGetValues(id, ranges) { requests++; return ranges.map((r) => read(id, r)); },
    async batchUpdateValues(id, data) { requests++; for (const d of data) { writes.push({ id, range: d.range }); put(id, d.range, d.values); } return {}; },
    async getSheetId() { requests++; return 7; },
    async batchUpdateCells(id, tab, ops) {
      requests++;
      for (const o of ops) {
        if (o.kind === "rowbg") { writes.push({ id, range: `'${tab}'!${columnLetter(o.c1)}${o.row}:${columnLetter(o.c2)}${o.row}`, format: true }); for (let c = o.c1; c <= o.c2; c++) (fmt[`${id}:${o.row},${c}`] ??= {}).bg = o.bg; continue; }
        writes.push({ id, range: `'${tab}'!${columnLetter(o.col)}${o.row}`, format: true });
        const f = (fmt[`${id}:${o.row},${o.col}`] ??= {});
        if (o.kind === "headernote") { f.note = o.note; continue; }
        if (o.value !== undefined) put(id, `'${tab}'!${columnLetter(o.col)}${o.row}`, [[o.value]]);
        if (o.bg) f.bg = o.bg; if (o.note !== undefined) f.note = o.note;
      }
      return {};
    },
    async getTabLayout() { requests++; if (inject.layout === "read") throw new SyncError("http_500", "x"); return structuredClone(layout); },
    async extendTabLayout(id, tab, ops) {
      requests++; this.layoutCalls.push(ops); if (inject.layout === "write") throw new SyncError("http_400", "x");
      if (inject.headerLocked && ops.some((o) => o.kind === "table")) throw new SyncError("http_400", "protected"); // the whole batch is refused
      for (const o of ops) { if (o.kind === "table") layout.tables.find((t) => t.tableId === o.id).range = o.after; else if (o.kind === "protected") layout.protectedRanges.find((p) => p.protectedRangeId === o.id).range = o.after; else layout.conditionalFormats[o.index] = o.after; }
      return {};
    },
    inserts: [],
    async insertBlankRows(id, tab, { after, count }) { // like Sheets: rows below move down, a table ending there grows
      requests++; this.inserts.push({ after, count }); if (inject.layout === "write" || inject.insert-- > 0) throw new SyncError("http_400", "x");
      if (grids[id].length > after) grids[id].splice(after, 0, ...Array.from({ length: count }, () => []));
      for (const t of layout.tables) if (t.range.endRowIndex === after) t.range.endRowIndex += count;
      // inject.autofill: what a sheet table does to inserted rows when the request itself does not empty them. "copy" = the formula cell of the
      // row above (the phone column) shows up in every new row; "other" = content that is not a copy of the row above.
      if (inject.autofill) { while (grids[id].length < after + count) grids[id].push([]); for (let r = after; r < after + count; r++) { grids[id][r] = []; if (inject.autofill === "copy") grids[id][r][2] = grids[id][after - 1]?.[2] ?? ""; else grids[id][r][1] = `not a copy ${this.inserts.length}`; } }
      return {};
    },
    clears: [],
    async clearInsertedRows(id, tab, { from, to }) { requests++; this.clears.push({ from, to }); for (let r = from; r <= to; r++) grids[id][r - 1] = []; return {}; },
    async formatDateCells(id, tab, cells, pattern) { requests++; for (const c of cells) dateFmt[`${id}:${c.row},${c.col}`] = pattern; return {}; },
    async getCells(id, ranges) {
      requests++;
      return ranges.map((r) => { const { c1, r1 } = parse(r); const f = fmt[`${id}:${r1},${c1}`] ?? {}; return { value: grids[id][r1 - 1]?.[c1] ?? "", bg: f.bg ?? null, note: f.note ?? "" }; });
    },
    async appendValues(id, range, values) {
      requests++; const g = grids[id];
      if (inject.append === "lost") { inject.append = null; throw new SyncError("http_network", "lost before the sheet saw it"); }
      if (inject.append === "landed") { inject.append = null; values.forEach((v) => g.push([...v])); throw new SyncError("http_network", "landed but the answer was lost"); } const start = g.length + 1; values.forEach((v) => g.push([...v])); writes.push({ id, range: `append:${range}`, rows: values.length });
      return { updates: { updatedRange: `'${titles[id]}'!A${start}:O${start + values.length - 1}` } };
    },
  };
}
const salesGrid = () => [[...Array(15).fill("a"), "phone", ...Array(7).fill("b"), "meta_wa_ctwa_clid"].map((v, i) => (i === 15 ? "phone" : i === 23 ? "meta_wa_ctwa_clid" : v))];
const HEAD = [...REGISTER_HEADER, "Column 39"];
const col = (n) => HEAD.indexOf(n);
const regRow = (o) => HEAD.map((h) => o[h] ?? "");
const regGrid = (rows = [], head = HEAD) => [[], [], [], [], [...head], ...rows]; // banner rows 1-4, header on row 5
const TITLES = { [META]: "Registry", [SALES]: "Home-owners", [REG]: "Lead Register" };
const NOW = Date.parse("2026-11-20T10:00:00Z");
const rng = (a, b, c, d) => ({ sheetId: 7, startRowIndex: a, endRowIndex: b, startColumnIndex: c, endColumnIndex: d });
/** Same shape as the live sheet: header protection, O:AS protection, whole-area rules (one split in two) and one rule for a single old row. */
const layoutTo = (end) => ({ tables: [{ tableId: "T1", range: rng(4, end, 0, 45) }],
  protectedRanges: [{ protectedRangeId: 1, range: rng(0, 5, 0, 45) }, { protectedRangeId: 2, range: rng(5, end, 14, 45) }],
  conditionalFormats: [{ ranges: [rng(204, 205, 0, 1)], booleanRule: { x: 0 } }, { ranges: [rng(5, end, 8, 9)], booleanRule: { x: 1 } }, { ranges: [rng(5, 5, 1, 2), rng(5, end, 1, 2)], booleanRule: { x: 2 } }] });
const world = (rows = [], head = HEAD) => { const s = fakeSheets({ [META]: [[...META_IDS_HEADER]], [SALES]: salesGrid(), [REG]: regGrid(rows, head) }, TITLES); Object.assign(s.layout, layoutTo(5 + rows.length)); return s; };

const lead = (n, extra = {}) => ({ id: `0000000${n}-aaaa-0000-0000-000000000000`, customer_name: `Test Person ${n}`, phone: `+97150111000${n}`, email: `t${n}@example.invalid`, source: "website",
  meta_leadgen_id: null, ctwa_clid: null, campaign_name: "Camp", ad_name: "Ad", created_at: "2026-11-20T11:00:00.000Z", updated_at: "2026-11-20T11:00:00.000Z", archived: false,
  import_fingerprint: null, drive_sync: null, register_append: null, stage: "new", final_status: "", ...extra });
function osReader(leads) {
  const calls = { marks: [], failMark: 0 };
  return { calls,
    async leadsChangedSince() { return []; }, async leadIdsWithEventsSince() { return []; }, async leadsByIds() { return []; },
    async eventsForLeads() { return { formEvents: [], whatsappEvents: [] }; },
    async leadsForRegister(since) { return leads.filter((l) => Date.parse(l.created_at) > Date.parse(since)); },
    async markRegisterAppended(id, info, fp) {
      if (calls.failMark > 0) { calls.failMark--; throw new SyncError("lead_mark_failed"); }
      const l = leads.find((x) => x.id === id); l.register_append = info; if (!l.import_fingerprint) l.import_fingerprint = fp; calls.marks.push(id);
    } };
}
const nas = { async upload() {} };
const mk = () => createIo(mkdtempSync(join(tmpdir(), "reg-")), join(tmpdir(), "none"));
const cfgOn = { ...DEFAULTS, registerAppend: true };
const run = (sheets, reader, io, { now = NOW, cfg = cfgOn, args = {} } = {}) => runSync({ osReader: reader, sheets, nas, io, cfg, args: { maxWrites: 200, ...args }, now: () => now, log: () => {} });
const regWrites = (sheets) => sheets.writes.filter((w) => w.id === REG);
const appended = (sheets) => sheets.grids[REG].slice(5);

test("switch off: nothing is read from or written to the register", async () => {
  const sheets = world(); const io = mk();
  const r = await run(sheets, osReader([lead(1)]), io, { cfg: DEFAULTS });
  assert.equal(r.summary.register, undefined); assert.equal(regWrites(sheets).length, 0); assert.equal(io.readState().register_watermark, null);
});

test("header mismatch: refuses to write the register, the rest of the sync still runs", async () => {
  const bad = [...HEAD]; bad[col("Primary phone")] = "Phone";
  for (const head of [bad, HEAD.filter((h) => h !== "Master Lead ID"), [...HEAD.slice(0, 3).reverse(), ...HEAD.slice(3)]]) {
    const sheets = world([], head); const io = mk(); const rd = osReader([lead(1, { created_at: "2026-11-20T11:00:00.000Z" })]);
    io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
    const r = await run(sheets, rd, io);
    assert.equal(r.summary.register.error, "register_header_mismatch"); assert.equal(r.exitCode, 1);
    assert.equal(regWrites(sheets).length, 0); assert.equal(rd.calls.marks.length, 0);
  }
});

test("header check accepts extra trailing / blank columns but needs every name once, in order", () => {
  assert.doesNotThrow(() => checkRegisterHeader([[...HEAD.slice(0, 5), "", ...HEAD.slice(5), "Extra"]]));
  assert.throws(() => checkRegisterHeader([[...HEAD, "Master Lead ID"]]), (e) => e.code === "register_header_mismatch");
});

test("watermark: first enabled run only sets it; old leads are never backfilled; later leads are appended", async () => {
  const sheets = world(); const io = mk();
  const old = lead(1, { created_at: "2026-11-19T08:00:00.000Z" }); const rd = osReader([old]);
  const r1 = await run(sheets, rd, io);
  assert.equal(io.readState().register_watermark, new Date(NOW).toISOString());
  assert.equal(r1.summary.register.would_append, 0); assert.equal(regWrites(sheets).length, 0);
  const fresh = lead(2, { created_at: "2026-11-20T10:03:00.000Z" }); const rd2 = osReader([old, fresh]);
  const r2 = await run(sheets, rd2, io, { now: NOW + 300_000 });
  assert.equal(r2.exitCode, 0); assert.equal(appended(sheets).length, 1);
  assert.equal(appended(sheets)[0][col("Master Lead ID")], masterLeadId(fresh));
  assert.equal(rd2.calls.marks.length, 1); assert.equal(old.register_append, null);
  // the pure rule: not at the watermark, not before it, not archived, not sheet-born
  const sel = selectRegisterCandidates([lead(3, { created_at: "2026-11-20T10:00:00.000Z" }), lead(4, { archived: true }), lead(5, { import_fingerprint: "x" }), lead(6, { drive_sync: { inserted_by: "drive_sync" } }), lead(7, { source: "show_room" }), lead(8, { phone: "", email: "" }), lead(9)], "2026-11-20T10:00:00.000Z");
  assert.equal(sel.candidates.length, 1); assert.equal(sel.skipped.before_watermark, 1); assert.equal(sel.skipped.archived, 1);
});

test("only the intake columns are written, with Dubai received time and channel; all other cells stay empty", async () => {
  const sheets = world(); const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  await run(sheets, osReader([lead(1, { source: "fb", meta_leadgen_id: "123456789012345" })]), io);
  const row = appended(sheets)[0];
  assert.equal(row[col("Master Lead ID")], "META-123456789012345"); assert.equal(row[col("Received at")], "2026-11-20 15:00"); assert.equal(row[col("Intake channel")], "FB Form");
  assert.equal(row[col("Client")], "Test Person 1"); assert.equal(row[col("Campaign")], "Camp");
  const written = new Set(WRITE_COLUMNS.map(col));
  row.forEach((v, c) => { if (!written.has(c)) assert.equal(v ?? "", "", `column ${HEAD[c]} must stay empty`); });
  for (const h of ["Assigned to", "Dispatch status", "Routing note", "Lead quality", "Next action", "Test record"]) assert.equal(row[col(h)] ?? "", "");
});

test("provenance: every written cell is light blue with the OS note, nothing else is marked", async () => {
  const sheets = world(); const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  const l = lead(1); await run(sheets, osReader([l]), io);
  const written = new Set(WRITE_COLUMNS.map(col));
  for (let c = 0; c < HEAD.length; c++) {
    const f = sheets.fmt[`${REG}:6,${c}`];
    if (written.has(c) && appended(sheets)[0][c]) { assert.deepEqual(f.bg, BLUE); assert.match(f.note, /^OS 写入 迪拜时间 \d{4}-\d{2}-\d{2} \d{2}:\d{2}｜来源：OS｜线索 NM-[0-9a-f]{4}\*{4}$/); } else assert.equal(f, undefined, `column ${HEAD[c]} must not be formatted`);
  }
  assert.ok(!JSON.stringify(sheets.fmt).includes("Test Person") && !JSON.stringify(sheets.fmt).includes("+9715"));
});

test("dedupe: by Master Lead ID (adopted, not appended), by phone, by Meta lead id, inside one batch", async () => {
  const a = lead(1); const b = lead(2); const c = lead(3, { phone: "+971 50 111 0003" }); const d = lead(4, { source: "fb", meta_leadgen_id: "555555555555", phone: "+971509990004" });
  const dupBatch = lead(5, { phone: "050 111 0006", created_at: "2026-11-20T11:01:00.000Z" }); const dupBatch2 = lead(6, { phone: "+971501110006", created_at: "2026-11-20T11:02:00.000Z" });
  const sheets = world([
    regRow({ "Master Lead ID": masterLeadId(a), "Primary phone": "+971500000000" }),            // key present, other phone
    regRow({ "Master Lead ID": "LEGACY-77", "Primary phone": "p:+971501110002" }),               // phone of b under a different key
    regRow({ "Master Lead ID": "LEGACY-78", "Source lead ID": "l:555555555555", "Primary phone": "000" }), // leadgen of d in source id
  ]);
  const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  const rd = osReader([a, b, c, d, dupBatch, dupBatch2]);
  const r = await run(sheets, rd, io);
  assert.equal(r.summary.register.already_present_adopt, 1);
  assert.deepEqual(sheets.grids[REG].slice(8).map((x) => x[col("Master Lead ID")]).sort(), [masterLeadId(c), masterLeadId(dupBatch)].sort()); // c: "+971 50 111 0003" is NOT on the sheet -> appended
  assert.equal(r.summary.register.skipped.phone_in_register, 1); assert.equal(r.summary.register.skipped.meta_id_in_register, 1); assert.equal(r.summary.register.skipped.duplicate_in_batch, 1);
  assert.ok(a.register_append?.row === 6); // the row already there was adopted: marked in OS, no new row
});

test("idempotent: a second run, a crash after the append, and a lost append answer never create a second row", async () => {
  const sheets = world(); const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  const l1 = lead(1); const l2 = lead(2); const rd = osReader([l1, l2]); rd.calls.failMark = 1; // OS mark fails once, after the sheet already has the row
  const r1 = await run(sheets, rd, io);
  assert.equal(r1.exitCode, 1); assert.equal(r1.summary.register.error, "lead_mark_failed"); assert.equal(appended(sheets).length, 2);
  assert.ok(Object.keys(io.readState().register_pending).length >= 1);
  const r2 = await run(sheets, rd, io, { now: NOW + 300_000 });
  assert.equal(r2.exitCode, 0); assert.equal(appended(sheets).length, 2); assert.equal(rd.calls.marks.length, 2); assert.deepEqual(io.readState().register_pending, {});
  const before = sheets.writes.length; await run(sheets, rd, io, { now: NOW + 600_000 });
  assert.equal(sheets.writes.slice(before).filter((w) => w.id === REG).length, 0);
  // append whose answer is lost although the row landed
  const s2 = world(); const io2 = mk(); io2.writeState({ ...io2.readState(), register_watermark: "2026-11-20T09:00:00.000Z" }); { const orig = s2.batchUpdateValues; let once = true; s2.batchUpdateValues = async (i, d) => { const r = await orig(i, d); if (i === REG && once) { once = false; throw new SyncError("http_network", "answer lost"); } return r; }; }
  const l3 = lead(3); const r3 = await run(s2, osReader([l3]), io2);
  assert.equal(r3.exitCode, 0); assert.equal(s2.grids[REG].slice(5).length, 1);
});

test("crash between append and colour: the next run colours the row once and marks the lead", async () => {
  const sheets = world(); const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  const l = lead(1); const rd = osReader([l]);
  const orig = sheets.batchUpdateCells; let boom = true;
  sheets.batchUpdateCells = async (id, tab, ops) => { if (id === REG && boom) { boom = false; throw new SyncError("http_network", "down"); } return orig(id, tab, ops); };
  const r1 = await run(sheets, rd, io); assert.equal(r1.exitCode, 1); assert.equal(appended(sheets).length, 1); assert.equal(sheets.fmt[`${REG}:6,0`], undefined);
  const r2 = await run(sheets, rd, io, { now: NOW + 300_000 });
  assert.equal(r2.exitCode, 0); assert.equal(appended(sheets).length, 1); assert.deepEqual(sheets.fmt[`${REG}:6,${col("Master Lead ID")}`].bg, BLUE); assert.equal(l.register_append.row, 6);
});

test("round trip: the S29 matcher finds the appended row's OS lead; no duplicate lead would be inserted", async () => {
  const leads = [lead(1, { source: "fb", meta_leadgen_id: "123456789012345" }), lead(2, { source: "whatsapp", ctwa_clid: "CLID_x_abcdefghij", phone: "050 111 0002" }), lead(3, { source: "website", phone: "+971 50 111 0003" })];
  const sheets = world(); const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  await run(sheets, osReader(leads), io);
  assert.equal(appended(sheets).length, 3);
  const src = SOURCES.find((s) => s.key === "lead_register");
  const tab = toTab(src, sheets.grids[REG].slice(4).map((r) => [...r, ...Array(Math.max(0, HEAD.length - r.length)).fill("")]));
  assert.deepEqual(tab.missing, []);
  const changes = buildChanges({ lead_register: tab }, {});
  assert.equal(changes.length, 3);
  const cfg = { allowInsert: true, allowUnarchive: false, writeNextDate: false };
  for (const withFingerprint of [true, false]) {
    const osLeads = leads.map((l) => ({ id: l.id, phone: l.phone, email: l.email, meta_leadgen_id: l.meta_leadgen_id, import_fingerprint: withFingerprint ? l.import_fingerprint : null, archived: false, stage: "new", updated_at: l.updated_at, drive_sync: null }));
    if (withFingerprint) assert.ok(osLeads.every((l) => l.import_fingerprint), "OS lead carries the fingerprint of its Master Lead ID");
    const idx = buildIndexes(osLeads);
    for (const ch of changes) {
      assert.ok(!ch.hold_reason, `S29 must understand ${ch.key.slice(0, 3)}- prefix`);
      const d = decideChange(ch, idx, cfg);
      assert.notEqual(d.action, "insert", "a duplicate lead would have been created");
      assert.ok(osLeads.some((l) => l.id === d.lead_id), "matched an OS lead");
    }
    const byKey = Object.fromEntries(changes.map((c) => [c.key, decideChange(c, idx, cfg).lead_id]));
    assert.equal(byKey[masterLeadId(leads[0])], leads[0].id); assert.equal(byKey[masterLeadId(leads[1])], leads[1].id); assert.equal(byKey[masterLeadId(leads[2])], leads[2].id);
  }
});

test("write whitelist: only the 8 write columns of empty rows chosen by the worker; no edits, no append, no other tab, no wide formats", async () => {
  const sheets = world([regRow({ "Master Lead ID": "LEGACY-1" })]); const policy = buildWritePolicy({ ...DEFAULTS, metaTab: "Registry", registerSheetId: REG, registerTab: "Lead Register", registerHeaderRow: 5 });
  const g = guardSheets(sheets, policy); const blocked = (f) => assert.rejects(Promise.resolve().then(f), (e) => e.code === "write_blocked");
  const w = (range) => g.batchUpdateValues(REG, [{ range, values: [["x"]] }]);
  await blocked(() => w("'Lead Register'!A6")); // not chosen yet
  policy[REG].writeRows.add(7); policy[REG].formatRows.add(7); policy[REG].writeCols.add("A"); policy[REG].writeCols.add("D");
  await blocked(() => w("'Lead Register'!A6")); // existing row
  await blocked(() => w("'Lead Register'!B7")); // not a write column
  await blocked(() => w("'Lead Register'!A7:D7")); // not a single cell
  await blocked(() => w("'Other tab'!A7"));
  await blocked(() => g.appendValues(REG, "'Lead Register'!A5", [["x"]])); // values.append is never allowed
  await blocked(() => g.batchUpdateCells(REG, "Lead Register", [{ kind: "cell", row: 6, col: 0, bg: BLUE, note: "n" }]));
  await blocked(() => g.batchUpdateCells(REG, "Lead Register", [{ kind: "cell", row: 7, col: 1, bg: BLUE, note: "n" }])); // not a write column
  await blocked(() => g.batchUpdateCells(REG, "Lead Register", [{ kind: "cell", row: 7, col: 0, value: "x", bg: BLUE }]));
  await blocked(() => g.batchUpdateCells(REG, "Lead Register", [{ kind: "rowbg", row: 7, c1: 0, c2: 3, bg: BLUE }]));
  await blocked(() => g.batchUpdateCells(REG, "Lead Register", [{ kind: "headernote", row: 1, col: 0, note: "n" }]));
  await w("'Lead Register'!A7"); await w("'Lead Register'!D7");
  await g.batchUpdateCells(REG, "Lead Register", [{ kind: "cell", row: 7, col: 3, bg: BLUE, note: "n" }]);
  const noRegister = buildWritePolicy({ ...DEFAULTS, metaTab: "Registry", registerSheetId: null }); assert.equal(noRegister[REG], undefined);
  await blocked(() => guardSheets(sheets, noRegister).batchUpdateValues(REG, [{ range: "'Lead Register'!A7", values: [["x"]] }]));
});

test("no values.append, last row = last row with ANY cell, non-empty target refused, Instagram form lead is FB Form", async () => {
  // sparse register: last used row is 12 (only a far column filled), blank rows inside
  const rows = [regRow({ "Master Lead ID": "LEGACY-1" }), regRow({}), regRow({ "Master Lead ID": "LEGACY-2" }), regRow({}), regRow({}), regRow({ "Next action": "call" }), regRow({}), regRow({ "Sales Lead ID": "S9" })];
  const sheets = world(rows); const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  let appendCalled = false; const oa = sheets.appendValues; sheets.appendValues = (...a) => { appendCalled = true; return oa(...a); };
  const ig = lead(1, { source: "ins", meta_leadgen_id: "123456789012345" });
  await run(sheets, osReader([ig]), io);
  assert.equal(appendCalled, false);
  const lastExisting = 5 + rows.length; // header row 5 + 8 rows = row 13
  assert.equal(sheets.grids[REG][lastExisting][col("Master Lead ID")], masterLeadId(ig)); // landed on row lastExisting+1
  assert.equal(sheets.grids[REG][lastExisting][col("Intake channel")], "FB Form");
  // target row not empty (someone typed in it between planning and writing)
  const s2 = world(rows); const io2 = mk(); io2.writeState({ ...io2.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  const og = s2.getValues; let n = 0; s2.getValues = async (id, range) => { if (id === REG && /^'Lead Register'!A\d+:AS\d+$/.test(range) && !/A5:/.test(range)) { s2.grids[REG][lastExisting] = ["intruder"]; } n++; return og(id, range); };
  const r = await run(s2, osReader([lead(2)]), io2);
  assert.equal(r.summary.register.error, "register_target_not_empty"); assert.equal(s2.grids[REG][lastExisting][0], "intruder"); assert.equal(s2.writes.filter((x) => x.id === REG).length, 0);
});

test("caps: over the per-run append limit or --max-writes writes nothing to the register", async () => {
  const many = Array.from({ length: 31 }, (_, i) => lead(i % 10, { id: `1000${String(i).padStart(4, "0")}-aaaa-0000-0000-000000000000`, phone: `+9715099${String(i).padStart(5, "0")}`, created_at: "2026-11-20T11:00:00.000Z" }));
  const sheets = world(); const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  const r = await run(sheets, osReader(many), io); assert.equal(r.summary.register.error, "register_cap_exceeded"); assert.equal(regWrites(sheets).length, 0); assert.equal(r.exitCode, 1);
  const s2 = world(); const io2 = mk(); io2.writeState({ ...io2.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  await assert.rejects(run(s2, osReader([lead(1), lead(2)]), io2, { args: { maxWrites: 1 } }), (e) => e.code === "cap_exceeded"); assert.equal(regWrites(s2).length, 0);
});

test("dry run: counts only, no personal data, no writes, no watermark change", async () => {
  const sheets = world(); const io = mk(); const l = lead(1, { customer_name: "Zed Unique", phone: "+971509876543" });
  const r = await run(sheets, osReader([l]), io, { cfg: DEFAULTS, args: { dryRun: true, registerSince: "2026-11-20T09:00:00.000Z" } });
  assert.equal(r.summary.register.would_append, 1); const txt = JSON.stringify(r.summary);
  assert.ok(!/Zed|9876543|example\.invalid/.test(txt)); assert.equal(sheets.writes.length, 0); assert.equal(io.readState().register_watermark, null); assert.equal(l.register_append, null);
  const none = await run(world(), osReader([l]), mk(), { cfg: DEFAULTS, args: { dryRun: true } }); assert.equal(none.summary.register, undefined);
});

// ---------- WhatsApp click id + ad ids (AK..AN) ----------
const waLead = (n, extra = {}) => lead(n, { source: "whatsapp", ctwa_clid: `AffCLID${n}xyz`, campaign_id: `12000${n}`, adset_id: `23000${n}`, ad_id: `34000${n}`, ...extra });

test("append: WhatsApp lead gets ctwa:<clid> and c:/as:/ag: ids; form lead gets l:<leadgen> and its ids", async () => {
  const sheets = world(); const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  const wa = waLead(1); const form = lead(2, { source: "fb", meta_leadgen_id: "123456789012345", campaign_id: "111", adset_id: "222", ad_id: "333" });
  await run(sheets, osReader([wa, form]), io);
  const [r1, r2] = appended(sheets);
  assert.equal(r1[col("Master Lead ID")], masterLeadId(wa)); assert.match(r1[col("Master Lead ID")], /^WA-NM-/);
  assert.equal(r1[col("Source lead ID")], "ctwa:AffCLID1xyz"); assert.equal(r1[col("Campaign ID")], "c:120001"); assert.equal(r1[col("Adset ID")], "as:230001"); assert.equal(r1[col("Ad ID")], "ag:340001");
  assert.equal(r2[col("Source lead ID")], "l:123456789012345"); assert.equal(r2[col("Campaign ID")], "c:111"); assert.equal(r2[col("Adset ID")], "as:222"); assert.equal(r2[col("Ad ID")], "ag:333");
  assert.equal(sheets.fmt[`${REG}:6,${col("Source lead ID")}`].bg, BLUE); // blue + note like the other written cells
  assert.ok(sheets.fmt[`${REG}:6,${col("Ad ID")}`].note);
});

test("append: WhatsApp lead without ad ids writes only the click id; ids OS lacks stay empty", async () => {
  const sheets = world(); const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  await run(sheets, osReader([waLead(1, { campaign_id: null, adset_id: "", ad_id: null })]), io);
  const row = appended(sheets)[0];
  assert.equal(row[col("Source lead ID")], "ctwa:AffCLID1xyz");
  for (const n of ["Campaign ID", "Adset ID", "Ad ID"]) assert.ok(!row[col(n)]);
});

// ---------- one-off backfill ----------
const bfLeads = () => [waLead(1), waLead(2, { campaign_id: null, adset_id: null, ad_id: null }), waLead(3), lead(4, { source: "fb", meta_leadgen_id: "123456789012345", campaign_id: "9" })];
const bfRows = (ls) => [
  regRow({ "Master Lead ID": masterLeadId(ls[0]), Client: "A" }),                                              // row 6: all four empty -> filled
  regRow({ "Master Lead ID": masterLeadId(ls[1]), Client: "B" }),                                              // row 7: click id only
  regRow({ "Master Lead ID": masterLeadId(ls[2]), Client: "C", "Source lead ID": "human value", "Ad ID": "ag:777" }), // row 8: human cells kept, Campaign/Adset filled
  regRow({ "Master Lead ID": masterLeadId(ls[3]), Client: "D" }),                                              // row 9: META- row: never touched
  regRow({ "Master Lead ID": "LEGACY-1", Client: "E" }),                                                       // row 10: not ours
  regRow({ "Master Lead ID": "WA-NM-ffffffffffff", Client: "F" }),                                             // row 11: lead unknown
];
const bfRun = (sheets, ls, args, io = mk()) => runRegisterIdBackfill({ osReader: null, sheets, io, cfg: DEFAULTS, args: { maxWrites: 200, ...args }, now: () => NOW, leadsOverride: ls });

test("backfill dry-run (default): plans only empty AK..AN cells of WA-NM- rows, writes nothing", async () => {
  const ls = bfLeads(); const sheets = world(bfRows(ls)); const before = JSON.stringify(sheets.grids[REG]);
  const r = await bfRun(sheets, ls, {});
  assert.equal(r.summary.mode, "dry_run"); assert.equal(r.summary.written, 0);
  assert.equal(r.summary.cells, 4 + 1 + 2); assert.equal(r.summary.rows, 3);
  assert.equal(regWrites(sheets).length, 0); assert.equal(JSON.stringify(sheets.grids[REG]), before);
  assert.equal(JSON.stringify(r.summary).includes("AffCLID"), false); // counts only, no ids in the output
});

test("backfill --execute: fills only empty cells, blue + note, never touches other cells; second run is a no-op", async () => {
  const ls = bfLeads(); const sheets = world(bfRows(ls)); const io = mk();
  const before = sheets.grids[REG].map((r) => [...r]);
  const r = await bfRun(sheets, ls, { execute: true }, io);
  assert.equal(r.summary.written, 7);
  const g = sheets.grids[REG];
  assert.equal(g[5][col("Source lead ID")], "ctwa:AffCLID1xyz"); assert.equal(g[5][col("Ad ID")], "ag:340001");
  assert.equal(g[6][col("Source lead ID")], "ctwa:AffCLID2xyz"); assert.ok(!g[6][col("Campaign ID")]);
  assert.equal(g[7][col("Source lead ID")], "human value"); assert.equal(g[7][col("Ad ID")], "ag:777"); // human values kept
  assert.equal(g[7][col("Campaign ID")], "c:120003"); assert.equal(g[7][col("Adset ID")], "as:230003");
  assert.deepEqual(g[8], before[8]); assert.deepEqual(g[9], before[9]); assert.deepEqual(g[10], before[10]); // META, legacy, unknown rows untouched
  // every changed cell is inside AK..AN of a WA-NM- row
  const idCols = new Set(["Source lead ID", "Campaign ID", "Adset ID", "Ad ID"].map(col));
  g.forEach((row, i) => row.forEach((v, c) => { if (v !== (before[i]?.[c] ?? "")) assert.ok(idCols.has(c) && [5, 6, 7].includes(i), `unexpected change at row ${i + 1} col ${c}`); }));
  assert.equal(sheets.fmt[`${REG}:6,${col("Source lead ID")}`].bg, BLUE); assert.match(sheets.fmt[`${REG}:6,${col("Source lead ID")}`].note, /^OS 补写编号/);
  assert.equal(sheets.fmt[`${REG}:8,${col("Source lead ID")}`], undefined); // the human cell is not coloured
  assert.ok(regWrites(sheets).every((w) => w.id === REG));
  const n = sheets.writes.length; const again = await bfRun(sheets, ls, { execute: true }, io);
  assert.equal(again.summary.cells, 0); assert.equal(sheets.writes.length, n);
});

test("backfill: header mismatch writes nothing; duplicate Master Lead ID on the sheet is skipped; cap is enforced", async () => {
  const ls = bfLeads(); const bad = [...HEAD]; bad[col("Primary phone")] = "Phone";
  await assert.rejects(bfRun(world(bfRows(ls), bad), ls, { execute: true }), (e) => e.code === "register_header_mismatch");
  const dup = world([...bfRows(ls), regRow({ "Master Lead ID": masterLeadId(ls[0]) })]);
  const r = await bfRun(dup, ls, { execute: true });
  assert.equal(r.summary.skipped.duplicate_master_id, 2); assert.equal(dup.grids[REG][5][col("Source lead ID")], "");
  const capped = world(bfRows(ls));
  await assert.rejects(bfRun(capped, ls, { execute: true, maxWrites: 3 }), (e) => e.code === "cap_exceeded"); assert.equal(regWrites(capped).length, 0);
});

test("backfill: a cell filled by someone between plan and write is not overwritten (fresh re-read)", async () => {
  const ls = bfLeads(); const sheets = world(bfRows(ls)); const orig = sheets.getValues; let n = 0;
  sheets.getValues = async (id, range) => { const out = await orig(id, range); if (++n === 1) sheets.grids[REG][5][col("Source lead ID")] = "typed meanwhile"; return out; };
  await bfRun(sheets, ls, { execute: true });
  assert.equal(sheets.grids[REG][5][col("Source lead ID")], "typed meanwhile"); assert.equal(sheets.grids[REG][5][col("Ad ID")], "ag:340001");
});

test("parseArgs: --execute only with --backfill-register-ids", () => {
  assert.equal(parseArgs(["--backfill-register-ids"]).execute, false);
  assert.equal(parseArgs(["--backfill-register-ids", "--execute"]).execute, true);
  assert.throws(() => parseArgs(["--execute"]), (e) => e.code === "usage");
});

// ---------- lead hygiene 12-01: the form's "When do you want to start?" answer reaches the register ----------
test("startTimingText: the four form options, unknown option shown cleaned, nothing when unanswered", () => {
  assert.equal(startTimingText({ start_timing: "within_1_month" }), "Start: within 1 month");
  assert.equal(startTimingText({ start_timing: "1_3_months" }), "Start: 1-3 months");
  assert.equal(startTimingText({ start_timing: "3_6_months" }), "Start: 3-6 months");
  assert.equal(startTimingText({ start_timing: "just_researching" }), "Start: just researching");
  assert.equal(startTimingText({ start_timing: "Next_Year!!" }), "Start: next year");
  assert.equal(startTimingText({ start_timing: null }), ""); assert.equal(startTimingText({}), ""); assert.equal(startTimingText(null), "");
});

test("new form row: Requirement / Context carries the start timing; leads without an answer leave it empty; Segment is never written", async () => {
  const sheets = world(); const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  const withT = lead(1, { source: "ins", meta_leadgen_id: "123456789012345", start_timing: "just_researching" });
  const without = lead(2, { source: "ins", meta_leadgen_id: "223456789012345" });
  await run(sheets, osReader([withT, without]), io);
  const rows = appended(sheets);
  assert.equal(rows[0][col("Requirement / Context")], "Start: just researching");
  assert.equal(rows[1][col("Requirement / Context")] ?? "", "");
  for (const r of rows) assert.equal(r[col("Segment")] ?? "", "");
  assert.equal(sheets.fmt[`${REG}:6,${col("Requirement / Context")}`].bg, BLUE); // marked as OS-written like the other cells
});

const tmLeads = () => [lead(1, { source: "ins", meta_leadgen_id: "123456789012345", start_timing: "within_1_month" }),
  lead(2, { source: "fb", meta_leadgen_id: "223456789012345", start_timing: "just_researching" }),
  lead(3, { source: "ins", meta_leadgen_id: "323456789012345", start_timing: "3_6_months" }),
  lead(4, { source: "ins", meta_leadgen_id: "423456789012345", start_timing: null })];
const tmRows = (ls) => [
  regRow({ "Master Lead ID": masterLeadId(ls[0]), Client: "A" }),                                            // sheet row 6: empty cell -> filled
  regRow({ "Master Lead ID": masterLeadId(ls[1]), "Requirement / Context": "Customer wants cinema" }),       // row 7: a person's text -> kept
  regRow({ "Master Lead ID": masterLeadId(ls[2]), Segment: "B2C" }),                                         // row 8: filled, Segment untouched
  regRow({ "Master Lead ID": masterLeadId(ls[3]) }),                                                         // row 9: no answer -> untouched
  regRow({ "Master Lead ID": "META-999999999999999" })];                                                     // row 10: unknown to OS -> untouched
const tmRun = (sheets, ls, args, io = mk()) => runRegisterTimingBackfill({ osReader: null, sheets, io, cfg: DEFAULTS, args: { maxWrites: 200, ...args }, now: () => NOW, leadsOverride: ls });

test("timing backfill dry-run (default) writes nothing and reports counts only", async () => {
  const ls = tmLeads(); const sheets = world(tmRows(ls)); const before = JSON.stringify(sheets.grids[REG]);
  const r = await tmRun(sheets, ls, {});
  assert.equal(r.summary.mode, "dry_run"); assert.equal(r.summary.cells, 2); assert.equal(r.summary.skipped.cell_not_empty, 1); assert.equal(r.summary.written, 0);
  assert.equal(regWrites(sheets).length, 0); assert.equal(JSON.stringify(sheets.grids[REG]), before);
});

test("timing backfill --execute: only empty Requirement / Context cells of matching rows change; people's text kept; idempotent", async () => {
  const ls = tmLeads(); const sheets = world(tmRows(ls)); const io = mk(); const before = sheets.grids[REG].map((r) => [...r]);
  const r = await tmRun(sheets, ls, { execute: true }, io);
  assert.equal(r.summary.written, 2);
  const g = sheets.grids[REG]; const c = col("Requirement / Context");
  assert.equal(g[5][c], "Start: within 1 month"); assert.equal(g[7][c], "Start: 3-6 months");
  assert.equal(g[6][c], "Customer wants cinema"); assert.ok(!g[8][c]); assert.ok(!g[9][c]);
  g.forEach((row, i) => row.forEach((v, j) => { if (v !== (before[i]?.[j] ?? "")) assert.ok(j === c && [5, 7].includes(i), `unexpected change at row ${i + 1} col ${j}`); }));
  assert.equal(sheets.fmt[`${REG}:6,${c}`].bg, BLUE); assert.match(sheets.fmt[`${REG}:6,${c}`].note, /^OS 补写开工时间/);
  assert.equal(sheets.fmt[`${REG}:7,${c}`], undefined);
  assert.ok(regWrites(sheets).every((w) => w.id === REG)); assert.equal(sheets.writes.some((w) => w.id !== REG), false);
  const n = sheets.writes.length; const again = await tmRun(sheets, ls, { execute: true }, io);
  assert.equal(again.summary.cells, 0); assert.equal(sheets.writes.length, n);
});

test("timing backfill: header mismatch writes nothing; a Master Lead ID twice on the sheet is skipped", async () => {
  const ls = tmLeads(); const bad = [...HEAD]; bad[col("Primary phone")] = "Phone";
  await assert.rejects(tmRun(world(tmRows(ls), bad), ls, { execute: true }), (e) => e.code === "register_header_mismatch");
  const dup = world([...tmRows(ls), regRow({ "Master Lead ID": masterLeadId(ls[0]) })]);
  const r = await tmRun(dup, ls, { execute: true });
  assert.equal(r.summary.skipped.duplicate_master_id, 2); assert.ok(!dup.grids[REG][5][col("Requirement / Context")]);
});

test("parseArgs: --backfill-register-timing, dry-run unless --execute; the two backfills do not mix", () => {
  assert.equal(parseArgs(["--backfill-register-timing"]).execute, false);
  assert.equal(parseArgs(["--backfill-register-timing", "--execute"]).execute, true);
  assert.throws(() => parseArgs(["--backfill-register-timing", "--backfill-register-ids"]), (e) => e.code === "usage");
});

// ---------- 2026-12-23: rows landed under the table and "Received at" was text, so dispatch skipped the leads ----------
test("Received at is written as a real date value in Dubai time with the date format, and reads back / re-imports as the same moment", async () => {
  const sheets = world(); const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  const r = await run(sheets, osReader([lead(1, { created_at: "2026-12-22T20:17:31.000Z" })]), io);
  assert.equal(r.exitCode, 0);
  const at = `${REG}:6,${col("Received at")}`;
  assert.equal(typeof sheets.raw[at], "number"); assert.equal(sheets.dateFmt[at], DATE_PATTERN);
  assert.ok(Math.abs(sheets.raw[at] - (46379 + 17 / 1440)) < 1e-9); // 2026-12-23 00:17 Dubai
  assert.equal(appended(sheets)[0][col("Received at")], "2026-12-23 00:17");
  for (const h of ["Primary phone", "Client", "Master Lead ID"]) assert.equal(typeof sheets.raw[`${REG}:6,${col(h)}`], "string"); // nothing else became a number
  assert.equal(stampToSerial("2026-12-22 上午16:40:00"), null); assert.equal(stampToSerial(""), null);
});

test("a new row takes the table, the protection and the whole-area formats with it, before the values are written", async () => {
  const sheets = world([regRow({ "Master Lead ID": "LEGACY-1" })]); const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  let endAtWrite = null; const ov = sheets.batchUpdateValues; sheets.batchUpdateValues = (id, d) => { if (id === REG) endAtWrite = sheets.layout.tables[0].range.endRowIndex; return ov.call(sheets, id, d); };
  const r = await run(sheets, osReader([lead(1), lead(2)]), io);
  assert.equal(r.exitCode, 0); assert.equal(endAtWrite, 8);
  assert.deepEqual(sheets.layout, { ...layoutTo(8) }); // header protection and the single-row rule unchanged
  await run(sheets, osReader([]), io); assert.equal(sheets.layoutCalls.length, 1); // nothing to do: no write
});

test("rows already below the table are healed on the next run even without a new lead; nothing is shrunk or typed", async () => {
  const sheets = world([1, 2, 3, 4].map((n) => regRow({ "Master Lead ID": `LEGACY-${n}` }))); const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  Object.assign(sheets.layout, layoutTo(6)); sheets.layout.conditionalFormats[1].ranges[0].endRowIndex = 20; const before = structuredClone(sheets.grids[REG]);
  const r = await run(sheets, osReader([]), io);
  assert.equal(r.exitCode, 0); assert.equal(sheets.layout.tables[0].range.endRowIndex, 9); assert.equal(sheets.layout.protectedRanges[1].range.endRowIndex, 9);
  assert.equal(sheets.layout.conditionalFormats[1].ranges[0].endRowIndex, 20); assert.deepEqual(sheets.grids[REG], before); assert.equal(regWrites(sheets).length, 0);
});

test("a layout failure never holds a lead back: the row is written, the next run repairs it, three failures in a row are reported", async () => {
  for (const mode of ["read", "write"]) {
    const sheets = world(); const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" }); const rd = osReader([lead(1)]);
    sheets.inject.layout = mode; const r = await run(sheets, rd, io);
    assert.equal(r.exitCode, 0); assert.match(r.summary.register.done.layout_error, /^http_/); assert.equal(appended(sheets).length, 1); assert.equal(rd.calls.marks.length, 1);
    assert.equal((await run(sheets, rd, io)).exitCode, mode === "write" ? 1 : 0); /* a row left below the table is reported at once */ const third = await run(sheets, rd, io); assert.equal(third.exitCode, 1); assert.match(third.summary.register.error, mode === "write" ? /^register_rows_below_table$/ : /^http_/);
    sheets.inject.layout = null; const r2 = await run(sheets, rd, io);
    assert.equal(r2.exitCode, 0); assert.equal(sheets.layout.tables[0].range.endRowIndex, 6); assert.equal(appended(sheets).length, 1);
  }
});

test("layout guard: only downward growth up to the chosen row; a far stray row or a missing table changes nothing", async () => {
  const sheets = world(); const policy = buildWritePolicy({ ...DEFAULTS, metaTab: "Registry", registerSheetId: REG, registerTab: "Lead Register", registerHeaderRow: 5 });
  const g = guardSheets(sheets, policy); const blocked = (f) => assert.rejects(Promise.resolve().then(f), (e) => e.code === "write_blocked");
  policy[REG].growTo = 10; const t = (after, before = rng(4, 8, 0, 45)) => g.extendTabLayout(REG, "Lead Register", [{ kind: "table", id: "T1", before, after }]);
  await blocked(() => t(rng(4, 7, 0, 45))); await blocked(() => t(rng(4, 11, 0, 45))); await blocked(() => t(rng(5, 10, 0, 45))); await blocked(() => t(rng(4, 10, 0, 44)));
  const cf = layoutTo(8).conditionalFormats[1];
  const c = (after) => g.extendTabLayout(REG, "Lead Register", [{ kind: "cf", index: 1, before: cf, after }]);
  await blocked(() => c({ ...cf, booleanRule: { x: 9 } })); await blocked(() => c({ ...cf, ranges: [] })); await blocked(() => g.extendTabLayout(REG, "Lead Register", [{ kind: "deleteTable", id: "T1" }]));
  await blocked(() => g.extendTabLayout(META, "Registry", [])); await blocked(() => g.extendTabLayout(REG, "Other", []));
  await blocked(() => g.formatDateCells(REG, "Lead Register", [{ row: 6, col: 6 }], DATE_PATTERN)); // row not chosen
  policy[REG].writeRows.add(6); policy[REG].dateCols.add("G"); await blocked(() => g.formatDateCells(REG, "Lead Register", [{ row: 6, col: 7 }], DATE_PATTERN));
  await t(rng(4, 10, 0, 45)); assert.equal(sheets.layout.tables[0].range.endRowIndex, 10);
  assert.throws(() => planRegisterLayout(layoutTo(8), 900), (e) => e.code === "register_layout_too_far");
  assert.throws(() => planRegisterLayout({ ...layoutTo(8), tables: [] }, 9), (e) => e.code === "register_table_missing");
});

test("the empty check is the last read before the values: a row typed in while the table grows is not overwritten", async () => {
  const sheets = world(); const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  const of = sheets.formatDateCells; sheets.formatDateCells = async (...a) => { sheets.grids[REG].push(["", "Walk-in typed by admin"]); return of.apply(sheets, a); };
  const r = await run(sheets, osReader([lead(1)]), io);
  assert.equal(r.summary.register.error, "register_target_not_empty"); assert.equal(appended(sheets)[0][1], "Walk-in typed by admin"); assert.equal(regWrites(sheets).length, 0);
});

test("date format refused: the lead is still written, with the date as text, and the run is reported", async () => {
  const sheets = world(); const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  sheets.formatDateCells = async () => { throw new SyncError("http_429", "x"); }; const rd = osReader([lead(1)]);
  const r = await run(sheets, rd, io);
  assert.equal(r.exitCode, 1); assert.equal(r.summary.register.error, "register_date_as_text"); assert.equal(appended(sheets)[0][col("Received at")], "2026-11-20 15:00"); assert.equal(rd.calls.marks.length, 1);
});

test("a sheet without its table is reported at once", async () => {
  const sheets = world(); const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" }); sheets.layout.tables = [];
  const r = await run(sheets, osReader([lead(1)]), io); assert.equal(r.exitCode, 1); assert.equal(r.summary.register.error, "register_table_missing"); assert.equal(appended(sheets).length, 1);
});

// ---------- 2026-12-23 13:45, live: the header row is locked to the owner, so changing the table range was refused and nothing was extended ----------
test("header locked to the owner: the new row is still inside the table when its values arrive, and no table-range change is attempted", async () => {
  const sheets = world([regRow({ "Master Lead ID": "LEGACY-1" })]); sheets.inject.headerLocked = true; const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  let endAtWrite = null; const ov = sheets.batchUpdateValues; sheets.batchUpdateValues = (id, d) => { if (id === REG) endAtWrite = sheets.layout.tables[0].range.endRowIndex; return ov.call(sheets, id, d); };
  const r = await run(sheets, osReader([lead(1), lead(2)]), io);
  assert.equal(r.exitCode, 0); assert.equal(r.summary.register.done.layout_error, undefined); assert.equal(endAtWrite, 8); assert.deepEqual(sheets.inserts, [{ after: 6, count: 2 }]);
  assert.deepEqual(sheets.layout, layoutTo(8)); assert.ok(sheets.layoutCalls.flat().every((o) => o.kind !== "table")); assert.equal(appended(sheets).length, 3);
});

test("rows already below the table: never an insert (nothing moves); formats and protection still catch up although the table is refused", async () => {
  const sheets = world([1, 2, 3].map((n) => regRow({ "Master Lead ID": `LEGACY-${n}` }))); Object.assign(sheets.layout, layoutTo(6)); sheets.inject.headerLocked = true;
  const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" }); const before = structuredClone(sheets.grids[REG]);
  const r = await run(sheets, osReader([]), io);
  assert.equal(sheets.inserts.length, 0); assert.deepEqual(sheets.grids[REG], before); assert.equal(r.summary.register.error, "register_rows_below_table"); assert.equal(r.exitCode, 1);
  assert.equal(sheets.layout.protectedRanges[1].range.endRowIndex, 8); assert.equal(sheets.layout.conditionalFormats[1].ranges[0].endRowIndex, 8);
});

test("insert guard: only at the end of the table, small counts, register only", async () => {
  const sheets = world(); const policy = buildWritePolicy({ ...DEFAULTS, metaTab: "Registry", registerSheetId: REG, registerTab: "Lead Register", registerHeaderRow: 5 });
  const g = guardSheets(sheets, policy); const blocked = (o, id = REG, tab = "Lead Register") => assert.rejects(Promise.resolve().then(() => g.insertBlankRows(id, tab, o)), (e) => e.code === "write_blocked");
  await blocked({ after: 8, count: 1 }); Object.assign(policy[REG], { insertAfter: 8 });
  await blocked({ after: 7, count: 1 }); await blocked({ after: 8, count: 0 }); await blocked({ after: 8, count: 61 }); await blocked({ after: 8, count: 1 }, META, "Registry"); await blocked({ after: 8, count: 1 }, REG, "Other");
  await g.insertBlankRows(REG, "Lead Register", { after: 8, count: 1 }); assert.equal(sheets.inserts.length, 1);
});

test("one failed insert is tried again before the lead is written, so the table never falls behind", async () => {
  const sheets = world(); sheets.inject.headerLocked = true; sheets.inject.insert = 1; const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  const r = await run(sheets, osReader([lead(1)]), io);
  assert.equal(r.exitCode, 0); assert.equal(sheets.inserts.length, 2); assert.equal(sheets.layout.tables[0].range.endRowIndex, 6); assert.equal(appended(sheets).length, 1);
});

test("staff typed right below the table after the plan was made: their row is not moved or overwritten, nothing is inserted", async () => {
  const sheets = world([regRow({ "Master Lead ID": "LEGACY-1" })]); sheets.inject.headerLocked = true; const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  const ol = sheets.getTabLayout; let typed = false; sheets.getTabLayout = async (...a) => { if (!typed) { typed = true; sheets.grids[REG].push(["", "Walk-in"]); } return ol.apply(sheets, a); };
  const r = await run(sheets, osReader([lead(1)]), io);
  assert.equal(r.summary.register.error, "register_target_not_empty"); assert.equal(sheets.inserts.length, 0); assert.equal(sheets.grids[REG][6][1], "Walk-in"); assert.equal(sheets.grids[REG].length, 7);
});

// ---------- 2026-12-24 11:35-20:05, live: the last register row held its phone as a formula (typed as +971...). The sheet table copied it into
// every inserted row, the "target must be empty" check refused the leads and each run inserted more rows (119 in 8.5 hours). ----------
const typedPhoneRow = () => regRow({ "Master Lead ID": "LEGACY-1", Client: "Earlier Person", "Primary phone": "971500000005" }); // what a formula =971500000005 reads as

test("last row's phone is a formula that the table copies into inserted rows: the copies are emptied and the lead is appended", async () => {
  const sheets = world([typedPhoneRow()]); sheets.inject.headerLocked = true; sheets.inject.autofill = "copy"; const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  const rd = osReader([lead(1), lead(2)]); const r = await run(sheets, rd, io);
  assert.equal(r.exitCode, 0); assert.equal(r.summary.register.error, undefined); assert.equal(r.summary.register.done.appended, 2);
  assert.deepEqual(sheets.inserts, [{ after: 6, count: 2 }]); assert.deepEqual(sheets.clears, [{ from: 7, to: 8 }]);
  assert.equal(sheets.grids[REG].length, 8); assert.equal(sheets.grids[REG][5][col("Primary phone")], "971500000005"); // the existing row is untouched
  assert.deepEqual([6, 7].map((i) => sheets.grids[REG][i][col("Primary phone")]), ["+971501110001", "+971501110002"]); assert.equal(rd.calls.marks.length, 2);
  assert.equal(io.readState().register_insert_hold, undefined);
});

test("inserted rows that keep coming out filled with something that is not a copy: nothing is cleared or written, and after the second insert the table stops growing", async () => {
  const sheets = world([typedPhoneRow()]); sheets.inject.headerLocked = true; sheets.inject.autofill = "other"; const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  const rd = osReader([lead(1)]); const lengths = []; const errors = [];
  for (let i = 0; i < 6; i++) { const r = await run(sheets, rd, io); assert.equal(r.exitCode, 1); errors.push(r.summary.register.error); lengths.push(sheets.grids[REG].length); }
  // once could be a person typing into the new row (the usual "target not empty"); the second time in a row it is named and the inserts stop
  assert.deepEqual(errors, ["register_target_not_empty", ...Array(5).fill("register_inserted_rows_not_empty")]);
  assert.deepEqual(lengths, [7, 8, 8, 8, 8, 8]); assert.equal(sheets.inserts.length, 2); assert.equal(sheets.layout.tables[0].range.endRowIndex, 8);
  assert.equal(sheets.clears.length, 0); assert.deepEqual([sheets.grids[REG][6][1], sheets.grids[REG][7][1]], ["not a copy 1", "not a copy 2"]); assert.equal(regWrites(sheets).length, 0); assert.equal(rd.calls.marks.length, 0);
  assert.deepEqual([io.readState().register_insert_hold.from, io.readState().register_insert_hold.to, io.readState().register_insert_hold.strikes], [8, 8, 2]);
  // somebody empties the rows: the lead is written there, still without a new insert, and the hold is forgotten
  sheets.grids[REG][6] = []; sheets.grids[REG][7] = []; sheets.inject.autofill = null;
  const r = await run(sheets, rd, io); assert.equal(r.exitCode, 0); assert.equal(sheets.inserts.length, 2); assert.equal(sheets.grids[REG][6][col("Primary phone")], "+971501110001"); assert.equal(io.readState().register_insert_hold, undefined);
});

test("the hold ends when the held rows were edited by somebody: one new insert is allowed", async () => {
  const sheets = world([typedPhoneRow()]); sheets.inject.headerLocked = true; sheets.inject.autofill = "other"; const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  const rd = osReader([lead(1)]); await run(sheets, rd, io); assert.equal(sheets.inserts.length, 1);
  sheets.grids[REG][6] = regRow({ "Master Lead ID": "LEGACY-2", Client: "Walk-in typed by admin" }); sheets.inject.autofill = null;
  const r = await run(sheets, rd, io); assert.equal(r.exitCode, 0); assert.deepEqual(sheets.inserts[1], { after: 7, count: 1 }); assert.equal(sheets.grids[REG][6][col("Client")], "Walk-in typed by admin"); assert.equal(sheets.grids[REG][7][col("Primary phone")], "+971501110001");
});

test("guard: values may be emptied only on rows this run inserted itself", async () => {
  const sheets = world([typedPhoneRow()]); const policy = buildWritePolicy({ ...DEFAULTS, metaTab: "Registry", registerSheetId: REG, registerTab: "Lead Register", registerHeaderRow: 5 });
  const g = guardSheets(sheets, policy); const blocked = (o, id = REG, tab = "Lead Register") => assert.rejects(Promise.resolve().then(() => g.clearInsertedRows(id, tab, o)), (e) => e.code === "write_blocked");
  await blocked({ from: 6, to: 6 }); await blocked({ from: 7, to: 7 }); // nothing inserted yet
  policy[REG].insertAfter = 6; sheets.inject.insert = 1; await assert.rejects(g.insertBlankRows(REG, "Lead Register", { after: 6, count: 2 })); await blocked({ from: 7, to: 8 }); // a failed insert opens nothing
  await g.insertBlankRows(REG, "Lead Register", { after: 6, count: 2 });
  await blocked({ from: 6, to: 8 }); await blocked({ from: 7, to: 9 }); await blocked({ from: 5, to: 5 }); await blocked({ from: 8, to: 7 }); await blocked({ from: 7, to: 8 }, REG, "Other"); await blocked({ from: 7, to: 8 }, META, "Registry");
  await g.clearInsertedRows(REG, "Lead Register", { from: 7, to: 8 }); assert.deepEqual(sheets.clears, [{ from: 7, to: 8 }]); assert.equal(sheets.grids[REG][5][col("Client")], "Earlier Person");
});

test("phones go to the register as text for form and WhatsApp leads alike (never a number, never a formula)", async () => {
  const sheets = world(); sheets.inject.headerLocked = true; const io = mk(); io.writeState({ ...io.readState(), register_watermark: "2026-11-20T09:00:00.000Z" });
  const form = lead(1, { source: "fb", meta_leadgen_id: "1234567890123456", phone: "+971501110001" }); const wa = lead(2, { source: "whatsapp", ctwa_clid: "clid-2", phone: "971501110002" });
  const r = await run(sheets, osReader([form, wa]), io); assert.equal(r.exitCode, 0);
  const c = col("Primary phone"); const written = [6, 7].map((row) => sheets.raw[`${REG}:${row},${c}`]);
  assert.deepEqual(written, ["+971501110001", "971501110002"]); assert.ok(written.every((v) => typeof v === "string"));
  for (const l of [form, wa, lead(3, { phone: 971501110003 })]) assert.equal(typeof rowFields(l)["Primary phone"], "string");
});
