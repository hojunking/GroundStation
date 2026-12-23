// On rollout an already-running console may serve these assets with its previous route table.
let freshness;
try { freshness=await import('./freshness.mjs'); }
catch (error) {
  if (typeof window==='undefined' || !(error instanceof TypeError)) throw error;
  const view=s=>s?.error?'lost':s?.fetched_at?'fresh':'first';
  const usable=s=>view(s)==='fresh';
  freshness={view,usable,steady:usable,lost:s=>!usable(s),failing:s=>view(s)==='lost',value:s=>usable(s)?s.data:undefined};
}
export const {view,usable,steady,lost,failing,value}=freshness;

import {limitTime} from './format.mjs';
export {kstDay,limitTime} from './format.mjs';

export const memoryGB=mb=>(mb/1024).toFixed(1);
export function memoryHint(memory,minutes,groupCount) {
  const {stalls,groups}=memory;
  const stallText=stalls.count ? stalls.count+'번(최장 '+(stalls.maxMs/1000).toFixed(1)+'초)' : '없음';
  return ['멈춤 '+minutes+'분 '+stallText,...groups.slice(0,groupCount).map(g=>g.name+' '+g.count+'개 '+memoryGB(g.privateMB ?? g.mb)+'GB')].join(' · ');
}

// Keep the last reset for week boundaries even when its percentage has expired.
export function quotaObservation(state,now=Date.now(),row) {
  const report=value(state.tokens,now);
  row ??=report?.weeks?.current?.find(w=>w.provider==='Codex');
  const file=value(state.quota,now);
  const observations=[
    {source:'Limit 파일',used:file?.used,windowMinutes:file?.windowMinutes,
      observed:Date.parse(file?.observed || file?.modified),reset:Date.parse(file?.reset)},
    {source:'rollout',used:row?.observed?.percent,observed:row?.observed?.at,reset:row?.end,
      windowMinutes:row?.end>row?.start?(row.end-row.start)/60000:10080},
    {...report?.quota,source:'rollout'}
  ];
  let latest=null;
  for(const q of observations) {
    if(Number.isFinite(q.used) && Number.isFinite(q.observed) && q.observed<=now &&
        (!latest || q.observed>=latest.observed))latest=q;
  }
  return latest;
}

export function latestQuota(state,now=Date.now(),row) {
  const q=quotaObservation(state,now,row);
  return Number.isFinite(q?.reset) && q.reset<=now ? null : q;
}

export function quotaFileLabel(state,now=Date.now()) {
  const reset=Date.parse(state.quota?.data?.reset),latest=quotaObservation(state,now);
  const old=reset<=now || (Number.isFinite(latest?.reset) && Number.isFinite(reset) && reset!==latest.reset);
  return sourceLabels.quota+(old?' · Old window':'');
}

function limitSessions(state,now,quota) {
  // A past reset still releases a stopped session. Never use its percentage.
  quota ??=quotaObservation(state,now);
  if(quota?.reset<=now)quota={reset:quota.reset,windowMinutes:quota.windowMinutes};
  const rollouts=new Map((value(state.rollouts,now) ?? []).map(r=>[r.id,r]));
  const cuts=new Map();
  for(const stop of value(state.tokens,now)?.stops ?? []) {
    const live=rollouts.get(stop.id);
    const started=Date.parse(live?.lastStartedAt);
    if(stop.at>now || (started>stop.at && started<=now) || live?.externalImport)continue;
    const knownReset=stop.reset>stop.at ? stop.reset : null;
    const windowStart=quota?.reset-quota?.windowMinutes*60000;
    const newWindow=stop.at<windowStart || (knownReset && quota?.observed>=knownReset && quota.reset!==knownReset);
    const reset=!newWindow && quota?.reset>stop.at ? quota.reset : knownReset;
    const lowAt=quota?.used<100 && quota.observed>stop.at ? quota.observed : Infinity;
    const releasedAt=Math.min(reset!=null && reset<=now ? reset : Infinity,lowAt);
    if(Number.isFinite(releasedAt)) {
      if(now-stop.at<7*86400000)cuts.set(stop.id,{...stop,releasedAt});
    } else if(!newWindow)cuts.set(stop.id,{...stop,reset});
  }
  return cuts;
}

