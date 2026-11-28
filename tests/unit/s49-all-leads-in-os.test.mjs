// S49 "every lead lives in OS with its source written down": trade-show rows become offline leads that keep the event name (never an ad lead),
// only Lead Register rows may become new leads, the sheet owner of a NEW lead maps to one active sales account or to nobody,
// and an exhibition lead never produces Meta feedback. Pure rules + source-level checks of the ingest route. No network, no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildChanges, toTab, SOURCES } from "../../scripts/lib/drive-sync-sources.mjs";
import { CHANNEL_SOURCE, DEFAULT_INSERT_SHEETS, EXHIBITION_CHANNELS, OS_SOURCES, buildIndexes, decideChange, exhibitionEventOf, parseSheetTime, planBatch, resolveConfig, resolveSheetOwner, validateChange } from "../../src/lib/drive-sync.mjs";
import { isAdLead } from "../../src/lib/ads-leads.mjs";

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const REG_HEAD = ["Assigned to", "Client", "Primary phone", "Intake channel", "Requirement / Context", "Received at", "Dispatch status", "Lead quality", "Next action", "Master Lead ID", "Routed owner", "Opportunity stage", "Quote value AED"];
const SALES_HEAD = ["Client", "Phone / WhatsApp", "Lead key", "Lead quality", "Next action", "Day 1 feedback"];
const tabOf = (key, head, rows) => toTab(SOURCES.find((s) => s.key === key), [head, ...rows.map((o) => head.map((h) => o[h] ?? ""))]);
const BIG5 = { Client: "Visitor One", "Primary phone": "050 111 2233", "Intake channel": "Big5", "Requirement / Context": "villa automation", "Received at": "24-11月-2026", "Dispatch status": "Handover required", "Lead quality": "Not assessed", "Master Lead ID": "WA-11111111-aaaa-bbbb-cccc-000000000001", "Routed owner": "Faizan" };
const changesOf = (register, sales = []) => buildChanges({
  lead_register: tabOf("lead_register", REG_HEAD, register),
  sales_faizan_leads: tabOf("sales_faizan_leads", SALES_HEAD, sales),
}, {});
const ON = resolveConfig({ DRIVE_SYNC_ALLOW_INSERT: "true" });

test("sheet channel values of a trade show map to the existing offline source (no new source value)", () => {
  for (const raw of ["Big5", "big5", " BIG 5 ", "Exhibition", "展会", "Big5 Exhibition", "Expo"]) assert.equal(CHANNEL_SOURCE[raw.trim().toLowerCase()], "offline", raw);
  assert.ok(EXHIBITION_CHANNELS.includes("big5") && EXHIBITION_CHANNELS.includes("展会"));
  assert.ok(OS_SOURCES.has("offline")); assert.equal(OS_SOURCES.has("exhibition"), false);
  assert.equal(OS_SOURCES.size, 10); // the ten values the database check allows: nothing added
  assert.equal(exhibitionEventOf(" Big5 "), "Big5");
  assert.equal(exhibitionEventOf("WhatsApp"), "");
  assert.equal(exhibitionEventOf(""), "");
});

test("a Big5 register row with a WA- id becomes an offline lead that keeps the event name, not a WhatsApp lead", () => {
  const [c] = changesOf([BIG5], [{ Client: "Visitor One", "Phone / WhatsApp": "050 111 2233", "Lead key": BIG5["Master Lead ID"] }]);
  assert.equal(c.insert_fields.source, "offline");
  assert.equal(c.insert_fields.source_channel, "exhibition"); // free-text tag, keeps it out of the WhatsApp views
  assert.equal(c.intake_event, "Big5");
  assert.equal(c.insert_fields.notes, "Exhibition: Big5 | villa automation");
  assert.equal(c.sheet_owner, "Faizan"); // owner of the sales tab the row sits in
  assert.equal(c.insert_fields.created_at, "2026-11-23T20:00:00.000Z"); // 24 Nov 2026 00:00 Dubai: the sheet's own date, not "now"
  assert.equal(validateChange(c), null);
  // No ad identity of any kind: the ads pages never count it.
  assert.equal(isAdLead({ source: c.insert_fields.source, source_platform: null, ad_id: c.insert_fields.ad_id ?? null, ctwa_clid: null }), false);
  assert.equal(c.insert_fields.meta_leadgen_id, undefined);
  assert.equal(c.meta_ids, undefined);
});

