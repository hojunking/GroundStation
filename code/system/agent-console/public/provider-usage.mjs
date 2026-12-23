import {elapsed,fullNumber,fullTime} from './format.mjs';
import {teamLabel} from './labels.mjs';
import {latestQuota,quotaObservation,value,kstDay,limitTime} from './hierarchy.mjs';

const hour=3600000, day=24*hour;
const defaultStaleHours=6;
export const providers=['Claude','Codex'];
const EARLY_WINDOW_PERCENT=15;
export {kstDay};
export function observationTime(q,now=Date.now(),tokens=false) {
  const hours=Math.floor((now-q.at)/hour);
  const time=limitTime(q.at,now);
  if(tokens)return time+(hours>=6?' ('+elapsed((now-q.at)/60000)+' ago)':'');
  return time+(hours>=6 || kstDay(q.at)!==kstDay(now)?' · '+elapsed((now-q.at)/60000)+' ago':'');
}

const replyGrace=10*60000;
export function claudeLimitAt(limits,now=Date.now()) {
  const t=limits?.data_at;
  const at=typeof t==='string' && /^\d{4}-\d\d-\d\dT/.test(t)?Date.parse(t):NaN;
  if(at<=now+60000)return at;
  const legacy=Date.parse(limits?.observed_at);
  return legacy<=now?legacy:NaN;
}
function usedOnPcAfter(provider,sessions,at) {
  return sessions?.some(s=>s.provider===provider && s.at>at+replyGrace) ?? false;
}
export function claudeUsedAfter(sessions,at) {
  return usedOnPcAfter('Claude',sessions,at);
}

export function weeklyObservation(provider,state,now,row) {
  let at,percent,reset,length=7*day;
  if(provider==='Claude') {
    const limits=value(state.claudeLimits,now);
    at=claudeLimitAt(limits,now);
    percent=limits?.seven_day?.used_percentage;
    reset=Date.parse(limits?.seven_day?.resets_at);
  } else {
    const q=latestQuota(state,now,row);
    if(!q)return null;
    at=q.observed;percent=q.used;reset=q.reset;
    if(Number.isFinite(q.windowMinutes) && q.windowMinutes>0)length=q.windowMinutes*60000;
  }
  return Number.isFinite(percent) && Number.isFinite(at) && (provider==='Claude' || at<=now) && reset>now ? {at,percent,reset,length} : null;
}

function activeWindow(w,now) {
  const reset=Date.parse(w?.resets_at);
  return Number.isFinite(w?.used_percentage) && reset>now?{percent:w.used_percentage,reset}:null;
}

export function paceOf(limit) {
  if(!limit)return null;
  const {at,percent,reset,length}=limit,start=reset-length,elapsed=at-start;
  if(!(elapsed>=hour && percent>0 && length>0))return null;
  const hit=start+elapsed*100/percent,weak=elapsed*100<length*EARLY_WINDOW_PERCENT;
  return {perDay:percent*day/elapsed,atReset:percent*length/elapsed,hit,weak,bad:hit<reset && !weak};
}

// Display only. Alerts still require the original, fresh observation.
export function paceView(provider,limit,sessions,now,staleHours=defaultStaleHours,withinCheck=false) {
  const pace=paceOf(limit),at=limit?.at;
  if(!pace)return {mode:null,pace:null,at};
  if(!withinCheck && usedOnPcAfter(provider,sessions,at))return {mode:'asOf',pace,at};
  if(now-at>staleHours*hour)return {mode:'idle',pace:paceOf({...limit,at:now}),at};
  return {mode:'live',pace,at};
}

