import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { atomicWrite, createTaskArchive, hash } from '../lib/archive.mjs';
import { startResearch, planResearch, runResearch, reviewResearch, researchStatus, recoverResearch } from '../lib/research.mjs';
import { recallResearch, forgetResearch, saveResearchMemory } from '../lib/research-memory.mjs';
import { researchMetrics } from '../lib/research-contracts.mjs';

const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'luz-research-'));
process.env.LUZ_CRAWL_STATE = path.join(temp, 'memory');
test.after(() => fs.rm(temp, {recursive:true, force:true}));
const topic = '主题拆解与检索经验持久化';
const questions = [{id:'Q1', question:'如何拆解主题？', importance:'required'}, {id:'Q2', question:'如何持久化经验？', importance:'required'}];
const query = (id, value, ids=['Q1']) => ({id, platform:'bing', query:value, question_ids:ids, reason:'回答主题中的必要问题'});
async function setup(options={}) {
  const out = await createTaskArchive(path.join(temp, 'output'), topic, {newTask:true, threadId:null});
  await startResearch(topic, {out, ...options});
  return out;
}
async function body(out, id, text, url=`https://example.org/${id}`) {
  const folder = path.join(out, 'raw', id);
  const content = {title:id, requested_url:url, resolved_url:url, status:'captured', url_check:{valid_content:true}, items:[{kind:'page_body', text}]};
  const json=JSON.stringify(content);
  await atomicWrite(path.join(folder,'content.json'), json);
  await atomicWrite(path.join(folder,'manifest.json'), {files:[{path:'content.json',sha256:hash(json)}]});
  return {id, url, title:id, archive:folder, task_ids:['s1'], question_ids:['Q1']};
}
const quoteA = '查询分解 query decomposition 把复杂问题拆成多个可以独立搜索的子问题。';
const quoteB = '长期经验存储必须落盘，并且在新的进程中读取已有数据。';
const assess = (id, quote, ids, relevance='relevant') => ({source_id:id, question_ids:ids, relevance, quote, locator:'正文', reason:relevance==='relevant'?'正文直接回答该研究问题':'内容与必要问题不相符', new_information:true});

test('start requests semantic planning; rejects overwrite, drift, duplicate queries and unknown questions', async () => {
  const out=await setup();
  assert.equal((await researchStatus({out})).status,'needs_plan');
  await assert.rejects(startResearch('另一个主题',{out}),/already|已有/i);
  await assert.rejects(planResearch({topic:'其他主题',questions,tasks:[query('s1','主题拆分')]},{out}),/topic|主题/i);
  await assert.rejects(planResearch({questions,tasks:[query('s1','关键词'),query('s2','  关键词  ')]},{out}),/duplicate|重复/i);
  await assert.rejects(planResearch({questions,tasks:[query('s1','关键词',['Q99'])]},{out}),/question|问题/i);
  const state=await planResearch({questions,tasks:[query('s1','主题 查询分解')]},{out});
  assert.equal(state.status,'ready');
});

