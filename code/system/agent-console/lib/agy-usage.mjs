import {access, readFile, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';

const usageArgs=['usage','--json'];
const limits={timeout:20000,maxBuffer:1048576};

// Entry point for the Node process on the temporary desktop. Never relay stderr.
export async function desktopUsage(exe) {
  try {
    const {run}=await import('./sources.mjs');
    process.stdout.write(await run(exe,usageArgs,limits));
  } catch(e) {
    process.stdout.write('ERROR:'+String(e.code ?? e.name ?? 'Error'));
  }
}

async function queryUsage(exe,run,allowed) {
  if(process.platform!=='win32')return run(exe,usageArgs,limits);
  const shell=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  // Fixed command text only. Keep paths out of PowerShell syntax and leave policy unchanged.
  const script=await readFile(new URL('../tools/agy-desktop.ps1',import.meta.url),'utf8');
  if(!allowed())return null;
  const stdout=await run(shell,['-NoProfile','-NonInteractive','-Command',script],{
    timeout:30000,maxBuffer:limits.maxBuffer,
    env:{...process.env,GS_NODE_EXE:process.execPath,GS_AGY_EXE:exe},
  });
  const failure=/^ERROR:([\w-]{1,64})$/.exec(stdout);
  if(failure)throw Object.assign(new Error(),{code:failure[1]});
  return stdout;
}

function usageGroups(stdout) {
  const {status,command}=JSON.parse(stdout);
  if(status!=='SUCCESS' || command?.name!=='usage' || !Array.isArray(command.data?.groups)) return null;
  const groups=[];
  for(const group of command.data.groups) {
    if(typeof group?.name!=='string' || !Array.isArray(group.buckets)) return null;
    const buckets=[];
    for(const bucket of group.buckets) {
      if(typeof bucket?.id!=='string' || typeof bucket.window!=='string' ||
          !Number.isFinite(bucket.remaining_fraction) ||
          (bucket.reset_time!=null && typeof bucket.reset_time!=='string')) return null;
      const {id,window,remaining_fraction,reset_time}=bucket;
      const entry={id,window,remaining_fraction};
      if(reset_time!=null) entry.reset_time=reset_time;
      buckets.push(entry);
    }
    groups.push({name:group.name,buckets});
  }
  return groups;
}

export async function refreshAgyUsage({exe,file,everyMs,now=Date.now(),run,allowed=()=>true,query=queryUsage}) {
  let ran=false;
  try {
    try {
      const previous=JSON.parse(await readFile(file,'utf8'));
      const age=now-Date.parse(previous?.observed_at);
      if(age>=0 && age<everyMs) return {ran,ok:true};
    } catch(e) {
      if(e.code!=='ENOENT' && !(e instanceof SyntaxError)) throw e;
    }
    try { await access(exe); }
    catch(e) {
      if(e.code==='ENOENT') return {ran,ok:false,reason:'agy 없음'};
      throw e;
    }
    if(!allowed())return {ran:false,ok:true};
    ran=true;
    const stdout=await query(exe,run,allowed);
    if(stdout===null)return {ran:false,ok:true};
    let groups;
    try { groups=usageGroups(stdout); }
    catch { return {ran,ok:false,reason:'형식'}; }
    if(!groups) return {ran,ok:false,reason:'형식'};
    const tmp=file+'.'+process.pid+'.tmp';
    try {
      await writeFile(tmp,JSON.stringify({schema:1,observed_at:new Date(now).toISOString(),groups}));
      await rename(tmp,file);
    } catch(e) {
      await rm(tmp,{force:true});
      throw e;
    }
    return {ran,ok:true};
  } catch(e) { return {ran,ok:false,reason:String(e?.code ?? e?.name ?? 'Error')}; }
}

export async function readAgyQuota(file,now=Date.now(),everyMs=0) {
  let snapshot;
  try { snapshot=JSON.parse(await readFile(file,'utf8')); }
  catch(e) { if(e.code==='ENOENT') return null; throw e; }
  const result={observed_at:snapshot.observed_at,every_ms:everyMs};
  for(const group of snapshot.groups) for(const bucket of group.buckets) {
    if(!bucket.id.startsWith('gemini-')) continue;
    const key=bucket.window==='weekly'?'seven_day':bucket.window==='5h'?'five_hour':null;
    const fraction=bucket.remaining_fraction;
    if(!key || !Number.isFinite(fraction) || fraction<0 || fraction>1) continue;
    const reset=Date.parse(bucket.reset_time),future=reset>now;
    if(reset>0 && !future) {
      if(key==='seven_day')result.expired_reset_at=bucket.reset_time;
      continue;
    }
    if(!future && fraction!==1) continue;
    result[key]={used_percentage:Math.round((1-fraction)*1000)/10,resets_at:future?bucket.reset_time:null};
  }
  return result;
}