export function pcTokens(report,provider,teamCode=name=>name,teamOrder=[]) {
  const week=report?.byProvider?.week?.[provider],today=report?.byProvider?.today?.[provider];
  const teams=new Map();
  for(const t of report?.teams || []) {
    const code=teamLabel(teamCode(t.name) || t.name);
    teams.set(code,(teams.get(code) || 0)+(t.byProvider?.week?.[provider]?.fresh || 0));
  }
  const top=[...teams].filter(([,total])=>week?.fresh>0 && total>0)
    .sort(([a,x],[b,y])=>y-x || a.localeCompare(b)).slice(0,3)
    .map(([name,total])=>({name,share:100*total/week.fresh}));
  // The labels rank teams. The bar keeps every share in a stable position.
  const segments=[];
  if(week?.fresh>0 && !report.loading) {
    let other=week.fresh;
    for(const name of teamOrder) {
      const total=teams.get(name);
      if(total>0) {
        segments.push({name,total,share:100*total/week.fresh});
        other-=total;
      }
    }
    if(other>0)segments.push({name:'Outside roster / Other',total:other,share:100*other/week.fresh});
  }
  return {week,today,top,segments,indexing:!report || !!report.loading};
}

export function providerUsage(provider,state,now=Date.now(),{teamCode,teamOrder,staleHours=defaultStaleHours,details=false}={}) {
  const report=value(state.tokens,now);
  const row=report?.weeks?.current?.find(w=>w.provider===provider);
  const windows=provider==='Claude'?value(state.claudeLimits,now):null;
  const fallback=details && provider==='Claude' && !windows && row?.end>now &&
    Number.isFinite(row.observed?.percent) && Number.isFinite(row.observed.at) && row.observed.at<=now;
  const limit=fallback?{...row.observed,reset:row.end,length:7*day}:weeklyObservation(provider,state,now,row);
  const fiveHour=activeWindow(windows?.five_hour,now);
  const fable=activeWindow(windows?.fable,now);
  const usedAfter=provider==='Claude' && !!limit && claudeUsedAfter(report?.sessions,limit.at);
  // A reply still makes the observed percentage a lower bound while the next check is pending.
  const every=windows?.every_ms;
  const withinCheck=usedAfter && every>0 && now-limit.at<=every+replyGrace && now-limit.at<=staleHours*hour;
  const stale=(usedAfter && !withinCheck) || (!!limit && now-limit.at>staleHours*hour);
  const pace=stale?null:paceOf(limit);
  const pc=pcTokens(report,provider,teamCode,teamOrder);
  const weekTotal=pc.week?.fresh ?? 0;
  let fableTokens=null;
  if(provider==='Claude' && report?.byModel?.week) {
    const week=report.byModel.week.Fable?.fresh ?? 0;
    fableTokens={today:report.byModel.today?.Fable?.fresh ?? 0,week,share:weekTotal>0?100*week/weekTotal:null};
  }
  return {provider,limit,stale,usedAfter,pace,fiveHour,fable,fableTokens,keys:windows?.keys,reset:limit?.reset ?? (!row?.observed && row?.end>now?row.end:null),basis:row?.basis,indexing:row?.indexing,modelLoading:report?.loading || row?.indexing,
    paceView:paceView(provider,limit,report?.sessions,now,staleHours,withinCheck),thisPc:row?.thisPc,today:pc.today,top:pc.top,segments:pc.segments};
}

function timeLeft(reset,now) {
  const hours=Math.max(0,Math.floor((reset-now)/hour));
  return (hours>=24?Math.floor(hours/24)+'d ':'')+(hours%24)+'h';
}

export function geminiQuota(state,now) {
  return value(state.agyUsage,now) ?? null;
}

function cardHead(provider,at,now) {
  const obs=Number.isFinite(at)?'obs '+observationTime({at},now):'';
  return '<div class="provider-head" title="'+provider+(obs?' · '+fullTime(at):'')+'"><h3><i class="kind-mark" data-kind="'+provider+
    '" aria-hidden="true"></i> '+provider+'</h3><small>'+obs+'</small></div>';
}
function weekly(now,provider,percent,lowerBoundAt,stale=false,empty='Not observed') {
  const lower=Number.isFinite(lowerBoundAt);
  const label='Weekly '+(lower?'≥':'')+(Number.isFinite(percent)?Math.round(percent)+'%':empty);
  const title=lower?'Value from '+limitTime(lowerBoundAt,now)+' KST · '+provider+' used on this PC after it · real usage is at least this':label;
  return '<div class="provider-limit'+(stale?' muted':'')+'" title="'+title+'"><strong>'+label+'</strong>'+
    (stale?'<small>Stale</small>':'')+
    (Number.isFinite(percent)?'<progress max="100" value="'+percent+'" aria-label="'+provider+' weekly limit"></progress>':'')+'</div>';
}
function line(text,esc,css='',content=esc(text),title=text) {
  return '<div class="provider-line '+css+'" title="'+esc(title)+'">'+content+'</div>';
}

