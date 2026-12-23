import {byCode,byWork,systemFolder} from './teams.mjs';
import { quotaObservation, latestQuota, limitTime, stoppedSessions, currentContext, contextLevel, sessionModel, labels as baseLabels, teamSourceLabels } from '../public/hierarchy.mjs';
import {pcSuggestions} from './pc-suggestions.mjs';
import { failing, usable, value } from '../public/freshness.mjs';
import {claudeLimitAt,claudeUsedAfter} from '../public/provider-usage.mjs';
import { fleetRows, queueIdleGpus } from '../public/schedule.mjs';

import {addCareIssues,careDefaults,careTime,codexCare} from './codex-care.mjs';
import {activeMutes} from './mute.mjs';
import {claudeLive} from './claude-status.mjs';
import {upkeepOwners,upkeepLate,upkeepTracker,overdueNow} from './upkeep.mjs';
import {orderReports} from '../public/orders.mjs';
import {dailyGaps} from './daily-reports.mjs';

const rank={bad:0,warn:1,info:2};
import {compactTokens,elapsed} from '../public/format.mjs';
const hour=3600000;
function jobTime(value) {
  return Date.parse(/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d$/.test(value) ? value.replace(' ','T')+'+09:00' : value);
}


function agentIssues({tracking,tools,nodes,state,limits,context,codexCareConfig,ttlMinutes,paused,ledger,teams,now=Date.now()}) {
  if (!limits) return [];
  const issues=[];
  const current=k=>value(state[k],now);
  const find=(group,depth)=>nodes.find(n=>n.group===group && n.depth===depth);
  const root=find('agent-console',1)||find(systemFolder(teams),0);
  function add(origin,level,category,target,detail,action,node=root,subject,advice) {
    issues.push({level,scope:category==='출처'?'출처':'에이전트 체계',category,target,detail,action,key:node?.key,...(subject && {subject}),...(level==='info' && advice===false && {advice:false})});
    if(tracking)tracking.set(issues.at(-1),typeof origin==='string'?{kind:origin,provider:node?.kind,
      owner:['context','compact','followup','jobs'].includes(origin)?node?.role:undefined}:origin);
  }
  const byId=id=>nodes.find(n=>id && (n.id===id || n.id?.startsWith(id)));
  const sessions=(current('tokens')?.sessions || []).filter(s=>!s.parent);
  const account=current('claudeLimits'), weekly=account?.seven_day;
  const weeklyUsed=weekly?.used_percentage;
  const compactNodes=new Set(), compactSessions=new Set();
  const rested=s=>now-s.at>=(context?.compactIdleMinutes ?? 10)*60000;
  const ratio=context?.compactNeedRatio ?? 0.8;
  for (const s of sessions) {
    if (!['Claude','Codex'].includes(s.provider) || !s.role || s.role==='미등록' || paused.has(s.team)) continue;
    const node=nodes.find(n=>n.kind===s.provider && n.id && s.id?.startsWith(n.id) && n.group===s.team);
    if (!node || node.archived || node.compressed || node.status!=='idle' || node.group==='미등록') continue;
    const cur=currentContext(s,node.context)?.tokens, claude=s.provider==='Claude';
    const limit=claude ? context?.compactTokens ?? 300000 : codexCareConfig?.compactLimit ?? careDefaults.compactLimit;
    if(!rested(s))continue;
    const near=cur>=ratio*limit;
    const expires=s.at+ttlMinutes*60000;
    const manual=claude && cur>=context?.idleCompactTokens && now<expires && weeklyUsed>=limits.quotaWarn && Date.parse(weekly.resets_at)>expires;
    if (!near && !manual) continue;
    const reasons=[];
    if (near) reasons.push('자동 압축 기준 '+limit/10000+'만의 '+Number((100*cur/limit).toFixed(1))+'%');
    if (manual) reasons.push('주간 사용 '+weeklyUsed+'%라 쉰 뒤 자동 압축 안 됨 · 관측 '+limitTime(claudeLimitAt(account,now),now)+' KST');
    const detail='Compact 필요 · 맥락 '+(cur/10000).toFixed(1)+'만 · '+reasons.join(' · ');
    add('compact','bad','Context',node.name,detail,manual?limitTime(expires,now)+' KST 전에 /compact':'다음 일 주기 전에 /compact',node,'compact-need/'+node.key);
    issues.at(-1).compactContext=cur;
    compactNodes.add(node);
    compactSessions.add(s);
  }
  for (const n of nodes) {
    if (n.archived) continue;
    if (n.status==='waiting') add('waiting','bad','입력 대기',n.name,'사용자 입력 또는 허가 대기','그 세션 창을 열어 답하기',n);
    if (paused.has(n.group)) continue;
    if(n.limitFollowup) {
      const {at,releasedAt}=n.limitFollowup;
      add('followup','warn','토큰','Limit으로 끊긴 턴 · '+n.name,limitTime(at,now)+'에 끊김 · '+limitTime(releasedAt,now)+'에 풀림 · 그 뒤 새 턴 없음',
        '끊긴 작업을 이어 가거나 세션을 닫기',n,'limit-followup/'+n.key);
    }
    if ((n.error && !n.missing) || n.statusError) add('sessionError','warn','출처',n.name,n.statusError || n.error,'형식 변경 확인',n);
    if (n.context?.error && (!n.context.missing || n.team!=='미등록')) add('sessionError','warn','출처',n.name,n.context.error,'형식 변경 확인',n);
    if (compactNodes.has(n) || ['dormant','상주 없음','닫힘','보관됨','확인 불가'].includes(n.status)) continue;
    const c=contextLevel(n.context,context ?? {},n.kind,codexCareConfig?.compactLimit);
    if (c.tone==='full') {
      const codex=n.kind==='Codex';
      const reason=codex?'자동 압축 기준의 '+Number(c.percent.toFixed(1))+'% · Auto-compaction 안 됨':c.label;
      add('context','warn','Context',n.name,'Context '+Number((c.tokens/10000).toFixed(1))+'만 · '+reason,
        codex?'새 창':'다음 요청에서 Compaction되는지 확인. 안 되면 세션 다시 열기',n);
    }
  }
  for (const j of paused.has(ledger) ? [] : current('jobs') || []) {
    const t=jobTime(j.end) || jobTime(j.start);
    if (t>=now-limits.jobDays*24*hour && t<=now && Number(j.tokens)>=limits.jobTokens) {
      add('jobs','warn','토큰',j.name,compactTokens(Number(j.tokens))+' 토큰 · '+j.by,'작업 범위 나누기',nodes.find(n=>n.name===j.by)||find(ledger,0));
    }
  }
  const observationAge=at=>' · 관측 '+elapsed((now-at)/60000)+' 전';
  const lastUsage=(used,at)=>'Last usage '+used+'% · observed '+limitTime(at,now)+' KST · '+elapsed((now-at)/60000)+' ago';
  const q=latestQuota(state,now);
  if (q) {
    const stale=now-q.observed>limits.quotaHours*hour;
    const release=Number.isFinite(q.reset)?limitTime(q.reset,now)+'에 풀림':'Reset time Not observed';
    if (q.used>=100) {
      const names=[...stoppedSessions(state,now,q).keys()].map(id=>
        nodes.find(n=>n.kind==='Codex' && (n.id===id || n.limitStop?.id===id))?.name ||
        current('index')?.find(r=>r.id===id)?.name || id.slice(0,8));
      add({kind:'quota',reset:q.reset},'bad','토큰','Codex Limit 100%',release+' · 멈춘 세션 '+names.length+'개'+(names.length?' ('+names.join(', ')+')':''),
        'Reset 후 작업 재개',null);
    } else if (q.used>=limits.quotaWarn) {
      add({kind:'quota',reset:q.reset},q.used>=limits.quotaBad?'bad':'warn','토큰','Codex 계정 Limit','Usage '+q.used+'% · '+release+
        (stale?observationAge(q.observed):''),'남은 Limit 확인',null);
    } else if (stale) add({kind:'quota',reset:q.reset},'info','토큰','Codex 계정 Limit',lastUsage(q.used,q.observed),'Overview Codex 카드의 Check now 또는 다음 Codex 턴으로 갱신',null,undefined,false);
  }
  if (Date.parse(weekly?.resets_at)>now) {
    const at=claudeLimitAt(account,now), used=weekly.used_percentage;
    const usedAfter=claudeUsedAfter(sessions,at);
    const stale=now-at>limits.quotaHours*hour;
    if (used>=limits.quotaWarn) {
      const bad=used>=limits.quotaBad;
      add({kind:'claudeLimits',reset:Date.parse(weekly.resets_at)},bad?'bad':'warn','토큰','Claude 계정 Limit','Usage '+(usedAfter?'≥':'')+used+'% · observed '+limitTime(at,now)+' KST · Reset '+
        limitTime(Date.parse(weekly.resets_at),now)+(stale && used<100?observationAge(at):''),bad?'Reset 후 작업 재개':'남은 Limit 확인',null);
    } else if (stale) {
      add({kind:'claudeLimits',reset:Date.parse(weekly.resets_at)},'info','토큰','Claude 계정 Limit',lastUsage(used,at)+(usedAfter?' · 그 뒤 이 PC Claude 사용 있음':''),'Claude 사용 중 30분 자동 확인을 기다리거나 Overview Claude 카드의 Check now로 claude -p 조회',null,undefined,false);
    }
  }
  if(!tools || tools.includes('gemini')){
    const usage=current('agyUsage'),week=usage?.seven_day;
    const reset=Date.parse(week?.resets_at),used=week?.used_percentage;
    if(reset>now && Number.isFinite(used) && used>=limits.quotaWarn && used<=100){
      const bad=used>=limits.quotaBad,at=Date.parse(usage.observed_at);
      const observation=Number.isFinite(at)?' · observed '+limitTime(at,now)+' KST':'';
      add({kind:'agyUsage',reset},bad?'bad':'warn','토큰','Gemini 계정 Limit','Usage '+used+'%'+observation+' · Reset '+
        limitTime(reset,now)+(now-at>limits.quotaHours*hour && used<100?observationAge(at):''),
        bad?'Reset 후 작업 재개':'남은 Limit 확인',null);
    }
  }
  if (new Date(now+9*hour).getUTCHours()>=context?.compactHintHour) {
    const busy=new Set(nodes.filter(n=>n.kind==='Claude' && n.status==='busy').map(n=>n.id));
    const candidates=[];
    let cold=0;
    for (const s of sessions) {
      if (compactSessions.has(s) || s.provider!=='Claude' || !s.role || s.role==='미등록' || paused.has(s.team)) continue;
      const tokens=currentContext(s)?.tokens;
      if (!rested(s) || !(tokens>=context.idleCompactTokens) || tokens>=ratio*(context.compactTokens ?? 300000)) continue;
      if (!busy.has(s.id) && now-s.at>=ttlMinutes*60000) cold++;
      else candidates.push({name:s.name,busy:busy.has(s.id),tokens});
    }
    candidates.sort((a,b)=>b.tokens-a.tokens);
    if (candidates.length) {
      const names=candidates.slice(0,6).map(s=>s.name+(s.busy?'(작업 중)':'')+' '+(s.tokens/10000).toFixed(1)+'만');
      const detail=candidates.length+'개 · '+names.join(' · ')+(candidates.length>names.length?' 외 '+(candidates.length-names.length)+'개':'')+
        (cold?' · 식음 '+cold+'개(지금 압축 이득 없음)':'');
      add('candidates','info','토큰','퇴근 전 /compact 후보',detail,'쉬는 session에 /compact',null,'compact-candidates');
    }
  }
  const rules=current('rules');
  if (rules?.findings?.length) {
    const c=rules.counts;
    const totals=[['크기',['auto-cap','bundle-cap','order-cap','size-cap','common-cap'].reduce((n,k)=>n+(c[k] || 0),0)],['머리',(c['head-field'] || 0)+(c['head-missing'] || 0)],
      ['보호 범위',Object.keys(c).filter(k=>k.endsWith('-scope')).reduce((n,k)=>n+c[k],0)],
      ['경로',c['path-missing']],['옛 경로',(c['old-place'] || 0)+(c['old-ref'] || 0)+(c['old-left'] || 0)]];
    const detail=totals.filter(([,n])=>n).map(([label,n])=>label+' '+n).join(' · ');
    add('rules','info','규칙 파일','규칙 양식 검사 '+rules.findings.length+'건',detail,'보고만(FORMATS §9) · CLI로 목록 보기',root,'rules/format');
  }
  const over=rules?.load?.twoWeeks;
  if (over?.length) add('load','info','규칙 파일','하중 목표 두 주 이어 넘음 '+over.length+'개',
    over.map(f=>f.file+' '+f.kib.toFixed(1)+' KiB / '+f.target.toFixed(1)+' KiB').join(' · '),
    '그 팀 lead가 task 사이에 줄임 (FORMATS §5.1)',root,'rules/load');
  for (const s of current('subagents')?.rows || []) {
    if (s.finished===false && now-Date.parse(s.modified)>limits.subagentHours*hour) add('subagents','warn','구성',
      s.parentName+' · '+(s.agentType || 'Subagents'),'마지막 기록 후 '+elapsed((now-Date.parse(s.modified))/60000)+' elapsed · 미종료','세션 확인',byId(s.parentId));
  }
  for (const e of current('subagents')?.errors || []) add({kind:'source',source:'subagents'},'warn','출처',e.name,'Subagents 메타정보 읽기 실패','형식 변경 확인',byId(e.parentId));
  return issues;
}