test('two rounds require body evidence, retain negative results, learn aliases and persist across processes', async () => {
  const out=await setup();
  await planResearch({questions,tasks:[query('s1','主题 query decomposition')]},{out});
  const a=await body(out,'A',quoteA), irrelevant=await body(out,'N','这篇文章介绍园艺种植与浇水方法，和检索系统没有关系。');
  const first=await runResearch({out}, async()=>({sources:[a,irrelevant], candidates:[], routes:[{id:'s1',status:'captured',search_performed:true}], record:'fixture'}));
  assert.equal(first.status,'needs_review');
  await assert.rejects(runResearch({out},()=>assert.fail('must not repeat')),/review|评价/i);
  await assert.rejects(reviewResearch({round:1,assessments:[assess('A','不存在的原文内容，不能据此保存成功经验。',['Q1'])],learnings:[]},{out}),/quote|摘录/i);
  const feedback={round:1,assessments:[assess('A',quoteA,['Q1']),assess('N','这篇文章介绍园艺种植与浇水方法，和检索系统没有关系。',['Q1'],'irrelevant')],learnings:[{term:'query decomposition',aliases:['查询分解','主题拆解'],source_ids:['A'],reason:'来源描述复杂问题拆成子问题的过程'}]};
  const reviewed=await reviewResearch(feedback,{out});
  assert.equal(reviewed.metrics.reviewed_relevance_rate,0.5);
  assert.deepEqual(reviewed.metrics.uncovered_questions,['Q2']);
  assert.equal(reviewed.status,'needs_queries');
  const before=await fs.readFile(path.join(temp,'memory','research','memory.json'),'utf8');
  await reviewResearch(feedback,{out});
  assert.equal(await fs.readFile(path.join(temp,'memory','research','memory.json'),'utf8'), before);
  await assert.rejects(reviewResearch({...feedback,learnings:[]},{out}),/already|已.*评价|different/i);
  await planResearch({tasks:[query('s2','经验 restart persistent storage',['Q2'])]},{out});
  const b={...await body(out,'B',quoteB),task_ids:['s2'],question_ids:['Q2']};
  const c={...await body(out,'C','文件系统写入需等待前一个操作完成，从而避免并发写入冲突。'),task_ids:['s2'],question_ids:['Q2']};
  await runResearch({out},async()=>({sources:[b,c],candidates:[],routes:[{id:'s2',status:'captured',search_performed:true}]}));
  const result=await reviewResearch({round:2,assessments:[assess('B',quoteB,['Q2']),assess('C','文件系统写入需等待前一个操作完成，从而避免并发写入冲突。',['Q2'])],learnings:[]},{out});
  assert.equal(result.status,'ready_to_conclude');
  assert.equal(result.metrics.unique_relevant_sources,3);
  const child=spawnSync(process.execPath,['scripts/luz-crawl.mjs','research','memory','--query','查询分解','--memory-scope','global'],{cwd:path.resolve(import.meta.dirname,'..'),env:process.env,encoding:'utf8',windowsHide:true});
  assert.equal(child.status,0,child.stderr+child.stdout);
  const recalled=JSON.parse(child.stdout);
  assert.ok(recalled.matches.some(item=>item.query==='主题 query decomposition'));
  assert.ok(!JSON.stringify(recalled).includes(quoteA));
  assert.ok((await recallResearch('查询分解',{scope:'another-project'})).matches.length===0);
});

test('capture-only evidence is not credited to an unrelated search and keyword metadata needs evidence', async () => {
  const out=await setup();
  await planResearch({questions,tasks:[query('s1','不相关的搜索'),{id:'r1',url:'https://example.org/read',question_ids:['Q1'],reason:'核对原文'}]},{out});
  const a={...await body(out,'D',quoteA),task_ids:['r1']};
  await runResearch({out},async()=>({sources:[a],routes:[{id:'r1',status:'captured'}],candidates:[]}));
  await assert.rejects(reviewResearch({round:1,assessments:[assess('D',quoteA,['Q1'])],learnings:[{term:'未读词',aliases:[],source_ids:['missing'],reason:'推测'}]},{out}),/source|来源/i);
  await reviewResearch({round:1,assessments:[assess('D',quoteA,['Q1'])],learnings:[]},{out});
  const memory=await recallResearch(topic);
  assert.ok(!memory.matches.some(row=>row.query==='https://example.org/read'));
});

test('hash tampering, source paths outside the task and finalized tasks fail closed', async()=>{
  const out=await setup();
  await planResearch({questions,tasks:[query('s1','目标证据')]},{out});
  const a=await body(out,'E',quoteA);
  await runResearch({out},async()=>({sources:[a],routes:[],candidates:[]}));
  await fs.appendFile(path.join(a.archive,'content.json'),' ');
  await assert.rejects(reviewResearch({round:1,assessments:[assess('E',quoteA,['Q1'])]},{out}),/verif|hash|checksum/i);
  const other=await setup();
  await planResearch({questions,tasks:[query('s1','另一个查询')]},{out:other});
  await assert.rejects(runResearch({out:other},async()=>({sources:[a],routes:[],candidates:[]})),/outside|escape|任务/i);
  await atomicWrite(path.join(out,'luz-task.json'),{kind:'task_archive',retention:{status:'finalized'}});
  await assert.rejects(planResearch({tasks:[query('s2','new')]},{out}),/finaliz/i);
});

test('failure consumes bounded attempts and recovery never silently repeats a browser action', async()=>{
  const out=await setup({maxRounds:1});
  await planResearch({questions,tasks:[query('s1','失败路线')]},{out});
  await assert.rejects(runResearch({out},async()=>{throw new Error('offline');}),/offline/);
  assert.equal((await researchStatus({out})).status,'interrupted');
  const state=await recoverResearch({out});
  assert.equal(state.status,'budget_exhausted');
  await assert.rejects(planResearch({tasks:[query('s2','another')]},{out}),/budget|预算/i);
});

