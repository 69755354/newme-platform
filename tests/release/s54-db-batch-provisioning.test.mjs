import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { S54_EVENTS, S54_POSTURE, S54_PRESENT, S54_PRIOR, S54_PREDICATES, S54_PREDICATE_NAMES, judgeS54DbBatchProvisioning } from '../../scripts/check-s54-db-batch-provisioning.mjs';

const manifest=JSON.parse(fs.readFileSync(new URL('../../infra/release/release-manifest.json',import.meta.url),'utf8'));
const urls=S54_EVENTS.map(event=>new URL(`../../supabase/migrations/${event.file}`,import.meta.url));
const inTree=urls.every(url=>fs.existsSync(url));
const noneInTree=urls.every(url=>!fs.existsSync(url));
const at=manifest.deferred_contract.findIndex(x=>x.version===S54_EVENTS[0].version);
const N=S54_EVENTS.length;
const hashed=text=>createHash('sha256').update(text.replaceAll('\r\n','\n')).digest('hex');
const pinned=S54_EVENTS.map(({version,file,sha256})=>({version,file,sha256}));

// The live release is the one before S54: the manifest minus the S54 entry and its predicate.
// Two states of the repository must both work:
//  (1) switch only: the manifest has no S54 entry yet (this branch on its own);
//  (2) after the S54 branch is merged: the manifest already ends with the S54 entry.
const live=structuredClone(manifest);
const predAt=manifest.posture.deferred_contract.predicates.findIndex(x=>S54_PREDICATE_NAMES.includes(x.name));
if(at>=0){
  live.deferred_contract.splice(at);
  live.posture.deferred_contract.predicates=live.posture.deferred_contract.predicates.slice(0,predAt);
}
const sqls=inTree?urls.map(url=>fs.readFileSync(url,'utf8')):null;
const candidate=structuredClone(live);
candidate.deferred_contract.push(...S54_EVENTS.map(({version,file,sha256})=>({version,file,sha256})));
candidate.posture.deferred_contract.predicates.push(...S54_PREDICATES.map(x=>({...x})));
const reviewed=S54_EVENTS.map((_,i)=>`-- the reviewed S54 SQL ${i}`);
const input=()=>({live:structuredClone(live),candidate:structuredClone(candidate),sql:[...reviewed],phase:'strict',recorded:[false],priorMatches:[true],bodyMatches:[false]});
const judge=state=>judgeS54DbBatchProvisioning({...state,expectedSha256:state.expectedSha256??state.sql.map(hashed)});

