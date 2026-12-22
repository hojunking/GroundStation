import {randomUUID} from 'node:crypto';
import {lstatSync,mkdirSync,readFileSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';

// Serialize only the lock file operations. The OS releases this guard on exit.
function guarded(file,action) {
  const guard=path.join(path.dirname(file),'.lock-guard.sqlite');
  try {if(!lstatSync(guard).isFile())throw Error('잠금 조정 파일 확인 필요');}
  catch(e){if(e.code!=='ENOENT')throw e;}
  const db=new DatabaseSync(guard,{timeout:0});
  try {db.exec('BEGIN IMMEDIATE');return action();}
  finally {db.close();}
}

function inspect(file,probe=process.kill) {
  let stat;
  try {stat=lstatSync(file);}
  catch(e){if(e.code==='ENOENT')return null;throw e;}
  const info={path:file,createdAt:stat.birthtime.toISOString()};
  if(!stat.isFile())return info;
  let record;
  try {record=JSON.parse(readFileSync(file,'utf8'));}
  catch(e){if(!(e instanceof SyntaxError))throw e;}
  const {pid,at,token}=record ?? {};
  const valid=Number.isSafeInteger(pid) && pid>0;
  const start=valid && Number.isFinite(Date.parse(at))?Math.min(Date.parse(at),stat.mtimeMs):stat.mtimeMs;
  let stale=Date.now()-start>(valid?600000:30000);
  if(valid && !stale) {
    try {probe(pid,0);} catch(e){stale=e.code==='ESRCH';}
  }
  return {...info,stale,token};
}

export function lockInfo(file,probe) {
  const info=inspect(file,probe);
  return info && !info.stale?{path:file,createdAt:info.createdAt}:null;
}

async function attempt(file,retries,action) {
  for(let i=0;;i++) {
    try {return guarded(file,action);}
    catch(e) {
      const busy=e.errcode===5 || e.code==='EEXIST';
      if(!busy || i>=retries) {
        console.error('잠금 처리 실패',path.basename(file),e.code ?? e.message);
        if(busy)e.code='EEXIST';
        throw e;
      }
      await delay(30);
    }
  }
}

export async function acquire(file,retries=100) {
  mkdirSync(path.dirname(file),{recursive:true});
  const token=randomUUID();
  await attempt(file,retries,()=>{
    const old=inspect(file);
    if(old?.stale) {
      unlinkSync(file);
      console.warn('남은 잠금 회수',path.basename(file),old.createdAt);
    }
    writeFileSync(file,JSON.stringify({pid:process.pid,at:new Date().toISOString(),token}),{flag:'wx'});
  });
  return {close:()=>attempt(file,100,()=>{
    if(inspect(file)?.token===token)unlinkSync(file);
  })};
}
