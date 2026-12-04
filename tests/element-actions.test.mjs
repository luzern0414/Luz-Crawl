import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openTestBrowser, edgeAvailable } from './edge-page.mjs';
import { domOperation, BrowserOperations } from '../lib/browser-operations.mjs';
import { validateActions } from '../lib/browser-actions.mjs';
import { testPolicy } from './helpers.mjs';
import { uploadFiles, dragElements } from '../lib/element-actions.mjs';

test('element references and gestures share strict authorization and target validation', () => {
  const ref = '@e0123456789ab-1';
  validateActions([{action:'frames'}, {action:'read',frame_id:'frame-one'}, {action:'locate',ref}]);
  for (const step of [{action:'hover',ref}, {action:'drag',ref,to:{ref}}, {action:'upload',ref,files:['fixture.txt']}]) {
    assert.throws(() => validateActions([step]), {code:'authorization_required'});
    validateActions([step],true);
  }
  for (const step of [{action:'click',ref,selector:'#other'}, {action:'click',ref:'invented'},
    {action:'drag',ref,to:{selector:'#x',ref}}, {action:'upload',ref,files:[]}, {action:'read',frame_id:''}]) {
    assert.throws(() => validateActions([step],true), {code:'invalid_action'});
  }
});

test('refs preserve surviving nodes and never retarget replacements or a new document', {skip:!edgeAvailable}, async () => {
  const browser = await openTestBrowser();
  try {
    const page = await browser.newPage();
    await page.setContent('<button id="old">Same</button><button>Same</button>');
    const first = await page.evaluate(domOperation,{action:'read'});
    const ref = first.controls[0].ref;
    assert.match(ref,/^@e[0-9a-f]{12}-\d+$/);
    await page.evaluate('document.querySelector("#old").textContent="Changed"');
    assert.equal((await page.evaluate(domOperation,{action:'read'})).controls[0].ref,ref);
    assert.equal((await page.evaluate(domOperation,{action:'locate',ref})).targets[0].label,'Changed');
    await page.evaluate('document.querySelector("#old").outerHTML="<button id=old>Changed</button>"');
    assert.equal((await page.evaluate(domOperation,{action:'click',ref})).error.code,'stale_ref');
    await page.setContent('<button id="old">Changed</button>');
    assert.equal((await page.evaluate(domOperation,{action:'click',ref})).error.code,'stale_ref');
  } finally { await browser.close(); }
});

test('uploads reject missing local files before any browser side effect', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(),'luz-upload-validation-'));
  let calls = 0;
  try {
    const operations = new BrowserOperations({evaluate:async()=>{calls++;}},testPolicy(directory),'https://example.com/');
    await assert.rejects(()=>operations.dom({action:'upload',selector:'#file',files:[path.join(directory,'missing')]}),{code:'file_not_found'});
    assert.equal(calls,0);
  } finally { await fs.rm(directory,{recursive:true,force:true}); }
});

test('an uncertain upload is dispatched once and releases its remote handle', async () => {
  let uploads=0,releases=0;
  const ops={url:'https://example.com/',browserCalls:0,policy:{run:async(_kind,_url,fn)=>fn()},
    rawDom:async()=>({target:{ref:'@e0123456789ab-1'}}),nodeHandle:async()=>({objectId:'input'}),
    releaseHandle:async()=>{releases++;},page:{cdp:async(method)=>{assert.equal(method,'DOM.setFileInputFiles');uploads++;throw new Error('response lost');}}};
  await assert.rejects(()=>uploadFiles(ops,{selector:'#file'},[{path:'fixture.txt',name:'fixture.txt',size:4}]),error=>error.code==='write_outcome_unknown' && error.outcome_unknown && !error.retryable);
  assert.equal(uploads,1);assert.equal(releases,1);
});

test('an interrupted pointer drag only releases the held button and never replays the gesture', async () => {
  const events=[];
  const ops={url:'https://example.com/',browserCalls:0,policy:{run:async(_kind,_url,fn)=>fn()},
    rawDom:async step=>({url:'https://example.com/',point:{x:step.selector==='#from'?10:90,y:20},target:{ref:step.selector==='#from'?'@e0123456789ab-1':'@e0123456789ab-2'}}),
    page:{cdp:async(_method,params)=>{events.push(params.type);if(events.length===3)throw new Error('response lost');}}};
  await assert.rejects(()=>dragElements(ops,{action:'drag',selector:'#from',to:{selector:'#to'}}),error=>error.code==='write_outcome_unknown' && !error.retryable);
  assert.deepEqual(events,['mouseMoved','mousePressed','mouseMoved','mouseReleased']);
});

test('native input refuses an unstable target before sending input', async () => {
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'luz-unstable-'));
  let observations=0,inputs=0;
  try {
    const ops=new BrowserOperations({evaluate:async()=>({ok:true,url:'https://example.com/',point:{x:++observations,y:10},target:{ref:'@e0123456789ab-1'}}),cdp:async()=>{inputs++;}},testPolicy(directory),'https://example.com/');
    await assert.rejects(()=>ops.dom({action:'hover',selector:'#animated'}),{code:'target_unstable'});
    assert.equal(inputs,0);
  } finally {await fs.rm(directory,{recursive:true,force:true});}
});