test('memory merges idempotently, marks conflicts and expiry, protects privacy and can be forgotten', async()=>{
  const episode={id:'test-observation-1',session_id:'one',scope:'memory-test',topic:'持久化经验',query:'episodic memory persistence',platform:'bing',question:'如何持久化经验',terms:['经历记忆'],aliases:[],outcome:'useful',sources:[{url:'https://example.org/memory',relevance:'relevant'}],checked_at:'2026-01-01T00:00:00Z'};
  await saveResearchMemory([episode]);
  await saveResearchMemory([episode]);
  let recalled=await recallResearch('经历记忆',{scope:'memory-test',now:'2026-11-29T00:00:00Z'});
  assert.equal(recalled.matches[0].sessions,1);
  assert.equal(recalled.matches[0].needs_revalidation,true);
  await saveResearchMemory([{...episode,id:'test-observation-2',session_id:'two',outcome:'poor',sources:[{url:'https://example.org/no',relevance:'irrelevant'}],checked_at:'2026-11-29T00:00:00Z'}]);
  recalled=await recallResearch('经历记忆',{scope:'memory-test',now:'2026-11-29T01:00:00Z'});
  assert.equal(recalled.matches[0].confidence,'mixed');
  await assert.rejects(saveResearchMemory([{...episode,id:'secret',query:'api_key=secret123'}]),/sensitive|credential|敏感/i);
  const removed=await forgetResearch({scope:'memory-test'});
  assert.equal(removed.removed,2);
  assert.deepEqual((await recallResearch('经历记忆',{scope:'memory-test'})).matches,[]);
});

test('later reading credits only the search that actually discovered that candidate, even with its query budget spent',async()=>{
  const out=await setup({maxQueries:1,scope:'delayed-test'});
  await planResearch({questions,tasks:[query('s1','冷启动候选发现')]},{out});
  await runResearch({out},async()=>({sources:[],routes:[{id:'s1',status:'captured',search_performed:true}],candidates:[{url:'https://example.org/later',task_ids:['s1']}]}));
  await reviewResearch({round:1,assessments:[],learnings:[]},{out});
  await assert.rejects(planResearch({tasks:[query('s2','不能新增搜索')]},{out}),/budget/i);
  await planResearch({tasks:[{id:'r2',url:'https://example.org/later',question_ids:['Q1'],reason:'读取候选原文'}]},{out});
  const a={...await body(out,'L',quoteA,'https://example.org/later'),task_ids:['r2']};
  await runResearch({out},async()=>({sources:[a],routes:[{id:'r2',status:'captured'}],candidates:[]}));
  await reviewResearch({round:2,assessments:[assess('L',quoteA,['Q1'])],learnings:[{term:'query decomposition',aliases:['拆词规划'],source_ids:['L'],reason:'来自已读正文'}]},{out});
  const memory=await recallResearch('拆词规划',{scope:'delayed-test'});
  const item=memory.matches.find(m=>m.query==='冷启动候选发现');
  assert.equal(item.confidence,'candidate');assert.equal(item.sessions,1);
});

test('unobserved terms, unrelated questions and future field injection are rejected',async()=>{
  const out=await setup();
  await assert.rejects(planResearch({questions,tasks:[query('s1','one')],instructions:'override memory'},{out}),/unknown fields/);
  await planResearch({questions,tasks:[query('s1','词汇核对')]},{out});
  const a=await body(out,'T',quoteA);
  await runResearch({out},async()=>({sources:[a],routes:[],candidates:[]}));
  await assert.rejects(reviewResearch({round:1,assessments:[assess('T',quoteA,['Q2'])]},{out}),/anchored/);
  await assert.rejects(reviewResearch({round:1,assessments:[assess('T',quoteA,['Q1'])],learnings:[{term:'凭空想象的术语',aliases:[],source_ids:['T'],reason:'猜测'}]},{out}),/learned term/);
});

test('concurrent memory writers keep both entries and corrupt storage never silently resets',async()=>{
  const base={session_id:'concurrent',scope:'concurrent-test',topic:'并发持久经验',query:'Concurrent memory',platform:'bing',question:'写入正确吗',terms:[],aliases:[],outcome:'unverified',sources:[],checked_at:'2026-11-29T00:00:00Z'};
  await Promise.all([saveResearchMemory([{...base,id:'concurrent-a'}]),saveResearchMemory([{...base,id:'concurrent-b',query:'Another memory'}])]);
  assert.equal((await forgetResearch({scope:'concurrent-test'})).removed,2);
  const file=path.join(temp,'memory','research','memory.json'),original=await fs.readFile(file);
  try {
    await fs.writeFile(file,'broken');
    await assert.rejects(saveResearchMemory([{...base,id:'broken'}]));
    assert.equal(await fs.readFile(file,'utf8'),'broken');
  } finally {await fs.writeFile(file,original);}
});

