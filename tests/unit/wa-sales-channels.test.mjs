// Salesperson WhatsApp numbers (purpose 'sales'). Every phone, id, name and text below is invented.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createHmac } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { extractWhatsAppSalesEvents, extractWhatsAppSalesHistory, partitionChannelsByPurpose, recordWhatsAppSalesEvents, recordWhatsAppSalesHistory, salesChannelsEnabled } from "../../src/lib/whatsapp-sales.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const require = createRequire(import.meta.url);

const nowMs = Date.parse("2026-12-29T10:00:00Z");
const sec = (ms) => String(Math.floor(ms / 1000));
const SINCE = "2026-12-01T00:00:00.000Z";
const intake = { id: "chan-intake", label: "Intake", purpose: "intake", owner_profile_id: "p-reception", waba_id: "111111111", phone_number_id: "100000001", business_phone: "15550000001", enabled: true, accept_since: SINCE };
const sales = { id: "chan-sales-a", label: "Sales A", purpose: "sales", owner_profile_id: "p-sales-a", waba_id: "222222222", phone_number_id: "200000001", business_phone: "15550000002", enabled: true, accept_since: SINCE };
const salesSameWaba = { ...sales, id: "chan-sales-b", label: "Sales B", owner_profile_id: "p-sales-b", waba_id: "111111111", phone_number_id: "200000002", business_phone: "15550000003" };
const CUSTOMER = "971500000001";

const meta = (c) => ({ phone_number_id: c.phone_number_id, display_phone_number: c.business_phone });
const inboundChange = (c, messages) => ({ field: "messages", value: { messaging_product: "whatsapp", metadata: meta(c), contacts: [{ wa_id: CUSTOMER, profile: { name: "Test Customer" } }], messages } });
const echoChange = (c, messages) => ({ field: "smb_message_echoes", value: { messaging_product: "whatsapp", metadata: meta(c), message_echoes: messages } });
const entry = (c, changes) => ({ id: c.waba_id, changes });
const body = (...entries) => ({ object: "whatsapp_business_account", entry: entries });
const inMsg = (id, text, extra = {}, from = CUSTOMER, at = nowMs - 60_000) => ({ id, from, timestamp: sec(at), type: "text", text: { body: text }, ...extra });
const outMsg = (c, id, text, to = CUSTOMER, at = nowMs - 30_000) => ({ id, from: c.business_phone, to, timestamp: sec(at), type: "text", text: { body: text } });

test("partition: intake and follow_up stay intake, sales is split off, anything else is written nowhere", () => {
  const rows = [intake, { ...intake, id: "f", purpose: "follow_up" }, sales, { ...sales, id: "x1", purpose: "Sales" }, { ...sales, id: "x2", purpose: null }, { ...sales, id: "x3", purpose: "" }, { ...sales, id: "x4", purpose: 7 }, null];
  const out = partitionChannelsByPurpose(rows);
  assert.deepEqual(out.intake.map((c) => c.id), ["chan-intake", "f"]);
  assert.deepEqual(out.sales.map((c) => c.id), ["chan-sales-a"]);
  assert.equal(out.rejected, 5);
  assert.equal(out.missing, 0);
  assert.equal(out.intake[0], intake, "intake rows pass through as the very same objects");
});

test("partition: a row object with no purpose property at all is the old fixture shape: handled as intake but counted as missing", () => {
  const legacy = Object.fromEntries(Object.entries(intake).filter(([key]) => key !== "purpose"));
  const out = partitionChannelsByPurpose([legacy]);
  assert.equal(out.intake.length, 1);
  assert.equal(out.missing, 1);
  assert.equal(out.sales.length, 0);
});

test("sales parser: both directions, text kept, same checks as intake, no referral or media id", () => {
  const payload = body(entry(sales, [
    inboundChange(sales, [inMsg("wamid.s1", "hello sales", { referral: { source_type: "ad", source_id: "123456", ctwa_clid: "CLIDCLIDCLID1234" } }),
      { id: "wamid.s2", from: CUSTOMER, timestamp: sec(nowMs - 50_000), type: "image", image: { id: "9988776655", caption: "SECRET CAPTION" } },
      { id: "wamid.s3", from: CUSTOMER, timestamp: sec(nowMs - 40_000), type: "audio", audio: { id: "5544332211" } }]),
    echoChange(sales, [outMsg(sales, "wamid.s4", "reply from phone")]),
  ]));
  const events = extractWhatsAppSalesEvents(payload, [sales], nowMs);
  assert.deepEqual(events.map((e) => [e.message_id, e.direction, e.source, e.body, e.body_kind, e.channel_id]), [
    ["wamid.s1", "inbound", "messages", "hello sales", "text", "chan-sales-a"],
    ["wamid.s2", "inbound", "messages", null, "media", "chan-sales-a"],
    ["wamid.s3", "inbound", "messages", null, "media", "chan-sales-a"],
    ["wamid.s4", "outbound", "smb_message_echoes", "reply from phone", "text", "chan-sales-a"],
  ]);
  const text = JSON.stringify(events);
  for (const forbidden of ["referral", "ctwa", "SECRET CAPTION", "9988776655", "5544332211", "media_id", "profile_name"]) assert.equal(text.includes(forbidden), false, forbidden);
  assert.ok(events.every((e) => e.customer_phone === CUSTOMER));
});

test("sales parser: the intake channel's messages are not read, disabled or mismatched or stale ones are dropped, replays collapse", () => {
  const payload = body(
    entry(intake, [inboundChange(intake, [inMsg("wamid.i1", "to intake")])]),
    entry(sales, [inboundChange(sales, [inMsg("wamid.s1", "one"), inMsg("wamid.s1", "one again"), inMsg("wamid.old", "old", {}, CUSTOMER, nowMs - 31 * 86_400_000), inMsg("wamid.pre", "before accept", {}, CUSTOMER, Date.parse(SINCE) - 1000)])]),
  );
  assert.deepEqual(extractWhatsAppSalesEvents(payload, [sales], nowMs).map((e) => e.message_id), ["wamid.s1"]);
  assert.deepEqual(extractWhatsAppSalesEvents(payload, [intake], nowMs), [], "an intake channel handed to the sales parser reads nothing");
  assert.deepEqual(extractWhatsAppSalesEvents(payload, [{ ...sales, enabled: false }], nowMs), []);
  assert.deepEqual(extractWhatsAppSalesEvents(payload, [{ ...sales, waba_id: "999999999" }], nowMs), []);
  assert.deepEqual(extractWhatsAppSalesEvents(payload, [{ ...sales, business_phone: "15559999999" }], nowMs), []);
  assert.deepEqual(extractWhatsAppSalesEvents(payload, [{ ...sales, purpose: "intake" }], nowMs), [], "the sales parser only takes purpose sales");
  assert.throws(() => extractWhatsAppSalesEvents({ object: "page" }, [sales], nowMs));
  const unsupported = body(entry(sales, [inboundChange(sales, [{ ...inMsg("wamid.u", "x"), type: "unsupported" }, { ...inMsg("wamid.e", "x"), errors: [{}] }, inMsg("wamid.self", "x", {}, sales.business_phone)])]));
  assert.deepEqual(extractWhatsAppSalesEvents(unsupported, [sales], nowMs), []);
});

