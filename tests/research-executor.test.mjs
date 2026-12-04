import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {atomicWrite,hash,hashFile} from '../lib/archive.mjs';
import {loadResearchRoundResult} from '../lib/research-executor.mjs';

const root=await fs.mkdtemp(path.join(os.tmpdir(),'luz-research-executor-'));
test.after(()=>fs.rm(root,{recursive:true,force:true}));
let serial=0;
async function fixture({blocked=false,revised=false,stale=false}={}) {
  const out=path.join(root,String(++serial)),raw=path.join(out,'raw'),logs=path.join(raw,'00-crawl','logs','round');
  const task={id:'q1',platform:'bing',query:'query decomposition',question_ids:['Q1']};
  const round={number:2,tasks:[task]};
  const planFile=path.join(logs,'plan.json'),batchFile=path.join(raw,'batch.json'),receiptFile=path.join(logs,'receipt.json');
  const job={id:'search-001',platform:'bing',query:stale?'old unrelated query':task.query};
  const registered=[];
  async function archive(name,body) {
    const folder=path.join(raw,name),content={title:name,requested_url:'https://example.org/source',resolved_url:'https://example.org/source',url_check:{valid_content:true},items:[{kind:'page_body',text:body}]};
    const data=JSON.stringify(content);
    await atomicWrite(path.join(folder,'content.json'),data);
    await atomicWrite(path.join(folder,'manifest.json'),{files:[{path:'content.json',sha256:hash(data)}]});
    return {id:'SRC-001',archive:folder,url:content.resolved_url,manifest_sha256:await hashFile(path.join(folder,'manifest.json'))};
  }
  let source;
  if(!blocked) {
    registered.push(await archive('old','The old version of query decomposition.'));
    source=revised?await archive('new','The revised version of query decomposition.'):registered[0];
  }
  const row={...job,status:blocked?'awaiting_user':'captured',search_performed:!blocked,
    ...(blocked?{awaiting_reason:'verification_required'}:{sources:[{folder:source.archive,status:'captured',url_check:{valid_content:true}}]})};
  await atomicWrite(planFile,[job]);
  await atomicWrite(batchFile,{plan_file:planFile,results:[row]});
  await atomicWrite(receiptFile,{batch_file:batchFile,batch_sha256:await hashFile(batchFile)});
  const record=path.join(raw,'00-crawl','luz-crawl-research.json');
  await atomicWrite(record,{status:blocked?'blocked':'needs-research',batch_file:batchFile,sources:registered,
    steps:[{command:'batch',args:['batch','--file',planFile,'--out',out],file:receiptFile,sha256:await hashFile(receiptFile),plan_sha256:await hashFile(planFile)}]});
  return {out,round,receipt:{status:blocked?'blocked':'needs-research',record,batch_file:batchFile},source};
}

test('blocked preflight batches remain reviewable and retain the failed route',async()=>{
  const data=await fixture({blocked:true});
  const result=await loadResearchRoundResult(data.receipt,data.round,{out:data.out});
  assert.deepEqual(result.sources,[]);
  assert.equal(result.routes[0].stop_reason,'verification_required');
  assert.equal(result.routes[0].search_performed,false);
  assert.equal(result.preflight_status,'blocked');
});

test('a reread of the same URL uses the current verified archive instead of the oldest stage source',async()=>{
  const data=await fixture({revised:true});
  const result=await loadResearchRoundResult(data.receipt,data.round,{out:data.out});
  assert.equal(result.sources.length,1);
  assert.equal(result.sources[0].archive,data.source.archive);
  assert.notEqual(result.sources[0].id,'SRC-001');
  await fs.appendFile(path.join(data.source.archive,'content.json'),'tamper');
  await assert.rejects(loadResearchRoundResult(data.receipt,data.round,{out:data.out}),/verif|hash|checksum/i);
});

test('an old blocked batch and a modified batch cannot be mistaken for the current round',async()=>{
  const stale=await fixture({blocked:true,stale:true});
  await assert.rejects(loadResearchRoundResult(stale.receipt,stale.round,{out:stale.out}),/plan|round|task/i);
  const data=await fixture();
  await fs.appendFile(data.receipt.batch_file,' ');
  await assert.rejects(loadResearchRoundResult(data.receipt,data.round,{out:data.out}),/hash|checksum/i);
});
