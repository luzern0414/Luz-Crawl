import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createTaskArchive } from '../lib/archive.mjs';
import { startLive, requestLive, liveRoot } from '../lib/live.mjs';
import { edgeAvailable } from './edge-page.mjs';

// Opt in to checking a user's reloaded extension instead of the isolated test browser.
const testProfile=process.env.LUZ_ELEMENT_TEST_PROFILE;
const evidenceDir=process.env.LUZ_ELEMENT_TEST_EVIDENCE;

test('the extension operates observed refs, cross-site frames and gestures in one live session', {skip:!testProfile&&!edgeAvailable,timeout:360000}, async t => {
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'luz-elements-live-'));
  const previous={state:process.env.LUZ_CRAWL_STATE,profiles:process.env.LUZ_CRAWL_PROFILES};
  process.env.LUZ_CRAWL_STATE=path.join(tmp,'state');process.env.LUZ_CRAWL_PROFILES=path.join(tmp,'profiles');
  const runtimeRoot=liveRoot();
  let session,out,port;
  const evidence={schema:'luz-extension-reload-test/1',started_at:new Date().toISOString(),requested_profile:testProfile || null,requests:[]};
  if(evidenceDir)await fs.mkdir(evidenceDir,{recursive:true});
  const controls=`<style>body{margin:8px;font:14px sans-serif}.box{display:inline-block;width:80px;height:45px;margin:8px;background:#ddd;touch-action:none}#hover:hover{background:rgb(0,128,0)}</style>
    <button id="hover">Hover me</button><output id="hovered">idle</output><output id="mouse">no mouse</output>
    <input id="text" aria-label="Frame input"><button id="replace">Replace input</button>
    <div><div id="source" class="box">Pointer source</div><div id="destination" class="box">Pointer end</div><output id="pointer">idle</output></div>
    <div><div id="html-source" class="box" draggable="true">HTML source</div><div id="html-destination" class="box">HTML end</div><output id="dropped">idle</output></div>
    <input id="file" type="file"><input id="hidden-file" type="file" hidden multiple><output id="uploaded">idle</output><output id="changes">0</output>
    <script>
      document.addEventListener('mousemove',e=>document.querySelector('#mouse').textContent=[e.target.id,e.clientX,e.clientY,e.isTrusted].join(','));
      document.querySelector('#hover').onpointerover=e=>setTimeout(()=>document.querySelector('#hovered').textContent=e.isTrusted&&getComputedStyle(e.target).backgroundColor==='rgb(0, 128, 0)'?'trusted hover':'unexpected '+e.isTrusted+' '+getComputedStyle(e.target).backgroundColor,0);
      document.querySelector('#replace').onclick=()=>document.querySelector('#text').outerHTML='<input id="text" aria-label="Frame input">';
      let down=false;document.querySelector('#source').onpointerdown=e=>{down=e.isTrusted; e.preventDefault()};
      document.querySelector('#destination').onpointerup=e=>document.querySelector('#pointer').textContent=down&&e.isTrusted?'trusted drag':'failed';
      document.querySelector('#html-source').ondragstart=e=>e.dataTransfer.setData('text/plain','fixture payload');
      document.querySelector('#html-destination').ondragover=e=>e.preventDefault();
      document.querySelector('#html-destination').ondrop=e=>{e.preventDefault();document.querySelector('#dropped').textContent=e.dataTransfer.getData('text/plain')};
      for(const input of document.querySelectorAll('input[type=file]')) input.onchange=async e=>{document.querySelector('#changes').textContent=Number(document.querySelector('#changes').textContent)+1;document.querySelector('#uploaded').textContent=(await Promise.all([...e.target.files].map(f=>f.text()))).join('|')};
    </script>`;
  const fixture=http.createServer((req,res)=>{
    res.setHeader('content-type','text/html; charset=utf-8');
    if(req.url.startsWith('/child'))res.end(`<title>Cross-site frame</title>${controls}<iframe id="nested" src="http://127.0.0.1:${port}/nested" style="width:360px;height:90px"></iframe>`);
    else if(req.url.startsWith('/nested'))res.end('<title>Nested frame</title><button id="nested-button" onclick="this.textContent=\'nested clicked\'">Nested button</button>');
    else if(req.url.startsWith('/same'))res.end('<title>Same-site frame</title><button id="same-button" onclick="this.textContent=\'same clicked\'">Same button</button>');
    else res.end(`<title>Element action fixture</title><h1>Local browser action fixture</h1><button id="reload" onclick="document.querySelector('#cross').src+='?reload'">Reload frame</button><button id="remove" onclick="document.querySelector('#cross').remove()">Remove frame</button><button id="overlay" onclick="document.querySelector('#cover').hidden=false">Cover frame</button><button id="uncover" onclick="document.querySelector('#cover').hidden=true">Uncover frame</button><div style="position:relative;width:650px;margin:10px 40px"><iframe id="cross" src="http://localhost:${port}/child" style="width:640px;height:440px;border:4px solid #444"></iframe><div id="cover" hidden style="position:absolute;inset:0;background:#ccc"></div></div><iframe id="same" src="/same" style="width:300px;height:80px"></iframe>`);
  });
  await new Promise(resolve=>fixture.listen(0,resolve));port=fixture.address().port;
  const url=`http://127.0.0.1:${port}/`;
  const file=path.join(tmp,'fixture.txt'),second=path.join(tmp,'second.txt');
  await fs.writeFile(file,'actual upload bytes 中文');await fs.writeFile(second,'second file');
  const run=async(steps,write=false,extra={})=>{
    const started=Date.now(),op=write?'act':'inspect';
    const result=await requestLive(session,op,{out,steps,allowWrite:write,...extra});
    if(evidenceDir)evidence.requests.push({op,steps,elapsed_ms:Date.now()-started,result});
    return result;
  };
  const completed=async(steps,write=false,extra={})=>{const result=await run(steps,write,extra);if(result.status!=='completed'){const current=await run([{action:'read',scope:[{frame:'#cross'}],max_chars:1500}]);t.diagnostic(JSON.stringify(current.results?.map(r=>r.value?.text)));}assert.equal(result.status,'completed',JSON.stringify(result));assert.equal(result.live.url,url);return result.results.map(r=>r.value);};
  try {
    out=await createTaskArchive(path.join(tmp,'output'),'element-actions',{newTask:true});
    const opened=await startLive({out,url,ttl:300,...(testProfile?{profile:testProfile}:{})});session=opened.session;
    assert.equal(opened.status,'ready');
    evidence.opened=opened;
    evidence.session=JSON.parse(await fs.readFile(path.join(out,'raw','live',session,'session.json'),'utf8'));
    if(testProfile){assert.equal(opened.mode,'connected');assert.equal(evidence.session.context_id,testProfile);}
    if(evidenceDir){const [shot]=await completed([{action:'screenshot'}]);await fs.copyFile(shot.file,path.join(evidenceDir,'before.png'));}
    let frame,refs;
    await t.test('discover frames and reuse frame refs across live requests',async()=>{
      const [list]=await completed([{action:'frames'}]);
      frame=list.frames.find(f=>f.url===`http://localhost:${port}/child`);
      assert.ok(frame?.frame_id,JSON.stringify(list));
      assert.ok(list.frames.some(f=>f.url===`http://127.0.0.1:${port}/nested`),'nested cross-site frame must be discoverable');
      const [read]=await completed([{action:'read',frame_id:frame.frame_id}]);
      refs=Object.fromEntries(read.controls.map(c=>[c.selector,c.ref]));
      assert.match(refs['#text'],/^@e/);
      await completed([{action:'type',ref:refs['#text'],text:'persistent frame text',method:'native',expect:{ref:refs['#text'],value:'persistent frame text'}}],true);
      const [again]=await completed([{action:'locate',ref:refs['#text']}]);
      assert.equal(again.targets[0].ref,refs['#text']);assert.equal(again.frame_id,frame.frame_id);
    });
    if(!refs)return;
    await t.test('native hover and pointer drag have trusted events in the cross-site frame',async()=>{
      const [hover]=await completed([{action:'hover',ref:refs['#hover']}],true);
      const [hoverState,crossBox]=await completed([{action:'read',frame_id:frame.frame_id,selector:'#hovered'},{action:'locate',selector:'#cross'}]);
      const [mouse]=await completed([{action:'read',frame_id:frame.frame_id,selector:'#mouse'}]);
      assert.equal(hoverState.text,'trusted hover',JSON.stringify({hover,crossBox,mouse}));
      const started=Date.now();
      await completed([{action:'drag',selector:'#source',frame_id:frame.frame_id,to:{selector:'#destination'},expect:{selector:'#pointer',frame_id:frame.frame_id,text_equals:'trusted drag'}}],true);
      t.diagnostic(`Cross-site pointer drag including validation: ${Date.now()-started} ms`);
    });
    await t.test('explicit HTML5 drag shares DataTransfer and identifies synthetic events',async()=>{
      const [result]=await completed([{action:'drag',selector:'#html-source',frame_id:frame.frame_id,to:{selector:'#html-destination'},mode:'html5',expect:{selector:'#dropped',frame_id:frame.frame_id,text_equals:'fixture payload'}}],true);
      assert.equal(result.result.input_method,'html5_synthetic');
    });
    await t.test('upload selects actual local bytes, deduplicates requests and rejects incompatible inputs',async()=>{
      const steps=[{action:'upload',ref:refs['#file'],files:[file],expect:{selector:'#uploaded',frame_id:frame.frame_id,text_equals:'actual upload bytes 中文'}}];
      const [uploaded]=await completed(steps,true,{requestId:'upload-once'});
      assert.deepEqual(uploaded.files.map(f=>[f.name,f.size]),[['fixture.txt',Buffer.byteLength('actual upload bytes 中文')]]);
      assert.equal((await run(steps,true,{requestId:'upload-once'})).replayed,true);
      assert.equal((await completed([{action:'read',frame_id:frame.frame_id,selector:'#changes'}]))[0].text,'1');
      for(const [step,code] of [
        [{action:'upload',ref:refs['#file'],files:[file,second]},'invalid_form'],
        [{action:'upload',ref:refs['#text'],files:[file]},'not_file_input'],
        [{action:'upload',ref:refs['#file'],files:[path.join(tmp,'absent')]},'file_not_found']]) {
        const result=await run([step],true);assert.equal(result.stop_reason,code,JSON.stringify(result));assert.equal(result.error.outcome_unknown,false);
      }
      await completed([{action:'upload',frame_id:frame.frame_id,selector:'#hidden-file',files:[file,second],expect:{selector:'#uploaded',frame_id:frame.frame_id,text_equals:'actual upload bytes 中文|second file'}}],true);
    });
    await t.test('scope routing handles nested and same-site frames',async()=>{
      await completed([{action:'click',scope:[{frame:'#cross'},{frame:'#nested'}],selector:'#nested-button',method:'native',expect:{scope:[{frame:'#cross'},{frame:'#nested'}],selector:'#nested-button',text_equals:'nested clicked'}}],true);
      await completed([{action:'click',scope:[{frame:'#same'}],selector:'#same-button',method:'native',expect:{scope:[{frame:'#same'}],selector:'#same-button',text_equals:'same clicked'}}],true);
    });
    await t.test('a parent overlay prevents frame input before dispatch',async()=>{
      await completed([{action:'click',selector:'#overlay'}],true);
      const blocked=await run([{action:'hover',ref:refs['#hover']}],true);
      assert.equal(blocked.stop_reason,'target_obscured',JSON.stringify(blocked));assert.equal(blocked.error.outcome_unknown,false);
      await completed([{action:'click',selector:'#uncover'}],true);
    });
    if(evidenceDir){const [shot]=await completed([{action:'screenshot'}]);await fs.copyFile(shot.file,path.join(evidenceDir,'after.png'));}
    await t.test('replacement, navigation and removal never retarget old refs',async()=>{
      await completed([{action:'click',ref:refs['#replace']}],true);
      assert.equal((await run([{action:'type',ref:refs['#text'],text:'must not write'}],true)).stop_reason,'stale_ref');
      await completed([{action:'click',selector:'#reload'}],true);
      await completed([{action:'wait_for',scope:[{frame:'#cross'}],selector:'#hover',timeout_ms:5000}]);
      const navigated=await run([{action:'hover',ref:refs['#hover']}],true);
      assert.equal(navigated.stop_reason,'stale_ref',JSON.stringify(navigated));
      await completed([{action:'click',selector:'#remove'}],true);
      const removed=await run([{action:'locate',ref:refs['#hover']}]);assert.equal(removed.status,'failed');
    });
  } finally {
    try {
      if(session){
        evidence.closed=await requestLive(session,'close',{out});
        assert.equal(evidence.closed.status,'closed',JSON.stringify(evidence.closed));
        assert.equal(evidence.closed.cleanup?.owned_page_closed,true);
      }
    } finally {
      try {
        evidence.finished_at=new Date().toISOString();
        if(evidenceDir)await fs.writeFile(path.join(evidenceDir,'receipt.json'),JSON.stringify(evidence,null,2)+'\n');
      } finally {
        fixture.closeAllConnections();await new Promise(resolve=>fixture.close(resolve));
        for(const [key,old] of [['LUZ_CRAWL_STATE',previous.state],['LUZ_CRAWL_PROFILES',previous.profiles]])if(old===undefined)delete process.env[key];else process.env[key]=old;
        assert.equal(path.dirname(runtimeRoot),path.join(os.homedir(),'.luz-crawl','live'));
        await fs.rm(runtimeRoot,{recursive:true,force:true,maxRetries:5,retryDelay:100});
        await fs.rm(tmp,{recursive:true,force:true,maxRetries:10,retryDelay:200});
      }
    }
  }
});