export function stoppedSessions(state,now=Date.now(),quota) {
  return new Map([...limitSessions(state,now,quota)].filter(([,cut])=>cut.releasedAt==null));
}

function stopLabel(stop,now) {
  return 'Limit으로 멈춤 · '+(Number.isFinite(stop.reset)?limitTime(stop.reset,now)+'에 풀림':'Reset time Not observed');
}

export const labels = { tokenRules:'토큰 규칙', tmpKeep:'tmp KEEP', pcMemory:'이 PC 메모리', claudeLimits:'Claude Limit', agyUsage:'Gemini Limit', optimizationLog:'최적화 기록', inbox:'인박스', tokens:'토큰 계측', teams:'팀 명부', transcripts:'Claude 대화 기록 목록', contexts:'Claude Context', subagents:'Subagents', rules:'규칙 파일', agents: 'Claude', lead: '상태판', jobs: '실행 장부', orderRanges: '주문 배정표',
  splitMode:'분담 mode', workQueue:'콘솔 작업 큐', muted: '숨긴 항목', orders: '주문 파일·색인', handoffs: '상태판', reports: '보고서', index: '세션 색인',
  rollouts: 'rollout', quota: 'Limit 파일', exp: '실험 큐', status: 'GPU Observed', services:'예약 작업', upkeep:'정기 점검', codexProcesses:'Codex 프로세스' };

// The diagnostic feed keeps its source names. These labels belong to the console UI.
export const sourceLabels = {
  splitMode:'Split mode', workQueue:'Work queue',
  tokenRules:'Token rules', tmpKeep:'tmp KEEP', pcMemory:'This PC memory', claudeLimits:'Claude Limit', agyUsage:'Gemini Limit',
  optimizationLog:'Optimization log', inbox:'Inbox', tokens:'Token meter', teams:'Team roster',
  transcripts:'Claude transcript index', contexts:'Claude Context', subagents:'Subagents', rules:'Rule files',
  agents:'Claude', lead:'status board', jobs:'run ledger', orderRanges:'order assignments',
  muted:'Muted items', orders:'Order files and index', handoffs:'status board', reports:'reports',
  index:'Session index', rollouts:'rollout', quota:'Limit file', exp:'Experiment queue', status:'GPU Observed', services:'Scheduled tasks', upkeep:'Upkeep', codexProcesses:'Codex processes'
};

export function teamSourceLabels(teams=[],base=sourceLabels){
  const result={...base};
  for(const [work,keys] of [['ledger',['lead','jobs']],['orders',['orderRanges','handoffs','reports']]]){
    const team=teams.find(t=>t.work===work);
    if(team)for(const key of keys)result[key]=team.code+' '+base[key];
  }
  return result;
}

export function currentContext(session,observed) {
  const compact=session?.lastCompact;
  const after=compact?.at>session?.at;
  if(observed?.tokens!=null && (!session || new Date(observed.at).getTime()>(after?compact.at:session.at)))return observed;
  if(after)return {...observed,tokens:compact.post ?? null,at:new Date(compact.at).toISOString()};
  return session?.context!=null?{...observed,tokens:session.context,at:Number.isFinite(session.at)?new Date(session.at).toISOString():observed?.at}:observed;
}

export function contextLevel(usage, config, provider, codexLimit=160000) {
  const tokens = usage?.tokens;
  if (!Number.isSafeInteger(tokens) || tokens < 0) return { label: usage?.error || 'Context Not observed' };
  const modelWindow=config.models?.[usage.model];
  const window=usage.window ?? modelWindow;
  const limit=provider==='Codex'?codexLimit:(config.compactTokens ?? 300000);
  const exceeds=tokens>=limit;
  return {tokens,limit,percent:100*tokens/limit,estimated:provider==='Claude' && !modelWindow,
    tone:exceeds?'full':'free',label:exceeds?'Auto-compaction 기준 넘음':'여유',
    ...(Number.isSafeInteger(window) && window>0 && {window,windowPercent:100*tokens/window})};
}