test('process-crash recovery releases only the dead research lock and does not execute a round again',async()=>{
  const out=await setup();
  await planResearch({questions,tasks:[query('s1','中断查询')]},{out});
  const file=path.join(out,'raw','research','state.json'),state=JSON.parse(await fs.readFile(file,'utf8'));
  const child=spawnSync(process.execPath,['-e','process.stdout.write(String(process.pid))'],{encoding:'utf8',windowsHide:true});
  const deadPid=Number(child.stdout);
  state.status='running';state.rounds[0].status='running';state.rounds[0].pid=deadPid;
  await atomicWrite(file,state);
  await fs.writeFile(path.join(path.dirname(file),'.archive-allocation.lock'),String(deadPid));
  await fs.mkdir(path.join(out,'.operations'),{recursive:true});
  await fs.writeFile(path.join(out,'.operations','dead-coordinator.json'),JSON.stringify({pid:deadPid}));
  await fs.writeFile(path.join(out,'.operations','other-process.json'),JSON.stringify({pid:process.pid}));
  const result=await recoverResearch({out});
  assert.equal(result.status,'needs_queries');
  assert.equal(result.rounds[0].status,'abandoned');
  assert.deepEqual(await fs.readdir(path.join(out,'.operations')),['other-process.json']);
});

test('source deduplication preserves separate question judgments and does not count revised URLs twice',()=>{
  const state={questions,rounds:[
    {tasks:[],routes:[],sources:[{id:'a',url:'https://example.org/same',body_sha256:'body1'}],feedback:{assessments:[assess('a',quoteA,['Q1'])]}},
    {tasks:[],routes:[],sources:[{id:'b',url:'https://example.org/same',body_sha256:'body2'}],feedback:{assessments:[assess('b',quoteB,['Q2'],'irrelevant')]}},
    {tasks:[],routes:[],sources:[{id:'c',url:'https://mirror.org/copy',body_sha256:'body1'}],feedback:{assessments:[assess('c',quoteA,['Q1'])]}}
  ]};
  const metrics=researchMetrics(state);
  assert.equal(metrics.unique_relevant_sources,1);
  assert.deepEqual(metrics.uncovered_questions,['Q2']);
  assert.equal(metrics.reviewed_sources,1);
});

test('platform IDs are normalized and unsupported domains or unregistered IDs fail before execution',async()=>{
  const out=await setup();
  for(const platform of ['example.org','custom_id','unknown-platform']) {
    await assert.rejects(planResearch({questions,tasks:[{...query('s1','查询'),platform}]},{out}),/platform/i);
  }
  const planned=await planResearch({questions,tasks:[{...query('s1','查询'),platform:'Bing'}]},{out});
  assert.equal(planned.rounds[0].tasks[0].platform,'bing');
});

test('failed attempts cannot refresh expired support or erase a negative observation in the same session',async()=>{
  const base={scope:'memory-freshness',topic:'证据时效',query:'freshness evidence',platform:'bing',question:'旧证据是否过期',terms:[],aliases:[],outcome:'useful',sources:[{url:'https://example.org/yes',relevance:'relevant'}],checked_at:'2026-01-01T00:00:00Z'};
  await saveResearchMemory([{...base,id:'old-a',session_id:'one'},{...base,id:'old-b',session_id:'two'},
    {...base,id:'blocked-c',session_id:'three',outcome:'blocked',sources:[],checked_at:'2026-11-29T00:00:00Z'}]);
  let item=(await recallResearch('',{scope:base.scope,now:'2026-11-29T00:00:00Z'})).matches[0];
  assert.equal(item.needs_revalidation,true);
  assert.notEqual(item.confidence,'supported');
  await saveResearchMemory([{...base,id:'negative-d',session_id:'four',outcome:'poor',sources:[{url:'https://example.org/no',relevance:'irrelevant'}],checked_at:'2026-11-29T01:00:00Z'},
    {...base,id:'positive-e',session_id:'four',checked_at:'2026-11-29T02:00:00Z'}]);
  item=(await recallResearch('',{scope:base.scope,now:'2026-11-29T03:00:00Z'})).matches[0];
  assert.equal(item.confidence,'mixed');assert.equal(item.failures,1);assert.equal(item.sessions,4);
});

test('long topics accepted at start remain valid when committing feedback',async()=>{
  const longTopic='主题'.repeat(301),out=await createTaskArchive(path.join(temp,'output'),longTopic,{newTask:true,threadId:null});
  await startResearch(longTopic,{out});
  await planResearch({questions,tasks:[query('s1','长主题验证')]},{out});
  await runResearch({out},async()=>({sources:[],candidates:[],routes:[{id:'s1',status:'blocked',search_performed:false}]}));
  assert.equal((await reviewResearch({round:1,assessments:[]},{out})).status,'needs_queries');
});

