import {upkeepSignature} from './upkeep.mjs';
import {digest} from './files.mjs';
import {splitExp} from '../public/exp-parts.mjs';

function recentExp(data,now){
  if(!Array.isArray(data?.experiments))return data;
  const cutoff=now-14*86400000;
  const experiments=data.experiments.filter(row=>{
    if(row.status==='running' || row.status==='queued')return true;
    const end=Date.parse(row.ended_at ?? row.finished_at ?? row.updated_at ?? row.created_at ?? row.started_at);
    return end>=cutoff;
  });
  return experiments.length===data.experiments.length?data:{...data,experiments,historyTotal:data.experiments.length};
}

// The UI needs automatic start eligibility and the detection time only.
// Never replace the rows shared by diagnostics, boards and notifications.
export function expForWire(data) {
  if (!Array.isArray(data?.experiments)) return data;
  const experiments=data.experiments.map(row=>{
    if (row.run==null && row.end_evidence==null) return row;
    const wire={...row};
    if (row.run!=null) wire.run=Boolean(row.run);
    if (row.end_evidence!=null) wire.end_evidence={detected_at:row.end_evidence.detected_at};
    return wire;
  });
  return {...data,experiments};
}

function expRevisions(previous,data,at) {
  const parts=splitExp(expForWire(data));
  if (!parts) return null;
  return Object.fromEntries(Object.entries(parts).map(([key,value])=>{
    const signature=digest(JSON.stringify(value)), old=previous?.[key];
    return [key,old?.signature===signature?old:{signature,revAt:at}];
  }));
}

function retryDelay(interval, failures) {
  if (!failures || !interval) return interval;
  if (failures===1) return Math.min(interval,30000);
  return Math.min(interval * 2 ** (failures - 1), Math.max(30000, interval));
}

function partiallyUnreadable(key,data) {
  if (data?.errors?.length || data?.incomplete) return true;
  const rows=Array.isArray(data) ? data : key==='contexts' && data ? Object.values(data) : [];
  return rows.some(row=>row && (row.readError || row.statusError || row.disk_error ||
    (row.error && !row.missing) || (key==='status' && row.online && !row.valid)));
}

const hiddenIndependent=['exp','teams','transcripts','index','rollouts','muted','quota','claudeLimits','status','pcMemory','tokens'];
const hiddenKeys=new Set([...hiddenIndependent,'agents','contexts','subagents','inbox','upkeep']);

// A content revision drives rendering. A separate cursor also carries successful
// polls of unchanged data so age badges stay accurate without replacing tables.
export class SourceCache {
  constructor(sources, now = Date.now, holdMs = {}) {
    this.now = now;
    this.cursor = 0;
    this.rechecking = new Set();
    this.lastRequest = -Infinity;
    this.sources = new Map(Object.entries(sources).map(([key, [interval, load]]) => [key, {
      interval, load, ...(holdMs[key] != null && {holdMs: holdMs[key]}), failures: 0, rev: 0, revAt: 0, changed: 0, fetched_at: null, attempted_at: null,
      ok: null, error: null, data: null, next: 0, pending: null, signature: null
    }]));
  }

  // A schedule change advances the wire cursor, never the content revision.
  reschedule(intervals, holds={}) {
    const updates=[];
    for(const [key,s] of this.sources) {
      const interval=intervals.has(key)?intervals.get(key):s.interval;
      const holdMs=holds[key];
      if(interval===s.interval && holdMs===s.holdMs)continue;
      const patch={holdMs};
      if(interval!==s.interval){
        if(!Number.isSafeInteger(interval) || interval<0)throw Error('intervalMs 설정 확인 · '+key);
        patch.interval=interval;
        patch.next=s.attempted_at?Date.parse(s.attempted_at)+retryDelay(interval,s.failures):0;
      }
      updates.push([s,patch]);
    }
    for(const [s,patch] of updates){
      const changed=++this.cursor;
      if(s.holdMs!=null && patch.holdMs==null)s.holdRemovedAt=changed;
      Object.assign(s,patch,{changed});
    }
  }

  hiddenDue(){
    const now=this.now(),visible=now-this.lastRequest<30000;
    for(const [key,s] of this.sources)
      if((visible || hiddenKeys.has(key)) && s.interval && s.next<=now)return true;
    return false;
  }

  // A hidden poll must never open a foreground polling window.
  async hidden(){
    const visible=this.now()-this.lastRequest<30000;
    const read=key=>{
      const s=this.sources.get(key);
      if(!s || !s.interval)return;
      if(s.pending)return s.pending;
      const early=s.next>this.now();
      if(early && (s.failures || key!=='exp' || !s.load.probe))return;
      return this.collect(key,false,early);
    };
    if(visible){
      this.poll();
      if(this.sources.get('exp')?.load.probe)await read('exp');
      return;
    }
    const agent=read('agents');
    const context=Promise.resolve(agent).then(()=>Promise.all(['contexts','subagents'].map(read)));
    const inbox=read('inbox');
    await Promise.all([
      ...hiddenIndependent.map(read),
      Promise.all([context,inbox]).then(()=>read('upkeep'))
    ]);
  }

