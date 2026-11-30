// S51: the Lead Register's "Lead quality" dropdown (Qualified / Not fit / Nurture / Not assessed) reaches OS.
import { test } from "node:test";
import assert from "node:assert/strict";
import { QUALITY_MAP } from "../../src/lib/drive-sync.mjs";
import { buildChanges, toTab, SOURCES } from "../../scripts/lib/drive-sync-sources.mjs";

const HEAD = ["Client", "Primary phone", "Intake channel", "Lead quality", "Quality reason", "Master Lead ID"];
const changesFor = (quality, reason = "") => buildChanges({
  lead_register: toTab(SOURCES.find((s) => s.key === "lead_register"), [HEAD, ["Test Client", "050 111 2233", "WhatsApp", quality, reason, "M-1"]]),
}, {});

test("register dropdown values map to OS quality values the database allows", () => {
  assert.equal(QUALITY_MAP["qualified"], "good");
  assert.equal(QUALITY_MAP["not fit"], "poor");
  assert.equal(QUALITY_MAP["nurture"], "normal");
  assert.equal(QUALITY_MAP["not assessed"], undefined); // never written
});

test("Qualified / Not fit rows carry quality (and the reason for Not fit); Not assessed carries none", () => {
  const owned = (q, r) => { const c = changesFor(q, r); const x = (Array.isArray(c) ? c : c.changes ?? [])[0]; return x?.owned; };
  assert.equal(owned("Qualified", "")?.quality, "good");
  assert.equal(owned(" Not fit ", "Outside area")?.quality, "poor");
  assert.equal(owned(" Not fit ", "Outside area")?.quality_reason, "Outside area");
  assert.equal(owned("Not assessed", "")?.quality, undefined);
});