// Board and care consumers use ok to decide whether an observation is available.
export function observedState(state,now) {
  return Object.fromEntries(Object.entries(state).map(([key,s])=>[key,{...s,ok:usable(s,now)}]));
}

// One history per console. Re-reading a cached observation must never extend a notice.
export function weeklyResetTracker() {
  const previous=new Map(),changes=new Map();
  return (state,now)=>{
    function observe(provider,at,reset) {
      const prior=previous.get(provider);
      if(!Number.isFinite(reset) || !Number.isFinite(at) || at>now || at<=prior?.at)return;
      if(prior && Math.abs(reset-prior.reset)>hour)
        changes.set(provider,{provider,from:prior.reset,to:reset,until:at+24*hour});
      previous.set(provider,{at,reset});
    }
    const q=quotaObservation(state,now);
    if(!q?.windowMinutes || q.windowMinutes===10080)observe('Codex',q?.observed,q?.reset);
    const claude=value(state.claudeLimits,now),gemini=value(state.agyUsage,now);
    observe('Claude',claudeLimitAt(claude,now),Date.parse(claude?.seven_day?.resets_at));
    observe('Gemini',Date.parse(gemini?.observed_at),Date.parse(gemini?.seven_day?.resets_at));
    return [...changes.values()].filter(change=>now<change.until);
  };
}

