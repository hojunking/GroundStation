import {dayMs,firstDay,meterStart} from './token-usage.mjs';
import {claudeLimitAt} from '../public/provider-usage.mjs';

const calendarAnchor=Object.freeze({weekday:1,time:'00:00'});
export const defaultClaudeAnchor=calendarAnchor;

function anchoredStart(now,{weekday,time}) {
  const midnight=firstDay(now)+6*dayMs;
  const today=new Date(midnight+9*3600000).getUTCDay();
  const [hour,minute]=time.split(':').map(Number);
  const start=midnight-((today-weekday+7)%7)*dayMs+(hour*60+minute)*60000;
  return start>now ? start-7*dayMs : start;
}

export function limitWindows(codexQuota,claudeLimits,now,claudeAnchor=defaultClaudeAnchor) {
  return ['Claude','Codex'].map(provider=>{
    const claude=provider==='Claude', limit=claudeLimits?.seven_day;
    const length=claude ? 7*dayMs : codexQuota?.windowMinutes*60000;
    const reset=claude ? Date.parse(limit?.resets_at) : codexQuota?.reset;
    const at=claude ? claudeLimitAt(claudeLimits,now) : codexQuota?.observed;
    const percent=claude ? limit?.used_percentage : codexQuota?.used;
    if (!Number.isFinite(reset) || !Number.isFinite(length) || length<=0 || reset-length>now) {
      const start=anchoredStart(now,claude ? claudeAnchor : calendarAnchor);
      return {provider,start,end:start+7*dayMs,basis:claude?'anchor':'calendar',observed:null};
    }
    const rolled=reset<=now;
    const end=rolled ? reset+(1+Math.floor((now-reset)/length))*length : reset;
    const observed=!rolled && Number.isFinite(at) && (claude || at<=now) && Number.isFinite(percent) ? {at,percent} : null;
    return {provider,start:end-length,end,basis:rolled?'rolled':'observed',observed};
  });
}

// Codex reports resets_at a few seconds apart between observations.
// Reuse a stored start within 15 minutes so one limit window keeps one weekly_usage row.
const snapMs=15*60000;
function snapStart(provider,start,stored) {
  const same=stored.find(r=>r.provider===provider && Math.abs(r.start-start)<snapMs);
  return same ? same.start : start;
}
export function snapWindows(windows,stored=[]) {
  return windows.map(w=>{const start=snapStart(w.provider,w.start,stored);return {...w,start,end:w.end+start-w.start};});
}

const overlaps=(a,b)=>a.start<b.end && b.start<a.end;

export function weekAccumulator(windows,now,stored=[],legacy=false) {
  const rows=[];
  for (const window of windows) {
    const {provider,start,end,basis}=window, previous=snapStart(provider,start-(end-start),stored);
    const prior=stored.filter(r=>r.provider===provider);
    const prev={provider,start:previous,end:start,basis:basis==='observed'?'rolled':basis};
    const same=prior.find(r=>r.start===previous);
    const early=!legacy && provider==='Codex' && basis==='observed' && prior
      .filter(r=>r.basis==='observed' && r.start<start && r.end>start).sort((a,b)=>b.start-a.start)[0];
    if(early) {
      if(early.start>=meterStart(now)) {
        rows.push({provider,start:early.start,end:start,basis:'observed',cutFrom:early.end});
      } else if(early.updated_at<start) {
        rows.push({...early,end:start,cutFrom:early.end,preserve:true});
      }
    } else if(previous>=meterStart(now) && (legacy || provider!=='Codex' ||
        !prior.some(r=>r.start!==previous && overlaps(prev,r)))) {
      if(!legacy && same?.basis==='observed')prev.basis='observed';
      if(legacy || !same || same.end===start)rows.push(prev);
    }
    const observed=!legacy && prior.some(r=>r.start===start && r.basis==='observed');
    rows.push({provider,start,end,basis:observed && basis==='rolled'?'observed':basis});
  }
  for (const row of rows) {
    if(row.preserve)continue;
    row.requests=row.input=row.written=row.cached=row.output=0;
  }
  const active=rows.filter(row=>!row.preserve);
  function push(r){
    for(const row of active){
      if (r.provider!==row.provider || r.at<row.start || r.at>=row.end || r.at>now) continue;
      row.requests++;
      for (const k of ['input','written','cached','output']) row[k]+=r[k];
    }
  }
  return {rows,push};
}

export function weekUsage(windows,requests,now,stored=[],legacy=false) {
  const week=weekAccumulator(windows,now,stored,legacy);
  for(const r of requests)week.push(r);
  return week.rows;
}

function past(w,stored,now,legacy,excluded) {
  const rows=stored.filter(r=>r.provider===w.provider && r.start!==w.start).sort((a,b)=>b.start-a.start);
  if(legacy)return rows;
  const keep=[],reject=(r,reason)=>excluded?.push({...r,reason});
  const candidates=rows.filter(r=>{
    if(r.basis!=='rolled')return true;
    if(r.end>now)reject(r,'future');
    else if(!r.requests && !(r.input+r.written+r.output))reject(r,'empty');
    else return true;
    return false;
  });
  if(w.provider!=='Codex')return candidates;
  // Use every observed start as a boundary even if its counters cannot be salvaged.
  let boundary=w.start;
  for(const r of candidates) {
    if(r.basis!=='observed')continue;
    if(r.start>=boundary){reject(r,'after current start');continue;}
    if(r.end<=boundary)keep.push(r);
    else if(r.updated_at<boundary)keep.push({...r,end:boundary});
    else reject(r,'uncertain cutoff');
    boundary=r.start;
  }
  for(const r of candidates) {
    if(r.basis==='observed')continue;
    if(r.end>w.start || keep.some(other=>overlaps(other,r)))reject(r,'overlap');
    else keep.push(r);
  }
  return keep.sort((a,b)=>b.start-a.start);
}

export function weekReport(windows,stored,indexing,now=Date.now(),{legacy=false,excluded}={}) {
  const counts=r=>({requests:r.requests,input:r.input,cache_write:r.written,cache_read:r.cached,output:r.output,total:r.input+r.written+r.output});
  const current=windows.map(w=>{
    const row=stored.find(r=>r.provider===w.provider && r.start===w.start);
    return {...w,indexing,thisPc:!indexing && row ? counts(row) : null};
  });
  const history=windows.flatMap(w=>past(w,stored,now,legacy,excluded).slice(0,8).map(r=>({provider:r.provider,start:r.start,end:r.end,basis:r.basis,...counts(r)})));
  return {current,history:history.sort((a,b)=>b.start-a.start || a.provider.localeCompare(b.provider))};
}