// The S54 branch itself, read from git when that ref is available (never written into the tree).
function fromGit(spec){
  for(const ref of ['origin/fix/os-s54-wa-ad-id-without-click']){
    try{return execFileSync('git',['show',`${ref}:${spec}`],{encoding:'utf8',stdio:['ignore','pipe','ignore'],maxBuffer:64*1024*1024});}catch{/* ref not available here */}
  }
  return null;
}
const readOnly=text=>{
  assert.match(text,/^SELECT /);
  // read-only: no statement separator and no write verb outside quoted literals
  assert.doesNotMatch(text.replace(/'[^']*'/g,"''"),/;|\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|GRANT)\b/i);
  // runs on a database that has not applied the migration yet: it must answer, not fail
  assert.doesNotMatch(text,/FROM public\./);
  assert.doesNotMatch(text,/::regclass/);
};
test('the S54 provisioning gate pins exactly one reviewed migration and its posture predicate',()=>{
  assert.deepEqual(S54_EVENTS.map(x=>x.version),['20261213100000']);
  assert.deepEqual(S54_EVENTS.map(x=>x.file),['20261213100000_s54_whatsapp_ad_id_without_click.sql']);
  assert.match(S54_EVENTS[0].sha256,/^[0-9a-f]{64}$/);
  assert.deepEqual(S54_PREDICATE_NAMES,['s54-whatsapp-ad-id-without-click']);
  assert.equal(S54_POSTURE.length,N);assert.equal(S54_PRESENT.length,N);assert.equal(S54_PRIOR.length,N);
  // the posture (the manifest predicate): the one routine, definer, pinned search_path, both markers, service role only
  for(const text of [S54_POSTURE[0],S54_PRESENT[0]]){
    assert.match(text,/to_regprocedure\('public\.record_whatsapp_ad_event\(jsonb,boolean\)'\)/);
    assert.match(text,/bool_and\(p\.prosecdef\)/);
    assert.match(text,/search_path=pg_catalog, public, pg_temp/);
    assert.match(text,/p\.prosrc LIKE '%S54 ad id without click id v1%'/);
    assert.match(text,/p\.prosrc LIKE '%S31 corrective v1%'/);
    assert.match(text,/has_function_privilege\('service_role',p\.oid,'EXECUTE'\)/);
    assert.match(text,/NOT has_function_privilege\('anon',p\.oid,'EXECUTE'\)/);
    assert.match(text,/NOT has_function_privilege\('authenticated',p\.oid,'EXECUTE'\)/);
  }
  // present: stricter than the posture (the statement limits the file pins on the routine)
  assert.match(S54_PRESENT[0],/lock_timeout=5s','statement_timeout=20s/);
  // prior: the routine exists with the S31 body and without the S54 marker
  assert.match(S54_PRIOR[0],/p\.prosrc LIKE '%S31 corrective v1%'/);
  assert.match(S54_PRIOR[0],/p\.prosrc NOT LIKE '%S54 ad id without click id v1%'/);
  assert.match(S54_PRIOR[0],/count\(\*\)=1/);
  // the markers hold no LIKE wildcard of their own
  for(const marker of ['S54 ad id without click id v1','S31 corrective v1'])assert.doesNotMatch(marker,/[_%\\]/);
  for(const text of [...S54_POSTURE,...S54_PRESENT,...S54_PRIOR]){readOnly(text);assert.match(text,/^SELECT coalesce\(/);}
});

// The markers really are in the migration (read from the S54 branch in git, or from the tree once it is merged).
test('the markers and the routine the gate reads are in the S54 migration',()=>{
  const text=fromGit('supabase/migrations/'+S54_EVENTS[0].file)??(inTree?sqls[0]:null);
  if(!text)return;
  for(const needle of ['S54 ad id without click id v1','S31 corrective v1','create or replace function public.record_whatsapp_ad_event(p_event jsonb, p_create_organic boolean default true)',
    "set search_path = pg_catalog, public, pg_temp","set lock_timeout = '5s'","set statement_timeout = '20s'",
    'grant execute on function public.record_whatsapp_ad_event(jsonb, boolean) to service_role;'])
    assert.ok(text.includes(needle),needle);
});

// Always runs (the repository forbids new skipped tests). The switch is released on its own
// before the migration: then the file is not in the tree and the manifest must not name it yet.
test('the S54 migration, when present in the tree, matches the pinned hash, keeps its entry and carries the exact predicate',()=>{
  if(noneInTree){
    assert.equal(at,-1,'the manifest lists the S54 migration but its file is not in the tree');
    assert.equal(manifest.posture.deferred_contract.predicates.some(x=>S54_PREDICATE_NAMES.includes(x.name)),false);
    return;
  }
  assert.ok(inTree,'the S54 migration file is part of the tree');
  S54_EVENTS.forEach((event,i)=>assert.equal(hashed(sqls[i]),event.sha256));
  assert.deepEqual(manifest.deferred_contract.slice(at,at+N).map(({version,file,sha256})=>({version,file,sha256})),pinned);
  assert.deepEqual(manifest.posture.deferred_contract.predicates.slice(predAt,predAt+N),S54_PREDICATES.map(x=>({...x})));
});

test('state 1 (switch only): the live manifest is untouched by S54 and the derived candidate passes',()=>{
  assert.deepEqual(judge(input()),{problems:[],alreadyRecorded:false});
  assert.deepEqual(judge({...input(),recorded:[true],priorMatches:[false],bodyMatches:[true]}),{problems:[],alreadyRecorded:true});
  // the live side never names S54, whichever state the repository is in
  assert.equal(live.deferred_contract.some(x=>x.version>=S54_EVENTS[0].version),false);
  assert.equal(live.posture.deferred_contract.predicates.some(x=>S54_PREDICATE_NAMES.includes(x.name)),false);
  // the third S46 entry and rule check (the end of the live prefix) are the last of the prefix the gate pins
  assert.equal(live.deferred_contract.at(-1).version,'20261126000300');
  assert.equal(live.posture.deferred_contract.predicates.at(-1).name,'s46-quotation-value-currency-and-lock');
  // the leave cover (20261124300000), S39, S37 and S36 entries precede it
  assert.ok(live.deferred_contract.some(x=>x.version==='20261124300000'));
  assert.ok(live.posture.deferred_contract.predicates.some(x=>x.name==='s43-leave-cover'));
  assert.ok(live.deferred_contract.some(x=>x.version==='20261123100000'));
  assert.ok(live.posture.deferred_contract.predicates.some(x=>x.name==='s39-stage-rules-relaxed'));
  assert.ok(live.deferred_contract.some(x=>x.version==='20261122300000'));
  assert.ok(live.posture.deferred_contract.predicates.some(x=>x.name==='s37-new-lead-not-dormant'));
  // the S36, S33, S32 and S31 entries and rule checks are part of the prefix the gate pins
  assert.ok(live.deferred_contract.some(x=>x.version==='20261122200000'));
  assert.ok(live.posture.deferred_contract.predicates.some(x=>x.name==='s36-quotation-value-follows-quotations-present'));
  assert.ok(live.deferred_contract.some(x=>x.version==='20261121100000'));
  assert.ok(live.posture.deferred_contract.predicates.some(x=>x.name==='s33-sync-advance-lead-stage-from-sheet-present'));
  assert.ok(live.deferred_contract.some(x=>x.version==='20261120200000'));
  assert.ok(live.posture.deferred_contract.predicates.some(x=>x.name==='s32-tasks-future-only-not-valid'));
  assert.ok(live.deferred_contract.some(x=>x.version==='20261120100000'));
  assert.ok(live.posture.deferred_contract.predicates.some(x=>x.name==='s31-dispatch-and-history-corrections-present'));
  // the S24, S25, S18 and S16 entries and rule checks are part of the prefix the gate pins
  assert.ok(live.deferred_contract.some(x=>x.version==='20261119300000')&&live.deferred_contract.some(x=>x.version==='20261119400000'));
  assert.ok(live.posture.deferred_contract.predicates.some(x=>x.name==='s24-lead-dispatch-review-present'));
  assert.ok(live.posture.deferred_contract.predicates.some(x=>x.name==='s25-whatsapp-history-backfill-present'));
  assert.ok(live.deferred_contract.some(x=>x.version==='20261118200000'));
  assert.ok(live.posture.deferred_contract.predicates.some(x=>x.name==='s18-whatsapp-ctwa-leads-present'));
  assert.ok(live.deferred_contract.some(x=>x.version==='20261112100000')&&live.deferred_contract.some(x=>x.version==='20261112100100'));
  assert.ok(live.posture.deferred_contract.predicates.some(x=>x.name==='s16-notification-constraints-and-lead-owner-present'));
});

test('state 2 (after the S54 branch is merged): its real manifest is accepted against the live prefix',()=>{
  // The S54 branch's own manifest and migration, read from git when available. Without the ref
  // the synthetic candidate above (live + the pinned entry and predicate) stands in for it.
  const text=fromGit('infra/release/release-manifest.json');
  const brManifest=text?JSON.parse(text):structuredClone(candidate);
  const brSql=S54_EVENTS.map((event,i)=>fromGit('supabase/migrations/'+event.file)??(inTree?sqls[i]:null));
  const synthetic=brSql.some(x=>x===null);
  const state={...input(),live:structuredClone(live),candidate:brManifest,sql:synthetic?[...reviewed]:brSql};
  const expectedSha256=synthetic?reviewed.map(hashed):undefined;
  const result=judgeS54DbBatchProvisioning({...state,expectedSha256});
  assert.deepEqual(result.problems,[]);
  // the S54 branch's manifest differs from the live one by exactly the pinned entry and predicate
  const stripped=structuredClone(brManifest);
  stripped.deferred_contract.splice(-N);
  stripped.posture.deferred_contract.predicates.splice(-N);
  assert.deepEqual(stripped,live);
  assert.deepEqual(brManifest.deferred_contract.slice(-N).map(({version,file,sha256})=>({version,file,sha256})),pinned);
  assert.deepEqual(brManifest.posture.deferred_contract.predicates.slice(-N),S54_PREDICATES.map(x=>({...x})));
  // a manifest where the S54 entry is NOT last is refused
  const reordered=structuredClone(brManifest);
  const moved=reordered.deferred_contract.splice(-N);
  reordered.deferred_contract.splice(-1,0,...moved);
  assert.ok(judgeS54DbBatchProvisioning({...state,candidate:reordered,expectedSha256}).problems.length>0);
});

test('the reviewed SQL hash is what the gate compares, not the file name',()=>{
  const state=input();
  state.sql=[reviewed[0]+'\nGRANT SELECT ON public.leads TO anon;'];
  state.expectedSha256=reviewed.map(hashed);
  assert.ok(judge(state).problems.includes('reviewed SQL hash mismatch'));
  assert.ok(judgeS54DbBatchProvisioning(input()).problems.includes('reviewed SQL hash mismatch'));
  if(inTree)assert.deepEqual(judgeS54DbBatchProvisioning({...input(),sql:sqls}).problems,[]);
  const real=S54_EVENTS.map(event=>fromGit('supabase/migrations/'+event.file));
  if(real.every(x=>x!==null)){
    assert.deepEqual(judgeS54DbBatchProvisioning({...input(),sql:real}).problems,[]);
    assert.ok(judgeS54DbBatchProvisioning({...input(),sql:[real[0]+'\n-- edited']}).problems.includes('reviewed SQL hash mismatch'));
    assert.ok(judgeS54DbBatchProvisioning({...input(),sql:[real[0].replaceAll('\n','\r\n')]}).problems.length===0,'CRLF normalised');
  }
});

for(const [label,change] of [
  ['wrong phase',x=>x.phase='compat'],
  // half states: one transaction should never leave these, the gate still refuses them explicitly
  ['a database that is neither prior nor present (routine missing or an unknown body)',x=>{x.priorMatches=[false];x.bodyMatches=[false];}],
  ['a half-applied database that also looks present',x=>{x.priorMatches=[true];x.bodyMatches=[true];}],
  ['complete but unrecorded',x=>{x.priorMatches=[false];x.bodyMatches=[true];}],
  ['recorded but absent (the routine still old)',x=>{x.recorded=[true];}],
  ['recorded drift (the routine missing or mismatched)',x=>{x.recorded=[true];x.bodyMatches=[false];x.priorMatches=[false];}],
  ['recorded and present but still looking prior',x=>{x.recorded=[true];x.bodyMatches=[true];x.priorMatches=[true];}],
  ['missing history result',x=>x.recorded=undefined],
  ['missing posture result',x=>x.bodyMatches=[null]],
  ['too few results',x=>x.recorded=[]],
  ['too many results',x=>x.recorded=[false,false]],
  ['SQL alteration',x=>{x.sql[0]+='\nGRANT SELECT ON public.leads TO anon;';}],
  ['required prefix rewrite',x=>x.candidate.required_for_app[0].sha256='0'.repeat(64)],
  ['a candidate with a hash other than the pinned one',x=>x.candidate.deferred_contract.at(-1).sha256='0'.repeat(64)],
  ['a candidate with another file name',x=>x.candidate.deferred_contract.at(-1).file='20261213100000_other.sql'],
  ['a second new migration',x=>x.candidate.deferred_contract.push({...S54_EVENTS[0],version:'20261213100100',file:'x.sql'})],
  ['the S54 entry not last',x=>{const m=x.candidate.deferred_contract.splice(-1);x.candidate.deferred_contract.splice(-1,0,...m);}],
  ['a candidate without the S54 entry',x=>{x.candidate.deferred_contract.pop();}],
  ['a candidate without the S54 predicate',x=>{x.candidate.posture.deferred_contract.predicates.pop();}],
  ['a candidate one migration ahead of the live release',x=>{x.live.deferred_contract.pop();}],
  ['an S54 migration already in the live release',x=>x.live.deferred_contract.push({...S54_EVENTS[0]})],
  ['an S46 entry rewritten',x=>{const e=x.candidate.deferred_contract.find(y=>y.version==='20261126000300');e.sha256='0'.repeat(64);}],
  ['an S46 rule check weakened',x=>{const p=x.candidate.posture.deferred_contract.predicates.find(y=>y.name==='s46-leads-delete-admin-boss-only');p.sql='SELECT true';}],
  ['a leave cover entry rewritten',x=>{const e=x.candidate.deferred_contract.find(y=>y.version==='20261124300000');e.sha256='0'.repeat(64);}],
  ['a leave cover rule check removed',x=>{const preds=x.candidate.posture.deferred_contract.predicates;preds.splice(preds.findIndex(y=>y.name==='s43-leave-cover'),1);}],
  ['an S31 rule check weakened (the routine S54 replaces)',x=>{const p=x.candidate.posture.deferred_contract.predicates.find(y=>y.name==='s31-dispatch-and-history-corrections-present');p.sql='SELECT true';}],
  ['an S39 entry rewritten',x=>{const e=x.candidate.deferred_contract.find(y=>y.version==='20261123100000');e.sha256='0'.repeat(64);}],
  ['an S39 rule check weakened',x=>{const p=x.candidate.posture.deferred_contract.predicates.find(y=>y.name==='s39-stage-rules-relaxed');p.sql='SELECT true';}],
  ['an S37 entry rewritten',x=>{const e=x.candidate.deferred_contract.find(y=>y.version==='20261122300000');e.sha256='0'.repeat(64);}],
  ['an S37 rule check weakened',x=>{const p=x.candidate.posture.deferred_contract.predicates.find(y=>y.name==='s37-new-lead-not-dormant');p.sql='SELECT true';}],
  ['an S36 entry rewritten',x=>{const e=x.candidate.deferred_contract.find(y=>y.version==='20261122200000');e.sha256='0'.repeat(64);}],
  ['an S36 rule check removed',x=>{const preds=x.candidate.posture.deferred_contract.predicates;preds.splice(preds.findIndex(y=>y.name==='s36-quotation-value-follows-quotations-present'),1);}],
  ['an S33 entry rewritten',x=>{const e=x.candidate.deferred_contract.find(y=>y.version==='20261121100000');e.sha256='0'.repeat(64);}],
  ['an S33 rule check weakened',x=>{const p=x.candidate.posture.deferred_contract.predicates.find(y=>y.name==='s33-sync-advance-lead-stage-from-sheet-present');p.sql='SELECT true';}],
  ['an S32 rule check weakened',x=>{const p=x.candidate.posture.deferred_contract.predicates.find(y=>y.name==='s32-tasks-future-only-not-valid');p.sql='SELECT true';}],
  ['an S31 entry rewritten',x=>{const e=x.candidate.deferred_contract.find(y=>y.version==='20261120100000');e.sha256='0'.repeat(64);}],
  ['an S16 rule check weakened',x=>{const p=x.candidate.posture.deferred_contract.predicates.find(y=>y.name==='s16-notification-warning-type-present');p.sql='SELECT true';}],
  ['an S18 rule check weakened',x=>{const p=x.candidate.posture.deferred_contract.predicates.find(y=>y.name==='s18-whatsapp-ctwa-leads-present');p.sql='SELECT true';}],
  ['an S24 entry rewritten',x=>{const e=x.candidate.deferred_contract.find(y=>y.version==='20261119300000');e.sha256='0'.repeat(64);}],
  ['an S25 rule check removed',x=>{const preds=x.candidate.posture.deferred_contract.predicates;preds.splice(preds.findIndex(y=>y.name==='s25-whatsapp-history-backfill-present'),1);}],
  ['prior posture rewrite',x=>x.candidate.posture.deferred_contract.predicates[0].expect=false],
  ['an extra posture predicate',x=>x.candidate.posture.deferred_contract.predicates.push({name:'foreign',expect:true,sql:'SELECT true'})],
  ['a weakened S54 predicate',x=>x.candidate.posture.deferred_contract.predicates.at(-1).sql='SELECT true'],
  ['a renamed S54 predicate',x=>x.candidate.posture.deferred_contract.predicates.at(-1).name='s54-other'],
  ['an S54 predicate expecting false',x=>x.candidate.posture.deferred_contract.predicates.at(-1).expect=false],
  ['rollback declaration change',x=>x.candidate.runs_under.database_phases.push('absent')],
  ['a live release without strict support',x=>{x.live.runs_under.database_phases=x.live.runs_under.database_phases.filter(p=>p!=='strict');}],
  ['a candidate without strict support',x=>{x.candidate.runs_under.database_phases=x.candidate.runs_under.database_phases.filter(p=>p!=='strict');}],
]) test(`provisioning refuses ${label}`,()=>{
  const state=input();change(state);
  state.expectedSha256=reviewed.map(hashed);
  assert.ok(judge(state).problems.length>0);
});

test('a half state is named as history drift, not approved',()=>{
  for(const state of [
    {recorded:[false],priorMatches:[false],bodyMatches:[false]},
    {recorded:[false],priorMatches:[false],bodyMatches:[true]},
    {recorded:[true],priorMatches:[true],bodyMatches:[false]},
    {recorded:[true],priorMatches:[false],bodyMatches:[false]},
  ]) assert.deepEqual(judge({...input(),...state,expectedSha256:reviewed.map(hashed)}).problems,['unrecorded history drift or recorded mismatch'],JSON.stringify(state));
});

test('the deploy wrapper gates S54 provisioning like the other additive suffixes',()=>{
  const wrapper=fs.readFileSync(new URL('../../infra/systemd/newme-deploy.sh',import.meta.url),'utf8');
  assert.match(wrapper,/s54-db-plan\|s54-db-provision\) ;;/);
  assert.match(wrapper,/\|s46-db-plan\|s46-db-provision\|s54-db-plan\|s54-db-provision(?:\|[a-z0-9-]+)*>" >&2/);
  const start=wrapper.indexOf('= s54-db-plan ]');
  const block=wrapper.slice(start,wrapper.indexOf('case "$DB_TRANSITION_OPERATION" in',start));
  assert.match(block,/--phase deferred_contract --verify-only/);
  assert.match(block,/check-s54-db-batch-provisioning\.mjs/);
  assert.match(block,/require_canonical_main_sha/);
  assert.match(block,/require_ci_gate_still_fresh/);
  assert.match(block,/merge-base --is-ancestor "\$ROLLBACK_SHA" "\$SHA"/);
  assert.match(wrapper,/s54-db-plan\|s54-db-provision\)\s+s54_db_mode=--plan\s+\[ "\$DB_TRANSITION_OPERATION" != s54-db-provision \] \|\| s54_db_mode=--apply[\s\S]*?--phase deferred_contract "\$s54_db_mode"/);
  // the earlier switches are still there,
  for(const s of ['s46','s43','s39','s36','s33','s32','s31','s25','s24','s21','s18','s16'])assert.ok(wrapper.includes(`${s}-db-plan|${s}-db-provision) ;;`),s);
  // and the generic contract operations still require the live release as the candidate
  assert.match(wrapper,/1:contract-apply\|1:contract-verify\|1:contract-rollback\|1:contract-reenter\)/);
});
