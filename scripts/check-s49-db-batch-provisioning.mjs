/**
 * Exact additive suffix only; never weakens the existing strict-prefix gate.
 * Provisions 20261128100000_s49_lead_source_exhibition.sql (OS fix S49, every lead in OS with its source: the check constraint
 * leads_source_check on public.leads is replaced by the same list plus 'exhibition'; no row is written and no column, policy,
 * routine, trigger or grant changes) on a live release that already carries every earlier deferred migration, including S46
 * (20261126000300), the same way check-s43-db-batch-provisioning.mjs did for S43 (one file).
 *
 * The switch ships on its own first (the manifest then has no S49 entry and the tree has no S49 migration file); the
 * judge itself only ever sees live = the release in production and candidate = live plus exactly the pinned entry and
 * predicate, i.e. the state after the S49 branch is merged.
 *
 * Database states: before (the validated check lists the ten earlier values and not 'exhibition'), or provisioned and recorded
 * (it lists all eleven and the version is recorded). The migration runs in one transaction (db-phase-push.mjs), so a partial
 * apply should not exist; the gate still refuses it explicitly: applied but unrecorded, recorded without the new value, or a
 * check that is missing, not validated or lists anything else than the earlier values.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { loadPg, readUrlFile } from "./db-phase-push.mjs";
import { readLiveMode, readReleaseManifest } from "./check-release-phase.mjs";

export const S49_EVENTS = Object.freeze([
  Object.freeze({
    "version": "20261128100000",
    "file": "20261128100000_s49_lead_source_exhibition.sql",
    "sha256": "43f20bab6bfc4d7df34912f280768b317dcdb3fae1a72ace02ddbb9f4978467f"
  }),
]);
export const S49_PREDICATE_NAMES = Object.freeze([
  "s49-lead-source-exhibition",
]);
export const S49_PREDICATE_NAME = S49_PREDICATE_NAMES[0];
// Posture: the same predicate the release manifest declares for the S49 migration, byte for byte (the manifest comparison
// below requires exactly this one to be appended). It reads the one validated check constraint leads_source_check and answers
// whether its definition lists 'exhibition'. It answers false, never fails, on a database that has not applied the migration.
export const S49_POSTURE_SQL = "SELECT coalesce((SELECT count(*)=1 AND bool_and(c.convalidated) AND bool_and(pg_catalog.pg_get_constraintdef(c.oid) LIKE '%''exhibition''%') FROM pg_catalog.pg_constraint c WHERE c.conrelid='public.leads'::regclass AND c.conname='leads_source_check' AND c.contype='c'),false)";
const EARLIER_VALUES = ["ins", "fb", "show_room", "whatsapp", "website", "offline", "referral", "other", "unknown_import", "unknown"];
const CHECK = "pg_catalog.pg_constraint c WHERE c.conrelid='public.leads'::regclass AND c.conname='leads_source_check' AND c.contype='c'";
const lists = (v) => `bool_and(pg_catalog.pg_get_constraintdef(c.oid) LIKE '%''${v}''%')`;
// Present: what the gate reads to call the migration applied. Stricter than the manifest predicate: exactly one validated
// check of that name whose definition lists every one of the ten earlier values AND 'exhibition'.
export const S49_PRESENT_SQL = `SELECT coalesce((SELECT count(*)=1 AND bool_and(c.convalidated) AND ${[...EARLIER_VALUES, "exhibition"].map(lists).join(" AND ")} FROM ${CHECK}),false)`;
// Prior: the state before the migration: the same validated check with the ten earlier values and without 'exhibition'.
export const S49_PRIOR_SQL = `SELECT coalesce((SELECT count(*)=1 AND bool_and(c.convalidated) AND ${EARLIER_VALUES.map(lists).join(" AND ")} AND bool_and(pg_catalog.pg_get_constraintdef(c.oid) NOT LIKE '%''exhibition''%') FROM ${CHECK}),false)`;
export const S49_POSTURE = Object.freeze([S49_POSTURE_SQL]);
export const S49_PRESENT = Object.freeze([S49_PRESENT_SQL]);
export const S49_PRIOR = Object.freeze([S49_PRIOR_SQL]);
export const S49_PREDICATES = Object.freeze(S49_PREDICATE_NAMES.map((name, i) => ({ name, expect: true, sql: S49_POSTURE[i] })));
const entries = list => Array.isArray(list) ? list.map(({version,file,sha256}) => ({version,file,sha256})) : null;
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
// expectedSha256 (one per migration) exists so tests can judge a stand-in for the reviewed SQL; the
// command line never passes it, so production always compares the pinned hashes.
// sql / recorded / priorMatches / bodyMatches are arrays with one entry per S49 migration.
export function judgeS49DbBatchProvisioning({live,candidate,sql,phase,recorded,priorMatches,bodyMatches,expectedSha256=S49_EVENTS.map(x=>x.sha256)}) {
  const problems=[];
  const n=S49_EVENTS.length;
  if (phase !== "strict" || !live?.runs_under?.database_phases?.includes("strict") || !candidate?.runs_under?.database_phases?.includes("strict")) problems.push("strict compatibility required");
  if (!live?.required_for_app?.length || !same(entries(live.required_for_app),entries(candidate?.required_for_app))) problems.push("required prefix changed");
  const reducedPosture=structuredClone(candidate?.posture??{});
  const added=reducedPosture.deferred_contract?.predicates?.splice(-n)??[];
  if(!same(reducedPosture,live?.posture)||!same(added,S49_PREDICATES))problems.push("existing posture must be preserved and only the exact S49 predicate appended");
  const priorManifest=structuredClone(candidate??{});
  priorManifest.deferred_contract?.splice(-n);
  priorManifest.posture?.deferred_contract?.predicates?.splice(-n);
  if(!same(priorManifest,live))problems.push("all prior manifest declarations must remain identical");
  const prior=entries(live?.deferred_contract),next=entries(candidate?.deferred_contract);
  if (!prior?.length || !next || !same(prior,next.slice(0,prior.length)) ||
      !same(next.slice(prior.length),S49_EVENTS.map(({version,file,sha256})=>({version,file,sha256}))) || prior.some(x=>x.version>=S49_EVENTS[0].version)) problems.push("only the reviewed additive S49 migration suffix is permitted");
  const texts=Array.isArray(sql)?sql:[];
  if (texts.length!==n || texts.some((text,i)=>createHash("sha256").update(String(text??"").replaceAll("\r\n","\n")).digest("hex")!==expectedSha256[i])) problems.push("reviewed SQL hash mismatch");
  const flags=[recorded,priorMatches,bodyMatches];
  if (!flags.every(list=>Array.isArray(list)&&list.length===n&&list.every(v=>typeof v==="boolean"))) problems.push("unrecorded history drift or recorded mismatch");
  else {
    // One file, one transaction: either the check still has the ten earlier values only and nothing is recorded, or it lists
    // 'exhibition' too and the version is recorded. Anything else (applied but unrecorded, recorded but still the old list,
    // the check missing or altered) is refused.
    for (let i=0;i<n;i+=1) {
      if (recorded[i] ? bodyMatches[i]!==true || priorMatches[i]!==false : priorMatches[i]!==true || bodyMatches[i]!==false) problems.push("unrecorded history drift or recorded mismatch");
    }
  }
  return {problems:[...new Set(problems)],alreadyRecorded:Array.isArray(recorded)&&recorded.length===n&&recorded.every(Boolean)};
}
async function main(argv) {
  const flags=new Map();
  for(let i=0;i<argv.length;i+=2) {
    if(!["--live-release","--candidate-release","--url-file","--modules-dir"].includes(argv[i])||!argv[i+1]||flags.has(argv[i]))throw Error("invalid S49 provisioning arguments");
    flags.set(argv[i],argv[i+1]);
  }
  if(flags.size!==4)throw Error("four provisioning arguments required");
  const live=readReleaseManifest(flags.get("--live-release")).manifest;
  const candidate=readReleaseManifest(flags.get("--candidate-release")).manifest;
  const sql=S49_EVENTS.map(event=>fs.readFileSync(path.join(flags.get("--candidate-release"),"supabase/migrations",event.file),"utf8"));
  const url=readUrlFile(flags.get("--url-file"));
  const phase=await readLiveMode(url,flags.get("--modules-dir"));
  const {Client}=loadPg(flags.get("--modules-dir"));
  const client=new Client({connectionString:url,connectionTimeoutMillis:15000,statement_timeout:15000});
  let state;
  try {
    await client.connect();await client.query("begin read only");
    state={recorded:[],priorMatches:[],bodyMatches:[]};
    for (let i=0;i<S49_EVENTS.length;i+=1) {
      const row=(await client.query(`select
        exists(select 1 from supabase_migrations.schema_migrations where version=$1) as recorded,
        (${S49_PRIOR[i]}) as "priorMatches",
        (${S49_PRESENT[i]}) as "bodyMatches"`,[S49_EVENTS[i].version])).rows[0];
      state.recorded.push(row.recorded);state.priorMatches.push(row.priorMatches);state.bodyMatches.push(row.bodyMatches);
    }
  } catch(error) {throw Error(`S49 provisioning read refused (${error.code??error.name})`);}
  finally {await client.end().catch(()=>{});}
  const result=judgeS49DbBatchProvisioning({live,candidate,sql,phase,...state});
  if(result.problems.length)throw Error(result.problems.join("; "));
  console.log(JSON.stringify({s49_db_batch_provisioning:"approved",...result}));
}
if(process.argv[1]&&fs.realpathSync(process.argv[1])===fs.realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1;});
}