const SPARE_END=70,ON_TRACK_END=100,PACE_MAX=150;
const paceRule=`Projection = used % × window / elapsed · Spare < ${SPARE_END}% · On track ${SPARE_END}–${ON_TRACK_END}% · Short > ${ON_TRACK_END}% at reset · Early = first ${EARLY_WINDOW_PERCENT}% of the window`;
const refreshHint={Claude:'auto check every 30 min while Claude is in use, or Check now, refreshes it',Codex:'Check now or the next Codex turn refreshes it',Gemini:'Check now refreshes it'};
function paceRow(provider,{mode,pace,at},now,esc,statusMark) {
  if(!pace)return line('Pace —',esc,'muted','Pace —','Pace needs ≥1h of the window and usage above 0% · '+paceRule);
  const {atReset,hit,perDay,weak}=pace;
  const state=weak?'Early':atReset<SPARE_END?'Spare':atReset<=ON_TRACK_END?'On track':'Short';
  const kind=weak || state==='On track'?'idle':state==='Short'?'bad':'ok';
  const tone=weak?'early':state==='Spare'?'spare':state==='Short'?'short':'track-state';
  const projected=Math.round(atReset);
  const detail=(state==='Short'?'100% '+limitTime(hit,now):'≈'+projected+'% at reset')+
    ' · '+Math.round(perDay)+'%/day';
  const width=100*Math.min(atReset,PACE_MAX)/PACE_MAX;
  const track='<span class="pace-track" role="img" aria-label="Projected '+projected+'% at reset · '+state+'">'+
    '<b class="measure" style="width:'+width+'%"></b><i class="target"></i></span>';
  const time=limitTime(at,now);
  const shortTime=time.replace(/^[A-Za-z]{3} /,'');
  const suffix=mode==='asOf'?' · as of '+shortTime:mode==='idle'?' · idle since '+shortTime:'';
  const text='Pace · '+state+' · '+detail+suffix;
  let title=text;
  if(mode==='idle')title='Last observation '+time+' KST · no '+provider+
    ' use on this PC since · pace recomputed for now with the same % · other PCs or web use are not seen';
  if(mode==='asOf')title='Pace at the last observation '+time+' KST · '+provider+
    ' used on this PC after it, so the real pace is likely faster · '+refreshHint[provider];
  const tail=suffix?'<span class="pace-suffix muted">'+esc(suffix)+'</span>':'';
  return line(text,esc,'pace-row pace-'+tone,'<span>Pace</span>'+track+
    '<span class="pace-text">'+statusMark(kind,state)+' · '+detail+tail+'</span>',title+' · '+paceRule);
}

function subLimit(now,provider,label,w,fallback,esc,tail='',detail) {
  const text=label+' '+(w?Math.round(w.percent)+'%':'—');
  const reset=Number.isFinite(w?.reset)?'reset '+limitTime(w.reset,now):'';
  const note=[w?reset:fallback,tail].filter(Boolean).join(' · ');
  const title=(detail ?? [text,note].filter(Boolean).join(' · '))+(w?.reset?' · '+fullTime(w.reset):'');
  const aria=w?'aria-label="'+provider+' '+label+'"':'aria-hidden="true"';
  return '<div class="provider-sub'+(w?'':' muted')+'" title="'+esc(title)+'"><span>'+esc(text)+'</span>'+
    '<progress max="100" value="'+(w?.percent ?? 0)+'" '+aria+'></progress><small>'+esc(note)+'</small></div>';
}