const activityStates = {
  waiting:['warn','Needs input'], busy:['run','Busy'], idle:['idle','Idle'], dormant:['dormant','Dormant'], aborted:['bad','Aborted']
};
export function activityDisplay(status,node,now=Date.now()) {
  if (node?.limitStop) {
    const reset=node.limitStop.reset;
    return {kind:'unknown',label:'Stopped by limit · '+(Number.isFinite(reset)?'Resets at '+limitTime(reset,now):'Reset time not observed')};
  }
  if (node?.limitFollowup) return {kind:'unknown',label:'Limit interrupted · not resumed'};
  if(status==='idle' && node?.compressed)return {kind:'idle',label:'Idle (compressed)'};
  const [kind,label]=Object.hasOwn(activityStates,status)?activityStates[status]:['unknown',({'상주 없음':'No session','진행 중':'Active','확인 불가':'Unknown','보관됨':'Archived','모름':'Unknown','닫힘':'Closed'})[status] || status || 'Unknown'];
  return {kind,label:node?.observation && roleBucket(node)==='unobserved'?'Not observed':label,pulse:status==='waiting'};
}

export function sessionState(node) {
  if (node.status==='상주 없음') return 'absent';
  if (node.archived) return 'archived';
  if (node.limitStop || node.limitFollowup) return 'limit';
  return Object.hasOwn(activityStates,node.status) ? node.status : 'unknown';
}

export function roleBucket(node) {
  if(node.archived || node.team==='미등록')return null;
  const state=sessionState(node);
  if(state==='absent')return 'absent';
  if(node.kind==='Gemini' && node.observation)return 'unobserved';
  return state==='waiting' || state==='busy'?'active':state;
}

export function sessionCounts(rows) {
  const counts={active:0,waiting:0,idle:0,dormant:0,unobserved:0,absent:0,unknown:0,aborted:0,limit:0,total:0};
  for(const node of rows) {
    const bucket=roleBucket(node);
    if(!bucket)continue;
    counts[bucket]++;
    counts.total++;
    if(bucket==='active' && node.status==='waiting')counts.waiting++;
  }
  return counts;
}

export function roleHints(counts) {
  const hints=['Not observed '+counts.unobserved,'No session '+counts.absent];
  for(const [key,label] of [['unknown','Unknown'],['aborted','Aborted'],['limit','Limit']])
    if(counts[key])hints.push(label+' '+counts[key]);
  return hints.join(' · ');
}

export const indexedTeams=registry=>(registry?.teams || []).filter(t=>t.indexed!==false);

const streamTitles={점검:'audit',실행:'ops',연구:'research',정리:'optimization',배포:'deploy',재현:'repro',콘솔:'console'};
export const llmFamilies=['opus','fable','sonnet','haiku','astra','neon'];
// Leads, managers and recorders run Opus; Codex roles run astra. Used only when nothing was observed.
const kindModels={Claude:'opus',Codex:'astra',Gemini:'neon'};
export const familyLabel=family=>family && family[0].toUpperCase()+family.slice(1);
export function llmFamily(raw) {
  if(typeof raw!=='string')return null;
  return raw.toLowerCase().split(/[^a-z]+/).find(word=>llmFamilies.includes(word)) ?? 'other';
}
function streamWords(stream) {
  return (stream || '').split('·').map(word=>word.trim()).filter(Boolean)
    .map(word=>Object.hasOwn(streamTitles,word)?streamTitles[word]:word);
}
export function roleParts(row) {
  const roleWord=row.role==='미등록' || row.roleType==='other'?null:row.roleType || null;
  const words=streamWords(row.stream);
  const roleModel=words.map(word=>word.toLowerCase()).find(word=>llmFamilies.includes(word)) ?? null;
  const task=words.filter(word=>!llmFamilies.includes(word.toLowerCase()) && !/^(claude|codex|gemini)$/i.test(word)).join('·');
  return {roleWord,task,roleModel};
}

