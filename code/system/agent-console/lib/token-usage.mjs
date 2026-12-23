import {tokenProviders} from '../public/token-split.mjs';
export {tokenProviders};
export const kinds=['queue','message','monitor','ledger'];
// Count closely spaced Gemini requests as potential cache hits.
const geminiCacheMinutes=5;
const ledger=/(?:ROSTER\.md|HANDOFF|jobs\.tsv|DECISIONS|_ops[\\/](?:handoff|reports|orders|reference)|STATUS|상태판)/i;
const patchPaths=/^[\t ]*\*{3} (?:Update|Add) File:[ \t]*([^\r\n]+)/gm;
export function toolMask(name,input) {
  const raw=typeof input==='string'?input:JSON.stringify(input ?? {});
  const tool=String(name).split(/[./]/).at(-1);
  let mask=/exp\.mjs/i.test(raw)?1:0;
  if (/^(?:SendMessage|ListAgents)$/i.test(tool) || /\bcodex(?:\.exe)?(?:\\?["'])?\s+queue\b/i.test(raw)) mask|=2;
  if (/(?:127\.0\.0\.1:80(?:80|81|90|95|96)\b|\bclaude(?:\.exe)?\s+agents\b|\bnvidia-smi\b)/i.test(raw)) mask|=4;
  if (/^(?:Edit|Write|MultiEdit|NotebookEdit)$/i.test(tool)) {
    let args=input;
    if (typeof args==='string') { try {args=JSON.parse(args);} catch {args=null;} }
    if (ledger.test(args?.file_path || args?.notebook_path || args?.path || '')) mask|=8;
  } else if (/apply_patch/i.test(tool) || /\bapply_patch\b/.test(raw) || raw.trimStart().startsWith('*** Begin Patch')) {
    const patch=raw.replace(/\\r\\n|\\n/g,'\n');
    if ([...patch.matchAll(patchPaths)].some(m=>ledger.test(m[1]))) mask|=8;
  }
  if (tool==='parallel' && name==='multi_tool_use.parallel') {
    let args=input;
    if(typeof args==='string'){try {args=JSON.parse(args);} catch {args=null;}}
    for(const call of Array.isArray(args?.tool_uses)?args.tool_uses:[]) mask|=toolMask(call.recipient_name,call.parameters);
  }
  return mask;
}

export const dayMs=86400000;
export const kstDay=at=>new Date(at+9*3600000).toISOString().slice(0,10);
export const firstDay=now=>Date.parse(kstDay(now-6*dayMs)+'T00:00:00+09:00');
export const meterStart=now=>firstDay(now)-dayMs;
function counters() {
  return {requests:0,fresh:0,read:0,write:0,wakes:0,recache:0,compactWakes:0,compactWakeWrites:0,humanWakes:0,peerWakes:0,otherWakes:0,
    compactions:0,autoCompacts:0,idleCompacts:0,manualCompacts:0,unknownCompacts:0,steps:0,tracked:0,management:0,
    coldOnly:0,coldTokens:0,postOnly:0,postTokens:0,trackingSteps:0,trackingTokens:0,overheadBase:0,
    ...Object.fromEntries(kinds.flatMap(k=>[[k+'Count',0],[k+'Tokens',0]]))};
}
function sum(to,from) { for (const k of Object.keys(to)) to[k]+=from[k] ?? 0; }
export function modelFamily(model) {
  if(typeof model!=='string')return null;
  const family=/^claude-(fable|opus|sonnet|haiku)\b/i.exec(model)?.[1];
  return family?family[0].toUpperCase()+family.slice(1).toLowerCase():'Other';
}
const modelCounts=()=>({fresh:0,read:0,requests:0});
export function wakeClass(r,ttl) {
  const gemini=r.provider==='Gemini', recache=gemini?r.input:r.written;
  const idle=r.previous!=null && r.at-r.previous>(gemini?geminiCacheMinutes:ttl)*60000;
  const compactWake=!gemini && idle && !!r.afterCompact;
  return {recache,compactWake,wake:idle && !compactWake && recache>=50000};
}

export function summarizeRequests(rows,now,ttl,compactions=[]) {
  const sessions=new Map(), providers={}, cutoff=firstDay(now);
  const modelTimes=new Map();
  function getSession(r) {
    const key=r.provider+'/'+r.session;
    if(!sessions.has(key))sessions.set(key,{id:r.session,provider:r.provider,at:null,context:null,lastCompact:null,days:{},
      ...(r.provider==='Claude' && {models:{}})});
    return sessions.get(key);
  }
  for (const c of compactions) {
    const session=getSession(c), day=kstDay(c.at);
    const category=c.trigger==='manual'?'manualCompacts':c.precomputed?'idleCompacts':c.trigger==='auto'?'autoCompacts':'unknownCompacts';
    const value={compactions:1,[category]:1};
    sum(session.days[day]??=counters(),value);sum(providers[c.provider]??=counters(),value);
    session.lastCompact={at:c.at,trigger:c.trigger,precomputed:!!c.precomputed,pre:c.pre,post:c.post};
  }
  for (const r of rows) {
    if (r.at<cutoff || r.at>now) continue;
    const session=getSession(r), day=kstDay(r.at);
    if(!r.side && typeof r.model==='string' && r.at>=(modelTimes.get(session) ?? 0)) {
      session.lastModel=r.model;
      modelTimes.set(session,r.at);
    }
    if(r.provider==='Codex' && r.afterCompact) {
      const samples=session.afterCompactContexts??=[];
      samples.push({at:r.at,tokens:r.input+r.written+r.cached});
      samples.sort((a,b)=>b.at-a.at);
      if(samples.length>3)samples.pop();
    }
    const fresh=r.input+r.written+r.output;
    const {recache,compactWake,wake}=wakeClass(r,ttl);
    const row={fresh,read:r.cached,write:r.written,requests:1,wakes:+wake,recache:wake?recache:0,
      compactWakes:+compactWake,compactWakeWrites:compactWake?r.written:0,steps:+!!r.mask,tracked:r.mask?fresh:0};
    // Tracking pays for the whole request, including any cache wake.
    if(r.mask){row.trackingSteps=1;row.trackingTokens=fresh;}
    else if(wake){row.coldOnly=1;row.coldTokens=recache;}
    else if(compactWake){row.postOnly=1;row.postTokens=r.written;}
    if(wake)row[(r.origin==='human' || r.origin==='peer'?r.origin:'other')+'Wakes']=1;
    kinds.forEach((k,i)=>{if(r.mask & (1<<i)) {row[k+'Count']=1;row[k+'Tokens']=fresh;}});
    sum(session.days[day]??=counters(),row);
    if(r.provider==='Claude') {
      const family=modelFamily(r.model);
      if(family) {
        const models=session.models[day]??={};
        sum(models[family]??=modelCounts(),row);
      }
    }
    sum(providers[r.side?'Claude 하위':r.provider]??=counters(),row);
    if (!r.side && r.at>=(session.at ?? 0)) {
      session.at=r.at;session.context=r.input+r.written+r.cached;
    }
  }
  return {sessions:[...sessions.values()],providers};
}
export function tokenRosterLookup(registry) {
  const roster=(registry?.teams || []).flatMap(team=>team.rows.filter(row=>row.id).map(row=>({row,team})));
  return (provider,id)=>{
    const hits=roster.filter(({row})=>row.kind===provider && id.startsWith(row.id.toLowerCase()));
    return hits.length===1?hits[0]:null;
  };
}
function medianContext(samples=[]) {
  if(!samples.length)return null;
  const sorted=samples.map(r=>r.tokens).sort((a,b)=>a-b);
  const mid=Math.floor(sorted.length/2);
  return sorted.length%2?sorted[mid]:(sorted[mid-1]+sorted[mid])/2;
}
function providerPeriods() {
  const period=()=>Object.fromEntries(tokenProviders.map(p=>[p,counters()]));
  return {today:period(),week:period()};
}
const teamCode = t => t.abbr || t.name;
export const sessionKey=(provider,id)=>provider+'/'+id.toLowerCase();

export function teamCandidates(raw,registry,pins,now) {
  const match=tokenRosterLookup(registry), candidates=new Map(), unknown=new Set();
  function assignment(provider,session,{team,row}) {
    return {provider,session,folder:team.name,code:teamCode(team),kind:team.kind ?? null,
      role_type:row.roleType ?? null,assigned_at:now};
  }
  function add(provider,id) {
    const session=id.toLowerCase(),key=sessionKey(provider,session);
    if(pins.has(key) || candidates.has(key) || unknown.has(key))return;
    const hit=match(provider,session);
    if(!hit){unknown.add(key);return;}
    candidates.set(key,assignment(provider,session,hit));
  }
  for(const s of raw.sessions)add(s.provider,s.id);
  for(const r of raw.ledger ?? [])add(r.provider,r.session);
  // Resolve only after every direct match, independent of request and ledger order.
  if(raw.parents)for(const key of unknown){
    if(!key.startsWith('Codex/'))continue;
    const session=key.slice('Codex/'.length),seen=new Set([session]);
    let id=session;
    while((id=raw.parents[id]) && !seen.has(id)){
      seen.add(id);
      const parentKey=sessionKey('Codex',id);
      let team=pins.get(parentKey) ?? candidates.get(parentKey);
      if(!team){
        const hit=match('Codex',id);
        if(hit)team=assignment('Codex',id,hit);
      }
      if(team){
        candidates.set(key,{...team,session,assigned_at:now});
        unknown.delete(key);
        break;
      }
    }
  }
  return {candidates,unknown:unknown.size};
}

// The roster determines both table order and the folder names shown on hover.
export function tokenTeamRows(registry, fields, pins) {
  const teams=new Map();
  for (const t of registry?.teams || []) {
    const code=teamCode(t);
    if (!teams.has(code)) teams.set(code,{name:code,folders:[],...fields()});
    teams.get(code).folders.push(t.name);
  }
  for(const {code,folder} of pins ?? []) {
    if(!teams.has(code))teams.set(code,{name:code,folders:[],...fields()});
    const folders=teams.get(code).folders;
    if(!folders.includes(folder))folders.push(folder);
  }
  teams.set('명부 밖',{name:'명부 밖',folders:[],...fields()});
  return teams;
}
export function tokenReport(raw,registry,now=Date.now(),pins) {
  const today=kstDay(now), week=counters(), current=counters(), sessions=[];
  const byProvider=providerPeriods(),byModel={today:{},week:{}};
  const assigned=s=>pins?.get(sessionKey(s.provider,s.id));
  const teams=tokenTeamRows(registry,()=>({today:counters(),week:counters(),byProvider:providerPeriods()}),
    raw.sessions.map(assigned).filter(Boolean));
  const teamOrder=[...teams.keys()];
  let overheadReady=true;
  const systemCodes=new Set(registry?.teams?.filter(t=>t.kind==='system').map(teamCode));
  const groups=['시스템','조율','작업'];
  const days=Array.from({length:7},(_,i)=>({date:kstDay(now-(6-i)*dayMs),
    providers:Object.fromEntries(tokenProviders.map(p=>[p,0])),teams:Object.fromEntries(teamOrder.map(code=>[code,0])),groups:Object.fromEntries(groups.map(g=>[g,counters()]))}));
  const matchTeam=tokenRosterLookup(registry);
  for(const s of raw.sessions) {
    const parent=s.provider==='Codex' && raw.parents?.[s.id];
    const pin=assigned(s),match=matchTeam(s.provider,s.id),name=pin?.folder ?? match?.team.name ?? '명부 밖';
    const role=(pin?pin.role_type:match?.row.roleType) ?? '미등록';
    const group=(pin?pin.kind:match?.team.kind)==='system'?'시스템':['lead','mgr','manager'].includes(role)?'조율':'작업';
    const code=pin?.code ?? (match?teamCode(match.team):'명부 밖');
    const target=teams.get(code);
    if(group==='시스템')systemCodes.add(code);
    const modelTotals={};
    let wakes=0;
    for(const d of days) {
      const value=s.days[d.date];if(!value) continue;
      for(const [family,counts] of Object.entries(s.models?.[d.date] ?? {})) {
        modelTotals[family]=(modelTotals[family] ?? 0)+counts.fresh;
        sum(byModel.week[family]??=modelCounts(),counts);
        if(d.date===today)sum(byModel.today[family]??=modelCounts(),counts);
      }
      if(value.requests && value.coldOnly==null)overheadReady=false;
      const total={...value};
      if(group==='시스템'){
        Object.assign(total,{coldOnly:0,coldTokens:0,postOnly:0,postTokens:0,trackingSteps:0,trackingTokens:0,
          management:0,overheadBase:0});
      }else{
        total.overheadBase=value.fresh;
        total.management=(value.coldTokens ?? 0)+(value.postTokens ?? 0)+(value.trackingTokens ?? 0);
      }
      d.providers[s.provider]+=value.fresh;
      d.teams[code]+=value.fresh;
      sum(d.groups[group],total);sum(target.week,total);sum(week,total);wakes+=total.wakes;
      sum(target.byProvider.week[s.provider],total);sum(byProvider.week[s.provider],total);
      if(d.date===today){
        sum(target.today,total);sum(current,total);
        sum(target.byProvider.today[s.provider],total);sum(byProvider.today[s.provider],total);
      }
    }
    if (match?.row.status==='닫힘') continue;
    const model=Object.keys(modelTotals).sort((a,b)=>modelTotals[b]-modelTotals[a] || a.localeCompare(b))[0];
    sessions.push({id:s.id,provider:s.provider,name:match?.row.name ?? s.id.slice(0,8),team:name,code,role:match?.row.role || role,
      ...(parent && {parent}),
      ...(model && {model}),
      ...(s.lastModel && {lastModel:s.lastModel}),
      ...(s.provider==='Codex' && {baseline:medianContext(s.afterCompactContexts),
        recentBaselines:(s.afterCompactContexts ?? []).slice(0,2).map(sample=>sample.tokens)}),
      context:s.context,at:s.at,lastCompact:s.lastCompact,today:s.days[today]?.fresh ?? 0,wakes});
  }
  for(const code of systemCodes){
    const team=teams.get(code);
    if(team && !team.week.overheadBase)team.systemOnly=true;
  }
  sessions.sort((a,b)=>b.today-a.today || (b.at??0)-(a.at??0));
  // A retained schema 6 snapshot has Claude totals but no model breakdown yet.
  const hasModelData=raw.sessions.every(s=>s.provider!=='Claude' || s.models);
  return {overheadReady,quota:raw.quota ?? null,stops:(raw.stops ?? []).filter(s=>!raw.parents?.[s.id]),today:current,week,byProvider,...(hasModelData && {byModel}),
    teams:[...teams.values()],teamOrder,sessions,days,providers:raw.providers};
}