function fableLine(now,v,esc,compactTokens,tail) {
  const tokens=v.fableTokens;
  const share=tokens?.share!=null?Math.round(tokens.share)+'%':'';
  const week=tokens && compactTokens(tokens.week);
  const fallback=tokens?'7d PC '+week:v.modelLoading?'Indexing…':'Not exposed by Claude Code';
  const limit=v.fable?Math.round(v.fable.percent)+'% · reset '+limitTime(v.fable.reset,now):
    'not exposed by Claude Code (rate_limits keys: '+(v.keys?.join(', ') || 'not recorded yet')+')';
  const details=['Fable weekly limit: '+limit];
  if(tokens)details.push('Fable tokens on this PC (input + cache write + output): today '+compactTokens(tokens.today)+
    ' · 7d '+week+(share?' = '+share+' of Claude':''));
  if(tokens)details.push(fullNumber(tokens.today)+' today · '+fullNumber(tokens.week)+' in 7d');
  if(tail)details.push(tail+' · '+fullTime(v.fiveHour.reset));
  if(!v.fable && share) {
    // No Fable limit key from Claude Code: the bar is Fable's share of this PC's weekly Claude tokens.
    details.unshift('Bar: Fable share of Claude tokens on this PC, last 7 days (not the account limit)');
    return '<div class="provider-sub" title="'+esc(details.join(' · '))+'"><span>'+esc('Fable '+share)+'</span>'+
      '<progress max="100" value="'+tokens.share+'" aria-label="Claude Fable share of 7d PC tokens"></progress>'+
      '<small>'+esc(['7d share · '+week,tail].filter(Boolean).join(' · '))+'</small></div>';
  }
  return subLimit(now,'Claude','Fable',v.fable,fallback,esc,tail,details.join(' · '));
}

// Observe the captions too: loading a font can change their widths without resizing the bar.
if(typeof customElements!=='undefined' && !customElements.get('team-share')) {
  const sizes=new ResizeObserver(entries=>{
    const cells=new Set(entries.map(({target})=>target.closest('team-share')));
    for(const cell of cells) {
      if(!cell?.isConnected)continue;
      const available=cell.getBoundingClientRect().width-4; // border and 1px breathing room on each side
      const fits=label=>label.getBoundingClientRect().width<=available;
      const [full,percent]=cell.children;
      cell.dataset.fit=fits(full)?'full':fits(percent)?'percent':'none';
    }
  });
  customElements.define('team-share',class extends HTMLElement {
    connectedCallback() {for(const el of [this,...this.children])sizes.observe(el);}
    disconnectedCallback() {for(const el of [this,...this.children])sizes.unobserve(el);}
  });
}

function topLine({top,segments},esc,folders,teamAttributes) {
  const text='Top 7d '+(top.map(t=>t.name+' '+Math.round(t.share)+'%').join(' · ') || '—');
  if(!segments?.length)return line(text,esc);
  const cells=segments.map(({name,share,total})=>{
    const label=name==='Outside roster / Other' && top.some(t=>t.name==='Outside roster' && t.share===share)
      ?'Outside roster':name;
    const folder=folders?.(label);
    const title=[name,Number(share.toFixed(2))+'%',fullNumber(total)+' tokens',folder!==label && folder,
      name==='Outside roster / Other' && 'Sessions not on the roster'].filter(Boolean).join(' · ');
    const percent=Math.round(share)+'%';
    return '<team-share data-team="'+esc(name)+'"'+(teamAttributes?.({abbr:name}) || '')+' title="'+esc(title)+'"><span>'+esc(label)+' '+percent+'</span><span>'+percent+'</span></team-share>';
  }).join('');
  const widths=segments.map(s=>'minmax(2px,'+s.total+'fr)').join(' ');
  const bar='<span class="team-shares" role="img" aria-label="'+esc(segments.map(s=>s.name+' '+Math.round(s.share)+'%').join(', '))+
    '" style="grid-template-columns:'+widths+'">'+cells+'</span>';
  return line(text,esc,'provider-top','<span>Top 7d</span>'+bar);
}
function pcAmount(total,read,compactTokens) {
  return compactTokens(total)+' · read '+compactTokens(read);
}

