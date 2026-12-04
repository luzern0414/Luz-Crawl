import fs from 'node:fs/promises';
import path from 'node:path';
import { OperationError } from './failure.mjs';

const routes = new WeakMap();
export function rememberTargets(page,value,step) {
  let refs=routes.get(page);if(!refs){refs=new Map();routes.set(page,refs);}
  const visit=item=>{
    if(!item || typeof item!=='object')return;
    if(item.ref){refs.set(item.ref,{frame_id:step.frame_id,scope:item.scope || step.scope});if(step.frame_id)item.frame_id=step.frame_id;}
    for(const child of Object.values(item))if(typeof child==='object')visit(child);
  };
  visit(value);
  // Old refs still fail in the page. Bound the routing cache for long sessions.
  while(refs.size>10000)refs.delete(refs.keys().next().value);
}

export async function routeTarget(ops,original) {
  const step={...original};
  const saved=step.ref && routes.get(ops.page)?.get(step.ref);
  if(saved) {
    if(step.frame_id!==undefined && step.frame_id!==saved.frame_id)throw new OperationError('stale_ref','The ref belongs to another frame.');
    step.frame_id ??= saved.frame_id;
    step.scope ??= saved.scope;
  }
  if(!(step.scope || []).some(s=>s.frame))return step;
  let scope=[],frame=step.frame_id;
  for(const entry of step.scope) {
    if(entry.shadow){scope.push(entry);continue;}
    const target={...(entry.frame.startsWith('@')?{ref:entry.frame}:{selector:entry.frame}),frame_id:frame,scope};
    const found=await ops.rawDom({...target,action:'locate',limit:2});
    if(found.matches!==1 || !['IFRAME','FRAME'].includes(found.targets[0].tag))throw new OperationError('invalid_target','Frame scope must identify one iframe.');
    const handle=await ops.nodeHandle({...target,ref:found.targets[0].ref,selector:undefined});
    try {
      const {node}=await ops.protocol('DOM.describeNode',{objectId:handle.objectId},frame);
      if(!node?.frameId)throw new OperationError('frame_unavailable','The iframe has no active document.');
      frame=node.frameId;scope=[];
    } finally {await ops.releaseHandle(handle,target.frame_id);}
  }
  return {...step,frame_id:frame,scope};
}

export async function localFiles(files) {
  const result=[];
  for(const file of files || []) {
    const absolute=path.resolve(file);
    let stat;
    try {stat=await fs.stat(absolute);}catch(error){throw new OperationError('file_not_found',`Upload file does not exist: ${file}`,{cause:error});}
    if(!stat.isFile())throw new OperationError('invalid_file','Upload paths must be regular files.');
    result.push({path:absolute,name:path.basename(absolute),size:stat.size});
  }
  return result;
}

const center=quad=>({x:(quad[0]+quad[2]+quad[4]+quad[6])/4,y:(quad[1]+quad[3]+quad[5]+quad[7])/4});
const mapPoint=(quad,point,width,height)=>({x:quad[0]+point.x/width*(quad[2]-quad[0])+point.y/height*(quad[6]-quad[0]),y:quad[1]+point.x/width*(quad[3]-quad[1])+point.y/height*(quad[7]-quad[1])});
async function receiverAt(ops,point,frame) {
  const metrics=await ops.protocol('Page.getLayoutMetrics',{},frame);
  const viewport=metrics.cssVisualViewport || metrics.visualViewport;
  return ops.protocol('DOM.getNodeForLocation',{x:Math.round(point.x+(viewport?.pageX || 0)),y:Math.round(point.y+(viewport?.pageY || 0)),includeUserAgentShadowDOM:true},frame);
}

// Keep the task's background renderer responsive without selecting a user tab.
// Scope emulation to this gesture and restore it even if input fails.
export async function withInputFocus(ops,frame,gesture) {
  if(typeof ops.page.evaluateHandle!=='function')return gesture();
  const enabled=[];
  try {
    for(const target of frame?[undefined,frame]:[undefined]) {
      enabled.push(target);ops.browserCalls++;
      await ops.page.cdp('Emulation.setFocusEmulationEnabled',{enabled:true},target);
    }
    return await gesture();
  } finally {
    for(const target of enabled.reverse()){ops.browserCalls++;await ops.page.cdp('Emulation.setFocusEmulationEnabled',{enabled:false},target).catch(()=>{});}
  }
}

