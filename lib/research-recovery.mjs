import fs from 'node:fs/promises';
import path from 'node:path';

export function processAlive(pid) {
  if(!Number.isSafeInteger(pid) || pid<=0)return false;
  try {process.kill(pid,0);return true;} catch(error) {return error.code!=='ESRCH';}
}

// PID existence is conservative: reused PIDs and unknown owners remain protected.
export async function reclaimResearchLock(file,{json=false}={}) {
  let bytes;
  try {bytes=await fs.readFile(file,'utf8');} catch(error) {if(error.code==='ENOENT')return null;throw error;}
  if((await fs.lstat(file)).isSymbolicLink())throw new Error('Cannot recover a symlink lock.');
  const pid=json?JSON.parse(bytes).pid:Number(bytes.trim());
  if(!Number.isSafeInteger(pid) || pid<=0)throw new Error('Lock owner is unknown; recovery cannot verify that it exited.');
  if(processAlive(pid))throw new Error(`Research lock owner is still running: ${pid}.`);
  if(await fs.readFile(file,'utf8')!==bytes)throw new Error('Research lock changed during recovery.');
  await fs.unlink(file);
  return pid;
}

export async function withResearchRecovery(directory,action) {
  await fs.mkdir(directory,{recursive:true});
  const file=path.join(directory,'.recovery.lock');
  let handle;
  try {handle=await fs.open(file,'wx');}
  catch(error) {
    if(error.code!=='EEXIST')throw error;
    await reclaimResearchLock(file);
    handle=await fs.open(file,'wx');
  }
  try {await handle.writeFile(String(process.pid));return await action();}
  finally {await handle.close();await fs.unlink(file);}
}
