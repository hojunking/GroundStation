import {existsSync,readFileSync} from 'node:fs';
import path from 'node:path';
import {ledgerFilename,ledgerSummary,teamTracker} from './token-ledger.mjs';
import {Worker} from 'node:worker_threads';
import {tokenReport} from './token-usage.mjs';

export const meterFilename='token-meter.sqlite';

export const meterSlots=['token-meter-a.sqlite','token-meter-b.sqlite'];
export const meterPointer='token-meter-current.json', meterSnapshot='token-meter-last.json';

function readJson(file) {
  try {return JSON.parse(readFileSync(file,'utf8'));}
  catch(e) {if (e.code!=='ENOENT' && !(e instanceof SyntaxError)) throw e;}
}
export function currentMeterFile(dir) {
  const name=readJson(path.join(dir,meterPointer))?.file;
  if (meterSlots.includes(name) && existsSync(path.join(dir,name))) return path.join(dir,name);
  return path.join(dir,meterFilename);
}
function lastSnapshot(dir) {
  const saved=readJson(path.join(dir,meterSnapshot));
  const age=Date.now()-Date.parse(saved?.savedAt);
  if (saved?.format===1 && age>=0 && age<=86400000 && Number.isFinite(saved.raw?.asOf) && !saved.raw.pending) return saved.raw;
}

export function tokenMeter(paths,file,ttl=60,claudeAnchor,{
  localDrives,budget=1450,adaptive=false,reuse=true,now=Date.now,schedule=setTimeout,cancel=clearTimeout,
  createWorker=()=>new Worker(new URL('./token-scan.mjs',import.meta.url),{execArgv:[]})
}={}) {
  let worker,raw,error,registry,report,stopped=false,initialMs,first=true,version=0,lastRead=-1,rosterRev;
  const scan={reuse,localDrives,paths:{workspace:paths.workspace,projects:paths.projects,sessions:paths.sessions,archived:paths.archived,
    geminiBrain:paths.geminiBrain,claudeLimits:paths.claudeLimits,quota:paths.quota},file,ledgerFile:path.join(path.dirname(file),ledgerFilename),claudeAnchor,ttl,budget};
  const track=teamTracker(scan.ledgerFile);
  let completed=lastSnapshot(path.dirname(file)),fromSnapshot=!!completed,rebuild;
  raw=completed;
  let stale=completed && {reason:'restart',asOf:completed.asOf};
  let started=null,canAssign=false,lastStart=-Infinity,lastSnapshotAt=-Infinity,timer,flight;
  let confirmed=false,lastPins;
  const probes=new Map(),counts={regular:0,supplemental:0,skipped:0};
  const busyPeriod=60000,idlePeriod=300000;
  const period=()=>!adaptive || rebuild || raw?.pending || error || now()-lastSnapshotAt<=30000 ? busyPeriod : idlePeriod;
  function arm(){
    if(!adaptive || stopped || flight)return;
    cancel(timer);
    timer=schedule(due,Math.max(0,lastStart+period()-now()));
    timer?.unref?.();
  }
  function done(){
    flight?.resolve();
    flight=null;started=null;
    arm();
  }
  function startWorker() {
    worker=createWorker();
    worker.on('message',value=>{
      if(stopped)return;
      if(value.probe){
        probes.get(value.probe)?.resolve(value.changed);
        probes.delete(value.probe);
        return;
      }
      const elapsed=Math.round(performance.now()-started);
      try {
        if(value.unchanged){counts.skipped++;confirmed=true;return;}
        version++;
        if(value.error){error=value.error;return;}
        error=null;report=null;rebuild=value.rebuild;
        if(rebuild) {
          raw=completed;
          stale=raw && {reason:'rebuild',asOf:raw.asOf,since:rebuild.startedAt};
          return;
        }
        raw=value;stale=undefined;
        if(!raw.pending){completed=raw;fromSnapshot=false;}
        if(first){initialMs=elapsed;first=false;}
        raw.elapsedMs=elapsed;
      } finally {done();}
    });
    worker.once('error',()=>{version++;error='토큰 계측 작업을 읽지 못함';});
    worker.once('exit',()=>{
      worker=null;
      for(const p of probes.values())p.resolve(false);
      probes.clear();
      if(flight && !stopped && !error){version++;error='토큰 계측 작업 종료';}
      done();
    });
  }
  function update(kind='regular'){
    if(stopped || flight)return flight?.promise;
    if(adaptive)cancel(timer);
    if(!worker)startWorker();
    lastStart=now();
    started=performance.now();
    counts[kind]++;
    flight=Promise.withResolvers();
    worker.postMessage(scan);
    return flight?.promise;
  }
  function due(){
    if(now()-lastStart>=period())return update();
    arm();
    return flight?.promise;
  }
  async function supplement(provider){
    if(stopped || flight || !worker || now()-lastStart<busyPeriod)return flight?.promise;
    if(now()-lastStart>=period())return update();
    if(!probes.has(provider)){
      probes.set(provider,Promise.withResolvers());
      worker.postMessage({probe:provider,paths:scan.paths});
    }
    const changed=await probes.get(provider).promise;
    if(changed && now()-lastStart>=busyPeriod)return update('supplemental');
    return flight?.promise;
  }
  update();
  // Standalone tools without a snapshot consumer keep their fixed cadence.
  if(!adaptive)timer=setInterval(()=>update(),busyPeriod).unref();
  return {
    touch(){lastSnapshotAt=now();return due();},due,supplement,stats:()=>({...counts}),
    changed(teams){return confirmed || version!==lastRead || (raw && (teams?.rev!==rosterRev || (!!teams?.ok && !teams.partial)!==canAssign));},
    read(source){
      const rosterChanged=source?.rev===undefined?source?.data!==registry:source.rev!==rosterRev;
      const retryPins=confirmed;
      confirmed=false;lastRead=version;rosterRev=source?.rev;
      if(error)throw Error(error);
      const teams=source?.ok && source.data;
      if(!raw && rebuild)return {loading:true,rebuild};
      if(!raw || !teams){
        canAssign=false;
        return {loading:true,weeks:raw?.weeks,quota:raw?.quota ?? null,stops:raw?.stops ?? []};
      }
      const healthy=!!source.ok && !source.partial;
      const rematch=!report || rosterChanged || canAssign!==healthy;
      if(rematch || retryPins) {
        canAssign=healthy;
        try {
          const eligible=healthy && !teams.incomplete && !teams.errors?.length && !raw.pending && !stale;
          const pins=track(raw,eligible?teams:null,now());
          const pinKey=pins && JSON.stringify([...pins]);
          if(!rematch && pinKey===lastPins)return report;
          lastPins=pinKey;
          report={...tokenReport(raw,teams,raw.asOf,pins),weeks:raw.weeks,ledger:ledgerSummary(raw.ledger ?? [],teams,raw.asOf,pins),asOf:raw.asOf,initialMs,elapsedMs:raw.elapsedMs,
            bytes:raw.bytes,files:raw.files,pending:raw.pending,ttl,...(stale && {stale})};
        } catch(e) {
          if(!fromSnapshot || raw!==completed)throw e;
          raw=completed=stale=undefined;fromSnapshot=false;
          return rebuild?{loading:true,rebuild}:{loading:true};
        }
        registry=teams;
      }
      return report;
    },close(){
      stopped=true;
      if(adaptive)cancel(timer);else clearInterval(timer);
      return worker?.terminate();
    }};
}
