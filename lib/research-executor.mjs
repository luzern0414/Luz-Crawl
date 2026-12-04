import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {canonicalURL} from './platforms.mjs';
import {normalized} from './research-contracts.mjs';
import {archiveFile,hash,hashFile} from './archive.mjs';
import {readArchive} from './report.mjs';

const script=fileURLToPath(new URL('../scripts/crawl_preflight.py',import.meta.url));
export async function executeResearchRound(state,round,{out,read=2,concurrency=6,onSpawn=async()=>{}}) {
  const recordPath=path.join(out,'raw','00-crawl','luz-crawl-research.json');
  const args=['-X','utf8',script,'run','--caller','luz-crawl','--session',out,'--task',out,'--stage','research','--topic',state.topic,
    '--research',state.mode,'--read',String(read),'--concurrency',String(concurrency),'--no-screenshot','--compact'];
  try {await fs.access(recordPath);args.push('--append');} catch(error) {if(error.code!=='ENOENT')throw error;}
  for(const task of round.tasks) args.push(task.url?'--url':'--query',task.url || `${task.platform}::${task.query}`);
  const result=await new Promise((resolve,reject)=>{
    const child=spawn(process.env.LUZ_CRAWL_PYTHON || 'python',args,{shell:false,windowsHide:true,stdio:['ignore','pipe','pipe']});
    let output='',errors='',done=false;
    child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
    child.stdout.on('data',chunk=>{output+=chunk;if(output.length>2e6)child.kill();});
    child.stderr.on('data',chunk=>{errors=(errors+chunk).slice(-4000);process.stderr.write(chunk);});
    child.on('error',error=>{done=true;reject(error);});
    const spawned=new Promise((ok,fail)=>child.once('spawn',()=>onSpawn(child.pid).then(ok,fail)));
    child.on('close',async(code)=>{
      if(done)return;
      try {
        await spawned;
        const receipt=JSON.parse(output.trim());
        if(!receipt.record || !receipt.batch_file) throw new Error(receipt.error || `Research preflight exited ${code}: ${errors}`);
        resolve(receipt);
      } catch(error) {reject(error);}
    });
  });
  return loadResearchRoundResult(result,round,{out});
}

export async function loadResearchRoundResult(result,round,{out}) {
  if(!['needs-research','needs-conclusion','blocked'].includes(result.status))throw new Error('Preflight has no settled research receipt.');
  const raw=await fs.realpath(path.join(out,'raw'));
  async function inside(file) {
    const resolved=await fs.realpath(file);
    if(!resolved.startsWith(raw+path.sep))throw new Error('Research receipt path escapes task raw directory.');
    for(let current=path.resolve(file);current!==path.resolve(out);current=path.dirname(current)) {
      if((await fs.lstat(current)).isSymbolicLink())throw new Error('Research receipt contains a symlink.');
      if(current===path.dirname(current))throw new Error('Research receipt path escapes task.');
    }
    return resolved;
  }
  const record=JSON.parse(await fs.readFile(await inside(result.record),'utf8'));
  const batchFile=await inside(result.batch_file);
  if(path.resolve(record.batch_file)!==path.resolve(result.batch_file))throw new Error('Receipt does not identify the current preflight batch.');
  const batch=JSON.parse(await fs.readFile(batchFile,'utf8'));
  const planFile=await inside(batch.plan_file);
  const step=record.steps.findLast(s=>s.command==='batch' && s.args?.includes('--file') && path.resolve(s.args[s.args.indexOf('--file')+1])===path.resolve(planFile));
  if(!step)throw new Error('Batch is not registered in the preflight plan.');
  const log=await inside(step.file);
  if(await hashFile(log)!==step.sha256 || await hashFile(planFile)!==step.plan_sha256)throw new Error('Research preflight log/plan hash mismatch.');
  const receipt=JSON.parse(await fs.readFile(log,'utf8'));
  if(path.resolve(receipt.batch_file)!==path.resolve(batchFile) || await hashFile(batchFile)!==receipt.batch_sha256)throw new Error('Research batch hash mismatch.');
  const jobs=JSON.parse(await fs.readFile(planFile,'utf8'));
  const tasks=[...round.tasks.filter(t=>t.query),...round.tasks.filter(t=>t.url)];
  if(jobs.length!==tasks.length || batch.results.length!==jobs.length)throw new Error('Batch plan is incomplete or belongs to another research round.');
  for(const [index,task] of tasks.entries()) {
    const job=jobs[index];
    if(task.url ? job.query!==undefined || canonicalURL(job.url)!==canonicalURL(task.url)
      : normalized(job.query)!==normalized(task.query) || normalized(job.platform)!==normalized(task.platform))throw new Error('Batch plan does not match the current research task.');
  }
  const sources=new Map(),routes=[],candidates=new Map();
  const sourceByFolder=new Map((record.sources || []).map(s=>[path.resolve(s.archive),s]));
  async function ingest(row,task) {
    for(const candidate of row.search_performed===true ? row.candidates || [] : []) {
      if(!candidate.url)continue;
      const key=canonicalURL(candidate.url);
      const entry=candidates.get(key) || {url:candidate.url,title:candidate.title || '',task_ids:[]};
      entry.task_ids=[...new Set([...entry.task_ids,task.id])];candidates.set(key,entry);
    }
    if(!['captured','partial'].includes(row.status) || row.error || task.query && !row.search_performed)return;
    for(const source of row.query===undefined ? [row] : row.sources || []) {
      if(!source.folder || !['captured','partial'].includes(source.status) || source.error || source.url_check?.valid_content!==true)continue;
      const folder=await inside(source.folder),archive=await readArchive(folder);
      if(!archive)throw new Error('Batch source has no verified body.');
      // Stage source lists deduplicate URLs. A later capture still owns a distinct body.
      const registered=sourceByFolder.get(path.resolve(folder)) || {id:`R${round.number}-SRC-${hash(folder).slice(0,12)}`,archive:folder,
        url:archive.content.resolved_url || archive.content.requested_url,title:archive.content.title,captured_at:archive.content.captured_at};
      const manifest=await hashFile(await archiveFile(folder,'manifest.json'));
      if(registered.manifest_sha256 && registered.manifest_sha256!==manifest)throw new Error('Research source manifest hash mismatch.');
      registered.manifest_sha256=manifest;
      const entry=sources.get(registered.id) || {...registered,task_ids:[],question_ids:[]};
      entry.task_ids=[...new Set([...entry.task_ids,task.id])];
      entry.question_ids=[...new Set([...entry.question_ids,...task.question_ids])];
      sources.set(registered.id,entry);
    }
  }
  const seen=new Set();
  for(const [index,task] of tasks.entries()) {
    const job=jobs[index],row=batch.results.find(r=>r.id===job.id);
    if(!row || seen.has(row.id))throw new Error('Batch result IDs do not match the current research plan.');
    seen.add(row.id);
    if(task.url ? row.query!==undefined || canonicalURL(row.url)!==canonicalURL(task.url)
      : normalized(row.query)!==normalized(task.query) || normalized(row.platform)!==normalized(task.platform))throw new Error('Batch result route does not match its research task.');
    routes.push({id:task.id,status:row.status,search_performed:row.search_performed===true,stop_reason:row.awaiting_reason || row.stop_reason || null});
    for(const route of [...(row.previous_routes || []),row]) await ingest(route,task);
  }
  return {record:result.record,batch_file:result.batch_file,sources:[...sources.values()],candidates:[...candidates.values()],routes,
    preflight_status:result.status,evidence_floor:result.floor,awaiting_user:result.awaiting_user || []};
}
