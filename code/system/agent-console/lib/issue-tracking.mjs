import {readFile,rename,rm,stat,writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {view} from '../public/freshness.mjs';
import {latestQuota} from '../public/hierarchy.mjs';
import {inputOnly} from '../public/turns.mjs';
import {gpuState,observedDevice} from '../public/schedule.mjs';
import {activeMutes} from './mute.mjs';
import {pcCondition,cpuSample,driveFree} from './pc-suggestions.mjs';

const user='사용자', lead='해당 팀 lead';
const day=86400000, kst=at=>Math.floor((at+9*3600000)/day);
const limit=2*1024*1024;
const deferredKinds=new Set(['source','sessionError','context','watch','upkeep','serverOffline']);

// Branch keys distinguish different causes within the same category.
const policiesFor=({consoleManager:manager,systemLead}={})=>({
  context:['해당 세션 역할','맥락이 경고 기준 아래로 내려가거나 세션 종료'],
  compact:['해당 세션 역할','압축 필요 조건 해제'],
  waiting:[user,'입력 대기 해제'],
  followup:['해당 세션 역할','새 턴 시작 또는 세션 종료'],
  sessionError:[manager,'세션 상태·맥락을 오류 없이 다시 읽음'],
  source:[manager,'해당 출처나 행을 오류 없이 다시 읽음'],
  jobs:['담당 역할','사용량 경고의 집계 기간 또는 기준에서 벗어남','jobs'],
  quota:[user,'Codex 한도 초기화 또는 새 관측으로 경고 해제','quota tokens'],
  claudeLimits:[user,'Claude 한도 초기화 또는 새 관측으로 경고 해제','claudeLimits tokens'],
  agyUsage:[user,'Gemini 한도 초기화 또는 새 관측으로 경고 해제','agyUsage'],
  candidates:[user,'압축 후보가 없거나 안내 시간대 종료','tokens agents'],
  care:['담당 매니저','교체·검증 예산 경고 조건 해제','teams rollouts tokens codexProcesses'],
  ruleFailure:[manager,'규칙 부하 계산 성공','rules'],
  ruleNotify:[manager,'규칙 알림 오류 해소','ruleNotify'],
  careNotify:[manager,'Codex care 알림 오류 해소','careNotify'],
  rules:[systemLead,'규칙 양식 위반이 없음','rules'],
  load:[lead,'하중 목표를 두 주 연속 넘는 파일이 없음','rules'],
  subagents:['상위 세션 역할','하위 세션 미종료 경고 해제','subagents'],
  roster:[lead,'명부와 세션 대조 오류 해소'],
  teams:[lead,'명부 행 오류 해소','teams'],
  tmpKeep:[lead,'재검토할 KEEP이 없음','tmpKeep'],
  services:[manager,'해당 예약 작업 결과 정상','services'],
  upkeep:[systemLead,'기록이나 자동 근거가 점검 기한 안에 들어옴','upkeep'],
  queueError:[manager,'작업 큐와 진행 중인 작업 파일을 오류 없이 다시 읽음','workQueue'],
  handoff:[manager,'매니저 넘김 대기 종료','workQueue'],
  idle:[manager,'작업 배정 또는 대기 줄 소진','workQueue'],
  pcMemory:[user,'메모리 부족 경고 해제','pcMemory'],
  status:[user,'디스크 경고 기준 미만','status'],
  serverOffline:[user,'해당 서버의 연결과 상태 관측이 정상으로 돌아옴','status'],
  inbox:['수신 역할','기준 시간 넘은 미전달 알림이 없음','inbox'],
  experiment:['담당 팀 매니저','해당 실험 경고 해제','exp'],
  compare:['담당 팀 매니저','실험과 관측한 프로세스·GPU 대조 경고 해제','exp status'],
  watch:[manager,'큐 감시·설정·자동 시작 정상화','exp'],
  orders:['담당 팀 매니저','보고서 확인 또는 준비 상태 해제','orders reports']
});
function reasonPolicy(origin={},policies) {
  const {kind,owner,provider,source,id,reset,devices}=origin;
  const [fallback='—',defaultCondition='—',keys]=Object.hasOwn(policies,kind)?policies[kind]:[];
  const condition=kind==='status' && Number.isFinite(origin.diskWarnPct)
    ? '해당 서버의 최고 디스크 사용률이 '+origin.diskWarnPct+'% 미만' : defaultCondition;
  let names=keys?.split(' ') ?? [];
  if(kind==='source')names=[source];
  // A session subject can collect more reasons during the same open interval.
  if(['context','compact','waiting','followup','sessionError','roster'].includes(kind)){
    names=provider==='Codex'?['teams','rollouts','index','tokens','quota']:
      provider==='Claude'?['teams','agents','transcripts','contexts','tokens']:['teams'];
    if(kind==='compact' && provider==='Claude')names.push('claudeLimits');
  }
  const sources=names.map(key=>{
    const src={key};
    if(id && ['status','services','upkeep','pcMemory'].includes(key))src.id=id;
    if(kind==='compare' && key==='status')src.devices=devices ?? [];
    if(key===kind && ['quota','claudeLimits','agyUsage'].includes(kind))src.reset=reset ?? null;
    if(kind==='load')src.load=true;
    if(kind==='ruleFailure')src.ruleFailure=true;
    return src;
  });
  return {owner:owner && owner!=='자동'?owner:fallback,
    condition:kind==='pcMemory'?pcCondition(id) ?? condition:condition,sources:sources.length?sources:[{key:'unknown'}]};
}
function describe(row,tracking,policies) {
  const reasons=row.reasons?.length?row.reasons:[row];
  const origins=reasons.map(r=>tracking.get(r));
  const parts=origins.map(origin=>reasonPolicy(origin,policies));
  const unique=field=>[...new Set(parts.map(p=>p[field]))].join(' · ');
  const sources=[...new Map(parts.flatMap(p=>p.sources).map(s=>[JSON.stringify(s),s])).values()];
  const kind=origins[0]?.kind ?? 'unknown';
  const subject=row.subject ?? 'fallback/'+JSON.stringify([row.scope,row.category,kind,
    origins[0]?.id ?? origins[0]?.source ?? row.key ?? origins[0]?.owner ?? kind]);
  return {subject,kind,sources,defer:origins.every(o=>deferredKinds.has(o?.kind)),owner:unique('owner'),condition:unique('condition')};
}
function complete(s,at) {
  return s?.ok===true && !s.partial && view(s,at)==='fresh' &&
    s.fetched_at===s.complete_at && Number.isFinite(Date.parse(s.complete_at));
}
function confirmed({key,id,reset,load,ruleFailure,devices},state,at,kind,closing=false) {
  const s=state[key];
  // Disk errors or other hosts can make an otherwise usable status poll partial.
  if(key==='status' && id && kind==='serverOffline')
    return s?.ok===true && view(s,at)==='fresh' && Number.isFinite(Date.parse(s.fetched_at)) &&
      Array.isArray(s.data) && s.data.some(h=>h.name===id && h.online===true && h.valid===true);
  if(!complete(s,at))return false;
  const data=s.data;
  if(key==='pcMemory' && id){
    if(/^disk-[a-z]$/.test(id))return Number.isFinite(driveFree(data,id.slice(-1)));
    if(data?.detailStatus!=='ok' || !Number.isFinite(data.detailAt) || at-data.detailAt>600000) return false;
    if(id==='cpu')return !!cpuSample(data) && Number.isFinite(data.cpuPct);
    return id==='commit'?Number.isFinite(data.commitPct):Number.isFinite(data.largest?.privateMB);
  }
  if(key==='status' && id){
    const host=data?.find(h=>h.name===id);
    if(!host?.online || !host.valid)return false;
    if(devices){
      const age=at/1000-host.observed;
      return age>=0 && age<=120 && devices.every(index=>gpuState(host,observedDevice(host.gpus,index),at)!=='unknown');
    }
    return !host.disk_error && host.disks?.length>0 && host.disks.every(d=>Number.isFinite(parseFloat(d.percent)));
  }
  if(key==='tokens' && (data?.loading || data?.stale))return false;
  if(key==='services' && id)return data?.tasks?.some(t=>t.name===id && (!closing || t.ok));
  if(key==='upkeep' && id)return !!data?.items?.find(r=>r.id===id)?.last && !data.notes?.some(n=>n.id===id);
  if(ruleFailure)return !!data?.load?.ready && !data.load.error;
  if(load)return Array.isArray(data?.load?.twoWeeks) && data.load.ready!==false && !data.load.error;
  if(key==='workQueue' && data?.incomplete)return false;
  if(reset===null || reset>at){
    if(key==='quota')return Number.isFinite(latestQuota(state,at)?.used);
    if(key==='claudeLimits')return Number.isFinite(data?.seven_day?.used_percentage);
    if(key==='agyUsage')return Number.isFinite(data?.seven_day?.used_percentage) && Date.parse(data.seven_day.resets_at)>at;
  }
  return true;
}

const validTime=t=>typeof t==='string' && Number.isFinite(Date.parse(t));
function validEvent(r){
  return r && ['subject','category','target'].every(k=>typeof r[k]==='string') && r.subject &&
    validTime(r.openedAt) && (r.closedAt===null || validTime(r.closedAt) && Date.parse(r.closedAt)>=Date.parse(r.openedAt));
}
async function loadHistory(file){
  if((await stat(file)).size>limit)throw Error('Oversize history');
  const h=JSON.parse(await readFile(file,'utf8'));
  if(h?.version!==1 || !Array.isArray(h.rows) || !Array.isArray(h.resolved) ||
    new Set(h.rows.map(r=>r.subject)).size!==h.rows.length ||
    !h.rows.every(r=>validEvent(r) && validTime(r.firstSeenAt) && Date.parse(r.firstSeenAt)<=Date.parse(r.openedAt) &&
      Number.isSafeInteger(r.reopens) && r.reopens>=0 && typeof r.kind==='string' &&
      (r.closedAt===null?r.closeKind===null:['resolved','muted'].includes(r.closeKind)) &&
      Array.isArray(r.sources) && r.sources.length && r.sources.every(s=>typeof s?.key==='string' &&
        (s.devices===undefined || Array.isArray(s.devices)))) ||
    !h.resolved.every(r=>validEvent(r) && r.closedAt))throw Error('Invalid history');
  return h;
}
async function save(file,rows,resolved,at) {
  const closed=[...rows.values()].filter(r=>r.closedAt).sort((a,b)=>Date.parse(a.closedAt)-Date.parse(b.closedAt));
  for(const r of closed)if(at-Date.parse(r.closedAt)>30*day)rows.delete(r.subject);
  const encode=()=>JSON.stringify({version:1,rows:[...rows.values()],resolved})+'\n';
  let body=encode(),bytes=Buffer.byteLength(body);
  if(bytes>limit){
    for(const r of closed){
      if(rows.delete(r.subject))bytes-=Buffer.byteLength(JSON.stringify(r))+1;
      if(bytes<=limit)break;
    }
    body=encode();
    if(Buffer.byteLength(body)>limit)return 'History full';
  }
  const temp=file+'.'+randomUUID()+'.tmp';
  try{
    await writeFile(temp,body,{flag:'wx'});
    await rename(temp,file);
  }finally{await rm(temp,{force:true});}
  return null;
}

export function issueTracker(file) {
  let rows=new Map(),resolved=[],error=null,loaded=false,writable=!!file,tail=Promise.resolve(),last=-Infinity;
  const seen=new Map(),settleSince=new Map();
  async function update({judgments,tracking,state,at,roles,settleMinutes=5,current=()=>true}){
    const policies=policiesFor(roles);
    if(!loaded && file){
      try{
        const history=await loadHistory(file);
        rows=new Map(history.rows.map(r=>[r.subject,r]));
        resolved=history.resolved;
      }catch(e){
        if(e.code!=='ENOENT'){writable=false;error='History unavailable';}
      }
      loaded=true;
    }
    if(!current() || at<last)return;
    const delay=settleMinutes*60000;
    if(!delay || at-last>delay)settleSince.clear();
    last=at;
    const iso=new Date(at).toISOString(),today=kst(at);
    resolved=resolved.filter(r=>kst(Date.parse(r.closedAt))===today);
    const active=Object.create(null),pending=[],settling=[];
    const muteKnown=complete(state.muted,at);
    const muted=activeMutes(state.muted?.data ?? [],at);
    let changed=false;
    for(const judgment of judgments){
      const {subject,kind,sources,owner,condition,defer}=describe(judgment,tracking,policies);
      let r=rows.get(subject);
      if(!r || r.closedAt){
        if(defer && delay>0){
          const since=settleSince.get(subject) ?? at;
          if(at-since<delay){
            settleSince.set(subject,since);
            settling.push(subject);
            continue;
          }
        }
        r={subject,kind,category:judgment.category,target:judgment.target.slice(0,160),sources,
          firstSeenAt:r?.firstSeenAt ?? iso,openedAt:iso,closedAt:null,closeKind:null,reopens:r?r.reopens+1:0,
          inputOnly:inputOnly(judgment)};
        rows.set(subject,r);
        changed=true;
      }
      // Keep earlier causes until the whole subject disappears.
      const identity=s=>JSON.stringify([s.key,s.id,s.devices,s.load]);
      const combined=new Map(r.sources.map(s=>[identity(s),s]));
      for(const src of sources)combined.set(identity(src),src);
      if(kind==='pcMemory' && combined.size!==r.sources.length) changed=true;
      r.sources=[...combined.values()];
      seen.set(subject,new Map(r.sources.map(src=>[src.key,state[src.key]?.fetched_at])));
      r.inputOnly=inputOnly(judgment);
      const missing=[...new Set(r.sources.filter(s=>!confirmed(s,state,at,kind)).map(s=>s.key))];
      active[subject]={firstSeenAt:r.firstSeenAt,openedAt:r.openedAt,reopens:r.reopens,owner,condition,missing};
    }
    // Only uninterrupted observations count. Never persist a settling clock.
    const waiting=new Set(settling);
    for(const subject of settleSince.keys())if(!waiting.has(subject))settleSince.delete(subject);
    for(const r of rows.values()){
      if(r.closedAt || active[r.subject])continue;
      const times=seen.get(r.subject);
      const missing=new Set();
      for(const src of r.sources){
        const previous=times?.get(src.key);
        if(src.key==='pcMemory' && src.id==='cpu' &&
          state.pcMemory?.data?.detailAt<=Date.parse(previous ?? r.openedAt)) missing.add(src.key);
        if(!confirmed(src,state,at,r.kind,true) || previous && Date.parse(state[src.key].fetched_at)<=Date.parse(previous))missing.add(src.key);
      }
      if(!muteKnown)missing.add('muted');
      const hidden=muted.has(r.subject);
      if(missing.size){
        if(!hidden && !r.inputOnly)pending.push({target:r.target,openedAt:r.openedAt,missing:[...missing]});
        continue;
      }
      r.closedAt=iso;
      r.closeKind=hidden?'muted':'resolved';
      if(!hidden && !r.inputOnly)resolved.push({subject:r.subject,category:r.category,target:r.target,openedAt:r.openedAt,closedAt:iso});
      seen.delete(r.subject);
      changed=true;
    }
    if(changed && writable){
      try{error=await save(file,rows,resolved,at);}
      catch{error='History unavailable';}
    }
    return {active,pending,settling,resolved:resolved.slice().reverse(),error};
  }
  return input=>{
    const next=tail.then(()=>update(input));
    tail=next.catch(()=>{});
    return next;
  };
}
