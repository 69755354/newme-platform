// Salesperson WhatsApp numbers (purpose 'sales'). Every phone, id, name and text below is invented.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createHmac } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { extractWhatsAppSalesEvents, partitionChannelsByPurpose, recordWhatsAppSalesEvents, salesChannelsEnabled } from "../../src/lib/whatsapp-sales.mjs";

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

test("sales writer: staff phones lose their text, one retry, failures are counted not thrown, rejected and duplicate are results", async () => {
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
  assert.equal(calls[1][1].body, null);
  assert.equal(calls[1][1].internal, true);
  assert.equal(JSON.stringify(calls[1][1]).includes("staff private words"), false);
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
  const defaults = { "@/lib/logger": { logger: { info() {}, warn: (c) => logs.push(["warn", c.code]), error: (c) => logs.push(["error", c.code]) } }, "@/lib/intake-degraded.mjs": { markIntakeDegraded() {} } };
  new Function("require", "exports", output)((name) => mocks[name] ?? defaults[name] ?? require(name), exports);
  return exports;
}
function makeAdmin({ channels, profilePhones = [], failSales = false } = {}) {
  const calls = { intakeRpc: [], salesRpc: [], pilotUpserts: [], tables: [], salesStore: new Map() };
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

test("a sales failure never replays intake: pure sales delivery answers 503 (retry is safe), mixed delivery answers 200 and logs by code", async () => {
  logs.length = 0;
  const failing = makeAdmin({ channels: [intake, sales], failSales: true });
  const salesOnly = body(entry(sales, [inboundChange(sales, [inMsg("wamid.s1", "x")])]));
  assert.equal((await post(failing.admin, salesOnly)).status, 503);
  assert.equal(failing.calls.intakeRpc.length, 0);
  const mixedFail = makeAdmin({ channels: [intake, sales], failSales: true });
  assert.equal((await post(mixedFail.admin, mixed())).status, 200);
  assert.equal(mixedFail.calls.intakeRpc.length, 1, "intake written once, not repeated");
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

test("staff number chatting on a sales number: no message text is sent to the writer (profile phone and server list)", async () => {
  const staffPhone = "971500000077";
  const listed = "971500000088";
  const { admin, calls } = makeAdmin({ channels: [sales], profilePhones: ["+971 50 000 0077"] });
  const payload = body(entry(sales, [inboundChange(sales, [
    inMsg("wamid.st1", "private staff words", {}, staffPhone), inMsg("wamid.st2", "listed words", {}, listed), inMsg("wamid.c1", "customer words")]),
    echoChange(sales, [outMsg(sales, "wamid.st3", "reply to staff words", staffPhone)])]));
  assert.equal((await post(admin, payload, { NEWME_WA_INTERNAL_NUMBERS: `+${listed}` })).status, 200);
  const byId = Object.fromEntries(calls.salesRpc.map((e) => [e.message_id, e]));
  for (const id of ["wamid.st1", "wamid.st2", "wamid.st3"]) { assert.equal(byId[id].body, null, id); assert.equal(byId[id].internal, true, id); }
  assert.equal(byId["wamid.c1"].body, "customer words");
  assert.equal(byId["wamid.c1"].internal, false);
  assert.equal(JSON.stringify(calls.salesRpc).includes("private staff words"), false);
  assert.equal(JSON.stringify(calls.salesRpc).includes("reply to staff words"), false);
});

test("history sync for a sales number is not routed to the intake history writer", async () => {
  const history = { object: "whatsapp_business_account", entry: [{ id: sales.waba_id, changes: [{ field: "history", value: { messaging_product: "whatsapp", metadata: meta(sales), history: [{ metadata: { phase: 0, chunk_order: 1, progress: 10 }, threads: [{ id: CUSTOMER, messages: [{ id: "wamid.h1", from: CUSTOMER, timestamp: sec(nowMs - 3_600_000), type: "text", text: { body: "old chat" } }] }] }] } }] }] };
  const { admin, calls } = makeAdmin({ channels: [sales] });
  const rpcNames = [];
  const inner = admin.rpc;
  admin.rpc = async (name, args) => { rpcNames.push(name); return inner(name, args); };
  assert.equal((await post(admin, history)).status, 200);
  assert.deepEqual(rpcNames, []);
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
  assert.deepEqual(offenders.filter((f) => !f.endsWith("src/types/database.ts")), []);
  const route = read("src/app/api/whatsapp/webhook/route.ts");
  assert.equal(/\(channels \?\? \[\]\) as PilotChannel\[\]/.test(route), false, "no parser is handed the unsplit list");
  assert.match(route, /extractWhatsAppEvents\(payload, intakeChannels, salt\)/);
  assert.match(route, /extractWhatsAppAdEvents\(payload, intakeChannels, writeTime\)/);
  assert.match(route, /extractWhatsAppHistory\(payload, intakeChannels, writeTime\)/);
  assert.ok(route.indexOf("recordSalesEventsForRoute(") > route.indexOf("return reply({ error: \"event_write_failed\" }, 503)"));
  const sales = read("src/lib/whatsapp-sales.mjs");
  for (const forbidden of ["notifyNewLead", "record_whatsapp_ad_event", "whatsapp_capi", "referral", "sendWhatsApp", "from(\"leads\")"]) assert.equal(sales.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "").includes(forbidden), false, forbidden);
});