  collect(key, force = false, early = false) {
    const s = this.sources.get(key);
    if (s.pending || (!force && (s.interval===0 || (!early && s.next > this.now())))) return s.pending;
    if (force) s.forcedAt=this.now();
    s.pendingForced=force;
    s.pending = (async () => {
      const started=performance.now();
      let data = s.data, ok = true, error = null;
      try { data = await (early && key==='exp' && s.load.probe ? s.load.probe(s.data) : s.load(force)); }
      catch (e) {
        ok = false;
        error = { message: e.message.slice(0, 300), sample: e.sample || e.cause?.message || e.stderr?.slice(0, 350) || e.code || '' };
      }
      // The exp gate returns the identical cached object for an unchanged DB stamp.
      if(early && key==='exp' && ok && data===s.data)return;
      s.changed=++this.cursor;
      Object.assign(s, { data, ok, error });
      if (ok) {
        // A row can leave the rolling window even if the CLI returned the cached object.
        const window=key==='exp'?recentExp(data,s.projectedAt=this.now()):null;
        const signature = digest(key==='upkeep'?upkeepSignature(data):JSON.stringify(data))+
          (window?.historyTotal?'/'+window.experiments.length:'');
        if (signature !== s.signature) {
          s.rev++; s.revAt=s.changed; s.signature=signature;
          if(key==='exp') s.parts=expRevisions(s.parts,window,s.changed);
        }
        s.partial=partiallyUnreadable(key,data);
      }
      const finished=this.now(),at=new Date(finished).toISOString();
      s.collectMs=Math.round(performance.now()-started);
      s.attempted_at=at;
      if(ok) {
        s.fetched_at=key==='services' && Number.isFinite(Date.parse(data?.checkedAt))?data.checkedAt:at;
        if(!s.partial)s.complete_at=s.fetched_at;
      }
      s.failures = ok ? 0 : s.failures + 1;
      s.next = finished + retryDelay(s.interval,s.failures);
    })().finally(() => { s.pending = null; this.rechecking.delete(key); });
    return s.pending;
  }

  refresh(keys=this.sources.keys(),manual=false) {
    this.lastRequest=this.now();
    return Promise.all([...keys].map(key=>{
      const s=this.sources.get(key);
      const forceGate=manual && (key==='exp' || key==='inbox');
      if (s.pending) {
        // A scheduled stat check can finish without ever calling the CLI.
        if (forceGate && !s.pendingForced) return s.pending.then(()=>this.collect(key,true));
        return s.pending;
      }
      const previous=key==='agents'?s.forcedAt:Date.parse(s.attempted_at);
      if (!(manual && key==='services') && !forceGate && !(manual && s.failures) && this.now()-previous<5000) return;
      return this.collect(key,true);
    }));
  }
  poll() {
    if (this.now() - this.lastRequest >= 30000) return;
    for (const key of this.sources.keys()) this.collect(key);
  }
  touch() {
    this.lastRequest = this.now();
    this.poll();
  }
  // Wire projection only. Internal consumers always see the entire last good value.
  changes(since) {
    const changed=this.snapshot(since);
    if(changed.tokens && this.meter)changed.tokens.scans=this.meter.stats();
    const parts=this.sources.get('exp')?.parts;
    if(changed.exp?.data)changed.exp.data=expForWire(recentExp(changed.exp.data,this.sources.get('exp').projectedAt));
    if (since>=0 && changed.exp?.data && parts) {
      const delta=Object.entries(parts).filter(([,part])=>part.revAt>since);
      if (delta.length<Object.keys(parts).length) {
        const current=splitExp(changed.exp.data);
        delete changed.exp.data;
        changed.exp.parts=Object.fromEntries(delta.map(([k])=>[k,current[k]]));
      }
    }
    const report=changed.rules?.data;
    if (report && !Array.isArray(report)) {
      const {lost,load,list,...summary}=report;
      if(Array.isArray(list))summary.listCount=list.length;
      changed.rules.data=summary;
    }
    if(changed.optimizationLog?.data)changed.optimizationLog.data={deferred:true};
    return changed;
  }
  snapshot(since = -1) {
    return Object.fromEntries([...this.sources].filter(([, s]) => s.changed > since).map(([key, s]) => {
      const { interval, rev, fetched_at, attempted_at, ok, error, data } = s;
      const meta={interval,rev,fetched_at,attempted_at,ok,error,failures:s.failures,
        next_at:attempted_at && interval!==0 ? new Date(s.next).toISOString() : null,...((s.holdMs!=null || (since>=0 && s.holdRemovedAt>since)) && {holdMs:s.holdMs ?? null}),partial:!!s.partial,complete_at:s.complete_at ?? null};
      return [key, since>=0 && s.revAt<=since ? {...meta,same:true} : {...meta,data}];
    }));
  }
}
