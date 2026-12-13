/**
 * Exact additive suffix only; never weakens the existing strict-prefix gate.
 * Provisions 20261213100000_s54_whatsapp_ad_id_without_click.sql (OS fix S54: public.record_whatsapp_ad_event replaced in
 * place so a WhatsApp ad referral that carries an ad id but no click id is still recorded on the conversation and fills the
 * empty ad id columns of the lead; one idempotent backfill of existing conversations and their active leads, empty values
 * only; no table, column, policy or grant changes) on a live release that already carries every earlier deferred
 * migration, including S46 (20261126000300), the same way check-s43-db-batch-provisioning.mjs did for S43 (one file).
 *
 * The switch ships on its own first (the manifest then has no S54 entry and the tree has no S54 migration file); the
 * judge itself only ever sees live = the release in production and candidate = live plus exactly the pinned entry and
 * predicate, i.e. the state after the S54 branch is merged.
 *
 * Database states: before (the routine carries the S31 body: the S31 marker and no S54 marker), or provisioned and recorded
 * (the routine carries both markers, definer, pinned search_path, service role only, and the version is recorded). The
 * migration runs in one transaction (db-phase-push.mjs), so a partial apply should not exist; the gate still refuses it
 * explicitly: applied but unrecorded, recorded but still the old body, or the routine missing.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { loadPg, readUrlFile } from "./db-phase-push.mjs";
import { readLiveMode, readReleaseManifest } from "./check-release-phase.mjs";

export const S54_EVENTS = Object.freeze([
  Object.freeze({
    "version": "20261213100000",
    "file": "20261213100000_s54_whatsapp_ad_id_without_click.sql",
    "sha256": "48891317e29e07d26f66f1f2419d3127a9c0fadfdb867e72a9ca4ba4c2f38728"
  }),
]);
export const S54_PREDICATE_NAMES = Object.freeze([
  "s54-whatsapp-ad-id-without-click",
]);
export const S54_PREDICATE_NAME = S54_PREDICATE_NAMES[0];
// Posture: the same predicate the release manifest declares for the S54 migration, byte for byte (the manifest comparison
// below requires exactly this one to be appended). It reads record_whatsapp_ad_event: definer, pinned search_path, the S54
// and S31 markers, service role yes, anon and authenticated no. It answers false, never fails, on a database that has not
// applied the migration yet.
export const S54_POSTURE_SQL = "SELECT coalesce((SELECT count(*)=1 AND bool_and(p.prosecdef) AND bool_and(p.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[]) AND bool_and(p.prosrc LIKE '%S54 ad id without click id v1%') AND bool_and(p.prosrc LIKE '%S31 corrective v1%') AND bool_and(has_function_privilege('service_role',p.oid,'EXECUTE')) AND bool_and(NOT has_function_privilege('anon',p.oid,'EXECUTE')) AND bool_and(NOT has_function_privilege('authenticated',p.oid,'EXECUTE')) FROM pg_catalog.pg_proc p WHERE p.oid=to_regprocedure('public.record_whatsapp_ad_event(jsonb,boolean)')),false)";
const WRITER_SQL = "public.record_whatsapp_ad_event(jsonb,boolean)";
const S54_MARKER = "S54 ad id without click id v1";
const S31_MARKER = "S31 corrective v1";
const fn = (terms) => `SELECT coalesce((SELECT count(*)=1 AND ${terms.join(" AND ")} FROM pg_catalog.pg_proc p WHERE p.oid=to_regprocedure('${WRITER_SQL}')),false)`;
// Present: what the gate reads to call the migration applied: the manifest predicate plus the two statement limits the file
// pins on the routine.
export const S54_PRESENT_SQL = fn(["bool_and(p.prosecdef)", "bool_and(p.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])",
  "bool_and(p.proconfig @> ARRAY['lock_timeout=5s','statement_timeout=20s']::text[])",
  `bool_and(p.prosrc LIKE '%${S54_MARKER}%')`, `bool_and(p.prosrc LIKE '%${S31_MARKER}%')`,
  "bool_and(has_function_privilege('service_role',p.oid,'EXECUTE'))", "bool_and(NOT has_function_privilege('anon',p.oid,'EXECUTE'))",
  "bool_and(NOT has_function_privilege('authenticated',p.oid,'EXECUTE'))"]);
// Prior: the state before the migration: the routine exists with the S31 body and without the S54 marker (a missing routine
// is not a prior state).
export const S54_PRIOR_SQL = fn([`bool_and(p.prosrc LIKE '%${S31_MARKER}%')`, `bool_and(p.prosrc NOT LIKE '%${S54_MARKER}%')`]);
export const S54_POSTURE = Object.freeze([S54_POSTURE_SQL]);
export const S54_PRESENT = Object.freeze([S54_PRESENT_SQL]);
export const S54_PRIOR = Object.freeze([S54_PRIOR_SQL]);
export const S54_PREDICATES = Object.freeze(S54_PREDICATE_NAMES.map((name, i) => ({ name, expect: true, sql: S54_POSTURE[i] })));
const entries = list => Array.isArray(list) ? list.map(({version,file,sha256}) => ({version,file,sha256})) : null;
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
// expectedSha256 (one per migration) exists so tests can judge a stand-in for the reviewed SQL; the
// command line never passes it, so production always compares the pinned hashes.
// sql / recorded / priorMatches / bodyMatches are arrays with one entry per S54 migration.
export function judgeS54DbBatchProvisioning({live,candidate,sql,phase,recorded,priorMatches,bodyMatches,expectedSha256=S54_EVENTS.map(x=>x.sha256)}) {
  const problems=[];
  const n=S54_EVENTS.length;
  if (phase !== "strict" || !live?.runs_under?.database_phases?.includes("strict") || !candidate?.runs_under?.database_phases?.includes("strict")) problems.push("strict compatibility required");
  if (!live?.required_for_app?.length || !same(entries(live.required_for_app),entries(candidate?.required_for_app))) problems.push("required prefix changed");
  const reducedPosture=structuredClone(candidate?.posture??{});
  const added=reducedPosture.deferred_contract?.predicates?.splice(-n)??[];
  if(!same(reducedPosture,live?.posture)||!same(added,S54_PREDICATES))problems.push("existing posture must be preserved and only the exact S54 predicate appended");
  const priorManifest=structuredClone(candidate??{});
  priorManifest.deferred_contract?.splice(-n);
  priorManifest.posture?.deferred_contract?.predicates?.splice(-n);
  if(!same(priorManifest,live))problems.push("all prior manifest declarations must remain identical");
  const prior=entries(live?.deferred_contract),next=entries(candidate?.deferred_contract);
  if (!prior?.length || !next || !same(prior,next.slice(0,prior.length)) ||
      !same(next.slice(prior.length),S54_EVENTS.map(({version,file,sha256})=>({version,file,sha256}))) || prior.some(x=>x.version>=S54_EVENTS[0].version)) problems.push("only the reviewed additive S54 migration suffix is permitted");
  const texts=Array.isArray(sql)?sql:[];
  if (texts.length!==n || texts.some((text,i)=>createHash("sha256").update(String(text??"").replaceAll("\r\n","\n")).digest("hex")!==expectedSha256[i])) problems.push("reviewed SQL hash mismatch");
  const flags=[recorded,priorMatches,bodyMatches];
  if (!flags.every(list=>Array.isArray(list)&&list.length===n&&list.every(v=>typeof v==="boolean"))) problems.push("unrecorded history drift or recorded mismatch");
  else {
    // One file, one transaction: either the routine carries the old body and nothing is recorded, or it carries the new body
    // and the version is recorded. Anything else (applied but unrecorded, recorded but still old, the routine missing) is refused.
    for (let i=0;i<n;i+=1) {
      if (recorded[i] ? bodyMatches[i]!==true || priorMatches[i]!==false : priorMatches[i]!==true || bodyMatches[i]!==false) problems.push("unrecorded history drift or recorded mismatch");
    }
  }
  return {problems:[...new Set(problems)],alreadyRecorded:Array.isArray(recorded)&&recorded.length===n&&recorded.every(Boolean)};
}
async function main(argv) {
  const flags=new Map();
  for(let i=0;i<argv.length;i+=2) {
    if(!["--live-release","--candidate-release","--url-file","--modules-dir"].includes(argv[i])||!argv[i+1]||flags.has(argv[i]))throw Error("invalid S54 provisioning arguments");
    flags.set(argv[i],argv[i+1]);
  }
  if(flags.size!==4)throw Error("four provisioning arguments required");
  const live=readReleaseManifest(flags.get("--live-release")).manifest;
  const candidate=readReleaseManifest(flags.get("--candidate-release")).manifest;
  const sql=S54_EVENTS.map(event=>fs.readFileSync(path.join(flags.get("--candidate-release"),"supabase/migrations",event.file),"utf8"));
  const url=readUrlFile(flags.get("--url-file"));
  const phase=await readLiveMode(url,flags.get("--modules-dir"));
  const {Client}=loadPg(flags.get("--modules-dir"));
  const client=new Client({connectionString:url,connectionTimeoutMillis:15000,statement_timeout:15000});
  let state;
  try {
    await client.connect();await client.query("begin read only");
    state={recorded:[],priorMatches:[],bodyMatches:[]};
    for (let i=0;i<S54_EVENTS.length;i+=1) {
      const row=(await client.query(`select
        exists(select 1 from supabase_migrations.schema_migrations where version=$1) as recorded,
        (${S54_PRIOR[i]}) as "priorMatches",
        (${S54_PRESENT[i]}) as "bodyMatches"`,[S54_EVENTS[i].version])).rows[0];
      state.recorded.push(row.recorded);state.priorMatches.push(row.priorMatches);state.bodyMatches.push(row.bodyMatches);
    }
  } catch(error) {throw Error(`S54 provisioning read refused (${error.code??error.name})`);}
  finally {await client.end().catch(()=>{});}
  const result=judgeS54DbBatchProvisioning({live,candidate,sql,phase,...state});
  if(result.problems.length)throw Error(result.problems.join("; "));
  console.log(JSON.stringify({s54_db_batch_provisioning:"approved",...result}));
}
if(process.argv[1]&&fs.realpathSync(process.argv[1])===fs.realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1;});
}
