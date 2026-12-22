import {readFile} from 'node:fs/promises';
import path from 'node:path';

const valid=n=>Number.isFinite(n) && n>=0;
function project(raw){
  const processes=[];
  for(const p of raw.processes ?? []){
    if(typeof p?.name!=='string' || !p.name || /[\\/\x00-\x1f]/.test(p.name) ||
       !valid(p.privateMB) || !valid(p.workingSetMB)) continue;
    processes.push({name:p.name.replace(/\.exe$/i,''),privateMB:p.privateMB,workingSetMB:p.workingSetMB,
      cpuSec:valid(p.cpuSec)?p.cpuSec:null});
  }
  return {processes,...(valid(raw.consolePrivateMB) && {consolePrivateMB:raw.consolePrivateMB}),commitPct:valid(raw.commitPct)?raw.commitPct:null,
    batteryPct:valid(raw.batteryPct) && raw.batteryPct<=100?raw.batteryPct:null,
    onAC:typeof raw.onAC==='boolean'?raw.onAC:null};
}

export function sampleHostMemory(run,{platform=process.platform,read=readFile,linuxSample=async()=>({})}={}){
  if(platform==='win32') return {
    roots:['C:\\','D:\\'],
    async detail(){
      const exe=path.join(process.env.SystemRoot || 'C:\\Windows','System32/WindowsPowerShell/v1.0/powershell.exe');
      const script=await read(new URL('./host-memory.ps1',import.meta.url),'utf8');
      const json=await run(exe,['-NoProfile','-NonInteractive','-Command',`$ConsoleProcessId=${process.pid}\n${script}`],{windowsHide:true,timeout:10000});
      return project(JSON.parse(json));
    }
  };
  if(platform==='linux') return {
    roots:['/'],
    async detail(){
      const text=await read('/proc/meminfo','utf8');
      const used=Number(/^Committed_AS:\s+(\d+)/m.exec(text)?.[1]);
      const limit=Number(/^CommitLimit:\s+(\d+)/m.exec(text)?.[1]);
      // Only accept pre-projected process and power fields. Never scan PID directories.
      return project({...await linuxSample(),commitPct:limit>0?100*used/limit:null});
    }
  };
  return {roots:[],detail:async()=>project({})};
}