export function sessionModel(state,now=Date.now(),teams=[]) {
  const ledger=teams.find(t=>t.work==='ledger')?.folder;
  const cuts=[...limitSessions(state,now).values()];
  const rows=key=>value(state[key],now) || [];
  const agents=rows('agents').filter(s=>!s.readError);
  const imported=rows('rollouts').filter(r=>r.externalImport);
  const measuredSessions=value(state.tokens,now)?.sessions ?? [];
  const reviews=new Set(measuredSessions.filter(s=>s.parent).map(s=>s.id));
  const rollouts=rows('rollouts').filter(r=>!r.externalImport && !reviews.has(r.id));
  const registry=value(state.teams,now);
  const transcripts=state.transcripts?.ok===false ? undefined : value(state.transcripts,now);
  const children=value(state.subagents,now)?.rows || [];
  const excludedKeys=new Set();
  const nodes=[], notes=[...(registry?.notes || [])], claimed=new Set();
  const names=new Map(rows('index').map(t=>[t.id,t.name]));
  function note(node,detail) {notes.push({target:node.name,detail,key:node.archived?undefined:node.key,team:node.group});}

  function attach(row,team,session,registered=true) {
    const isCodex=row.kind==='Codex';
    const id=session?.id || row.id;
    const stream=streamWords(row.stream).join('·');
    const {roleWord,task,roleModel}=roleParts(row);
    const measured=id && measuredSessions.filter(s=>!s.parent && s.provider===row.kind && s.id.startsWith(id));
    const metered=measured?.length===1?measured[0]:null;
    let context=isCodex?session?.context:row.kind==='Claude'?value(state.contexts,now)?.[id]:undefined;
    const raw=(isCodex?session?.model:context?.model) || metered?.lastModel;
    const llm=raw?{family:llmFamily(raw),from:'observed',raw}:
      roleModel?{family:roleModel,from:'role',raw:roleModel}:
      kindModels[row.kind]?{family:kindModels[row.kind],from:'kind',raw:kindModels[row.kind]}:null;
    const identity={key:row.key || team+'/'+id,id,team,group:team,rosterStatus:row.status,
      roleWord,task,llm,
      title:row.roleAbbr ? row.role : [stream,row.roleType].filter(Boolean).join(' ')};
    if(!isCodex && row.kind!=='Claude') {
      const node={...row,...identity,status:row.status,observation:row.kind==='Gemini'?'Not observed · 사용자가 여는 창':'Not observed'};
      nodes.push(node);return node;
    }
    const source=state[isCodex?'rollouts':'agents'];
    context=session?.compressed?undefined:currentContext(metered,context);
    if(context && raw && !context.model)context={...context,model:raw};
    let status=session?.status || session?.activity || (session && !session.missing?'확인 불가':'상주 없음');
    let stateHint;
    if (session?.archived) status='보관됨';
    else if (registered && (!id || row.status==='상주 없음')) status='상주 없음';
    else if (lost(source,now) || session?.error && !session.missing) status='확인 불가';
    else if (registered && row.status==='진행 중') {
      if (isCodex && session?.missing) status='상주 없음';
      else if (isCodex && session?.compressed) stateHint='Idle (compressed) · Last activity is the rollout file modification time';
      else if (isCodex && !['확인 불가','모름','unknown'].includes(status) && now-Date.parse(session?.last_event)>86400000)
        status='dormant'; // Same event boundary as watchThreads, independent of source.
      else if (!isCodex && !session) {
        if (!transcripts) stateHint='대화 기록 목록 Not observed';
        else if (transcripts.some(t=>t.id.startsWith(id.toLowerCase()))) status='dormant';
      }
    }
    const matching=isCodex && id && !session?.archived ? cuts.filter(s=>s.id.startsWith(id)) : [];
    const cut=matching.length===1?matching[0]:null;
    const stop=cut?.releasedAt==null ? cut : null;
    const followup=registered && cut?.releasedAt!=null && !(session?.error && !session.missing) ? cut : null;
    if(stop)status=stopLabel(stop,now);
    if(followup)status='Limit으로 끊김 · 이어 가지 않음';
    if (status==='dormant') stateHint='Dormant(휴면): 명부에 세션이 있고 이어 열 수 있음 · 지금 닫힘'+
      (isCodex?' · 마지막 기록 24시간 넘음':'');
    const node={...row,...session,...identity,kind:row.kind,name:row.name,liveName:session?.name,
      status,stateHint,...(stop && {limitStop:stop}),...(followup && {limitFollowup:followup}),context:status==='확인 불가'?undefined:context,
      humanAt:isCodex?session?.humanAt:context?.humanAt, reply:isCodex?session?.reply:context?.reply,
      advisor:row.layer==='side',lastActivity:context?.growthAt || session?.last_event || context?.lastEvent || context?.at,
      totalTokens:isCodex?session?.totalTokens:context?.totalTokens};
    if (row.kind==='Claude') {
      node.children=children.filter(s=>s.parentId===id);
      if (view(state.contexts,now)==='lost' && metered?.context==null) node.context={error:'Context Unknown'};
    }
    if (ledger && team===ledger && row.roleType==='manager')
      node.jobs=rows('jobs').filter(j=>j.by===row.name);
    nodes.push(node);
    return node;
  }
  for (const team of registry?.teams || []) {
    for (const row of team.rows) {
      const isCodex=row.kind==='Codex';
      if (isCodex && row.id && imported.some(r=>r.id.startsWith(row.id)) && !rollouts.some(r=>r.id?.startsWith(row.id))) {
        excludedKeys.add(row.key); continue;
      }
      const inventory=isCodex?rollouts:row.kind==='Claude'?agents:[];
      const hits=row.id?inventory.filter(s=>s.id?.toLowerCase().startsWith(row.id)):[];
      const session=hits.length===1?hits[0]:null;
      if (session) claimed.add(row.kind+'/'+session.id);
      if(row.status==='닫힘') {
        excludedKeys.add(row.key);
        for (const hit of hits) claimed.add(row.kind+'/'+hit.id);
        continue;
      }
      const node=attach(row,team.name,session);
      if(node.observation || (!row.id && isCodex && !row.autoId))continue;
      const observed=steady(state.teams,now) && steady(state[isCodex?'rollouts':'agents'],now);
      if (hits.length>1) {node.status='확인 불가';delete node.limitStop;delete node.limitFollowup;if(observed)note(node,'ID 접두사가 겹침 · '+row.id);continue;}
      if (!row.id && (row.status==='진행 중' || row.autoId)) {note(node,'ID 없음');continue;}
      if (!observed || !row.id || session?.error && !session.missing) continue;
      if (row.status==='진행 중' && (session?.archived || node.status==='상주 없음' && (row.kind!=='Claude' || transcripts)))
        note(node,'Active · '+(session?.archived?'보관됨':'살아 있는 '+row.kind+' 세션 없음'));
    }
    const ids=new Set(nodes.filter(n=>n.team===team.name && n.kind==='Claude').map(n=>n.id));
    for (const n of nodes.filter(n=>n.team===team.name && n.advisor))
      n.children=children.filter(s=>ids.has(s.parentId) && /fable/i.test(s.model || ''));
  }
  for (const [kind,inventory] of [['Claude',agents],['Codex',rollouts]]) {
    for (const session of inventory) {
      if (claimed.has(kind+'/'+session.id) || kind==='Codex' && !session.live && !session.archived) continue;
      const name=(kind==='Codex'?names.get(session.id):session.name) || session.id;
      const node=attach({kind,name,role:'미등록',roleType:'other'},'미등록',session,false);
      if (!session.archived && registry && steady(state.teams,now) && !registry.incomplete &&
          steady(state[kind==='Claude'?'agents':'rollouts'],now)) note(node,'살아 있으나 어느 명부에도 없음 · '+session.id.slice(0,8));
    }
  }
  return {nodes,notes:notes.filter(note=>!excludedKeys.has(note.key))};
}

export function graphFromSources(state,layout) {
  return sessionModel(state,undefined,layout?.teams).nodes.filter(n=>!n.archived && n.team!=='미등록');
}
