/**
 * Exact additive suffix only; never weakens the existing strict-prefix gate.
 * Provisions 20261229200000_whatsapp_sales_internal_text.sql (salesperson WhatsApp numbers: chats with internal phones keep their
 * text; record_whatsapp_sales_message and record_whatsapp_sales_history are replaced in place with the same signatures, security
 * mode, pinned search_path, limits and grants; no table, column, policy or data change) on a live release that already carries
 * every earlier deferred migration, including S55 (20261229100000).
 *
 * Database states: before (the S55 posture and the released function bodies, no S56 marker) or provisioned and recorded (the S56
 * posture and bodies, and the version is recorded). Applied but unrecorded, recorded but still old, or anything partial is refused.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { loadPg, readUrlFile } from "./db-phase-push.mjs";
import { readLiveMode, readReleaseManifest } from "./check-release-phase.mjs";
import { S55_POSTURE_SQL } from "./check-s55-db-batch-provisioning.mjs";

export const S56_EVENTS = Object.freeze([
  Object.freeze({
    "version": "20261229200000",
    "file": "20261229200000_whatsapp_sales_internal_text.sql",
    "sha256": "c7b780d1a0cf9bfd3f200042a2aeee492ea6d7dfae89aa7b0ed0cf300e5a0b30"
}),
]);
export const S56_PREDICATE_NAMES = Object.freeze(["whatsapp-sales-internal-text"]);
export const S56_PREDICATE_NAME = S56_PREDICATE_NAMES[0];
// Posture: the same predicate the release manifest declares for this migration, byte for byte.
export const S56_POSTURE_SQL = "SELECT coalesce((SELECT count(*)=2 AND bool_and(p.prosecdef) AND bool_and(p.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[]) AND bool_and(p.prosrc LIKE '%S56 internal text kept v1%') AND bool_and(has_function_privilege('service_role',p.oid,'EXECUTE')) AND bool_and(NOT has_function_privilege('anon',p.oid,'EXECUTE')) AND bool_and(NOT has_function_privilege('authenticated',p.oid,'EXECUTE')) FROM pg_catalog.pg_proc p WHERE p.oid IN (to_regprocedure('public.record_whatsapp_sales_message(jsonb)'),to_regprocedure('public.record_whatsapp_sales_history(jsonb)'))),false)";
const MESSAGE_FN = "to_regprocedure('public.record_whatsapp_sales_message(jsonb)')";
const HISTORY_FN = "to_regprocedure('public.record_whatsapp_sales_history(jsonb)')";
// The S55 tables, column and writers (unchanged by S56): the tables with row security and read-only clients, the backfilled column.
export const S56_BASE_SQL = S55_POSTURE_SQL;
// Present: the S56 posture on top of the S55 base, the old text rule gone from both bodies and the statement limits kept.
export const S56_PRESENT_SQL = `SELECT coalesce((${S56_POSTURE_SQL}) AND (${S56_BASE_SQL}) AND (SELECT count(*)=2 AND bool_and(p.prosrc NOT LIKE '%when v_internal then ''other''%') AND bool_and(p.prosrc NOT LIKE '%v_internal or v_kind <> ''text''%') FROM pg_catalog.pg_proc p WHERE p.oid IN (${MESSAGE_FN},${HISTORY_FN})) AND (SELECT count(*)=1 AND bool_and(p.proconfig @> ARRAY['lock_timeout=5s','statement_timeout=20s']::text[]) FROM pg_catalog.pg_proc p WHERE p.oid=${MESSAGE_FN}) AND (SELECT count(*)=1 AND bool_and(p.proconfig @> ARRAY['lock_timeout=5s','statement_timeout=60s']::text[]) FROM pg_catalog.pg_proc p WHERE p.oid=${HISTORY_FN}),false)`;
// Prior: the released (S55) function bodies: the S55 base is there, neither body has the S56 marker, and both still carry the old
// rule that drops the text of an internal phone.
export const S56_PRIOR_SQL = `SELECT coalesce((${S56_BASE_SQL}) AND (SELECT count(*)=1 AND bool_and(p.prosrc NOT LIKE '%S56 internal text kept v1%') AND bool_and(p.prosrc LIKE '%when v_internal then ''other''%') FROM pg_catalog.pg_proc p WHERE p.oid=${MESSAGE_FN}) AND (SELECT count(*)=1 AND bool_and(p.prosrc NOT LIKE '%S56 internal text kept v1%') AND bool_and(p.prosrc LIKE '%v_internal or v_kind <> ''text''%') FROM pg_catalog.pg_proc p WHERE p.oid=${HISTORY_FN}),false)`;
export const S56_POSTURE = Object.freeze([S56_POSTURE_SQL]);
export const S56_PRESENT = Object.freeze([S56_PRESENT_SQL]);
export const S56_PRIOR = Object.freeze([S56_PRIOR_SQL]);
export const S56_PREDICATES = Object.freeze(S56_PREDICATE_NAMES.map((name, i) => ({ name, expect: true, sql: S56_POSTURE[i] })));
const entries = list => Array.isArray(list) ? list.map(({version,file,sha256}) => ({version,file,sha256})) : null;
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
// expectedSha256 (one per migration) exists so tests can judge a stand-in for the reviewed SQL; the
// command line never passes it, so production always compares the pinned hashes.
// sql / recorded / priorMatches / bodyMatches are arrays with one entry per S56 migration.
export function judgeS56DbBatchProvisioning({live,candidate,sql,phase,recorded,priorMatches,bodyMatches,expectedSha256=S56_EVENTS.map(x=>x.sha256)}) {
  const problems=[];
  const n=S56_EVENTS.length;
  if (phase !== "strict" || !live?.runs_under?.database_phases?.includes("strict") || !candidate?.runs_under?.database_phases?.includes("strict")) problems.push("strict compatibility required");
  if (!live?.required_for_app?.length || !same(entries(live.required_for_app),entries(candidate?.required_for_app))) problems.push("required prefix changed");
  const reducedPosture=structuredClone(candidate?.posture??{});
  const added=reducedPosture.deferred_contract?.predicates?.splice(-n)??[];
  if(!same(reducedPosture,live?.posture)||!same(added,S56_PREDICATES))problems.push("existing posture must be preserved and only the exact S56 predicate appended");
  const priorManifest=structuredClone(candidate??{});
  priorManifest.deferred_contract?.splice(-n);
  priorManifest.posture?.deferred_contract?.predicates?.splice(-n);
  if(!same(priorManifest,live))problems.push("all prior manifest declarations must remain identical");
  const prior=entries(live?.deferred_contract),next=entries(candidate?.deferred_contract);
  if (!prior?.length || !next || !same(prior,next.slice(0,prior.length)) ||
      !same(next.slice(prior.length),S56_EVENTS.map(({version,file,sha256})=>({version,file,sha256}))) || prior.some(x=>x.version>=S56_EVENTS[0].version)) problems.push("only the reviewed additive S56 migration suffix is permitted");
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
    if(!["--live-release","--candidate-release","--url-file","--modules-dir"].includes(argv[i])||!argv[i+1]||flags.has(argv[i]))throw Error("invalid S56 provisioning arguments");
    flags.set(argv[i],argv[i+1]);
  }
  if(flags.size!==4)throw Error("four provisioning arguments required");
  const live=readReleaseManifest(flags.get("--live-release")).manifest;
  const candidate=readReleaseManifest(flags.get("--candidate-release")).manifest;
  const sql=S56_EVENTS.map(event=>fs.readFileSync(path.join(flags.get("--candidate-release"),"supabase/migrations",event.file),"utf8"));
  const url=readUrlFile(flags.get("--url-file"));
  const phase=await readLiveMode(url,flags.get("--modules-dir"));
  const {Client}=loadPg(flags.get("--modules-dir"));
  const client=new Client({connectionString:url,connectionTimeoutMillis:15000,statement_timeout:15000});
  let state;
  try {
    await client.connect();await client.query("begin read only");
    state={recorded:[],priorMatches:[],bodyMatches:[]};
    for (let i=0;i<S56_EVENTS.length;i+=1) {
      const row=(await client.query(`select
        exists(select 1 from supabase_migrations.schema_migrations where version=$1) as recorded,
        (${S56_PRIOR[i]}) as "priorMatches",
        (${S56_PRESENT[i]}) as "bodyMatches"`,[S56_EVENTS[i].version])).rows[0];
      state.recorded.push(row.recorded);state.priorMatches.push(row.priorMatches);state.bodyMatches.push(row.bodyMatches);
    }
  } catch(error) {throw Error(`S56 provisioning read refused (${error.code??error.name})`);}
  finally {await client.end().catch(()=>{});}
  const result=judgeS56DbBatchProvisioning({live,candidate,sql,phase,...state});
  if(result.problems.length)throw Error(result.problems.join("; "));
  console.log(JSON.stringify({s56_db_batch_provisioning:"approved",...result}));
}
if(process.argv[1]&&fs.realpathSync(process.argv[1])===fs.realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1;});
}
