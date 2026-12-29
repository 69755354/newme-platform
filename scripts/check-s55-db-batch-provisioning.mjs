/**
 * Exact additive suffix only; never weakens the existing strict-prefix gate.
 * Provisions 20261229100000_whatsapp_sales_channels.sql (salesperson WhatsApp numbers in their own tables: the channel
 * purpose check also allows 'sales'; two tables, one view and two service-role writers are added; no existing row, policy,
 * grant or routine changes) on a live release that already carries every earlier deferred migration, including S54
 * (20261213100000), the same way check-s54-db-batch-provisioning.mjs did for S54.
 *
 * Database states: before (old purpose check, none of the new objects) or provisioned and recorded (all of them, and the
 * version is recorded). Applied but unrecorded, recorded but absent, or anything partial is refused.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { loadPg, readUrlFile } from "./db-phase-push.mjs";
import { readLiveMode, readReleaseManifest } from "./check-release-phase.mjs";

export const S55_EVENTS = Object.freeze([
  Object.freeze({
    "version": "20261229100000",
    "file": "20261229100000_whatsapp_sales_channels.sql",
    "sha256": "b94f472892c0c55aa4880bbf24980ff7f2a94ba40b746bc39b5a677e5524cd8e"
}),
]);
export const S55_PREDICATE_NAMES = Object.freeze(["whatsapp-sales-channels"]);
export const S55_PREDICATE_NAME = S55_PREDICATE_NAMES[0];
// Posture: the same predicate the release manifest declares for this migration, byte for byte.
export const S55_POSTURE_SQL = "SELECT coalesce((SELECT count(*)=2 AND bool_and(c.relrowsecurity) AND bool_and(NOT has_table_privilege('anon',c.oid,'SELECT,INSERT,UPDATE,DELETE')) AND bool_and(NOT has_table_privilege('authenticated',c.oid,'INSERT,UPDATE,DELETE')) AND bool_and(has_table_privilege('authenticated',c.oid,'SELECT')) FROM pg_catalog.pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relname IN ('whatsapp_sales_conversations','whatsapp_sales_messages') AND c.relkind='r') AND (SELECT count(*)=1 FROM information_schema.columns WHERE table_schema='public' AND table_name='whatsapp_sales_messages' AND column_name='backfilled' AND is_nullable='NO') AND (SELECT count(*)=2 AND bool_and(p.prosecdef) AND bool_and(p.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[]) AND bool_and(has_function_privilege('service_role',p.oid,'EXECUTE')) AND bool_and(NOT has_function_privilege('anon',p.oid,'EXECUTE')) AND bool_and(NOT has_function_privilege('authenticated',p.oid,'EXECUTE')) FROM pg_catalog.pg_proc p WHERE p.oid IN (to_regprocedure('public.record_whatsapp_sales_message(jsonb)'),to_regprocedure('public.record_whatsapp_sales_history(jsonb)'))),false)";
const PURPOSE = (op) => `(SELECT count(*)=1 AND bool_and(pg_get_constraintdef(c.oid) ${op} '%sales%') FROM pg_catalog.pg_constraint c WHERE c.conrelid=to_regclass('public.whatsapp_pilot_channels') AND c.conname='whatsapp_pilot_channels_purpose_check')`;
// Present: the posture plus the widened purpose check, the view and the two statement limits of both writers.
export const S55_PRESENT_SQL = `SELECT coalesce((${S55_POSTURE_SQL}) AND ${PURPOSE("LIKE")} AND to_regclass('public.whatsapp_sales_waiting') IS NOT NULL AND (SELECT count(*)=1 AND bool_and(p.proconfig @> ARRAY['lock_timeout=5s','statement_timeout=20s']::text[]) FROM pg_catalog.pg_proc p WHERE p.oid=to_regprocedure('public.record_whatsapp_sales_message(jsonb)')) AND (SELECT count(*)=1 AND bool_and(p.proconfig @> ARRAY['lock_timeout=5s','statement_timeout=60s']::text[]) FROM pg_catalog.pg_proc p WHERE p.oid=to_regprocedure('public.record_whatsapp_sales_history(jsonb)')),false)`;
// Prior: the old purpose check and none of the new objects.
export const S55_PRIOR_SQL = `SELECT coalesce(${PURPOSE("NOT LIKE")} AND to_regclass('public.whatsapp_sales_conversations') IS NULL AND to_regclass('public.whatsapp_sales_messages') IS NULL AND to_regclass('public.whatsapp_sales_waiting') IS NULL AND to_regprocedure('public.record_whatsapp_sales_message(jsonb)') IS NULL AND to_regprocedure('public.record_whatsapp_sales_history(jsonb)') IS NULL,false)`;
export const S55_POSTURE = Object.freeze([S55_POSTURE_SQL]);
export const S55_PRESENT = Object.freeze([S55_PRESENT_SQL]);
export const S55_PRIOR = Object.freeze([S55_PRIOR_SQL]);
export const S55_PREDICATES = Object.freeze(S55_PREDICATE_NAMES.map((name, i) => ({ name, expect: true, sql: S55_POSTURE[i] })));
const entries = list => Array.isArray(list) ? list.map(({version,file,sha256}) => ({version,file,sha256})) : null;
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
// expectedSha256 (one per migration) exists so tests can judge a stand-in for the reviewed SQL; the
// command line never passes it, so production always compares the pinned hashes.
// sql / recorded / priorMatches / bodyMatches are arrays with one entry per S55 migration.
export function judgeS55DbBatchProvisioning({live,candidate,sql,phase,recorded,priorMatches,bodyMatches,expectedSha256=S55_EVENTS.map(x=>x.sha256)}) {
  const problems=[];
  const n=S55_EVENTS.length;
  if (phase !== "strict" || !live?.runs_under?.database_phases?.includes("strict") || !candidate?.runs_under?.database_phases?.includes("strict")) problems.push("strict compatibility required");
  if (!live?.required_for_app?.length || !same(entries(live.required_for_app),entries(candidate?.required_for_app))) problems.push("required prefix changed");
  const reducedPosture=structuredClone(candidate?.posture??{});
  const added=reducedPosture.deferred_contract?.predicates?.splice(-n)??[];
  if(!same(reducedPosture,live?.posture)||!same(added,S55_PREDICATES))problems.push("existing posture must be preserved and only the exact S55 predicate appended");
  const priorManifest=structuredClone(candidate??{});
  priorManifest.deferred_contract?.splice(-n);
  priorManifest.posture?.deferred_contract?.predicates?.splice(-n);
  if(!same(priorManifest,live))problems.push("all prior manifest declarations must remain identical");
  const prior=entries(live?.deferred_contract),next=entries(candidate?.deferred_contract);
  if (!prior?.length || !next || !same(prior,next.slice(0,prior.length)) ||
      !same(next.slice(prior.length),S55_EVENTS.map(({version,file,sha256})=>({version,file,sha256}))) || prior.some(x=>x.version>=S55_EVENTS[0].version)) problems.push("only the reviewed additive S55 migration suffix is permitted");
  const texts=Array.isArray(sql)?sql:[];
  if (texts.length!==n || texts.some((text,i)=>createHash("sha256").update(String(text??"").replaceAll("\r\n","\n")).digest("hex")!==expectedSha256[i])) problems.push("reviewed SQL hash mismatch");
  const flags=[recorded,priorMatches,bodyMatches];
  if (!flags.every(list=>Array.isArray(list)&&list.length===n&&list.every(v=>typeof v==="boolean"))) problems.push("unrecorded history drift or recorded mismatch");
  else {
    // One file, one transaction: either none of the objects exist and nothing is recorded, or all exist
    // and the version is recorded. Anything else (applied but unrecorded, recorded but absent, partial) is refused.
    for (let i=0;i<n;i+=1) {
      if (recorded[i] ? bodyMatches[i]!==true || priorMatches[i]!==false : priorMatches[i]!==true || bodyMatches[i]!==false) problems.push("unrecorded history drift or recorded mismatch");
    }
  }
  return {problems:[...new Set(problems)],alreadyRecorded:Array.isArray(recorded)&&recorded.length===n&&recorded.every(Boolean)};
}
async function main(argv) {
  const flags=new Map();
  for(let i=0;i<argv.length;i+=2) {
    if(!["--live-release","--candidate-release","--url-file","--modules-dir"].includes(argv[i])||!argv[i+1]||flags.has(argv[i]))throw Error("invalid S55 provisioning arguments");
    flags.set(argv[i],argv[i+1]);
  }
  if(flags.size!==4)throw Error("four provisioning arguments required");
  const live=readReleaseManifest(flags.get("--live-release")).manifest;
  const candidate=readReleaseManifest(flags.get("--candidate-release")).manifest;
  const sql=S55_EVENTS.map(event=>fs.readFileSync(path.join(flags.get("--candidate-release"),"supabase/migrations",event.file),"utf8"));
  const url=readUrlFile(flags.get("--url-file"));
  const phase=await readLiveMode(url,flags.get("--modules-dir"));
  const {Client}=loadPg(flags.get("--modules-dir"));
  const client=new Client({connectionString:url,connectionTimeoutMillis:15000,statement_timeout:15000});
  let state;
  try {
    await client.connect();await client.query("begin read only");
    state={recorded:[],priorMatches:[],bodyMatches:[]};
    for (let i=0;i<S55_EVENTS.length;i+=1) {
      const row=(await client.query(`select
        exists(select 1 from supabase_migrations.schema_migrations where version=$1) as recorded,
        (${S55_PRIOR[i]}) as "priorMatches",
        (${S55_PRESENT[i]}) as "bodyMatches"`,[S55_EVENTS[i].version])).rows[0];
      state.recorded.push(row.recorded);state.priorMatches.push(row.priorMatches);state.bodyMatches.push(row.bodyMatches);
    }
  } catch(error) {throw Error(`S55 provisioning read refused (${error.code??error.name})`);}
  finally {await client.end().catch(()=>{});}
  const result=judgeS55DbBatchProvisioning({live,candidate,sql,phase,...state});
  if(result.problems.length)throw Error(result.problems.join("; "));
  console.log(JSON.stringify({s55_db_batch_provisioning:"approved",...result}));
}
if(process.argv[1]&&fs.realpathSync(process.argv[1])===fs.realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1;});
}