// kit.js owns the request. Follow its button through the refresh, even if the panel redraws.
const checkStates=new Map();
function setCheckState(source,label) {
  if(label)checkStates.set(source,label);
  else checkStates.delete(source);
  const button=document.querySelector('.provider-check[data-refresh="'+source+'"]');
  if(!button)return;
  button.textContent=label || 'Check now';
  button.disabled=label==='Checking…';
  button.classList.toggle('check-failed',label==='Failed · Retry');
}
if(typeof document!=='undefined')document.addEventListener('click',event=>{
  const button=event.target.closest('.provider-check');
  if(!button || button.disabled)return;
  const source=button.dataset.refresh;
  const observer=new MutationObserver(()=>{
    if(button.disabled) {
      if(checkStates.get(source)!=='Checking…')setCheckState(source,'Checking…');
      return;
    }
    observer.disconnect();
    const failed=document.querySelector('#feedback')?.textContent.startsWith('Refresh failed');
    setCheckState(source,failed?'Failed · Retry':null);
  });
  observer.observe(button,{attributes:true,attributeFilter:['disabled']});
},true);

function providerCheck(source,title) {
  const label=checkStates.get(source);
  return '<button type="button" class="provider-check'+(label==='Failed · Retry'?' check-failed':'')+
    '" data-refresh="'+source+'" title="'+title+'" aria-live="polite"'+(label==='Checking…'?' disabled':'')+'>'+
    (label || 'Check now')+'</button>';
}
export function claudeCheck(everyMs=1800000) {
  const auto=everyMs>0?'auto every '+everyMs/60000+' min while Claude is in use':'auto check is off';
  return providerCheck('claudeLimits','Asks Claude Haiku once (about $0.004) · '+auto);
}
export function codexCheck(everyMs=0) {
  const auto=everyMs>0?'auto every '+everyMs/60000+' min':'auto check is off';
  return providerCheck('codexCheck','Reads Codex limits without starting a turn · '+auto);
}
export function geminiCheck() {
  return providerCheck('agyUsage','Runs agy usage once · a terminal window flashes for about 0.6 s · auto check is off');
}

function geminiWeek(q,sessions,now,staleHours=defaultStaleHours) {
  const at=Date.parse(q?.observed_at),week=q?.seven_day,reset=Date.parse(week?.resets_at);
  const limit=at<=now && reset>now && Number.isFinite(week?.used_percentage)?{at,percent:week.used_percentage,reset,length:7*day}:null;
  const expiredAt=reset<=now?reset:Date.parse(q?.expired_reset_at);
  const expired=(!week || reset<=now) && expiredAt<=now;
  // An explicit zero may have neither a reset nor an observation timestamp.
  const zero=week?.used_percentage===0 && week.resets_at==null && (q.observed_at==null || at<=now);
  const percent=limit?.percent ?? (!expired && zero?0:undefined);
  const usedAfter=Number.isFinite(percent) && usedOnPcAfter('Gemini',sessions,at);
  const stale=Number.isFinite(percent) && (usedAfter || now-at>staleHours*hour);
  return {at,reset,limit,expired,expiredAt,percent,usedAfter,stale,paceView:paceView('Gemini',limit,sessions,now,staleHours)};
}

export function weeklyViews(state,now,staleHours=defaultStaleHours) {
  const report=value(state.tokens,now),windows=value(state.claudeLimits,now);
  const views={Gemini:geminiWeek(geminiQuota(state,now),report?.sessions,now,staleHours)};
  for(const provider of providers) {
    const v=providerUsage(provider,state,now,{staleHours,details:true});
    const row=report?.weeks?.current?.find(w=>w.provider===provider);
    const reset=provider==='Codex'?quotaObservation(state,now,row)?.reset:
      windows?Date.parse(windows.seven_day?.resets_at ?? windows.expired_reset_at):row?.observed && row.end;
    views[provider]={...v,percent:v.limit?.percent,at:v.limit?.at,expired:!v.limit && Number.isFinite(reset) && reset<=now};
  }
  for(const v of Object.values(views)) {
    v.text=Number.isFinite(v.percent)?(v.usedAfter?'≥':'')+Math.round(v.percent)+'%'+(v.stale?' · stale':''):
      v.expired?'Expired':'Not observed';
  }
  return views;
}

