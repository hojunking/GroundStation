import {value} from './freshness.mjs';

const day=86400000,hour=3600000;
export const stamp=ms=>new Date(ms+9*hour).toISOString();
export const careTime=ms=>stamp(ms).slice(5,16).replace('T',' ');
const k=n=>Number((n/1000).toFixed(1))+'k';

function configEvidence(opened,context,compact,changedAt,limit,windows) {
  if(!Number.isFinite(changedAt))return {config:'unknown',evidence:null};
  if(opened>=changedAt)return {config:'new',evidence:'opened '+careTime(opened)};
  const firstWindow=Math.min(...windows.map(w=>w.startedAt));
  const threshold=limit*1.1, at=Date.parse(context?.at);
  const hasCompact=compact?.at>changedAt && Number.isFinite(compact.pre);
  const highContext=at>changedAt && Number.isFinite(context?.tokens) && context.tokens>threshold;
  if(hasCompact) {
    const config=compact.pre<=threshold?'new':'old';
    if(config==='new' || compact.at>=firstWindow)
      return {config,evidence:'pre '+compact.pre.toLocaleString('en-US')+' at '+careTime(compact.at)};
  }
  if(highContext && at>=firstWindow)
    return {config:'old',evidence:'context '+context.tokens.toLocaleString('en-US')+' at '+careTime(at)};
  if(Number.isFinite(opened) && changedAt>=firstWindow)return {config:'old',evidence:'설정 전 thread'};
  if(!hasCompact && !highContext && !Number.isFinite(opened))return {config:'unknown',evidence:null};
  return {config:'unknown',evidence:windows.length?'창 재시작 '+careTime(firstWindow)+' 뒤 관측 없음':'창 없음 · 관측 없음'};
}

export function inactiveThread(activity,lastTurnAt,now,idleHours) {
  return activity!=='busy' && lastTurnAt!=null && now-lastTurnAt>idleHours*hour;
}

export function codexThreads(state,{compactLimit,rotateBaseline,idleHours},now,nodes) {
  const {configChangedAt,windows=[]}=value(state.codexProcesses,now) ?? {};
  const roster=new Map(nodes.filter(n=>n.kind==='Codex' && n.team!=='미등록').map(n=>[n.id,n]));
  const sessions=new Map((value(state.tokens,now)?.sessions || []).filter(s=>s.provider==='Codex').map(s=>[s.id,s]));
  const threads=[];
  for(const r of value(state.rollouts,now) || []) {
    if(!r.id || r.archived || r.externalImport || sessions.get(r.id)?.parent)continue;
    const node=roster.get(r.id),active=Date.parse(r.statusUpdatedAt);
    if(!node && !r.live && !(active<=now && active>=now-7*day))continue;
    const meter=sessions.get(r.id),opened=Date.parse(r.opened);
    const ageDays=Number.isFinite(opened)?(now-opened)/day:null,baseline=meter?.baseline??null;
    const evidence=configEvidence(opened,r.context,meter?.lastCompact,configChangedAt,compactLimit,windows);
    const reasons=evidence.config==='old'?['옛 한도']:[];
    const recent=meter?.recentBaselines ?? [];
    const baselineHits=recent[0]>=rotateBaseline ? (recent[1]>=rotateBaseline ? 2 : 1) : 0;
    if(baselineHits===2)reasons.push('baseline '+k(baseline));
    const finished=r.verify?.turns.findLast(t=>t.endedAt) ?? r.verify?.lastFinished;
    const ended=Date.parse(finished?.endedAt),budget=finished?.budget;
    const overBudget=budget && ended<=now && ended>=now-7*day &&
      (finished.full>budget.full || finished.capture>budget.photos+budget.retakes);
    const openedAt=Number.isFinite(opened)?opened:null;
    const lastTurnAt=Number.isFinite(active)?active:openedAt;
    const due=reasons.length>0;
    const dormant=due && inactiveThread(r.activity,lastTurnAt,now,idleHours);
    threads.push({...(r.verify && {verify:{...r.verify,overBudget:overBudget?finished:null}}),id:r.id,name:node?.name || meter?.name || r.id.slice(0,8),owner:node?.parentRole || null,
      team:node?.group ?? meter?.team,code:meter?.code,folder:meter?.team,activity:r.activity??null,openedAt,lastTurnAt,ageDays,baseline,baselineHits,
      ...evidence,rotate:{due,dormant,reasons}});
  }
  return threads;
}