test("other channels are untouched: a WhatsApp row stays whatsapp and carries no event", () => {
  const [c] = changesOf([{ ...BIG5, "Intake channel": "WhatsApp", "Received at": "2026-11-23 10:40" }]);
  assert.equal(c.insert_fields.source, "whatsapp");
  assert.equal(c.insert_fields.source_channel, "whatsapp");
  assert.equal(c.intake_event, undefined);
  assert.equal(c.insert_fields.notes, "villa automation");
});

test("the sheet date format 24-11月-2026 is read as a Dubai date", () => {
  assert.deepEqual(parseSheetTime("24-11月-2026"), { iso: "2026-11-23T20:00:00.000Z", kind: "date_only" });
  assert.deepEqual(parseSheetTime("24 11月 2026"), { iso: "2026-11-23T20:00:00.000Z", kind: "date_only" });
  assert.equal(parseSheetTime("24-13月-2026").iso, null);
});

test("inserts stay off by default and, when on, only Lead Register rows may become new leads", () => {
  assert.equal(resolveConfig({}).allowInsert, false);
  assert.deepEqual(resolveConfig({}).insertSheets, ["lead_register"]);
  assert.deepEqual([...DEFAULT_INSERT_SHEETS], ["lead_register"]);
  assert.deepEqual(resolveConfig({ DRIVE_SYNC_INSERT_SHEETS: "lead_register, sales_assem_b2b,../etc" }).insertSheets, ["lead_register", "sales_assem_b2b"]);
  const [reg] = changesOf([BIG5]);
  const idx = buildIndexes([]);
  assert.equal(decideChange(reg, idx, resolveConfig({}), new Map()).reason, "insert_disabled");
  const ins = decideChange(reg, idx, ON, new Map());
  assert.equal(ins.action, "insert");
  assert.equal(ins.raw_patch.drive_sync.intake_event, "Big5");
  assert.equal(ins.raw_patch.drive_sync.sheet_owner, undefined); // no sales tab in this world: no owner known
  // The same person typed only into a salesperson's tab or the market sheet is held, never inserted.
  const salesOnly = changesOf([], [{ Client: "Only Sales", "Phone / WhatsApp": "050 999 8877", "Lead key": "WA-22222222-aaaa-bbbb-cccc-000000000002" }])[0];
  assert.deepEqual(decideChange(salesOnly, idx, ON, new Map()), { action: "hold", reason: "not_in_register" });
  const market = { key: "MKT-abc", sheet: "marketing_home_owners", row: 5, identity: { phone_digits: "971509998877" }, owned: {}, insertable: true, followup_text: "Marketing actions: called", insert_fields: { phone: "+971509998877", source: "whatsapp" } };
  assert.deepEqual(decideChange(market, idx, ON, new Map()), { action: "hold", reason: "not_in_register" });
  // With inserts off the earlier answer is unchanged for those rows.
  assert.equal(decideChange(market, idx, resolveConfig({}), new Map()).reason, "insert_disabled");
});

test("the safety rules of an insert are kept: identity required, one person once, existing people matched not duplicated", () => {
  const noPhone = changesOf([{ ...BIG5, "Primary phone": "", "Master Lead ID": "WA-33333333-aaaa-bbbb-cccc-000000000003" }])[0];
  assert.equal(decideChange(noPhone, buildIndexes([]), ON, new Map()).reason, "no_identity");
  const two = changesOf([BIG5, { ...BIG5, "Master Lead ID": "WA-44444444-aaaa-bbbb-cccc-000000000004" }]);
  const plan = planBatch(two, [], ON);
  assert.deepEqual(plan.decisions.map((x) => x.d.action), ["insert", "hold"]);
  assert.equal(plan.decisions[1].d.reason, "ambiguous_new_person_already_planned");
  const existing = [{ id: "L9", source: "whatsapp", phone: "+971501112233", archived: false, stage: "new", quality: "pending" }];
  const again = planBatch([two[0]], existing, ON);
  assert.equal(again.decisions[0].d.action, "update"); // same phone: the existing lead is matched; its source and owner are not touched
  assert.equal(again.decisions[0].d.set.source, undefined);
  assert.equal(again.decisions[0].d.set.assigned_to, undefined);
  assert.equal(again.counts.inserted, 0);
});

