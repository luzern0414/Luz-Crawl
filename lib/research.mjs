import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {allocationLock,atomicWrite,findTaskArchive,hash,hashFile,archiveFile} from './archive.mjs';
import {assertTaskWritable,withTaskOperation} from './task-lifecycle.mjs';
import {readArchive} from './report.mjs';
import {policy,text,integer,validatePlan,validateFeedback,researchMetrics,normalized} from './research-contracts.mjs';
import {recallResearch,recoverResearchMemory,saveResearchMemory} from './research-memory.mjs';
import {executeResearchRound} from './research-executor.mjs';
import {canonicalURL} from './platforms.mjs';
import {sites} from './memory.mjs';
import {processAlive,reclaimResearchLock,withResearchRecovery} from './research-recovery.mjs';

const location=out=>path.join(out,'raw','research','state.json');
async function taskRoot(out) {
  if(!out)throw new Error('research requires --out from begin --new.');
  const task=await findTaskArchive(out);
  if(!task || path.resolve(out)!==path.resolve(task.folder))throw new Error('Use the exact Crawl task folder returned by begin --new.');
  return path.resolve(task.folder);
}
async function load(out) {
  const state=JSON.parse(await fs.readFile(location(out),'utf8'));
  if(state.schema_version!==1 || state.task_root!==out)throw new Error('Research state schema or task binding mismatch.');
  return state;
}
const save=(out,state)=>atomicWrite(location(out),state);
const locked=async(out,action)=>{
  out=await taskRoot(out);
  return withTaskOperation(out,()=>allocationLock(path.dirname(location(out)),()=>action(out)));
};
export function researchView(state) {
  return {...state,metrics:researchMetrics(state),next_action:{needs_plan:'Read recalled hints, decompose the original topic into questions and queries; research plan --file plan.json.',
    ready:'research run --out TASK_FOLDER',running:'Wait for this run; do not submit it again.',needs_review:'Read every source body, fill review-template.json; research review --file feedback.json.',
    needs_queries:'Use uncovered questions, negative queries and learned terms to generate the next plan; research plan --file plan.json.',
    ready_to_conclude:'Recheck relevance and source authority; finish research review and supplement via crawl_preflight.py review-init/supplement-init, conclude/check/finish. This status is not a final conclusion.',
    budget_exhausted:'Stop searching and report the remaining questions; do not claim complete coverage. Conclude only when evidence-policy permits.',
    interrupted:'Inspect existing preflight logs and browser state; research recover will never replay the interrupted round.'}[state.status]};
}
export async function startResearch(topic,options) {
  return locked(options.out,async out=>{
    try {await fs.access(location(out));throw new Error('Research already exists; use status/plan.');} catch(error) {if(error.code!=='ENOENT')throw error;}
    const mode=options.mode || 'search';
    if(!['search','deep'].includes(mode))throw new Error('Research mode must be search or deep.');
    const scope=text(options.scope || 'global','memory scope',120);
    const state={schema_version:1,id:randomUUID(),task_root:out,topic:text(topic,'topic',2000),scope,mode,
      limits:{max_rounds:integer(Number(options.maxRounds ?? policy.max_rounds),'max_rounds',20),max_queries:integer(Number(options.maxQueries ?? policy.max_queries),'max_queries',100)},
      created_at:new Date().toISOString(),status:'needs_plan',questions:[],rounds:[],memory:await recallResearch(topic,{scope})};
    await save(out,state);return researchView(state);
  });
}
export async function researchStatus({out}) {
  out=await taskRoot(out);
  const task=await findTaskArchive(out);
  if(task.retention?.status==='finalized')return {status:'finalized',source_state:'deleted_after_verification',report:path.join(out,task.retention.report),next_action:'Use research memory to recall compact experience; begin --new for further research.'};
  return researchView(await load(out));
}
export async function planResearch(input,{out}) {
  return locked(out,async root=>{
    const state=await load(root);
    if(state.status==='budget_exhausted' || state.rounds.length>=state.limits.max_rounds)throw new Error('Research round budget exhausted.');
    if(!['needs_plan','needs_queries','ready_to_conclude'].includes(state.status))throw new Error('Review or recover the current round before planning another.');
    const plan=validatePlan(input,state,await sites());
    state.questions=plan.questions;
    state.rounds.push({number:state.rounds.length+1,tasks:plan.tasks,keywords:plan.keywords,memory_use:plan.memory_use,status:'planned',sources:[],routes:[],candidates:[]});
    state.status='ready';await save(root,state);return researchView(state);
  });
}
async function checkSource(root,source) {
  const raw=await fs.realpath(path.join(root,'raw')),folder=await fs.realpath(source.archive);
  if(!folder.startsWith(raw+path.sep))throw new Error('Source path escapes the current task.');
  for(let p=path.resolve(source.archive);p!==path.resolve(root);p=path.dirname(p)) {
    if((await fs.lstat(p)).isSymbolicLink())throw new Error('Source contains a symlink.');
    if(p===path.dirname(p))throw new Error('Source outside task.');
  }
  if(source.manifest_sha256 && await hashFile(path.join(folder,'manifest.json'))!==source.manifest_sha256)throw new Error('Source manifest hash changed.');
  const archive=await readArchive(folder);
  if(!archive)throw new Error('Source has no verified body.');
  if(canonicalURL(archive.content.requested_url)!==canonicalURL(source.url) && canonicalURL(archive.content.resolved_url)!==canonicalURL(source.url))throw new Error('Source URL does not match its verified body.');
  const body=[archive.content.post?.text,...(archive.content.items || []).filter(i=>!['page_shell','comment','reply','thread_or_reply'].includes(i.kind)).map(i=>i.text)].filter(Boolean).join('\n');
  if(!body.trim())throw new Error('Source body is empty.');
  return {body,manifest_sha256:await hashFile(await archiveFile(folder,'manifest.json')),body_sha256:hash(normalized(body))};
}
async function acceptResult(root,state,round,result) {
  round.sources=[];
  for(const s of result.sources || []) {
    if(round.sources.some(row=>row.id===s.id))throw new Error('Duplicate source id in executor result.');
    if(!s.task_ids?.length || s.task_ids.some(id=>!round.tasks.some(t=>t.id===id)))throw new Error('Source route is not part of the current round.');
    const verified=await checkSource(root,s);
    const ids=[...new Set(round.tasks.filter(t=>s.task_ids.includes(t.id)).flatMap(t=>t.question_ids))];
    const discovery_task_ids=[...state.rounds.flatMap(r=>r.candidates || []),...(result.candidates || [])].filter(c=>canonicalURL(c.url)===canonicalURL(s.url)).flatMap(c=>c.task_ids || [])
      .filter(id=>state.rounds.flatMap(r=>r.tasks).some(t=>t.id===id && t.query && t.question_ids.some(q=>ids.includes(q))));
    round.sources.push({...s,question_ids:ids,discovery_task_ids:[...new Set(discovery_task_ids)],manifest_sha256:verified.manifest_sha256,body_sha256:verified.body_sha256});
  }
  round.routes=result.routes || [];round.candidates=result.candidates || [];
  round.record=result.record;round.awaiting_user=result.awaiting_user || [];
  if(result.evidence_floor)state.evidence_floor=result.evidence_floor;
  round.finished_at=new Date().toISOString();round.status='awaiting_review';
  state.status='needs_review';
  await save(root,state);
  await atomicWrite(path.join(root,'raw','research','review-template.json'),{round:round.number,assessments:round.sources.map(s=>({source_id:s.id,question_ids:s.question_ids,relevance:'',quote:'',locator:'',reason:'',new_information:false})),learnings:[],note:''});
  return researchView(state);
}
export async function runResearch(options,execute=executeResearchRound) {
  return locked(options.out,async root=>{
    const state=await load(root);
    if(state.status!=='ready')throw new Error('Research is not ready; review or recover the previous round.');
    integer(Number(options.read ?? 2),'read',5,0);integer(Number(options.concurrency ?? 6),'concurrency',8);
    const round=state.rounds.at(-1);
    state.status='running';round.status='running';round.pid=process.pid;round.started_at=new Date().toISOString();
    await save(root,state);
    try {
      const result=await execute(state,round,{...options,out:root,onSpawn:async pid=>{round.child_pid=pid;await save(root,state);}});
      await atomicWrite(path.join(root,'raw','research',`round-${round.number}-result.json`),result);
      return await acceptResult(root,state,round,result);
    } catch(error) {
      state.status='interrupted';round.status='interrupted';round.error=String(error.message).slice(0,1000);
      await save(root,state);throw error;
    }
  });
}
export async function recoverResearch({out}) {
  out=await taskRoot(out);
  await assertTaskWritable(out);
  const directory=path.dirname(location(out));
  return withResearchRecovery(directory,async()=>{
    let initial;
    try {initial=await load(out);} catch(error) {if(error.code!=='ENOENT')throw error;}
    const current=initial?.rounds.at(-1);
    if(initial?.status==='running' && processAlive(current?.pid)
      || ['running','interrupted'].includes(initial?.status) && processAlive(current?.child_pid))throw new Error('The research process is still running.');
    await reclaimResearchLock(path.join(directory,'.archive-allocation.lock'));
    return await locked(out,async root=>{
      let state;
      try {state=await load(root);} catch(error) {if(error.code!=='ENOENT')throw error;}
      const round=state?.rounds.at(-1);
      const leases=path.join(root,'.operations'),dead=[];
      for(const entry of await fs.readdir(leases,{withFileTypes:true})) {
        if(!entry.isFile() || !entry.name.endsWith('.json'))continue;
        const file=path.join(leases,entry.name),lease=JSON.parse(await fs.readFile(file,'utf8'));
        if(!Number.isSafeInteger(lease.pid) || lease.pid<=0)throw new Error('Task lease owner is unknown.');
        if(processAlive(lease.pid)) {
          if(lease.pid!==process.pid && ['running','interrupted'].includes(state?.status))throw new Error('A task browser/preflight operation is still running.');
        } else dead.push(file);
      }
      const record=path.join(root,'raw','00-crawl','luz-crawl-research.json'),stageLock=record.replace(/\.json$/,'.lock');
      await fs.mkdir(path.dirname(record),{recursive:true});
      const stageOwner=await reclaimResearchLock(stageLock,{json:true});
      const stageHandle=await fs.open(stageLock,'wx');
      try {
        await stageHandle.writeFile(JSON.stringify({pid:process.pid}));
        let preflight;
        try {preflight=JSON.parse(await fs.readFile(record,'utf8'));} catch(error) {if(error.code!=='ENOENT')throw error;}
        if(preflight?.status==='running') {
          if(!state || preflight.caller!=='luz-crawl' || preflight.stage!=='research' || preflight.topic!==state.topic
            || preflight.task_root && path.resolve(preflight.task_root)!==root)throw new Error('Preflight ownership does not match this research task.');
          if(!stageOwner && (!round?.child_pid || processAlive(round.child_pid)))throw new Error('Cannot verify that the interrupted preflight owner exited.');
          preflight.status='blocked';preflight.finished_at=new Date().toISOString();
          preflight.error='Recovered an exited research coordinator; existing logs preserved. Continue with a new plan and --append.';
          await atomicWrite(record,preflight);
        }
      } finally {await stageHandle.close();await fs.unlink(stageLock);}
      for(const file of dead)await fs.unlink(file);
      await recoverResearchMemory();
      if(!state)return {status:'needs_start',next_action:'Run research start with the original topic; no research state was committed.'};
      if(!['running','interrupted'].includes(state.status))return researchView(state);
      let result;
      try {result=JSON.parse(await fs.readFile(path.join(root,'raw','research',`round-${round.number}-result.json`),'utf8'));} catch(error) {if(error.code!=='ENOENT')throw error;}
      if(result)return acceptResult(root,state,round,result);
      round.status='abandoned';round.finished_at=new Date().toISOString();
      state.status=state.rounds.length>=state.limits.max_rounds?'budget_exhausted':'needs_queries';
      await save(root,state);return researchView(state);
    });
  });
}
function episodes(state,round,feedback) {
  const discovered=new Set(round.sources.flatMap(s=>s.discovery_task_ids || []));
  const tasks=state.rounds.flatMap(r=>r.tasks).filter(t=>t.query && (round.tasks.includes(t) || discovered.has(t.id)))
    .filter(t=>state.rounds.flatMap(r=>r.routes || []).some(r=>r.id===t.id && !['not_attempted','skipped'].includes(r.status)));
  const observations=tasks.map(task=>{
    const sources=round.sources.filter(s=>s.task_ids.includes(task.id) || s.discovery_task_ids?.includes(task.id));
    const assessments=feedback.assessments.filter(a=>sources.some(s=>s.id===a.source_id));
    const hits=assessments.filter(a=>a.relevance==='relevant').length;
    const route=state.rounds.flatMap(r=>r.routes || []).find(r=>r.id===task.id);
    const outcome=assessments.length ? hits===assessments.length?'useful':hits?'mixed':'poor' : route?.search_performed && route.status==='captured'?'unverified':'blocked';
    const learned=feedback.learnings.filter(l=>l.source_ids.some(id=>sources.some(s=>s.id===id)));
    return {id:hash(`${state.id}:${task.id}:${round.number}`),session_id:state.id,scope:state.scope,topic:state.topic,query:task.query,platform:task.platform,
      question:state.questions.filter(q=>task.question_ids.includes(q.id)).map(q=>q.question).join(' ').slice(0,600),
      terms:learned.map(l=>l.term),aliases:[...new Set(learned.flatMap(l=>l.aliases))].slice(0,24),outcome,...(route?.stop_reason?{stop_reason:String(route.stop_reason).slice(0,200)}:{}),
      sources:assessments.slice(0,12).map(a=>({url:sources.find(s=>s.id===a.source_id).url,relevance:a.relevance})),checked_at:round.finished_at};
  });
  return [...observations,...feedback.learnings.map(learning=>({kind:'term',id:hash(`${state.id}:term:${learning.term}:${round.number}`),session_id:state.id,scope:state.scope,
    topic:state.topic,query:learning.term,platform:'web',question:learning.reason,terms:[learning.term],aliases:learning.aliases,outcome:'useful',
    sources:learning.source_ids.map(id=>({url:round.sources.find(s=>s.id===id).url,relevance:'relevant'})),checked_at:round.finished_at}))];
}
export async function reviewResearch(input,{out}) {
  return locked(out,async root=>{
    const state=await load(root),round=state.rounds.at(-1);
    if(!round)throw new Error('No round to review.');
    const feedback=validateFeedback(input,state,round),digest=hash(JSON.stringify(feedback));
    if(round.feedback_hash) {
      if(round.feedback_hash!==digest)throw new Error('Round already reviewed with different feedback.');
      return researchView(state);
    }
    if(state.status!=='needs_review')throw new Error('Research is not awaiting review.');
    const bodies=new Map();
    for(const assessment of feedback.assessments) {
      const source=round.sources.find(s=>s.id===assessment.source_id);
      const verified=await checkSource(root,source);
      bodies.set(source.id,normalized(verified.body));
      if(!normalized(verified.body).includes(normalized(assessment.quote)))throw new Error(`Quote/摘录 not present in source ${source.id}.`);
    }
    for(const learning of feedback.learnings) if(!learning.source_ids.some(id=>bodies.get(id)?.includes(normalized(learning.term)))) throw new Error('A learned term must occur in its reviewed source body; put translations in aliases.');
    if(feedback.assessments.length!==round.sources.length)throw new Error('Review all captured source bodies before learning or continuing.');
    const memoryReceipt=await saveResearchMemory(episodes(state,round,feedback));
    round.feedback=feedback;round.feedback_hash=digest;round.memory_receipt=memoryReceipt;round.status='reviewed';
    const metrics=researchMetrics(state),minBodies=state.evidence_floor?.sources ?? (state.mode==='deep'?10:3),minQueries=state.evidence_floor?.queries ?? (state.mode==='deep'?5:1);
    state.status=!metrics.uncovered_questions.length && metrics.unique_relevant_sources>=minBodies && metrics.actual_queries>=minQueries ? 'ready_to_conclude'
      : state.rounds.length>=state.limits.max_rounds ? 'budget_exhausted':'needs_queries';
    await save(root,state);return researchView(state);
  });
}
export async function readResearchInput(file) {
  if(!file)throw new Error('--file is required.');
  const input=await fs.readFile(path.resolve(file),'utf8');
  if(Buffer.byteLength(input)>policy.max_input_bytes)throw new Error('Research input exceeds configured byte limit.');
  return JSON.parse(input.replace(/^\uFEFF/,''));
}
