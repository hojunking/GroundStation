import {spawn} from 'node:child_process';
import {readdir} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';

async function codexPath() {
  const dir=path.join(homedir(),'.vscode','extensions');
  const versions=(await readdir(dir,{withFileTypes:true})).filter(d=>d.isDirectory() && /^openai\.chatgpt-[\d.]+-win32-x64$/i.test(d.name));
  const latest=versions.map(d=>d.name).sort((a,b)=>a.localeCompare(b,'en',{numeric:true})).at(-1);
  if(!latest)throw Error('Codex VS Code 확장 확인 필요');
  return path.join(dir,latest,'bin','windows-x86_64','codex.exe');
}

export function weeklyQuota(result,at) {
  const limits=result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  const week=[limits?.primary,limits?.secondary].find(w=>w?.windowDurationMins===10080);
  const used=week?.usedPercent,reset=week?.resetsAt*1000;
  if((limits?.limitId && limits.limitId!=='codex') || !Number.isFinite(used) || used<0 || used>100 ||
      !Number.isSafeInteger(week?.resetsAt) || !(reset>at && reset<=at+8*86400000))
    throw Error('Codex 주간 한도 응답 확인 필요');
  return {used,windowMinutes:10080,reset:new Date(reset).toISOString(),observed:new Date(at).toISOString(),source:'app-server'};
}

// Only the weekly numbers leave this client. Never relay stdout, stderr or RPC error bodies.
export async function readCodexQuota({exe,launch=spawn,now=Date.now,timeout=15000}={}) {
  exe ??=await codexPath();
  return new Promise((resolve,reject)=>{
    const child=launch(exe,['app-server'],{windowsHide:true,stdio:['pipe','pipe','ignore']});
    let buffer='',initialized=false,done=false;
    const timer=setTimeout(()=>finish(Error('Codex 한도 조회 시간 초과')),timeout);
    function finish(error,value) {
      if(done)return;
      done=true;
      clearTimeout(timer);
      child.stdin.end();
      if(error)child.kill();
      else {
        const stop=setTimeout(()=>child.kill(),1500).unref();
        child.once('close',()=>clearTimeout(stop));
      }
      if(error)reject(error);
      else resolve(value);
    }
    const failed=()=>finish(Error('Codex 한도 조회 실패'));
    child.once('error',failed);
    child.once('close',failed);
    child.stdin.on('error',failed);
    child.stdout.on('error',failed);
    const send=request=>child.stdin.write(JSON.stringify(request)+'\n');
    child.stdout.setEncoding('utf8').on('data',chunk=>{
      if(done)return;
      buffer+=chunk;
      if(buffer.length>1024*1024)return failed();
      const lines=buffer.split('\n');
      buffer=lines.pop();
      for(const line of lines) {
        if(!line.trim())continue;
        let msg;
        try {msg=JSON.parse(line);}catch{return failed();}
        if(msg?.id!==(initialized?2:1) || msg.method)continue;
        if(!msg.result || msg.error)return failed();
        if(!initialized) {
          initialized=true;
          send({method:'initialized'});
          send({id:2,method:'account/rateLimits/read',params:{}});
        } else {
          try {return finish(null,weeklyQuota(msg.result,now()));}
          catch(error){return finish(error);}
        }
      }
    });
    send({id:1,method:'initialize',params:{clientInfo:{name:'ground_station',title:'Ground Station',version:'1.0.0'}}});
  });
}

// Keep the observation separate from the external quota file, including across config reloads.
export function codexChecks(read=readCodexQuota,now=Date.now) {
  let latest,pending,lastAttempt=-Infinity;
  function wrap(load) {
    return async force=>{
      let file;
      try {file=await load(force);}
      catch(error){if(!latest)throw error;}
      const at=Date.parse(file?.observed || file?.modified);
      return latest && !(at<=now() && at>=Date.parse(latest.observed))?latest:file;
    };
  }
  function check(interval,collect,manual=false) {
    if(pending)return pending;
    const at=now();
    if(!manual && !(interval>0 && at-lastAttempt>=interval))return;
    lastAttempt=at;
    pending=(async()=>{
      try {
        const result=await read();
        await collect(()=>{latest=result;});
        return true;
      } catch {
        console.error('Codex 주간 한도 조회 실패');
        return false;
      }
    })().finally(()=>{pending=null;});
    return pending;
  }
  return {wrap,check};
}