test("the sheet owner of a new lead maps to exactly one active sales account, else to nobody", () => {
  const P = [
    { id: "u-moh", full_name: "Mohamed Example", email: "mohamed@example.com", role: "sales", is_active: true },
    { id: "u-ass", full_name: "Assem Example", email: "assem@example.com", role: "sales", is_active: true },
    { id: "u-old", full_name: "Faheem Example", email: "faheem@example.com", role: "sales", is_active: false },
    { id: "u-boss", full_name: "Tanya Example", email: "tanya@example.com", role: "boss", is_active: true },
    { id: "u-qa", full_name: "Assem QA", email: "assem@qa.example", role: "sales", is_active: true, system: true },
  ];
  assert.equal(resolveSheetOwner("Mohammed", P), "u-moh"); // sheet spelling, account spelling
  assert.equal(resolveSheetOwner("mohamed", P), "u-moh");
  assert.equal(resolveSheetOwner("Assem", P), "u-ass"); // the system account of the same name does not count
  assert.equal(resolveSheetOwner("Faizan", P), null); // no account: stays unassigned, sheet name recorded
  assert.equal(resolveSheetOwner("Faheem", P), null); // inactive
  assert.equal(resolveSheetOwner("Tanya", P), null); // not a salesperson
  assert.equal(resolveSheetOwner("", P), null);
  assert.equal(resolveSheetOwner("Mo", P), null);
  assert.equal(resolveSheetOwner("Assem", [...P, { id: "u-ass2", full_name: "Assem Other", email: "a2@example.com", role: "sales", is_active: true }]), null); // two candidates: nobody
  assert.equal(resolveSheetOwner("Assem", null), null);
});

test("a quote reported later on an exhibition lead is stored but never queued for Meta", () => {
  const quoted = changesOf([{ ...BIG5, "Opportunity stage": "Quotation reported", "Quote value AED": "45000" }])[0];
  const base = { id: "L1", phone: "+971501112233", archived: false, stage: "contacted", final_status: null, quality: "pending", quotation_value: null, updated_at: "2026-11-27T00:00:00.000Z", drive_sync: { row_hash: "old", quote_baseline: true, synced_at: "2026-11-27T00:00:00.000Z" } };
  const cfg = { ...ON, nowMs: Date.parse("2026-11-28T12:00:00Z") };
  const expo = decideChange(quoted, buildIndexes([{ ...base, source: "offline", drive_sync: { ...base.drive_sync, intake_event: "Big5" } }]), cfg, new Map());
  assert.equal(expo.action, "update");
  assert.equal(expo.quote, undefined);
  assert.equal(expo.set.quotation_value, 45000);
  assert.equal(expo.raw_patch.drive_sync.quote_state, "skipped_not_an_ad_lead");
  const ordinary = changesOf([{ ...BIG5, "Intake channel": "WhatsApp", "Opportunity stage": "Quotation reported", "Quote value AED": "45000" }])[0];
  const ad = decideChange(ordinary, buildIndexes([{ ...base, source: "whatsapp" }]), cfg, new Map());
  assert.ok(ad.quote, "an ordinary lead still queues its quote feedback");
});

