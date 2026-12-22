import {randomUUID} from 'node:crypto';
import {dirname} from 'node:path';
import {appendFile,mkdir,readFile,rename,rm,stat,writeFile} from 'node:fs/promises';
import {monitorEventLoopDelay} from 'node:perf_hooks';
import {freemem as availableMemory} from 'node:os';

async function trim(file,maxBytes) {
  let info;
  try {info=await stat(file);}
  catch (e) {if (e.code==='ENOENT') return; throw e;}
  if (info.size<=maxBytes) return;
  const lines=(await readFile(file,'utf8')).trimEnd().split('\n');
  const remaining=lines.slice(Math.ceil(lines.length/2));
  const temp=file+'.'+randomUUID()+'.tmp';
  try {
    await writeFile(temp,remaining.map(line=>line+'\n').join(''),{flag:'wx'});
    await rename(temp,file);
  } finally {await rm(temp,{force:true});}
}

export function slowLog(file,settings,{now=Date.now,histogram=monitorEventLoopDelay({resolution:20}),
  freemem=availableMemory,rss=process.memoryUsage.rss,heapUsed=()=>process.memoryUsage().heapUsed,
  faults=()=>process.resourceUsage().majorPageFault,sources=()=>[]}={}) {
  let pending=Promise.resolve(), closed=false;
  function enqueue(entry) {
    const at=new Date(now()).toISOString();
    pending=pending.then(async()=>{
      await mkdir(dirname(file),{recursive:true});
      await trim(file,settings.maxKiB*1024);
      await appendFile(file,JSON.stringify({at,...entry})+'\n');
    }).catch(e=>console.error('느린 응답 기록 실패 · '+String(e.message).replace(/[\r\n]+/g,' ')));
    return pending;
  }
  histogram.enable();
  let previousFaults=faults();
  const timer=setInterval(()=>{
    const maxMs=histogram.max/1e6, currentFaults=faults();
    if (maxMs>=settings.thresholdMs) {
      const at=now();
      const slowSources=[];
      for(const [key,source] of sources()) {
        const age=at-Date.parse(source.attempted_at);
        if(age>=0 && age<=60000 && Number.isFinite(source.collectMs)) slowSources.push({key,ms:source.collectMs});
      }
      slowSources.sort((a,b)=>b.ms-a.ms);
      enqueue({kind:'loop',maxMs,p99Ms:histogram.percentile(99)/1e6,meanMs:histogram.mean/1e6,
        freeMB:Math.round(freemem()/1024**2),rssMB:Math.round(rss()/1024**2),heapUsedMB:Math.round(heapUsed()/1024**2),
        slowSources:slowSources.slice(0,5),faults:currentFaults-previousFaults});
    }
    previousFaults=currentFaults;
    histogram.reset();
  },60000).unref();
  return {
    request({path,ms,status,bytes,parts}) {
      if (!closed && ms>=settings.thresholdMs) return enqueue({kind:'request',path,ms,status,bytes,parts});
    },
    close() {
      if (!closed) {
        closed=true;
        clearInterval(timer);
        histogram.disable();
      }
      return pending;
    }
  };
}