export async function nativePoint(ops,step,{scroll=true}={}) {
  const prepare={...step,action:'native_prepare',kind:step.action,method:undefined,scroll_target:scroll};
  const first=await ops.rawDom(prepare),current=await ops.rawDom(prepare);
  if(JSON.stringify(first.point)!==JSON.stringify(current.point) || first.target.ref!==current.target.ref || first.url!==current.url)throw new OperationError('target_unstable','Target changed between observations; inspect again.');
  if(typeof ops.page.evaluateHandle!=='function') {
    if(step.frame_id)throw new OperationError('scope_unsupported','This adapter cannot place native input inside a frame.');
    return current;
  }
  const handle=await ops.nodeHandle({ref:current.target.ref,scope:step.scope,frame_id:step.frame_id});
  try {
    const {quads}=await ops.protocol('DOM.getContentQuads',{objectId:handle.objectId},step.frame_id);
    if(!quads?.length)throw new OperationError('target_not_found','The browser reports no visible target box.');
    let point=center(quads[0]),frame=step.frame_id;
    const inputPoint={x:Math.round(point.x),y:Math.round(point.y)};
    const owners=new Set();
    if(frame) {
      const frames=await ops.frameList();
      for(let depth=0;depth<8;depth++) {
        const tree=await ops.protocol('Page.getFrameTree',{},frame);
        const dispatchRoot=tree.frameTree.frame.id;
        const parent=frames.find(f=>f.frame_id===dispatchRoot)?.parent_frame_id;
        if(!parent)break;
        const owner=await ops.protocol('DOM.getFrameOwner',{frameId:dispatchRoot},parent);
        owners.add(owner.backendNodeId);
        const {model}=await ops.protocol('DOM.getBoxModel',{backendNodeId:owner.backendNodeId},parent);
        const metrics=await ops.protocol('Page.getLayoutMetrics',{},frame);
        const viewport=metrics.cssLayoutViewport || metrics.layoutViewport;
        if(!model?.content || !viewport?.clientWidth || !viewport.clientHeight)throw new OperationError('frame_unavailable','Cannot place the frame in its parent viewport.');
        point=mapPoint(model.content,point,viewport.clientWidth,viewport.clientHeight);
        const parentHit=await receiverAt(ops,point,parent);
        if(parentHit.frameId!==dispatchRoot && parentHit.backendNodeId!==owner.backendNodeId)throw new OperationError('target_obscured','A parent frame overlay covers the requested target.');
        frame=parent;
        if(depth===7)throw new OperationError('scope_unsupported','Frame nesting exceeds eight levels.');
      }
      const hit=await receiverAt(ops,point);
      if(hit.frameId!==step.frame_id && !owners.has(hit.backendNodeId))throw new OperationError('target_obscured','Another frame or overlay covers the requested target.');
    }
    return {...current,point:{x:Math.round(point.x),y:Math.round(point.y)},input_point:inputPoint,input_frame_id:step.frame_id};
  } finally {await ops.releaseHandle(handle,step.frame_id);}
}

export async function uploadFiles(ops,step,files) {
  const prepared=await ops.rawDom({...step,action:'upload_prepare'});
  const target={ref:prepared.target.ref,scope:step.scope,frame_id:step.frame_id};
  const handle=await ops.nodeHandle(target);
  let sent=false;
  try {
    await ops.policy.run('interaction',ops.url,async()=>{
      sent=true;ops.browserCalls++;
      await ops.page.cdp('DOM.setFileInputFiles',{objectId:handle.objectId,files:files.map(f=>f.path)},step.frame_id);
    },{idempotent:false,label:'upload'});
    const observed=await ops.rawDom({...target,action:'files_read'});
    if(observed.files.length!==files.length || observed.files.some((file,i)=>file.name!==files[i].name || file.size!==files[i].size))throw new Error('Selected files did not match the requested names and sizes.');
    return {...observed,result:{input_method:'cdp',files_selected:true,event_dispatched:true,effect_verified:false}};
  } catch(error) {
    if(sent)throw new OperationError('write_outcome_unknown','File selection may have taken effect; verify the page before retrying.',{outcome_unknown:true,cause:error});
    throw error;
  } finally {await ops.releaseHandle(handle,step.frame_id);}
}

export async function dragElements(ops,step) {
  const to=await routeTarget(ops,{...step.to,frame_id:step.to.frame_id ?? (!step.to.ref?step.frame_id:undefined),scope:step.to.scope ?? (!step.to.ref?step.scope:undefined)});
  if(to.frame_id!==step.frame_id)throw new OperationError('scope_unsupported','Drag endpoints must belong to the same frame.');
  if(step.mode==='html5') {
    if(to.frame_id!==step.frame_id || JSON.stringify(to.scope || [])!==JSON.stringify(step.scope || []))throw new OperationError('scope_unsupported','HTML5 drag requires source and destination in the same document and scope.');
    await nativePoint(ops,step);await nativePoint(ops,{...to,action:'drag'});
    await nativePoint(ops,step,{scroll:false});
    return ops.rawDom({...step,action:'html5_drag',to});
  }
  // Scroll both ends first, then measure and validate each once in the settled viewport.
  await ops.rawDom({...step,action:'native_prepare',kind:'drag'});
  await ops.rawDom({...to,action:'native_prepare',kind:'drag'});
  const source=await nativePoint(ops,step,{scroll:false}),destination=await nativePoint(ops,{...to,action:'drag'},{scroll:false});
  const fromPoint=source.input_point || source.point,toPoint=destination.input_point || destination.point;
  let sent=false,pressed=false;
  const send=async params=>{sent=true;ops.browserCalls++;return ops.page.cdp('Input.dispatchMouseEvent',params,source.input_frame_id);};
  try {
    await ops.policy.run('interaction',ops.url,()=>withInputFocus(ops,source.input_frame_id,async()=>{
      await send({type:'mouseMoved',...fromPoint});
      pressed=true;await send({type:'mousePressed',...fromPoint,button:'left',buttons:1,clickCount:1});
      for(let i=1;i<=12;i++)await send({type:'mouseMoved',x:fromPoint.x+(toPoint.x-fromPoint.x)*i/12,y:fromPoint.y+(toPoint.y-fromPoint.y)*i/12,button:'left',buttons:1});
      await send({type:'mouseReleased',...toPoint,button:'left',buttons:0,clickCount:1});pressed=false;
    }),{idempotent:false,label:'drag'});
    return {url:ops.url,target:source.target,destination:destination.target,result:{input_method:'native_pointer',event_dispatched:true,effect_verified:false}};
  } catch(error) {
    // Only release the held button. Never replay a failed drag.
    if(pressed)await ops.page.cdp('Input.dispatchMouseEvent',{type:'mouseReleased',...toPoint,button:'left',buttons:0},source.input_frame_id).catch(()=>{});
    if(sent)throw new OperationError('write_outcome_unknown','Drag may have taken effect; inspect before another write.',{outcome_unknown:true,cause:error});
    throw error;
  }
}