export function geminiCard(q,pc,now,{esc,statusMark,compactTokens,href,sessions,folders,teamAttributes,staleHours}) {
  const {at,reset,limit,expired,expiredAt,percent,usedAfter,stale,paceView:view}=geminiWeek(q,sessions,now,staleHours);
  const short=q?.five_hour;
  const fiveHour=short?.used_percentage===0 && !short.resets_at?{percent:0}:activeWindow(short,now);
  const auto=q?.every_ms>0;
  const interval=auto?'every '+q.every_ms/60000+' min via agy usage':'';
  const checkLine=auto?'Checked '+interval:(q?'Auto check off':'Not checked')+' · Check now';
  const resetLine=expired?'Reset '+limitTime(expiredAt,now)+' KST · Check now':limit?'Reset '+limitTime(reset,now)+' · '+timeLeft(reset,now):checkLine;
  const resetTitle='neon · whole account (incl. IDE) · '+(auto?'checked '+interval:
    'auto check off (agy usage flashes a terminal window) · Check now checks once');
  const weekTitle='Antigravity extension conversations on this PC, last 7 days (KST) · agy -p CLI is not recorded · Weekly % above is the whole neon account';
  return '<a class="provider-usage" data-link="usage-Gemini" href="'+esc(href)+'">'+cardHead('Gemini',at,now)+weekly(now,'Gemini',percent,usedAfter?at:undefined,stale,expired?'Expired':'Not observed')+
    subLimit(now,'Gemini','5h',fiveHour,'Not observed',esc)+
    line(resetLine,esc,'',undefined,expired || limit?resetLine+' · '+resetTitle+' · '+fullTime(expired?expiredAt:reset):resetTitle)+paceRow('Gemini',view,now,esc,statusMark)+
    line('7d · PC '+(pc.indexing?'Indexing…':pcAmount(pc.week?.fresh,pc.week?.read,compactTokens)),esc,'provider-week',undefined,weekTitle+' · '+pcAmount(pc.week?.fresh,pc.week?.read,fullNumber))+
    line('Today · PC '+(pc.indexing?'—':pcAmount(pc.today?.fresh,pc.today?.read,compactTokens)),esc,'',undefined,pcAmount(pc.today?.fresh,pc.today?.read,fullNumber))+topLine(pc.indexing?{top:[]}:pc,esc,folders,teamAttributes)+'</a>';
}

export function tokenPaceSummary(state,now,{esc,statusMark},usage=weeklyViews(state,now)) {
  return providers.map(provider=>{
    const v=usage[provider];
    return '<div class="token-pace"><div><b>'+provider+'</b>'+
      weekly(now,provider,v.percent,v.usedAfter?v.at:undefined,v.stale,v.text)+'</div>'+
      paceRow(provider,v.paceView,now,esc,statusMark)+'</div>';
  }).join('');
}

export function providerCard(v,now,{esc,compactTokens,statusMark,href,folders,teamAttributes}) {
  const {provider,limit,fiveHour,thisPc,today}=v;
  const tail=fiveHour?'5h '+Math.round(fiveHour.percent)+'% · reset '+limitTime(fiveHour.reset,now):'';
  const sub=provider==='Claude'?fableLine(now,v,esc,compactTokens,tail):
    subLimit(now,provider,'5h',null,'weekly only',esc);
  const reset=!limit && provider==='Claude'?'Recorded on terminal Claude replies or Check now':Number.isFinite(v.reset)?
    'Reset '+limitTime(v.reset,now)+' · '+(limit?timeLeft(v.reset,now):v.basis):'Reset —';
  const paceLine=paceRow(provider,v.paceView,now,esc,statusMark);
  return '<a class="provider-usage" data-link="usage-'+provider+'" href="'+esc(href)+'">'+
    cardHead(provider,limit?.at,now)+weekly(now,provider,limit?.percent,v.usedAfter?limit.at:undefined)+sub+line(reset,esc,'',undefined,reset+' · '+fullTime(v.reset))+paceLine+
    line('Reset → now · PC '+(v.indexing?'Indexing…':pcAmount(thisPc?.total,thisPc?.cache_read,compactTokens)),esc,'provider-week',undefined,
      'Current limit window since reset · Today starts at 00:00 KST · '+pcAmount(thisPc?.total,thisPc?.cache_read,fullNumber))+
    line('Today · PC '+pcAmount(today?.fresh,today?.read,compactTokens),esc,'',undefined,pcAmount(today?.fresh,today?.read,fullNumber))+topLine(v,esc,folders,teamAttributes)+'</a>';
}