test("sales writer: staff phones keep their text and are flagged internal, one retry, failures are counted not thrown, rejected and duplicate are results", async () => {
  const calls = [];
  const db = { rpc: async (name, args) => { calls.push([name, args.p_event]); return { data: { duplicate: calls.length === 3, rejected: false, linked: true, internal: Boolean(args.p_event.internal) }, error: null }; } };
  const events = [
    { channel_id: "c", customer_phone: CUSTOMER, message_id: "a", body: "customer words", body_kind: "text" },
    { channel_id: "c", customer_phone: "971500000009", message_id: "b", body: "staff private words", body_kind: "text" },
    { channel_id: "c", customer_phone: CUSTOMER, message_id: "a", body: "customer words", body_kind: "text" },
  ];
  const summary = await recordWhatsAppSalesEvents(db, events, { internalKeys: new Set(["971500000009"]), normalizeKey: (v) => String(v) });
  assert.deepEqual(summary, { recorded: 3, duplicate: 1, linked: 3, internal: 1, rejected: 0, failed: 0 });
  assert.deepEqual(calls.map(([name]) => name), ["record_whatsapp_sales_message", "record_whatsapp_sales_message", "record_whatsapp_sales_message"]);
  assert.equal(calls[1][1].body, "staff private words");
  assert.equal(calls[1][1].body_kind, "text");
  assert.equal(calls[1][1].internal, true);
  assert.equal(calls[0][1].body, "customer words");
  let attempts = 0;
  const flaky = { rpc: async () => (++attempts === 1 ? { data: null, error: { code: "x" } } : { data: { duplicate: false, linked: false }, error: null }) };
  assert.equal((await recordWhatsAppSalesEvents(flaky, [events[0]], {})).failed, 0);
  assert.equal(attempts, 2);
  const down = { rpc: async () => { throw new Error("down"); } };
  assert.deepEqual(await recordWhatsAppSalesEvents(down, [events[0]], {}), { recorded: 0, duplicate: 0, linked: 0, internal: 0, rejected: 0, failed: 1 });
  const refused = { rpc: async () => ({ data: { rejected: true }, error: null }) };
  assert.deepEqual(await recordWhatsAppSalesEvents(refused, [events[0]], {}), { recorded: 0, duplicate: 0, linked: 0, internal: 0, rejected: 1, failed: 0 });
});

test("the switch: sales handling is on unless WHATSAPP_SALES_CHANNELS_ENABLED=false", () => {
  assert.equal(salesChannelsEnabled({}), true);
  assert.equal(salesChannelsEnabled({ WHATSAPP_SALES_CHANNELS_ENABLED: "false" }), false);
});