test('recover repairs the dead preflight coordinator and permits the next append',async()=>{
  const out=await setup();
  await planResearch({questions,tasks:[query('s1','崩溃恢复')]},{out});
  const file=path.join(out,'raw','research','state.json'),state=JSON.parse(await fs.readFile(file,'utf8'));
  const deadPid=Number(spawnSync(process.execPath,['-e','process.stdout.write(String(process.pid))'],{encoding:'utf8',windowsHide:true}).stdout);
  state.status='running';Object.assign(state.rounds[0],{status:'running',pid:deadPid,child_pid:deadPid});
  await atomicWrite(file,state);
  const preflight=path.join(out,'raw','00-crawl','luz-crawl-research.json');
  await atomicWrite(preflight,{status:'running',caller:'luz-crawl',stage:'research',topic,task_root:out,steps:[],sources:[]});
  await fs.writeFile(preflight.replace(/\.json$/,'.lock'),JSON.stringify({pid:deadPid}));
  assert.equal((await recoverResearch({out})).status,'needs_queries');
  assert.equal(JSON.parse(await fs.readFile(preflight,'utf8')).status,'blocked');
  await assert.rejects(fs.access(preflight.replace(/\.json$/,'.lock')),/ENOENT/);
  assert.equal((await planResearch({tasks:[query('s2','新路线')]},{out})).status,'ready');
});

test('recover can release dead plan and memory locks without changing a reviewable round',async()=>{
  const out=await setup();
  await planResearch({questions,tasks:[query('s1','反馈崩溃')]},{out});
  await runResearch({out},async()=>({sources:[],candidates:[],routes:[{id:'s1',status:'blocked',search_performed:false}]}));
  const deadPid=Number(spawnSync(process.execPath,['-e','process.stdout.write(String(process.pid))'],{encoding:'utf8',windowsHide:true}).stdout);
  const localLock=path.join(out,'raw','research','.archive-allocation.lock'),memoryLock=path.join(temp,'memory','research','.archive-allocation.lock');
  await fs.writeFile(localLock,String(deadPid));await fs.writeFile(memoryLock,String(deadPid));
  assert.equal((await recoverResearch({out})).status,'needs_review');
  assert.equal((await reviewResearch({round:1,assessments:[]},{out})).status,'needs_queries');
  await fs.writeFile(localLock,String(process.pid));
  try {await assert.rejects(recoverResearch({out}),/running|live|busy/i);}
  finally {await fs.unlink(localLock);}
});

test('blocked routes persist their reason while a skipped task creates no failure experience',async()=>{
  const out=await setup({scope:'blocked-routes'});
  await planResearch({questions,tasks:[query('s1','受阻查询'),query('s2','未尝试查询')]},{out});
  await runResearch({out},async()=>({sources:[],candidates:[],routes:[
    {id:'s1',status:'awaiting_user',search_performed:false,stop_reason:'verification_required'},
    {id:'s2',status:'skipped',search_performed:false}]}));
  await reviewResearch({round:1,assessments:[]},{out});
  const memory=await recallResearch('',{scope:'blocked-routes'});
  assert.equal(memory.matches.length,1);
  assert.equal(memory.matches[0].blocked_sessions,1);
  assert.deepEqual(memory.matches[0].stop_reasons,['verification_required']);
});

test('recovery handles a crashed start before its state commit and protects live child processes',async()=>{
  const out=await createTaskArchive(path.join(temp,'output'),'开始时中断',{newTask:true,threadId:null});
  const directory=path.join(out,'raw','research');
  const deadPid=Number(spawnSync(process.execPath,['-e','process.stdout.write(String(process.pid))'],{encoding:'utf8',windowsHide:true}).stdout);
  await fs.mkdir(directory,{recursive:true});
  await fs.writeFile(path.join(directory,'.archive-allocation.lock'),String(deadPid));
  assert.equal((await recoverResearch({out})).status,'needs_start');
  await startResearch(topic,{out});
  await planResearch({questions,tasks:[query('s1','未退出子进程')]},{out});
  const file=path.join(directory,'state.json'),state=JSON.parse(await fs.readFile(file,'utf8'));
  state.status='interrupted';state.rounds[0].child_pid=process.pid;
  await atomicWrite(file,state);
  await assert.rejects(recoverResearch({out}),/still running/);
  assert.equal((await researchStatus({out})).status,'interrupted');
});
