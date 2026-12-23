import {freemem,totalmem,cpus,uptime} from 'node:os';
import {statfs} from 'node:fs/promises';
import {sampleHostMemory} from './host-memory.mjs';
import {monitorEventLoopDelay} from 'node:perf_hooks';

export const memoryDefaults={memoryLowMB:1024,memorySevereMB:512,memoryMinutes:10,memoryStallMinutes:30,memoryStallCount:5,memoryGroupMinutes:5,
  memoryCommitWarnPct:85,memoryCommitBadPct:92,memorySpikeMB:2560};
const minute=60000, MiB=1024**2;

function summarize({processes,...metrics},previous,at,period){
  const totals=new Map();
  let largest=null;
  for(const p of processes){
    if(!largest || p.privateMB>largest.privateMB) largest=p;
    const key=p.name.toLowerCase();
    const g=totals.get(key) ?? {name:p.name,count:0,privateMB:0,workingSetMB:0,cpuSec:0};
    g.count++;
    g.privateMB+=p.privateMB;
    g.workingSetMB+=p.workingSetMB;
    g.cpuSec=g.cpuSec==null || p.cpuSec==null?null:g.cpuSec+p.cpuSec;
    totals.set(key,g);
  }
  const elapsed=at-previous?.at,busy=[];
  const contiguous=Math.abs(elapsed-period)<=10000;
  if(contiguous) for(const [key,g] of totals){
    const old=previous.totals.get(key);
    if(old?.count===g.count && old.cpuSec!=null && g.cpuSec!=null && g.cpuSec>old.cpuSec)
      busy.push({name:g.name,cpuSec:g.cpuSec-old.cpuSec});
  }
  const top=(rows,key)=>rows.sort((a,b)=>b[key]-a[key] || a.name.localeCompare(b.name)).slice(0,5);
  return {baseline:{at,totals},data:{...metrics,largest,groups:top([...totals.values()],'privateMB'),
    groupsAt:largest?at:null,busy:top(busy,'cpuSec'),cpuWindowSec:contiguous?elapsed/1000:null}};
}

function processor(read){
  let last;
  return ()=>{
    const cores=read();
    const current=cores.reduce(({sum,idle},{times:t})=>({
      sum:sum+t.user+t.nice+t.sys+t.irq+t.idle,idle:idle+t.idle
    }),{sum:0,idle:0});
    const prev=last;
    last={...current,count:cores.length};
    if(prev?.count!==cores.length) return null;
    const total=current.sum-prev.sum,idle=current.idle-prev.idle;
    return total>0 && idle>=0 && idle<=total?100*(total-idle)/total:null;
  };
}

// A config reload can replace the collector while its child is still finishing.
let sampling=false;
function details(host,period,maxAge,now,schedule,cancel){
  let timer,closed=false,latest,next,retryFrom,baseline,data,detailAt=null,detailMs=null,detailStatus='waiting';
  function arm(){
    timer=schedule(poll,Math.max(0,next-now()));
    timer.unref?.();
  }
  async function poll(){
    if(closed) return;
    const at=now(),age=at-latest.at;
    const slow=latest.loopMaxMs>=1000;
    const defer=age<0 || age>maxAge() || latest.availMB<512 || (slow && at-retryFrom<=30*minute);
    next=defer?at+10*minute:next+period;
    if(defer || sampling){
      detailStatus='deferred';
      baseline=null;
    } else {
      // A forced probe consumes the retry even if the child fails.
      if(slow)retryFrom=at;
      sampling=true;
      try{
        const raw=await host.detail();
        if(closed) return;
        const result=summarize(raw,baseline,at,period);
        baseline=result.baseline;
        data=result.data;
        detailAt=at;
        retryFrom=at;
        detailMs=now()-at;
        detailStatus='ok';
      }catch{
        baseline=null;
        detailStatus='failed';
      }finally{sampling=false;}
    }
    if(closed) return;
    if(next<=now()) next+=period*(1+Math.floor((now()-next)/period));
    arm();
  }
  return {
    close(){closed=true;cancel(timer);},
    sample(sample){
      latest=sample;
      retryFrom ??= sample.at;
      if(!closed && next===undefined){next=sample.at+90000;arm();}
      const expired=data && (sample.at<detailAt || sample.at-detailAt>10*minute);
      return {detailAt,detailMs,detailStatus:expired?'expired':detailStatus,
        ...(data && !expired ? data : {groups:[],groupsAt:null,busy:[],cpuWindowSec:null,largest:null,commitPct:null,batteryPct:null,onAC:null})};
    }
  };
}

export function pcMemory(cfg,{run,now=Date.now,freemem:free=freemem,totalmem:total=totalmem,
  host=sampleHostMemory(run),schedule=setTimeout,cancel=clearTimeout,cpus:cores=cpus,uptime:up=uptime,statfs:disk=statfs,
  histogram=monitorEventLoopDelay({resolution:20})}) {
  const {issues,intervalMs,slowLog}=cfg;
  const detail=details(host,issues.memoryGroupMinutes*minute,()=>2*intervalMs.memory,now,schedule,cancel);
  const cpu=processor(cores);
  let samples=[],severeSince=null,previousAt=null;
  histogram.enable();
  async function collect() {
    const at=now(), availMB=Math.round(free()/MiB), totalMB=Math.round(total()/MiB);
    const loopMaxMs=histogram.max/1e6;
    histogram.reset();
    samples=samples.filter(sample=>sample.at>=at-issues.memoryStallMinutes*minute);
    samples.push({at,availMB,loopMaxMs});
    const stalls={count:0};
    for (const sample of samples) {
      if (sample.loopMaxMs<slowLog.thresholdMs) continue;
      stalls.count++;
      stalls.maxMs=Math.max(stalls.maxMs ?? 0,sample.loopMaxMs);
      stalls.freeMinMB=Math.min(stalls.freeMinMB ?? Infinity,sample.availMB);
      stalls.freeMaxMB=Math.max(stalls.freeMaxMB ?? 0,sample.availMB);
    }
    // An unobserved period (e.g. PC sleep) cannot establish sustained pressure.
    if (previousAt!==null && (at<previousAt || at-previousAt>2*intervalMs.memory)) severeSince=null;
    severeSince=availMB<issues.memorySevereMB ? severeSince ?? at : null;
    previousAt=at;
    const severe=severeSince!==null && at-severeSince>=issues.memoryMinutes*minute;
    const extra=detail.sample({at,availMB,loopMaxMs});
    const drives=await Promise.all(host.roots.map(async root=>{
      try{
        const {bavail,bsize}=await disk(root);
        if(bavail>=0 && bsize>0) return {root,freeMB:Math.floor(bavail*bsize/MiB)};
      }catch{}
      return {root,freeMB:null};
    }));
    const {rss,heapUsed}=process.memoryUsage();
    const {consolePrivateMB,...details}=extra;
    const consoleMemory={port:cfg.port ?? 8090,workingSetMB:Math.round(rss/MiB),heapUsedMB:Math.round(heapUsed/MiB),
      privateMB:Number.isFinite(consolePrivateMB)?Math.round(consolePrivateMB):null};
    return {totalMB,availMB,stalls,severe,severeSince,loopMaxMs,cpuPct:cpu(),uptimeSec:up(),drives,consoleMemory,...details};
  }
  collect.close=()=>{detail.close();histogram.disable();};
  return collect;
}
