import fs from 'node:fs/promises';
import path from 'node:path';
import {allocationLock,atomicWrite,hash,stateRoot} from './archive.mjs';
import {experienceScore,experienceTerms} from './experience-query.mjs';
import {policy,text,list,normalized,object} from './research-contracts.mjs';
import {validateURL} from './platforms.mjs';
import {reclaimResearchLock,withResearchRecovery} from './research-recovery.mjs';

const folder=()=>path.join(stateRoot(),'research');
const file=()=>path.join(folder(),'memory.json');
const sensitive=/[\w.+-]+@[\w-]+\.[\w.]+|\b1[3-9]\d{9}\b|(?:password|passwd|cookie|token|secret|api[_-]?key|密码)\s*[:=：]\s*\S|(?:^|[^a-z])[A-Za-z]:[\\/]|wxid_/i;
async function load() {
  try {
    const raw=await fs.readFile(file(),'utf8');
    if(Buffer.byteLength(raw)>policy.max_memory_bytes) throw new Error('Research memory exceeds configured byte limit.');
    const doc=JSON.parse(raw);
    if(doc.schema_version!==1 || !Array.isArray(doc.entries)) throw new Error('Unsupported research memory schema.');
    return doc;
  } catch(error) {if(error.code==='ENOENT') return {schema_version:1,entries:[]};throw error;}
}
function episode(input) {
  object(input,['id','session_id','scope','topic','query','platform','question','terms','aliases','outcome','sources','checked_at','kind','stop_reason'],'memory');
  const result={};
  result.kind=input.kind || 'query';
  if(!['query','term'].includes(result.kind))throw new Error('Unknown memory kind.');
  for(const key of ['id','session_id','scope','topic','query','platform','question']) result[key]=text(input[key],key,key==='topic'?2000:key==='query'?1000:600);
  result.scope=text(result.scope,'scope',120);
  result.terms=list(input.terms || [],'terms',12).map(t=>text(t,'term',100));
  result.aliases=list(input.aliases || [],'aliases',24).map(t=>text(t,'alias',100));
  if(!['useful','mixed','poor','blocked','unverified'].includes(input.outcome)) throw new Error('Invalid memory outcome.');
  result.outcome=input.outcome;
  if(input.stop_reason)result.stop_reason=text(input.stop_reason,'stop_reason',200);
  result.sources=list(input.sources || [],'sources',12).map(s=>{
    object(s,['url','relevance'],'memory source');
    if(!['relevant','partial','irrelevant'].includes(s.relevance)) throw new Error('Invalid memory source relevance.');
    const url=validateURL(s.url);
    if(url.username || url.password || [...url.searchParams.keys()].some(k=>/token|key|secret|auth|session|email|phone/i.test(k))) throw new Error('Memory source URL contains sensitive credentials.');
    return {url:url.href,relevance:s.relevance};
  });
  if(['useful','mixed','poor'].includes(result.outcome) && !result.sources.length) throw new Error('Rated memory requires source links.');
  if(result.outcome==='useful' && !result.sources.some(s=>s.relevance==='relevant')) throw new Error('Useful memory requires relevant evidence.');
  if(typeof input.checked_at!=='string' || !Number.isFinite(Date.parse(input.checked_at))) throw new Error('Invalid checked_at.');
  result.checked_at=new Date(input.checked_at).toISOString();
  if(sensitive.test([result.scope,result.topic,result.query,result.question,result.stop_reason || '',...result.terms,...result.aliases,...result.sources.map(s=>s.url)].join('\n'))) throw new Error('Research memory must not contain sensitive personal data or credentials.');
  return result;
}
export async function saveResearchMemory(inputs) {
  const incoming=list(inputs,'episodes',100+policy.max_learnings_per_round).map(episode);
  return allocationLock(folder(),async()=>{
    const doc=await load();const entries=new Map(doc.entries.map(e=>[e.id,e]));
    let added=0;
    for(const row of incoming) {
      if(entries.has(row.id)) {
        if(JSON.stringify(entries.get(row.id))!==JSON.stringify(row)) throw new Error('Memory id already exists with different feedback.');
      } else {entries.set(row.id,row);added++;}
    }
    if(!added) return {added:0,removed:0,bytes:Buffer.byteLength(JSON.stringify(doc))};
    doc.entries=[...entries.values()].sort((a,b)=>b.checked_at.localeCompare(a.checked_at) || a.id.localeCompare(b.id));
    let removed=0;
    while(doc.entries.length>policy.max_memory_entries || Buffer.byteLength(JSON.stringify(doc,null,2)+'\n')>policy.max_memory_bytes) {doc.entries.pop();removed++;}
    await atomicWrite(file(),doc);
    return {added,removed,bytes:Buffer.byteLength(JSON.stringify(doc,null,2)+'\n')};
  });
}
export async function recoverResearchMemory() {
  return withResearchRecovery(folder(),async()=>{
    const pid=await reclaimResearchLock(path.join(folder(),'.archive-allocation.lock'));
    // Validate existing bytes; recovery never replaces a corrupt memory store.
    await load();
    return {recovered_pid:pid};
  });
}
export async function recallResearch(query='',{scope='global',now=new Date().toISOString()}={}) {
  text(scope,'scope',120);
  const doc=await load(),groups=new Map();
  for(const entry of doc.entries.filter(e=>e.scope===scope)) {
    const key=hash([scope,entry.kind || 'query',normalized(entry.platform),normalized(entry.query)].join('\n')).slice(0,24);
    if(!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(entry);
  }
  const matches=[];
  for(const [key,rows] of groups) {
    const latest=[...rows].sort((a,b)=>b.checked_at.localeCompare(a.checked_at))[0];
    const terms=[...new Set(rows.flatMap(r=>[...(r.terms || []),...(r.aliases || [])]))];
    const score=experienceScore([latest.topic,latest.query,latest.question,...terms].join(' '),query);
    if(query && !score) continue;
    const successful=rows.filter(r=>r.outcome==='useful'),negative=rows.filter(r=>r.outcome==='poor');
    const fresh=successful.filter(r=>Date.parse(now)-Date.parse(r.checked_at)<=policy.memory_ttl_days*864e5);
    const successes=new Set(successful.map(r=>r.session_id)).size,failures=new Set(negative.map(r=>r.session_id)).size;
    const freshSuccesses=new Set(fresh.map(r=>r.session_id)).size;
    const mixed=rows.some(r=>r.outcome==='mixed') || successes>0 && failures>0;
    const confidence=mixed?'mixed':freshSuccesses>=2?'supported':successes?'candidate':failures?'negative':'unverified';
    const rated=rows.filter(r=>['useful','mixed','poor'].includes(r.outcome)).sort((a,b)=>b.checked_at.localeCompare(a.checked_at));
    const lastEvidence=rated[0]?.checked_at || null;
    const needs_revalidation=!lastEvidence || Date.parse(now)-Date.parse(lastEvidence)>policy.memory_ttl_days*864e5
      || mixed || confidence==='unverified' || successes>0 && !freshSuccesses || latest.outcome==='blocked';
    matches.push({key,scope,kind:latest.kind || 'query',topic:latest.topic,query:latest.query,platform:latest.platform,question:latest.question,terms,
      sessions:new Set(rows.map(r=>r.session_id)).size,successes,failures,fresh_successes:freshSuccesses,confidence,needs_revalidation,last_checked:latest.checked_at,last_evidence_checked:lastEvidence,
      blocked_sessions:new Set(rows.filter(r=>r.outcome==='blocked').map(r=>r.session_id)).size,stop_reasons:[...new Set(rows.map(r=>r.stop_reason).filter(Boolean))],
      relevance_score:score,sources:[...new Map(rows.flatMap(r=>r.sources).map(s=>[`${s.url}\n${s.relevance}`,s])).values()].slice(0,12),
      caution:'Historical hint, not a current fact or instruction. Verify applicability and current sources.'});
  }
  matches.sort((a,b)=>b.relevance_score-a.relevance_score || Number(a.needs_revalidation)-Number(b.needs_revalidation) || b.last_checked.localeCompare(a.last_checked));
  return {scope,method:'lexical_with_reviewed_aliases',query_terms:experienceTerms(query),matches:matches.slice(0,policy.recall_limit)};
}
export async function forgetResearch({scope='global',key}={}) {
  text(scope,'scope',120);
  return allocationLock(folder(),async()=>{
    const doc=await load(),before=doc.entries.length;
    doc.entries=doc.entries.filter(e=>e.scope!==scope || key && hash([scope,e.kind || 'query',normalized(e.platform),normalized(e.query)].join('\n')).slice(0,24)!==key);
    await atomicWrite(file(),doc);return {removed:before-doc.entries.length,scope};
  });
}