// ---------------------------------------------------------------------------------------------------------------------
// Route level: mixed deliveries against a fake database that records every call and models the sales writer's idempotency.
// ---------------------------------------------------------------------------------------------------------------------
const nextMock = { NextResponse: { json: (b, init) => Response.json(b, init) } };
const logs = [];
function loadRoute(mocks) {
  const ts = require("typescript");
  const output = ts.transpileModule(read("src/app/api/whatsapp/webhook/route.ts"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  const defaults = { "@/lib/logger": { logger: { info() {}, warn: (c) => logs.push(["warn", c.code, c.count]), error: (c) => logs.push(["error", c.code, c.count]) } }, "@/lib/intake-degraded.mjs": { markIntakeDegraded() {} } };
  new Function("require", "exports", output)((name) => mocks[name] ?? defaults[name] ?? require(name), exports);
  return exports;
}
function makeAdmin({ channels, profilePhones = [], failSales = false, failSalesHistory = false } = {}) {
  const calls = { intakeRpc: [], salesRpc: [], pilotUpserts: [], tables: [], salesStore: new Map(), salesHistory: [], intakeHistory: [], contacts: [], historyStore: new Map() };
  const admin = {
    from: (table) => {
      calls.tables.push(table);
      return {
        select: () => (table === "profiles" ? { not: async () => ({ data: profilePhones.map((phone) => ({ phone })), error: null }) } : { eq: async () => ({ data: channels, error: null }) }),
        upsert: async (rows) => { calls.pilotUpserts.push(...rows); return { error: null }; },
        update: () => ({ eq: () => ({ eq: () => ({ eq: () => ({ is: async () => ({ error: null }) }) }) }) }),
      };
    },
    rpc: async (name, args) => {
      if (name === "record_whatsapp_ad_event") { calls.intakeRpc.push(args.p_event); return { data: { duplicate: false, lead_created: false }, error: null }; }
      if (name === "record_whatsapp_sales_message") {
        calls.salesRpc.push(args.p_event);
        if (failSales) return { data: null, error: { code: "boom" } };
        const key = `${args.p_event.channel_id}:${args.p_event.message_id}`;
        const duplicate = calls.salesStore.has(key);
        calls.salesStore.set(key, args.p_event);
        return { data: { duplicate, rejected: false, linked: false, internal: Boolean(args.p_event.internal) }, error: null };
      }
      if (name === "record_whatsapp_sales_history") {
        calls.salesHistory.push(args.p_events);
        if (failSalesHistory) return { data: null, error: { code: "boom" } };
        let inserted = 0, duplicate = 0;
        for (const e of args.p_events) { const k = `${channels.find((c) => c.phone_number_id === e.phone_number_id)?.id}:${e.message_id}`; if (calls.historyStore.has(k) || calls.salesStore.has(k)) duplicate++; else { calls.historyStore.set(k, e); inserted++; } }
        return { data: { inserted, duplicate, rejected: 0 }, error: null };
      }
      if (name === "record_whatsapp_history_messages") { calls.intakeHistory.push(args.p_events); return { data: { inserted: args.p_events.length, duplicate: 0, rejected: 0 }, error: null }; }
      if (name === "record_whatsapp_synced_contacts") { calls.contacts.push(args.p_contacts); return { data: { upserted: args.p_contacts.length, removed: 0, rejected: 0 }, error: null }; }
      throw new Error(`unexpected rpc ${name}`);
    },
  };
  return { admin, calls };
}
async function post(admin, payload, envExtra = {}) {
  const saved = { ...process.env };
  const savedNow = Date.now;
  try {
    Date.now = () => nowMs;
    Object.assign(process.env, { WHATSAPP_PILOT_ENABLED: "true", WHATSAPP_APP_SECRET: "secret", WHATSAPP_PILOT_CONTACT_SALT: "salt", ...envExtra });
    delete process.env.NEWME_WA_INTERNAL_NUMBERS;
    if (envExtra.NEWME_WA_INTERNAL_NUMBERS) process.env.NEWME_WA_INTERNAL_NUMBERS = envExtra.NEWME_WA_INTERNAL_NUMBERS;
    const route = loadRoute({
      "next/server": nextMock, "@/lib/supabase-admin": { supabaseAdmin: admin },
      "@/lib/whatsapp-pilot.mjs": require("../../src/lib/whatsapp-pilot.mjs"), "@/lib/whatsapp-ctwa.mjs": require("../../src/lib/whatsapp-ctwa.mjs"),
      "@/lib/whatsapp-ctwa-ingest.mjs": require("../../src/lib/whatsapp-ctwa-ingest.mjs"), "@/lib/whatsapp-history.mjs": require("../../src/lib/whatsapp-history.mjs"),
    });
    const raw = JSON.stringify(payload);
    const signature = `sha256=${createHmac("sha256", "secret").update(raw).digest("hex")}`;
    return await route.POST(new Request("https://example.test", { method: "POST", body: raw, headers: { "content-type": "application/json", "x-hub-signature-256": signature } }));
  } finally {
    Date.now = savedNow;
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}
const mixed = () => body(
  entry(intake, [inboundChange(intake, [inMsg("wamid.i1", "asking the company number")])]),
  entry(sales, [inboundChange(sales, [inMsg("wamid.s1", "asking the salesperson")]), echoChange(sales, [outMsg(sales, "wamid.s2", "salesperson answers on the phone")])]),
);

test("mixed delivery, same customer on the intake number and a sales number: two separate worlds, no cross-feeding", async () => {
  const { admin, calls } = makeAdmin({ channels: [intake, sales] });
  const response = await post(admin, mixed());
  assert.equal(response.status, 200);
  // Intake: exactly the message to the intake number, through the intake writer, with the intake channel.
  assert.deepEqual(calls.intakeRpc.map((e) => [e.message_id, e.channel_id, e.phone_number_id, e.waba_id]), [["wamid.i1", "chan-intake", "100000001", "111111111"]]);
  assert.deepEqual(calls.pilotUpserts.map((e) => [e.message_id, e.channel_id]), [["wamid.i1", "chan-intake"]]);
  // Sales: only the sales number's two messages, through the sales writer, with the sales channel.
  assert.deepEqual(calls.salesRpc.map((e) => [e.message_id, e.channel_id, e.direction, e.body]), [
    ["wamid.s1", "chan-sales-a", "inbound", "asking the salesperson"], ["wamid.s2", "chan-sales-a", "outbound", "salesperson answers on the phone"]]);
  // No sales message reached the lead writer or the pilot table, whatever the customer is.
  assert.equal(calls.intakeRpc.some((e) => e.message_id.startsWith("wamid.s")), false);
  assert.equal(calls.pilotUpserts.some((e) => e.message_id.startsWith("wamid.s")), false);
  // The sales path sends no referral field at all and never asks for organic lead creation.
  for (const e of calls.salesRpc) assert.equal(Object.hasOwn(e, "referral"), false);
});

test("two sales numbers on the same WABA as the intake number are separate conversations too", async () => {
  const { admin, calls } = makeAdmin({ channels: [intake, salesSameWaba] });
  const payload = body(entry(intake, [inboundChange(intake, [inMsg("wamid.i1", "to company")]), inboundChange(salesSameWaba, [inMsg("wamid.s1", "to salesperson")])]));
  assert.equal((await post(admin, payload)).status, 200);
  assert.deepEqual(calls.intakeRpc.map((e) => e.message_id), ["wamid.i1"]);
  assert.deepEqual(calls.salesRpc.map((e) => [e.message_id, e.channel_id]), [["wamid.s1", "chan-sales-b"]]);
});

test("intake behaviour is identical with or without a sales channel present, and with follow_up or a pre-purpose row", async () => {
  const intakeOnly = body(entry(intake, [inboundChange(intake, [inMsg("wamid.i1", "hello", { referral: { source_type: "ad", source_id: "123456789", ctwa_clid: "CLIDCLIDCLID1234" } })]), echoChange(intake, [outMsg(intake, "wamid.i2", "reply")])]));
  const run = async (channels) => { const r = makeAdmin({ channels }); const res = await post(r.admin, intakeOnly); return { status: res.status, rpc: r.calls.intakeRpc, pilot: r.calls.pilotUpserts, sales: r.calls.salesRpc }; };
  const baseline = await run([intake]);
  assert.equal(baseline.status, 200);
  assert.equal(baseline.rpc.length, 2);
  const legacy = Object.fromEntries(Object.entries(intake).filter(([key]) => key !== "purpose"));
  for (const channels of [[intake, sales], [sales, intake], [{ ...intake, purpose: "follow_up" }], [legacy], [intake, { ...sales, purpose: "bogus" }]]) {
    const other = await run(channels);
    assert.deepEqual(JSON.parse(JSON.stringify(other.rpc)), JSON.parse(JSON.stringify(baseline.rpc)));
    assert.deepEqual(JSON.parse(JSON.stringify(other.pilot)), JSON.parse(JSON.stringify(baseline.pilot)));
    assert.equal(other.status, 200);
    assert.equal(other.sales.length, 0);
  }
});

test("replayed delivery: the sales writer sees duplicates, nothing is stored twice, intake is untouched by sales state", async () => {
  const { admin, calls } = makeAdmin({ channels: [intake, sales] });
  assert.equal((await post(admin, mixed())).status, 200);
  assert.equal((await post(admin, mixed())).status, 200);
  assert.equal(calls.salesStore.size, 2, "two sales messages stored once each");
  assert.equal(calls.salesRpc.length, 4);
});

test("a sales failure always answers 503, also in a mixed delivery, so Meta re-sends; the retry stores the sales message", async () => {
  logs.length = 0;
  const failing = makeAdmin({ channels: [intake, sales], failSales: true });
  const salesOnly = body(entry(sales, [inboundChange(sales, [inMsg("wamid.s1", "x")])]));
  assert.equal((await post(failing.admin, salesOnly)).status, 503);
  assert.equal(failing.calls.intakeRpc.length, 0);
  const mixedFail = makeAdmin({ channels: [intake, sales], failSales: true });
  assert.equal((await post(mixedFail.admin, mixed())).status, 503);
  assert.equal(mixedFail.calls.intakeRpc.length, 1, "intake was written before the sales failure");
  assert.ok(logs.some(([level, code]) => level === "error" && code === "sales_event_write_failed"));
  assert.equal(JSON.stringify(logs).includes("asking the salesperson"), false);
});

test("an intake failure still answers 503 before the sales path runs, exactly as before", async () => {
  const r = makeAdmin({ channels: [intake, sales] });
  r.admin.rpc = async (name, args) => { if (name === "record_whatsapp_ad_event") return { data: null, error: { code: "x" } }; r.calls.salesRpc.push(args.p_event); return { data: {}, error: null }; };
  assert.equal((await post(r.admin, mixed())).status, 503);
  assert.equal(r.calls.salesRpc.length, 0);
});

test("unknown, empty or non-text purpose: the channel is written nowhere (not as intake, not as sales) and an error code is logged", async () => {
  for (const purpose of ["Sales", "marketing", "", null, 5]) {
    logs.length = 0;
    const odd = { ...sales, id: "chan-odd", purpose, phone_number_id: "200000009", business_phone: "15550000009" };
    const { admin, calls } = makeAdmin({ channels: [intake, odd] });
    const payload = body(entry(odd, [inboundChange(odd, [inMsg("wamid.o1", "to an odd channel")])]));
    assert.equal((await post(admin, payload)).status, 200);
    assert.equal(calls.intakeRpc.length + calls.salesRpc.length + calls.pilotUpserts.length, 0, String(purpose));
    assert.ok(logs.some(([level, code]) => level === "error" && code === "channel_purpose_unknown"), String(purpose));
  }
});

test("a pre-purpose row object (old fixture shape) is still handled as intake, with a warning code", async () => {
  logs.length = 0;
  const legacy = Object.fromEntries(Object.entries(intake).filter(([key]) => key !== "purpose"));
  const { admin, calls } = makeAdmin({ channels: [legacy] });
  assert.equal((await post(admin, body(entry(intake, [inboundChange(intake, [inMsg("wamid.i1", "hi")])])))).status, 200);
  assert.equal(calls.intakeRpc.length, 1);
  assert.ok(logs.some(([level, code]) => level === "warn" && code === "channel_purpose_missing"));
});

test("a disabled sales channel stores nothing, and the switch off stores nothing and does not fall back to intake", async () => {
  const payload = body(entry(sales, [inboundChange(sales, [inMsg("wamid.s1", "x")])]));
  const off = makeAdmin({ channels: [{ ...sales, enabled: false }] });
  assert.equal((await post(off.admin, payload)).status, 200);
  assert.equal(off.calls.salesRpc.length + off.calls.intakeRpc.length + off.calls.pilotUpserts.length, 0);
  const switched = makeAdmin({ channels: [sales] });
  assert.equal((await post(switched.admin, payload, { WHATSAPP_SALES_CHANNELS_ENABLED: "false" })).status, 200);
  assert.equal(switched.calls.salesRpc.length + switched.calls.intakeRpc.length + switched.calls.pilotUpserts.length, 0);
});

test("staff number chatting on a sales number: the text is sent to the writer with the internal flag (profile phone and server list)", async () => {
  const staffPhone = "971500000077";
  const listed = "971500000088";
  const { admin, calls } = makeAdmin({ channels: [sales], profilePhones: ["+971 50 000 0077"] });
  const payload = body(entry(sales, [inboundChange(sales, [
    inMsg("wamid.st1", "private staff words", {}, staffPhone), inMsg("wamid.st2", "listed words", {}, listed), inMsg("wamid.c1", "customer words")]),
    echoChange(sales, [outMsg(sales, "wamid.st3", "reply to staff words", staffPhone)])]));
  assert.equal((await post(admin, payload, { NEWME_WA_INTERNAL_NUMBERS: `+${listed}` })).status, 200);
  const byId = Object.fromEntries(calls.salesRpc.map((e) => [e.message_id, e]));
  assert.deepEqual(["wamid.st1", "wamid.st2", "wamid.st3"].map((id) => [byId[id].body, byId[id].body_kind, byId[id].internal]),
    [["private staff words", "text", true], ["listed words", "text", true], ["reply to staff words", "text", true]]);
  assert.equal(byId["wamid.c1"].body, "customer words");
  assert.equal(byId["wamid.c1"].internal, false);
});

test("history sync for a sales number never reaches the intake history writer or the pilot table (only the sales history writer)", async () => {
  const history = { object: "whatsapp_business_account", entry: [{ id: sales.waba_id, changes: [{ field: "history", value: { messaging_product: "whatsapp", metadata: meta(sales), history: [{ metadata: { phase: 0, chunk_order: 1, progress: 10 }, threads: [{ id: CUSTOMER, messages: [{ id: "wamid.h1", from: CUSTOMER, timestamp: sec(nowMs - 3_600_000), type: "text", text: { body: "old chat" } }] }] }] } }] }] };
  const { admin, calls } = makeAdmin({ channels: [sales] });
  const rpcNames = [];
  const inner = admin.rpc;
  admin.rpc = async (name, args) => { rpcNames.push(name); return inner(name, args); };
  assert.equal((await post(admin, history)).status, 200);
  assert.deepEqual(rpcNames, ["record_whatsapp_sales_history"]);
  assert.equal(calls.pilotUpserts.length, 0);
});

// ---------------------------------------------------------------------------------------------------------------------
// Static guards: the isolation is a property of the files, so it is checked on the files.
// ---------------------------------------------------------------------------------------------------------------------
const migration = read("supabase/migrations/20261229100000_whatsapp_sales_channels.sql");
const code = (sql) => sql.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");

test("migration: the sales writer touches no intake table, never writes leads, never queues Meta events, is definer with pinned search_path and service-role-only execute", () => {
  const fn = code(migration.slice(migration.indexOf("create or replace function public.record_whatsapp_sales_message"), migration.indexOf("-- 5 - Waiting view")));
  for (const forbidden of ["whatsapp_message_events", "whatsapp_conversations", "whatsapp_capi_events", "whatsapp_pilot_events", "lead_dispatch", "notifications", "insert into public.leads", "update public.leads", "delete from"]) {
    assert.equal(fn.toLowerCase().includes(forbidden), false, forbidden);
  }
  assert.match(fn, /security definer/);
  assert.match(fn, /set search_path = pg_catalog, public, pg_temp/);
  assert.match(fn, /assert_current_session_at_entry/);
  assert.match(fn, /revoke all on function public\.record_whatsapp_sales_message\(jsonb\) from public, anon, authenticated;/);
  assert.match(fn, /grant execute on function public\.record_whatsapp_sales_message\(jsonb\) to service_role;/);
  assert.match(fn, /on conflict \(channel_id, message_id\) do nothing/);
  assert.match(fn, /purpose = 'sales'/);
});

test("migration: sales tables are read-only for admin and boss through wrapped session checks, with no client write path", () => {
  const sql = code(migration);
  assert.match(sql, /alter table public\.whatsapp_sales_conversations enable row level security/);
  assert.match(sql, /alter table public\.whatsapp_sales_messages enable row level security/);
  assert.match(sql, /grant select on public\.whatsapp_sales_conversations, public\.whatsapp_sales_messages to authenticated, service_role;/);
  assert.equal((sql.match(/create policy/g) ?? []).length, 2);
  for (const policy of sql.split("create policy").slice(1)) {
    const text = policy.split(";")[0];
    assert.match(text, /for select to authenticated/);
    assert.match(text, /\(select public\.session_token_is_current\(\)\)/);
    assert.match(text, /p\.role in \('admin', 'boss'\)/);
    assert.equal(/sales|operator|auth\.uid\(\) = (owner|lead)/.test(text.replace(/whatsapp_sales_\w+/g, "")), false);
  }
  assert.equal(/session_token_is_current\(\)/.test(sql.replace(/\(select public\.session_token_is_current\(\)\)/g, "")), false, "no bare call");
  assert.equal(/grant (insert|update|delete|all)/i.test(sql), false);
  assert.match(sql, /create or replace view public\.whatsapp_sales_waiting with \(security_invoker = true\)/);
  assert.match(sql, /unique \(channel_id, customer_key\)/);
  assert.match(sql, /unique \(channel_id, message_id\)/);
  assert.match(sql, /purpose in \('intake', 'follow_up', 'sales'\)/);
});

test("code: only the sales module and the webhook route know the sales tables; the route hands intake parsers the intake list only", () => {
  const offenders = [];
  const walk = (dir) => { for (const name of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = `${dir}/${name.name}`;
    if (name.isDirectory()) walk(rel); else if (/\.(ts|tsx|mjs|js)$/.test(name.name) && /whatsapp_sales_(conversations|messages|waiting)/.test(read(rel))) offenders.push(rel);
  } };
  walk("src"); walk("scripts");
  // The release gate of this migration only checks that the objects exist (read only, never their rows).
  const allowed = ["src/types/database.ts", "scripts/check-s55-db-batch-provisioning.mjs"];
  assert.deepEqual(offenders.filter((f) => !allowed.includes(f)), []);
  const route = read("src/app/api/whatsapp/webhook/route.ts");
  assert.equal(/\(channels \?\? \[\]\) as PilotChannel\[\]/.test(route), false, "no parser is handed the unsplit list");
  assert.match(route, /extractWhatsAppEvents\(payload, intakeChannels, salt\)/);
  assert.match(route, /extractWhatsAppAdEvents\(payload, intakeChannels, writeTime\)/);
  assert.match(route, /extractWhatsAppHistory\(payload, intakeChannels, writeTime\)/);
  assert.ok(route.indexOf("recordSalesEventsForRoute(") > route.indexOf("return reply({ error: \"event_write_failed\" }, 503)"));
  const sales = read("src/lib/whatsapp-sales.mjs");
  for (const forbidden of ["notifyNewLead", "record_whatsapp_ad_event", "whatsapp_capi", "referral", "sendWhatsApp", "from(\"leads\")"]) assert.equal(sales.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "").includes(forbidden), false, forbidden);
});

// ---------------------------------------------------------------------------------------------------------------------
// History of sales numbers
// ---------------------------------------------------------------------------------------------------------------------
const histMeta = (c) => ({ messaging_product: "whatsapp", metadata: meta(c) });
const histBody = (c, chunks, field = "history", extra = {}) => body({ id: c.waba_id, changes: [{ field, value: { ...histMeta(c), ...(field === "history" ? { history: chunks } : { state_sync: chunks }), ...extra } }] });
const chunk = (threads, errors) => ({ metadata: { phase: 0, chunk_order: 1, progress: 10 }, threads, ...(errors ? { errors } : {}) });
const hmsg = (id, extra = {}, at = nowMs - 3_600_000) => ({ id, from: CUSTOMER, timestamp: sec(at), type: "text", text: { body: `history line ${id}` }, ...extra });
const hout = (c, id, extra = {}, at = nowMs - 3_500_000) => ({ id, from: c.business_phone, timestamp: sec(at), type: "text", text: { body: `reply ${id}` }, ...extra });

test("sales history parser: customer phone comes from thread id, then thread context wa_id, then from / to; direction from from / from_user_id", () => {
  const parsed = extractWhatsAppSalesHistory(histBody(sales, [chunk([
    { id: CUSTOMER, messages: [hmsg("a1"), hout(sales, "a2")] },
    { context: { wa_id: "971500000002" }, messages: [{ ...hmsg("b1"), from: undefined }, hmsg("b2", { from: undefined, from_user_id: "BSUID.1" }), hout(sales, "b3")] },
    { messages: [hmsg("c1", { from: "971500000003" }), hout(sales, "c2", { to: "971500000003" })] },
    { messages: [hmsg("d1", { from: undefined, from_user_id: "BSUID.2" }), hmsg("d2", { from: undefined })] },
  ])]), [sales], nowMs);
  const byId = Object.fromEntries(parsed.messages.map((m) => [m.message_id, m]));
  assert.deepEqual([byId.a1.customer_phone, byId.a1.direction, byId.a2.customer_phone, byId.a2.direction], [CUSTOMER, "inbound", CUSTOMER, "outbound"]);
  assert.equal(byId.b1, undefined, "no from and no from_user_id: direction unknown, nothing invented");
  assert.deepEqual([byId.b2.customer_phone, byId.b2.direction, byId.b3.customer_phone, byId.b3.direction], ["971500000002", "inbound", "971500000002", "outbound"]);
  assert.deepEqual([byId.c1.customer_phone, byId.c1.direction, byId.c2.customer_phone, byId.c2.direction], ["971500000003", "inbound", "971500000003", "outbound"]);
  assert.equal(byId.d1, undefined, "no phone anywhere: not guessed");
  assert.equal(byId.d2, undefined);
  assert.equal(parsed.no_phone, 3, "b1, d1 and d2 are counted");
  assert.ok(parsed.messages.every((m) => m.waba_id === sales.waba_id && m.phone_number_id === sales.phone_number_id));
});

test("sales history parser: no accept_since limit, 200 day age limit, text only, media marker, repeat of a media message collapses, groups skipped", () => {
  const thread = { id: CUSTOMER, messages: [
    hmsg("old1", {}, Date.parse(SINCE) - 40 * 86_400_000),
    hmsg("tooold", {}, nowMs - 201 * 86_400_000),
    hmsg("future", {}, nowMs + 3_600_000),
    { id: "img1", from: CUSTOMER, timestamp: sec(nowMs - 1000), type: "image", image: { id: "9988776655", caption: "SECRET CAPTION" } },
    { id: "img1", from: CUSTOMER, timestamp: sec(nowMs - 1000), type: "image", image: { id: "9988776655", caption: "SECRET CAPTION" } },
    { id: "u1", from: CUSTOMER, timestamp: sec(nowMs - 1000), type: "unsupported" },
  ] };
  const parsed = extractWhatsAppSalesHistory(histBody(sales, [chunk([thread, { id: "120363000000000000@g.us", messages: [hmsg("g1")] }])]), [sales], nowMs);
  assert.deepEqual(parsed.messages.map((m) => m.message_id), ["old1", "img1"]);
  assert.deepEqual(parsed.messages.map((m) => [m.body_kind, m.body === null]), [["text", false], ["media", true]]);
  assert.equal(parsed.skipped_group, 1);
  assert.equal(JSON.stringify(parsed).includes("SECRET CAPTION"), false);
  assert.equal(JSON.stringify(parsed).includes("9988776655"), false);
});

test("sales history parser: declined sharing is counted; intake channels, disabled channels and other fields are not read; contacts are ignored", () => {
  const declined = histBody(sales, [chunk([], [{ code: 2593109, title: "history sharing declined" }])]);
  assert.equal(extractWhatsAppSalesHistory(declined, [sales], nowMs).declined, 1);
  const withMsg = histBody(sales, [chunk([{ id: CUSTOMER, messages: [hmsg("a1")] }])]);
  assert.equal(extractWhatsAppSalesHistory(withMsg, [intake], nowMs).messages.length, 0);
  assert.equal(extractWhatsAppSalesHistory(withMsg, [{ ...sales, enabled: false }], nowMs).messages.length, 0);
  assert.equal(extractWhatsAppSalesHistory(withMsg, [{ ...sales, waba_id: "999999999" }], nowMs).messages.length, 0);
  const contacts = histBody(sales, [{ type: "contact", contact: { full_name: "Private Person", phone_number: "+971500000042" }, action: "add" }], "smb_app_state_sync");
  assert.deepEqual(extractWhatsAppSalesHistory(contacts, [sales], nowMs), { messages: [], declined: 0, no_phone: 0, skipped_group: 0 });
  assert.equal(extractWhatsAppSalesHistory({ object: "page" }, [sales], nowMs).messages.length, 0);
});

test("intake history parsing is unchanged by the sales parser (same results as the original history parser)", () => {
  const { extractWhatsAppHistory } = require("../../src/lib/whatsapp-history.mjs");
  const payload = histBody(intake, [chunk([{ id: CUSTOMER, messages: [hmsg("i1"), hout(intake, "i2"), hmsg("i3", { from: undefined, from_user_id: "BSUID.1" })] }])]);
  const parsed = extractWhatsAppHistory(payload, [intake], nowMs);
  assert.deepEqual(parsed.messages.map((m) => m.message_id), ["i1", "i2"], "the intake parser still drops a message without `from`");
  assert.equal(JSON.stringify(parsed).includes("from_user_id"), false);
});

test("sales history writer: batches of 500, staff phones keep their text and are flagged, a failed batch is retried once then counted", async () => {
  const calls = [];
  const db = { rpc: async (name, args) => { calls.push(args.p_events); return { data: { inserted: args.p_events.length, duplicate: 0, rejected: 0 }, error: null }; } };
  const messages = Array.from({ length: 1201 }, (_, i) => ({ waba_id: sales.waba_id, phone_number_id: sales.phone_number_id, customer_phone: i === 0 ? "971500000009" : CUSTOMER, direction: "inbound", message_id: `m${i}`, message_type: "text", body: "words", body_kind: "text", occurred_at: iso0 }));
  const summary = await recordWhatsAppSalesHistory(db, messages, { internalKeys: new Set(["971500000009"]), normalizeKey: String });
  assert.deepEqual(calls.map((b) => b.length), [500, 500, 201]);
  assert.deepEqual(summary, { messages: 1201, inserted: 1201, duplicate: 0, rejected: 0, failed: 0 });
  assert.deepEqual([calls[0][0].body, calls[0][0].internal, calls[0][1].body, calls[0][1].internal], ["words", true, "words", false]);
  let tries = 0;
  const flaky = { rpc: async () => (++tries === 1 ? { data: null, error: { code: "x" } } : { data: { inserted: 1 }, error: null }) };
  assert.equal((await recordWhatsAppSalesHistory(flaky, messages.slice(0, 1), {})).failed, 0);
  assert.equal((await recordWhatsAppSalesHistory({ rpc: async () => { throw new Error("down"); } }, messages.slice(0, 1), {})).failed, 1);
});
const iso0 = "2026-12-29T09:00:00.000Z";

const salesHistoryDelivery = (n = 1, extra = {}) => histBody(sales, [chunk([{ id: CUSTOMER, messages: Array.from({ length: n }, (_, i) => hmsg(`wamid.h${i}`, extra, nowMs - 3_600_000 - i * 1000)) }])]);

test("route: a sales history delivery goes only to the sales history writer; intake history writer, contacts, pilot table and lead writer are not called", async () => {
  const { admin, calls } = makeAdmin({ channels: [intake, sales] });
  assert.equal((await post(admin, salesHistoryDelivery(3))).status, 200);
  assert.equal(calls.salesHistory.length, 1);
  assert.deepEqual(calls.salesHistory[0].map((e) => e.message_id), ["wamid.h0", "wamid.h1", "wamid.h2"]);
  assert.equal(calls.intakeHistory.length + calls.contacts.length + calls.intakeRpc.length + calls.salesRpc.length + calls.pilotUpserts.length, 0);
  assert.ok(calls.salesHistory[0].every((e) => e.internal === false && !Object.hasOwn(e, "referral")));
});

test("route: replay of the same history delivery stores nothing twice; the second webhook of a media message does not fail", async () => {
  const { admin, calls } = makeAdmin({ channels: [sales] });
  const media = histBody(sales, [chunk([{ id: CUSTOMER, messages: [{ id: "wamid.img", from: CUSTOMER, timestamp: sec(nowMs - 1000), type: "image", image: { id: "9988776655", caption: "SECRET" } }] }])]);
  assert.equal((await post(admin, media)).status, 200);
  assert.equal((await post(admin, media)).status, 200);
  assert.equal(calls.historyStore.size, 1);
  assert.equal(JSON.stringify(calls.salesHistory).includes("SECRET"), false);
});

test("route: history after a live copy and a live copy after history reach the writer unchanged (the database decides; no duplicate is created by the route)", async () => {
  const { admin, calls } = makeAdmin({ channels: [sales] });
  await post(admin, body(entry(sales, [inboundChange(sales, [inMsg("wamid.h0", "live copy")])])));
  assert.equal((await post(admin, salesHistoryDelivery(1))).status, 200);
  assert.equal(calls.historyStore.size, 0, "the fake store treats the live id as already present: duplicate");
  assert.equal(calls.salesStore.size, 1);
});

test("route: contacts of sales phones are written nowhere (not the intake contacts table, not the sales tables); intake contacts still are", async () => {
  const contacts = (c) => histBody(c, [{ type: "contact", contact: { full_name: "Private Person", first_name: "Private", phone_number: "+971500000042" }, action: "add" }], "smb_app_state_sync");
  const a = makeAdmin({ channels: [intake, sales] });
  assert.equal((await post(a.admin, contacts(sales))).status, 200);
  assert.equal(a.calls.contacts.length + a.calls.salesHistory.length + a.calls.intakeHistory.length + a.calls.salesRpc.length, 0);
  assert.deepEqual(a.calls.tables.filter((t) => !["whatsapp_pilot_channels", "profiles"].includes(t)), []);
  const b = makeAdmin({ channels: [intake, sales] });
  assert.equal((await post(b.admin, contacts(intake))).status, 200);
  assert.equal(b.calls.contacts.length, 1, "intake behaviour as before");
});

test("route: intake history is exactly as before with a sales channel configured", async () => {
  const hist = histBody(intake, [chunk([{ id: CUSTOMER, messages: [hmsg("i1"), hout(intake, "i2")] }])]);
  const run = async (channels) => { const r = makeAdmin({ channels }); const res = await post(r.admin, hist); return { status: res.status, rpc: JSON.parse(JSON.stringify(r.calls.intakeHistory)), sales: r.calls.salesHistory.length + r.calls.salesRpc.length }; };
  const base = await run([intake]);
  assert.equal(base.rpc[0].length, 2);
  for (const channels of [[intake, sales], [sales, intake]]) assert.deepEqual(await run(channels), base);
});

test("route: failed sales history batch always answers 503, also when the delivery carries a live intake message (history is one-time)", async () => {
  logs.length = 0;
  const f = makeAdmin({ channels: [intake, sales], failSalesHistory: true });
  assert.equal((await post(f.admin, salesHistoryDelivery(2))).status, 503);
  assert.ok(logs.some(([level, code]) => level === "error" && code === "sales_history_write_failed"));
  const g = makeAdmin({ channels: [intake, sales], failSalesHistory: true });
  const withIntake = body(entry(intake, [inboundChange(intake, [inMsg("wamid.i1", "to company")])]), ...salesHistoryDelivery(2).entry);
  assert.equal((await post(g.admin, withIntake)).status, 503);
  assert.equal(g.calls.intakeRpc.length, 1, "intake was written before the history failure");
  const ok = makeAdmin({ channels: [intake, sales] });
  assert.equal((await post(ok.admin, salesHistoryDelivery(2))).status, 200);
});

test("route: both switches are respected (history sync off, sales channels off) and nothing falls back to the intake history writer", async () => {
  for (const env of [{ WHATSAPP_HISTORY_SYNC_ENABLED: "false" }, { WHATSAPP_SALES_CHANNELS_ENABLED: "false" }]) {
    const { admin, calls } = makeAdmin({ channels: [sales] });
    assert.equal((await post(admin, salesHistoryDelivery(2), env)).status, 200);
    assert.equal(calls.salesHistory.length + calls.intakeHistory.length + calls.contacts.length, 0, JSON.stringify(env));
  }
});

test("route: staff phones in history keep their text and are flagged; declined sharing and missing phones are logged by code and count only", async () => {
  logs.length = 0;
  const payload = histBody(sales, [
    chunk([{ id: "971500000088", messages: [hmsg("st1", { from: "971500000088" })] }, { id: CUSTOMER, messages: [hmsg("c1")] }, { messages: [hmsg("np1", { from: undefined })] }]),
    chunk([], [{ code: 2593109, title: "history sharing declined", message: "private words 971500000077" }]),
  ]);
  const { admin, calls } = makeAdmin({ channels: [sales] });
  assert.equal((await post(admin, payload, { NEWME_WA_INTERNAL_NUMBERS: "+971500000088" })).status, 200);
  const sent = Object.fromEntries(calls.salesHistory.flat().map((e) => [e.message_id, e]));
  assert.deepEqual([sent.st1.body, sent.st1.internal, sent.c1.body === null, sent.c1.internal], ["history line st1", true, false, false]);
  assert.ok(logs.some(([level, code, count]) => level === "warn" && code === "sales_history_declined" && count === 1));
  assert.ok(logs.some(([level, code, count]) => level === "warn" && code === "sales_history_no_phone" && count === 1));
  const text = JSON.stringify(logs);
  for (const forbidden of ["971500000077", "971500000088", "private words", "history line"]) assert.equal(text.includes(forbidden), false, forbidden);
});

test("route: the 3 MB body limit applies to sales history too, and a 2000 message chunk is written in four batches of at most 500", async () => {
  const big = makeAdmin({ channels: [sales] });
  const chunkBody = salesHistoryDelivery(2000);
  assert.ok(JSON.stringify(chunkBody).length < 3 * 1024 * 1024);
  assert.equal((await post(big.admin, chunkBody)).status, 200);
  assert.deepEqual(big.calls.salesHistory.map((b) => b.length), [500, 500, 500, 500]);
  assert.equal(big.calls.historyStore.size, 2000);
  const huge = salesHistoryDelivery(1, { text: { body: "x".repeat(3 * 1024 * 1024) } });
  const over = makeAdmin({ channels: [sales] });
  assert.equal((await post(over.admin, huge)).status, 413);
  assert.equal(over.calls.salesHistory.length, 0);
});

test("migration: the history writer is definer, service-role only, session-asserted, batch-limited, locks in one fixed order and writes no intake table or lead", () => {
  const start = migration.indexOf("create or replace function public.record_whatsapp_sales_history");
  const fn = code(migration.slice(start, migration.indexOf("-- 5 - Waiting view")));
  assert.match(fn, /security definer/);
  assert.match(fn, /set search_path = pg_catalog, public, pg_temp/);
  assert.match(fn, /assert_current_session_at_entry/);
  assert.match(fn, /jsonb_array_length\(p_events\) > 500/);
  assert.match(fn, /revoke all on function public\.record_whatsapp_sales_history\(jsonb\) from public, anon, authenticated;/);
  assert.match(fn, /grant execute on function public\.record_whatsapp_sales_history\(jsonb\) to service_role;/);
  assert.match(fn, /hashtextextended\('wa-sales:' \|\| \(x->>'channel_id'\) \|\| ':' \|\| \(x->>'key'\), 0\) as lock_id[\s\S]*order by 1/);
  assert.match(fn, /on conflict \(channel_id, message_id\) do nothing/);
  assert.match(fn, /purpose = 'sales'/);
  for (const forbidden of ["whatsapp_message_events", "whatsapp_conversations", "whatsapp_capi_events", "whatsapp_pilot_events", "synced_contacts", "notifications", "insert into public.leads", "update public.leads", "delete from"]) {
    assert.equal(fn.toLowerCase().includes(forbidden), false, forbidden);
  }
  assert.match(migration, /backfilled boolean not null default false/);
  assert.match(migration, /on conflict \(channel_id, message_id\) do update set backfilled = false where public\.whatsapp_sales_messages\.backfilled/);
  assert.match(migration, /as last_inbound_from_history/);
});

const internalMigration = read("supabase/migrations/20261229200000_whatsapp_sales_internal_text.sql");
test("S56 migration: both writers replaced in place with the same posture, internal text kept, refill rule exact, no table or policy change", () => {
  const sql = code(internalMigration);
  for (const name of ["record_whatsapp_sales_message", "record_whatsapp_sales_history"]) {
    assert.match(sql, new RegExp(`create or replace function public\\.${name}\\(`));
    assert.match(sql, new RegExp(`revoke all on function public\\.${name}\\(jsonb\\) from public, anon, authenticated;`));
    assert.match(sql, new RegExp(`grant execute on function public\\.${name}\\(jsonb\\) to service_role;`));
  }
  assert.equal((sql.match(/security definer/g) ?? []).length, 2);
  assert.equal((sql.match(/set search_path = pg_catalog, public, pg_temp/g) ?? []).length, 2);
  assert.match(sql, /set lock_timeout = '5s'\s+set statement_timeout = '20s'/);
  assert.match(sql, /set lock_timeout = '5s'\s+set statement_timeout = '60s'/);
  assert.equal((internalMigration.match(/S56 internal text kept v1/g) ?? []).length, 2);
  assert.equal(/\b(create|alter|drop) (table|policy|view|trigger|index)\b|\bgrant (select|insert|update|delete)\b/i.test(sql), false);
  // the old rule is gone: no code path nulls the text because of the internal flag
  assert.equal(/v_internal or p_event->>'body_kind'|when v_internal then 'other'|case when c\.is_internal then null|v_internal or v_kind <> 'text'/.test(sql), false);
  // the refill rule, in both writers
  assert.equal((sql.match(/body is null and public\.whatsapp_sales_messages\.body_kind = 'other' and excluded\.body is not null/g) ?? []).length >= 2, true);
  assert.match(sql, /\(v_internal or v_conv\.is_internal\)/);
  assert.match(sql, /select cc\.is_internal from public\.whatsapp_sales_conversations cc where cc\.id = public\.whatsapp_sales_messages\.conversation_id/);
  assert.equal(/occurred_at\s*=\s*excluded|direction\s*=\s*excluded/.test(sql), false, "occurred_at and direction are never refilled");
  // still never linked and never waiting
  assert.match(sql, /if not \(v_internal or v_conv\.is_internal\) then/);
  assert.match(sql, /where c\.id = any\(v_conv_ids\) and not c\.is_internal/);
  for (const forbidden of ["whatsapp_message_events", "whatsapp_conversations", "whatsapp_capi_events", "insert into public.leads", "update public.leads", "notifications"]) assert.equal(sql.toLowerCase().includes(forbidden), false, forbidden);
});
