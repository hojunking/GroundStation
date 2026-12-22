import path from 'node:path';
import {RecentMap} from './files.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,readdir,rename,rm,stat,writeFile} from 'node:fs/promises';
import {archiveCoverage,closeExpired,inArchive,readClosed,reportedCount} from './rule-lost.mjs';

const day=86400000,MiB=1024*1024;
const hash=data=>createHash('sha256').update(data).digest('hex');
const blobName=/^[a-f0-9]{64}\.(?:blob|md)$/;
const iso=ms=>new Date(ms).toISOString();
const minuteKst=ms=>iso(ms+9*3600000).slice(0,16).replaceAll('-','').replaceAll(':','').replace('T','-');

async function optional(file,fallback) {
  try {return JSON.parse(await readFile(file,'utf8'));}
  catch (e) {if (e.code==='ENOENT') return fallback;throw e;}
}
async function atomic(file,data) {
  await mkdir(path.dirname(file),{recursive:true});
  const tmp=file+'.'+randomUUID()+'.tmp';
  try {await writeFile(tmp,data,{flag:'wx'});await rename(tmp,file);}
  finally {await rm(tmp,{force:true});}
}
const save=(file,value)=>atomic(file,JSON.stringify(value)+'\n');

export function ruleHistory(stateDir) {
  const dir=path.join(stateDir,'rule-history'),blobs=path.join(dir,'blobs');
  const ledger=path.join(stateDir,'rule-lost-closed.json');
  const ix=path.join(dir,'index.json'),setsFile=path.join(dir,'sets.json'),journal=path.join(dir,'pending.json');
  const cachedArchive=new RecentMap(1024);
  const resultFile=id=>path.join(dir,'comparisons',hash(id)+'.json');
  const comparison=id=>optional(resultFile(id),null);
  const sets=()=>optional(setsFile,[]);
  const retentionCache=new RecentMap(1024);
  async function retention(id) {
    let info;
    try {info=await stat(resultFile(id),{bigint:true});} catch(e) {if(e.code==='ENOENT')return null;throw e;}
    const version=info.mtimeNs+'/'+info.ino,cached=retentionCache.get(id);
    if (cached?.version===version) return cached;
    const result=await comparison(id);
    if (!result) return null;
    const status={version,at:result.at,clear:reportedCount(result.counts)===0};
    retentionCache.set(id,status);return status;
  }
  async function inventory() {
    let names;
    try {names=await readdir(blobs,{withFileTypes:true});} catch(e) {if(e.code==='ENOENT')return new Map();throw e;}
    const sizes=new Map();
    for (const entry of names) if (entry.isFile() && blobName.test(entry.name)) {
      const info=await stat(path.join(blobs,entry.name)).catch(e=>{if(e.code!=='ENOENT') throw e;});
      if (info) sizes.set(entry.name,info.size);
    }
    return sizes;
  }
  // A crash between the two renames must not settle the same changes twice.
  async function finish(commit) {
    await save(setsFile,commit.sets);await save(ix,commit.index);await rm(journal);
  }
  let work;
  async function poll({reader,list,rulefmt,now=Date.now()}) {
    const pending=await optional(journal,null);
    if (pending) await finish(pending);
    const cfg=rulefmt.history,stamp=iso(now);
    const index=await optional(ix,{}),before=JSON.stringify(index),previous=await sets();
    const sizes=await inventory(),wanted=new Map();
    for (const row of list) if (row.kind!=='상태판' && !inArchive(row.file) && !rulefmt.notify.paused.includes(row.team) &&
      (cfg.kinds.includes(row.kind) || rulefmt.common.includes(row.file))) wanted.set(row.file,row.team);
    for (const file of new Set([...wanted.keys(),...Object.keys(index)])) {
      const old=index[file],team=wanted.get(file) ?? old.team;
      if (inArchive(file) || reader.relative(file)!==file || rulefmt.notify.paused.includes(team)) {delete index[file];continue;}
      const local=await reader.inspect(file);
      if (local===undefined) continue; // A junction or inaccessible path is not an observed deletion.
      if (local && (!wanted.has(file) || !local.info.isFile())) {delete index[file];continue;}
      const mtime=local?.info.mtimeMs ?? null,size=local?.info.size ?? null;
      if (old && old.mtime===mtime && old.size===size) continue;
      if (!old && !local) continue;
      let digest=null;
      if (local) {
        const bytes=await readFile(local.file).catch(e=>{if(e.code!=='ENOENT') throw e;});
        if (!bytes || bytes.length!==size) continue;
        const after=await reader.inspect(file);
        if (!after || after.info.mtimeMs!==mtime || after.info.size!==size) continue;
        digest=hash(bytes);
        const name=digest+'.blob';
        if (!sizes.has(name) && !sizes.has(digest+'.md')) {
          await atomic(path.join(blobs,name),bytes);
          sizes.set(name,bytes.length);
        }
      }
      if (!old) index[file]={team,base:digest,baseAt:stamp,seen:digest,seenAt:stamp,mtime,size};
      else {
        Object.assign(old,{team,mtime,size});
        if (old.seen!==digest) {
          old.firstChange??=stamp;old.seen=digest;old.seenAt=stamp;
        }
      }
    }
    const groups=Map.groupBy(Object.entries(index).filter(([,row])=>row.firstChange),([,row])=>row.team);
    const due=[...groups].map(([team,rows])=>({team,rows,first:Math.min(...rows.map(([,r])=>Date.parse(r.firstChange))),
      last:Math.max(...rows.map(([,r])=>Date.parse(r.seenAt)))}))
      .filter(g=>now-g.last>=cfg.settleMinutes*60000).sort((a,b)=>a.first-b.first || a.team.localeCompare(b.team));
    const added=[];
    let covered;
    for (const group of due) {
      const files=[];
      for (const [file,r] of group.rows) {
        if (r.base!==r.seen) {
          covered??=await archiveCoverage(reader,rulefmt,cachedArchive);
          files.push({file,from:r.base,to:r.seen,fromAt:r.baseAt,toAt:r.seenAt,coveredBy:covered.get(group.team+':'+r.base) ?? null});
        }
        r.base=r.seen;r.baseAt=r.seenAt;delete r.firstChange;
        if (r.base===null) delete index[file];
      }
      if (files.length) added.push({id:'console:'+group.team+':'+minuteKst(group.first),source:'console',team:group.team,
        createdAt:iso(group.first),lastChange:iso(group.last),settledAt:stamp,files});
      if (added.length===2) break;
    }

    const {kept,removed,unused}=await plan(cfg,now,index,[...previous,...added],sizes);
    if (added.length || removed.size) {
      const commit={sets:kept,index};
      await save(journal,commit);await finish(commit);
    } else if (before!==JSON.stringify(index)) await save(ix,index);
    for (const name of unused) await rm(path.join(blobs,name),{force:true});
    for (const id of removed) {retentionCache.delete(id);await rm(resultFile(id),{force:true});}
    return {added:added.length,removed:removed.size};
  }

  async function plan(cfg,now,index,all,sizes) {
    const closed=await readClosed(ledger),removable=[];
    for (const set of all) {
      const done=closed[set.id],result=done?null:await retention(set.id);
      if (done || result?.clear) {
        const at=Date.parse(done ? done.at : result.at);
        if (Number.isFinite(at)) removable.push({set,closed:!!done,at});
      }
    }
    const removed=new Set(removable.filter(r=>now-r.at>=cfg.keepDays*day).map(r=>r.set.id));
    const limit=cfg.keepVersions;
    if (Number.isSafeInteger(limit) && limit>0) {
      const counts=new Map();
      // Keep the whole set if any member still needs it. Open sets never use a slot.
      const recent=removable.map(r=>r.set).filter(s=>!removed.has(s.id))
        .sort((a,b)=>b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
      for (const set of recent) {
        const files=new Set(set.files.map(f=>f.file));
        let keep=false;
        for (const file of files) {
          const n=(counts.get(file) ?? 0)+1;
          counts.set(file,n);
          if (n<=limit) keep=true;
        }
        if (files.size && !keep) removed.add(set.id);
      }
    }
    const refs=new Map();
    function ref(h,delta) {if (h) refs.set(h,(refs.get(h) ?? 0)+delta);}
    for (const r of Object.values(index)) {ref(r.base,1);ref(r.seen,1);}
    for (const set of all) if (!removed.has(set.id)) for (const f of set.files) {ref(f.from,1);ref(f.to,1);}
    const size=h=>(sizes.get(h+'.blob') ?? 0)+(sizes.get(h+'.md') ?? 0);
    let bytes=[...refs.keys()].reduce((sum,h)=>sum+size(h),0);
    for (const {set} of removable.filter(r=>r.closed && !removed.has(r.set.id)).sort((a,b)=>a.at-b.at)) {
      if (bytes<=cfg.maxMiB*MiB) break;
      removed.add(set.id);
      for (const f of set.files) for (const h of [f.from,f.to]) {
        ref(h,-1);if (h && !refs.get(h)) bytes-=size(h);
      }
    }
    const unused=[...sizes.keys()].filter(name=>!refs.get(name.slice(0,64)));
    return {kept:all.filter(s=>!removed.has(s.id)),removed,unused};
  }
  return {
    sets,comparison,
    closeExpired:(sets,settings,now)=>closeExpired(ledger,sets,settings,now),
    async preview(cfg,now=Date.now()) {
      // Never replay a pending transaction or poll the workspace in a dry run.
      if (await optional(journal,null)) throw Error('규칙 기록 저장 중');
      const all=await sets(),sizes=await inventory();
      const {kept,unused}=await plan(cfg,now,await optional(ix,{}),all,sizes);
      return {before:{sets:all.length,blobs:sizes.size},after:{sets:kept.length,blobs:sizes.size-unused.length}};
    },
    async version() {try {const s=await stat(setsFile,{bigint:true});return s.mtimeNs+'/'+s.ino;} catch(e) {if(e.code==='ENOENT')return '';throw e;}},
    async stats() {
      const index=await optional(ix,{}),sizes=await inventory();
      return {files:Object.values(index).filter(r=>r.seen).length,bytes:[...sizes.values()].reduce((n,k)=>n+k,0)};
    },
    async blob(h) {
      if (typeof h!=='string' || !/^[a-f0-9]{64}$/.test(h)) throw Error('직전 판 hash 확인 필요');
      let text;
      try {text=await readFile(path.join(blobs,h+'.blob'),'utf8');}
      catch(e) {if (e.code!=='ENOENT') throw e;text=await readFile(path.join(blobs,h+'.md'),'utf8');}
      return text.replace(/^\uFEFF/,'');
    },
    saveComparison:(id,result)=>save(resultFile(id),result),
    poll(options) {return work??=poll(options).finally(()=>{work=null;});}
  };
}