test("the ingest route gives a new lead to the sheet owner, names the event and sends nothing to Meta on insert", () => {
  const route = read("src/app/api/sync/drive-ingest/route.ts");
  const insert = route.slice(route.indexOf('if (d.action === "insert")'), route.indexOf('} else if (d.action === "update")'));
  assert.match(insert, /const ownerId = await ownerFor\(change\.sheet_owner\);\s+if \(ownerId\) row\.assigned_to = ownerId;/);
  assert.match(insert, /`Exhibition lead: \$\{event\} \(created from the Lead Register\)`/); // the timeline entry sales see on the lead page
  // the database follow-up rule also guards inserts: a created lead always carries a next action and a next follow-up date
  assert.match(insert, /if \(!row\.next_action\) row\.next_action = "call";/);
  assert.match(insert, /if \(!row\.next_followup_date\) row\.next_followup_date = .*addDaysToDateKey\(dubaiDateKey\(\) as string, 1\);/);
  assert.match(insert, /assigned_to: ownerId, created_at: createdAtIso/);
  assert.doesNotMatch(insert, /enqueue|whatsapp_capi|meta_crm/i, "no Meta / WhatsApp event on insert");
  assert.match(route, /\.eq\("is_active", true\)\.eq\("role", "sales"\)/);
  assert.match(route, /system: isSystemAccount\(p\)/);
  const update = route.slice(route.indexOf('} else if (d.action === "update")'), route.indexOf('} else if (d.action === "rehash")'));
  assert.doesNotMatch(update, /assigned_to/, "the update of an existing lead never writes its owner (the S50 fill of an EMPTY owner is a separate, conditional write)");
});

test("no new source value and no migration: the source lists and the database check are untouched", () => {
  for (const p of ["src/app/(dashboard)/leads/[id]/LeadCustomerProfile.tsx", "src/components/QuickCreateLeadDialog.tsx", "src/app/api/leads/route.ts", "src/lib/i18n/translations.ts"]) assert.equal(read(p).includes("exhibition"), false, p);
  const manifest = JSON.parse(read("infra/release/release-manifest.json"));
  assert.equal(manifest.deferred_contract.some((x) => /exhibition/.test(x.file)), false);
});

test("review follow-up: an exhibition row never carries advertising ids into OS, even with a META- id and ad columns filled", () => {
  const head = [...REG_HEAD, "Campaign ID", "Adset ID", "Ad ID", "Campaign", "Ad", "Source lead ID"];
  const row = { ...BIG5, "Master Lead ID": "META-1234567890123456", "Campaign ID": "c:120200000000001", "Adset ID": "as:120200000000002", "Ad ID": "ag:120200000000003", Campaign: "Some campaign", Ad: "Some ad", "Source lead ID": "l:1234567890123456" };
  const [c] = buildChanges({ lead_register: tabOf("lead_register", head, [row]) }, {});
  assert.equal(c.intake_event, "Big5"); assert.equal(c.insert_fields.source, "offline");
  for (const f of ["meta_leadgen_id", "campaign_id", "adset_id", "ad_id", "campaign_name", "ad_name"]) assert.equal(c.insert_fields[f], undefined, f);
  assert.equal(c.meta_ids, undefined);
  assert.equal(isAdLead({ source: c.insert_fields.source, ad_id: c.insert_fields.ad_id, ctwa_clid: null }), false);
  // an ordinary row with the same columns still carries them
  const [ad] = buildChanges({ lead_register: tabOf("lead_register", head, [{ ...row, "Intake channel": "FB Form" }]) }, {});
  assert.equal(ad.insert_fields.ad_id, "120200000000003"); assert.ok(ad.meta_ids);
});

test("review follow-up: a lead that existed before, whose row now says Big5, sends no quote feedback either", () => {
  const quoted = changesOf([{ ...BIG5, "Opportunity stage": "Quotation reported", "Quote value AED": "45000" }])[0];
  const lead = { id: "L1", source: "whatsapp", phone: "+971501112233", archived: false, stage: "contacted", final_status: null, quality: "pending", quotation_value: null, updated_at: "2026-11-27T00:00:00.000Z", drive_sync: { row_hash: "old", quote_baseline: true, synced_at: "2026-11-27T00:00:00.000Z" } }; // no intake_event stored
  const d = decideChange(quoted, buildIndexes([lead]), { ...ON, nowMs: Date.parse("2026-11-28T12:00:00Z") }, new Map());
  assert.equal(d.action, "update"); assert.equal(d.quote, undefined);
  assert.equal(d.raw_patch.drive_sync.quote_state, "skipped_not_an_ad_lead");
  assert.equal(d.raw_patch.drive_sync.intake_event, "Big5"); // recorded with this write
});