export function diagnose(state,cfg,comparison,now=Date.now(),nodes,{model=sessionModel(state,now),care,tracking,notify,resets=[],pc=pcSuggestions(state,cfg,now)}={}) {
  const ledger=byWork(cfg.teams,'ledger')?.folder;
  const {systemLead='—',consoleManager='—',consoleDeveloper='—',gpuExceptions='—'}=cfg.roles ?? {};
  nodes ??= model.nodes.filter(n=>!n.archived);
  const paused=new Set(cfg.pausedTeams);
  const pausedKeys=new Set(nodes.filter(n=>n.key && paused.has(n.group)).map(n=>n.key));
  const issues=agentIssues({tools:cfg.tools,teams:cfg.teams,ledger,tracking,nodes:nodes.filter(n=>!n.observation),state,limits:cfg.issues,context:cfg.context,codexCareConfig:cfg.codexCare,ttlMinutes:cfg.cacheTtlMinutes ?? 60,paused,now})
    .filter(r=>r.category==='입력 대기' || !pausedKeys.has(r.key));
  if(!cfg.tools || cfg.tools.includes("codex"))addCareIssues(care ?? codexCare(observedState(state,now),cfg,now,nodes),issues,add.bind(null,'care'),paused,now);
  for(const {provider,from,to} of resets) {
    add('resetChange','토큰','info',provider+' reset 바뀜',limitTime(from,now)+' → '+limitTime(to,now)+' KST',
      '주간 한도 초기화 시각 확인',undefined,'reset/'+provider,false);
  }
  const archivedKeys=new Set(model.nodes.filter(n=>n.archived).map(n=>n.key));
  for (const note of model.notes.filter(n=>!archivedKeys.has(n.key))) {
    if (pausedKeys.has(note.key) || paused.has(note.team) || paused.has(note.key?.split('/')[0]) || paused.has(note.target)) continue;
    issues.push({...note,level:'info',scope:'에이전트 체계',category:'명부',action:'팀 명부 확인'});
    if(tracking)tracking.set(issues.at(-1),{kind:'roster',provider:nodes.find(n=>n.key===note.key)?.kind,
      owner:note.team==='미등록'?consoleManager:note.team && note.team+' lead'});
  }
  for (const error of value(state.teams,now)?.errors || [])
    if (!paused.has(error.target.split('/')[0])) add('teams','에이전트 체계','warn',error.target,error.detail,'해당 명부 행 확인',error.sample);
  function add(origin,scope,level,target,detail,action,evidence,subject,advice,key) {
    issues.push({scope,level,category:scope,target,detail,action,evidence,...(key && {key}),...(subject && {subject}),...(level==='info' && advice===false && {advice:false})});
    tracking?.set(issues.at(-1),typeof origin==='string'?{kind:origin}:origin);
  }
  const labels=teamSourceLabels(cfg.teams,baseLabels);
  for (const [key,s] of Object.entries(state)) {
    if (paused.has(ledger) && (key==='jobs' || key==='lead')) continue;
    if (failing(s,now) || (key==='services' && s.ok===false)) add({kind:'source',source:key},'출처','warn',labels[key] || key,'읽지 못함','출처 확인',s.error?.message);
    if (usable(s,now) && Array.isArray(s.data)) for (const row of s.data.filter(r=>r?.readError)) {
      add({kind:'source',source:key},'출처','warn',(labels[key] || key)+(row.file || row.name?' · '+(row.file || row.name):''),'읽지 못함 · '+row.readError,'해당 행 확인',row.sample);
    }
  }
  for (const [team,rows] of Object.entries(Object.groupBy(value(state.tmpKeep,now) ?? [],r=>r.team))) {
    const target='KEEP 다시 보기 · '+team;
    const details=rows.slice(0,5).map(r=>r.path+' ('+(r.date?r.date+', '+Math.floor(r.days/7)+'주':'날짜 없음')+')');
    if (rows.length>5) details.push('외 '+(rows.length-5)+'건');
    add({kind:'tmpKeep',owner:team+' lead'},'tmp 정리','info',target,[rows.length+'건',...details].join(' · '),
      'KEEP 첫 줄에 오늘 날짜와 사유를 다시 쓰거나, 필요 없으면 폴더를 지우기(팀 lead)',
      'KEEP 재검토 · 8주 기준',target);
  }
  const daily=value(state.rules,now)?.daily;
  if (daily?.error) add({kind:'source',source:'rules'},'출처','warn','일일 보고',daily.error,'보고서 폴더와 팀 휴식 기록 확인');
  for (const {team,abbr,last,count,level} of dailyGaps(daily,cfg,now)) {
    add({kind:'source',source:'rules',owner:abbr+'-lead'},'일일 보고',level,abbr+' 일일 보고','마지막 보고 '+last+' · 안 쓴 평일 '+count+'일',
      '다음 보고 때 다룰 기간 확인',undefined,'dailyGap/'+team,false);
  }
  const loadError=state.rules?.data?.loadError || state.rules?.data?.load?.error;
  if(loadError)add('ruleFailure','규칙 파일','warn','규칙 부하 계산','규칙 부하 계산 실패로 lead 알림 중단 · '+loadError,
    '규칙 파일과 계측기 확인',undefined,'rules/load-error');
  for(const [key,target,kind] of [['rules','규칙 알림','ruleNotify'],['care','Codex care 알림','careNotify']]) {
    const err=notify?.[key];
    if(err)add(kind,'알림','warn',target,target+' · '+careTime(Date.parse(err.at))+' · '+err.stage+' · '+err.message,
      '기록 파일과 인박스 확인',undefined,'notify/'+key);
  }
  const services=value(state.services,now);
  for(const task of services?.tasks ?? []) {
    if(task.ok)continue;
    add({kind:'services',id:task.name},'점검','warn','A2 '+task.name,task.detail,'작업 스케줄러에서 확인(콘솔은 시작·재시작하지 않음)',undefined,'upkeep/A2/'+task.name);
  }
  const queue=state.workQueue?.ok===false?null:value(state.workQueue,now);
  if(queue) {
    const errors=[...(queue.errors ?? []),...queue.current.filter(t=>t.readError).map(t=>t.order ?? (t.id?'#'+t.id:'?'))];
    if(errors.length)add('queueError','에이전트 체계','warn','콘솔 작업 큐','읽지 못한 줄: '+errors.join(', '),
      'QUEUE.md의 상태 칸을 보냄·대기로 고치기',undefined,'workQueue/errors');
    const minutes=cfg.issues.handoffMinutes ?? 15;
    for(const task of queue.current) {
      const elapsed=now-Date.parse(task.since);
      if(['design','done','blocked'].includes(task.status) && elapsed>minutes*60000)
        add('handoff','에이전트 체계','warn',consoleDeveloper,'#'+task.id+' · '+task.status+' · 매니저 대기 '+Math.floor(elapsed/60000)+'분',
          consoleManager+'가 작업 파일과 큐 확인',undefined,'workQueue/'+task.id);
    }
    if(!queue.current.length && queue.waiting && !queue.incomplete) {
      const q=latestQuota(state,now);
      const paused=q?.used>=cfg.issues.quotaWarn && (!q.windowMinutes || q.windowMinutes===10080) &&
        (!Number.isFinite(q.reset) || now<q.reset);
      add('idle','에이전트 체계','info',consoleDeveloper,'개발자 쉼 · 대기 '+queue.waiting+'줄'+
        (paused?' · Codex 주간 '+q.used+'%로 보류':''),consoleManager+'가 다음 작업 확인',undefined,'workQueue/idle',false);
    }
  }
  const upkeep=value(state.upkeep,now),ownerOf=upkeepOwners(state,now,cfg.roles);
  const {escalateHours=24,escalateCount=2}=cfg.upkeep ?? {};
  for(const r of upkeep?.items ?? []) {
    if(r.error)add({kind:'source',source:'upkeep'},'점검','warn',r.id+' 근거',r.error,'근거 파일 확인',undefined,'upkeep/evidence/'+r.id);
    if(!overdueNow(r,state,now))continue;
    const late=upkeepLate(r.overdueMs);
    const basis=r.id==='A10'?r.lateTeams.join(', ')+' · 첫 활동 '+careTime(Date.parse(r.workedAt)):
      r.oldestUnreadAt?'새 턴 뒤에도 미전달 '+careTime(Date.parse(r.oldestUnreadAt)):
      r.last?'마지막 '+careTime(Date.parse(r.last.at)):'미기록(처음 본 때 '+careTime(Date.parse(r.firstSeenAt)).slice(0,5)+')';
    const owner=ownerOf(r),asleep=owner?.resting,role=upkeepTracker(r,cfg.roles);
    if(r.id==='A9') {
      const stale=[['전체 백업',r.backupAt],['내보내기 커밋',r.commitAt]]
        .filter(([,at])=>now-Date.parse(at)>r.dueMs).map(([label,at])=>label+' '+careTime(Date.parse(at)));
      const reason=(stale.join(' · ') || basis)+' 이후 7일 초과';
      const instruction=systemLead+'에게 내보내기·커밋과 전체 백업을 요청해 주세요.';
      add({kind:'upkeep',id:r.id,owner:role},'점검','warn',r.id+' '+r.name,reason,instruction,undefined,'upkeep/A9',false);
      issues.at(-1).request={role,id:r.id,dueAt:Date.parse(r.last.at)+r.dueMs,reason,instruction};
      continue;
    }
    const notice=role!=='사용자' && r.notice?.role===role?r.notice:null;
    const escalate=notice && notice.count>=escalateCount && now-notice.firstAt>=escalateHours*hour;
    add({kind:'upkeep',id:r.id,owner:role},'점검',asleep?'info':'warn',r.id+' '+r.name,
      role+(asleep?' · 주인 쉼 · 다시 열 때 확인':'')+' · '+r.cycle+' · '+basis+' · 기한 '+late+' 넘김',
      r.id==='A10'?'해당 팀 lead의 시스템 결정 반영과 반영선 갱신 확인':
      r.side==='people'?'사용자 확인 뒤 '+systemLead+'가 기록':'하고 나서 tools/upkeep.mjs done으로 기록(자동은 근거 확인)',undefined,'upkeep/'+r.id,false);
    // Keep the judgment open for issue history even while the list collapses it.
    if(notice)issues.at(-1).notice=notice;
    if(asleep || escalate)issues.at(-1).request={role,id:r.id,dueAt:notice?.dueAt ?? owner.dueAt,
      ...(r.id==='A10' && {instruction:'팀 시스템 반영을 확인해 주세요. '+r.lateTeams.join(', ')}),
      ...(asleep && {at:owner.at}),...(escalate && {notice})};
  }
  for(const [i,note] of (upkeep?.notes ?? []).entries()) {
    if(note.check) {
      add({kind:'source',source:'upkeep'},'점검','warn',note.id+' 근거',note.detail,'점검 기록 경로 확인',undefined,'upkeep/write/'+note.id);
      continue;
    }
    add({kind:'source',source:'upkeep'},'출처','warn','MAINTENANCE.md '+note.id,note.detail,'점검 표 확인',undefined,'upkeep/table/'+note.id+'/'+i);
  }
  for(const {origin,level,target,detail,action,evidence,subject} of pc){
    if(level!=='info') add(origin,'이 PC',level,target,detail,action,evidence,subject);
  }
  const servers=value(state.status,now) || [];
  const {diskWarnPct=90,diskBadPct=95}=cfg.issues ?? {};
  const exp=value(state.exp,now),records=exp?.experiments || [];
  const fleet=fleetRows(cfg.aliases || {},servers);
  for (const s of servers) {
    if(s.online===false){
      const alias=fleet.find(h=>h.matches(s.name));
      const running=records.filter(r=>r.status==='running' && (alias?.matches(r.host) ||
        String(r.host).trim().toLowerCase()===s.name.trim().toLowerCase()));
      const error=typeof s.error==='string'?s.error.replace(/\s+/g,' ').trim().slice(0,100):'';
      const detail=['연결 안 됨',error,running.length?'실행 중 실험 '+running.map(r=>'#'+r.id).join(', '):''];
      add({kind:'serverOffline',id:s.name},'서버',running.length?'bad':'warn',s.name,detail.filter(Boolean).join(' · '),
        '서버 연결과 모니터 상태 확인',undefined,'server-offline/'+s.name);
    }
    const fullest=!s.disk_error && s.online && s.disks?.toSorted((a,b)=>parseFloat(b.percent)-parseFloat(a.percent))[0];
    const percent=parseFloat(fullest?.percent);
    if (percent>=diskWarnPct) add({kind:'status',id:s.name,diskWarnPct},'서버',percent>=diskBadPct?'bad':'warn',
      s.name,'Disk '+percent+'%','마운트 사용량 확인',fullest.mount);
  }
  function recipientKey({id,role}) {
    const roster=nodes.filter(n=>!n.archived && n.team!=='미등록' && n.role!=='미등록');
    const exact=id && roster.filter(n=>n.id===id);
    const prefix=id && roster.filter(n=>n.id && (n.id.startsWith(id) || id.startsWith(n.id)));
    const hits=exact?.length?exact:prefix?.length?prefix:roster.filter(n=>(!id || !n.id) && role && n.role===role);
    return hits.length===1?hits[0].key:undefined;
  }
  for (const inbox of value(state.inbox,now) || []) {
    const team=inbox.role?.split('-')[0];
    const folder=byCode(cfg.teams,team)?.folder ?? team;
    if (paused.has(folder) || paused.has(team)) continue;
    const live=claudeLive(value(state.agents,now),inbox.id);
    if (live && inbox.action_unread!==undefined) {
      const cutoff=now-(cfg.issues.inboxStaleMinutes ?? 10)*60000;
      const stale=inbox.action_pending?.filter(item=>Date.parse(item.at)<cutoff);
      const count=stale?.length ?? inbox.action_unread;
      const oldest=Date.parse(inbox.action_oldest_at);
      if (count && oldest<cutoff) {
        const senders=stale ? [...new Set(stale.map(item=>item.from))].join(', ') : inbox.action_oldest_from;
        add({kind:'inbox',owner:inbox.role},'에이전트 체계','info',inbox.role+' 인박스',
          '보낸 쪽 '+senders+' · 미전달 '+count+'건 · 가장 오래된 알림 '+Math.floor((now-oldest)/60000)+'분 전',
          '창에 입력해 받기',undefined,undefined,false,recipientKey(inbox));
      }
      continue;
    }
    // Keep the dormant reminder and tolerate old status snapshots during rollout.
    const age=now-Date.parse(inbox.action_oldest_at ?? inbox.oldest_at);
    const count=inbox.action_unread ?? inbox.unread;
    if (count>0 && age>4*hour) {
      const minutes=Math.floor(age/60000);
      const unread='가장 오래된 알림 '+Math.floor(minutes/60)+'시간 '+minutes%60+'분 전 · 미전달 '+count+'건';
      const detail=live?unread:
        live===false?'실행 중인 세션 없음 · '+unread+' · 다시 열 때 hook이 붙임':'세션 확인 불가 · '+unread;
      const nudgedAt=Date.parse(inbox.nudged_at),confirmedAt=Date.parse(inbox.confirmed_at);
      const nudge=Number.isFinite(nudgedAt)?' · 깨우기 출력 '+limitTime(nudgedAt,now)+' KST · 확인 안 됨':'';
      const confirmed=confirmedAt<=now && now-confirmedAt<4*hour?
        ' · 최근 수신 확인 '+limitTime(confirmedAt,now)+' KST':'';
      add({kind:'inbox',owner:inbox.role},'에이전트 체계',live?'warn':'info',inbox.role+' 인박스',detail+nudge+confirmed,
        live===false?'세션을 이어 열면 붙음':'받는 역할의 인박스 확인',undefined,undefined,false,recipientKey(inbox));
    }
  }
  if (exp && exp.configured!==false) {
    if (exp.exceptions?.errors?.length) add('watch','실험','warn','큐 예외 규칙 오류',exp.exceptions.errors.join(' · '),'hosts.json 확인');
    for (const f of exp.flags ?? []) {
      if (f.kind==='exception_overstay') {
        add('experiment','실험','warn',f.name+' · Queued 실험 #'+f.id+'가 '+f.minutes+'m 동안 기다림',f.detail,
          gpuExceptions+' 담당에게 확인('+systemLead+' 경유)',f.host+' GPU '+f.gpu+' · '+f.since);
        continue;
      }
      const action={gpu_idle:'주인 팀이 실행 상태를 보고 finish 또는 cancel',overdue_start:'대기 순서와 대상 GPU 확인',overrun:'실행기와 실험 진행 확인',unfinished:'finish로 성패와 지표 기록',
        after_blocked:'주인 팀이 cancel하거나 after 대상을 바꿈'};
      const overdue=now-Date.parse(f.since)>(cfg.issues?.unfinishedWarnDays ?? 3)*24*hour;
      add('experiment','실험',f.kind==='unfinished' && !overdue?'info':'warn','#'+f.id+' · '+f.team+' · '+f.repo,f.detail,action[f.kind],f.since);
    }
    const watch=exp.watch, pass=Date.parse(watch?.last_pass_at);
    const action="작업 스케줄러의 'exp_operator watch' 확인";
    for (const hold of exp.auto?.holds ?? []) {
      const record=exp.experiments.find(r=>r.id===hold.id);
      const elapsed=Math.floor((Date.parse(hold.at)-Date.parse(record?.started_at))/1000);
      add('experiment','실험','bad','자동 시작 멈춤 · '+hold.repo,'#'+hold.id+'가 시작 '+(Number.isFinite(elapsed)?elapsed+'초 만에 ':'후 ')+'exit '+hold.exit_code,
        '원인을 고치고 exp.mjs resume');
    }
    for (const r of exp.experiments ?? []) {
      if (r.status==='queued' && r.run && !r.runner && now-Date.parse(r.runner_missing_since ?? r.created_at)>180000)
        add('watch','실험','warn','자동 시작 실행기 없음 · #'+r.id,r.repo,action);
    }
    if (exp.auto?.enabled===false) add('watch','실험','info','자동 시작 꺼짐','hosts.json의 auto_start가 false','자동 시작 설정 확인',undefined,undefined,false);
    if (!Number.isFinite(pass) || now-pass>5*60000)
      add('watch','실험','warn','큐 감시기 멈춤 · 끝 자동 기록이 안 됨',watch?.last_pass_at || '감시 기록 없음',action);
    const eventsAge=now-Date.parse(watch?.events_ok_at ?? watch?.started_at);
    if (watch?.monitor_ok===true && watch.events_error && eventsAge>15*60000)
      add('watch','실험','info','감시기 events 수집 실패 '+Math.floor(eventsAge/60000)+'분','끝 판정을 미룸 · '+watch.events_error,'8080 /api/events 응답 시간 확인',undefined,'queue/events');
    if (watch?.monitor_ok===false)
      add('watch','실험','warn','큐 감시기 · 모니터를 읽지 못함',watch.error || '최근 모니터 조회 실패',action);
  }
  const experimentsById=new Map(records.map(r=>[r.id,r]));
  for (const waiting of queueIdleGpus(records,fleet,servers,now,comparison?.exceptions)) {
    if (waiting.seconds<=3600) continue;
    const r=experimentsById.get(waiting.id);
    add({kind:'compare',id:waiting.host,devices:waiting.gpus},'실험','warn',(r.project || r.repo)+' · Queued 실험 #'+r.id+'이 빈 GPU에서 기다림',
      r.target_host+' GPU '+r.target_gpu.join(', ')+' · 연속 Idle '+elapsed(waiting.seconds/60),
      'add에 run을 넣어 등록 · README “큐가 띄운다” 확인');
  }
  for (const w of comparison?.warnings || []) {
    const host=fleet.find(h=>h.matches(w.host))?.server?.name ?? w.host;
    add({kind:'compare',id:host},'실험','warn','#'+w.id+' '+w.host,w.reason,'실험과 프로세스 확인','PID '+w.pid);
  }
  const readyDays=cfg.issues?.readyDays ?? 3;
  const reports=state.reports?.ok===false ? [] : value(state.reports,now);
  for (const o of orderReports(value(state.orders,now),reports,now,readyDays,exp?.experiments).stuck) {
    const days=Math.floor((now-Date.parse(o.modified))/86400000);
    add('orders','에이전트 체계','warn','주문 '+o.number,'준비 상태로 '+readyDays+'일 넘음 · 보고서 없음','담당자와 주문 상태 확인',
      '준비된 지 '+days+'일 · '+o.title+' · '+o.modified);
  }
  const sorted=issues.sort((a,b)=>rank[a.level]-rank[b.level] || a.category.localeCompare(b.category,'ko') ||
    (b.compactContext ?? 0)-(a.compactContext ?? 0) || a.target.localeCompare(b.target,'ko'));
  const groups=new Map();
  for (const issue of sorted) {
    if (issue.level==='info') issue.advice ??= true;
    const node=issue.key && nodes.find(n=>n.key===issue.key && n.name===issue.target);
    const subject=issue.subject ?? (node ? 'session/'+node.key : issue.target.startsWith('큐 감시기') ? 'queue/watch' : issue.scope+'/'+issue.target);
    if (!groups.has(subject)) groups.set(subject,{...issue,subject,reasons:[]});
    const group=groups.get(subject);
    group.reasons.push(issue);
  }
  const similar=new Map();
  for (const row of groups.values()) {
    // Identical disk percentages still have independent history and mutes per server.
    if (row.subject.startsWith('서버/') || row.subject.startsWith('upkeep/') || row.category==='입력 대기' || (row.level!=='info' && row.key)) continue;
    const key=JSON.stringify([row.level,row.category,row.detail]);
    if (!similar.has(key)) similar.set(key,[]);
    similar.get(key).push(row);
  }
  for (const [key,rows] of similar) {
    if (rows.length<3) continue;
    const first=rows[0], count=rows.length;
    const target=rows.slice(0,3).map(r=>r.target).join(', ')+(count>3?' 외 '+(count-3)+'개':'');
    const merged={...first,subject:'group/'+key,target,count,reasons:rows.flatMap(r=>r.reasons)};
    delete merged.key;
    groups.set(first.subject,merged);
    for (const row of rows.slice(1)) groups.delete(row.subject);
  }
  const muted=activeMutes(value(state.muted,now) ?? [],now);
  for (const row of groups.values()) if (muted.has(row.subject)) row.muted=muted.get(row.subject);
  return [...groups.values()];
}
