import {codexThreads,careTime,stamp} from '../public/codex-threads.mjs';
export {careTime};
import path from 'node:path';
import {failures,noticeStore} from './failures.mjs';
import {sessionModel,limitTime} from '../public/hierarchy.mjs';
import {providerUsage,providers} from '../public/provider-usage.mjs';

export const careDefaults={compactLimit:160000,idleHours:24,rotateBaseline:35000,notify:true};
const overview='http://127.0.0.1:8090/#overview';
const current=(state,key)=>state[key]?.ok?state[key].data:null;

const dueThreads=threads=>threads.filter(t=>t.rotate.due && !t.rotate.dormant).sort((a,b)=>(b.baseline??0)-(a.baseline??0) ||
  (b.ageDays??0)-(a.ageDays??0) || a.id.localeCompare(b.id));
function threadList(due,notice=false) {
  const items=due.slice(0,3).map(t=>{
    const reason=t.rotate.reasons.join(notice?'·':' · ');
    const owner=t.owner?', 담당 '+t.owner:'';
    return notice?t.name+'('+reason+owner+')':t.name+' '+reason+'('+ (t.activity==='busy'?'작업 중':'쉬는 중')+')'+(t.owner?' (담당 '+t.owner+')':'');
  });
  return items.join(', ')+(due.length>items.length?' 외 '+(due.length-items.length)+'개':'');
}
function makeNotice(care,now) {
  const keys=[],parts=[];
  const due=dueThreads(care.threads);
  if(due.length) {
    keys.push(...due.map(t=>'rotate:'+t.id));
    parts.push('교체 시기 '+due.length+'개: '+threadList(due,true));
  }
  for(const p of providers) {
    const pace=care.pace[p];
    if(!pace)continue;
    keys.push('pace:'+p+':'+pace.reset);
    parts.push(p+' Limit 이 속도면 '+limitTime(pace.hit,now)+'에 100%');
  }
  if(!keys.length)return null;
  const prefix='Codex care · ',separator=' · ',suffix=separator+overview;
  const budget=500-prefix.length-suffix.length-separator.length*(parts.length-1);
  const allowance=Math.floor(budget/parts.length);
  const lengths=parts.map(part=>Math.min(part.length,allowance));
  let spare=budget-lengths.reduce((a,b)=>a+b,0);
  const sections=parts.map((part,i)=>{
    const extra=Math.min(spare,part.length-lengths[i]);
    spare-=extra;
    const limit=lengths[i]+extra;
    return (part.length>limit?part.slice(0,limit-1)+'…':part).replace(/[\r\n]+/g,' ');
  });
  return {keys:keys.sort(),text:prefix+sections.join(separator)+suffix};
}

export function codexCare(state,cfg,now=Date.now(),nodes=sessionModel(state,now).nodes) {
  const careConfig={...careDefaults,...cfg.codexCare};
  const proc=current(state,'codexProcesses'),configChangedAt=proc?.configChangedAt ?? null;
  const windows=(proc?.windows || []).map(({pid,startedAt,kind,stale})=>({pid,startedAt,kind,stale}));
  const threads=codexThreads(state,careConfig,now,nodes);
  const pace=Object.fromEntries(providers.map(p=>{
    const v=providerUsage(p,state,now,{staleHours:cfg.issues?.quotaHours});
    return [p,v.pace?.bad?{hit:v.pace.hit,reset:v.limit.reset,percent:v.limit.percent}:null];
  }));
  const care={configChangedAt,compactLimit:careConfig.compactLimit,windows,threads,pace};
  return {...care,notice:makeNotice(care,now)};
}

export function addCareIssues(care,issues,add,paused=new Set(),now=Date.now()) {
  const threads=care.threads.filter(t=>!paused.has(t.team));
  for (const t of threads) {
    const turn=t.verify?.overBudget;
    if (!turn) continue;
    const b=turn.budget;
    add('토큰','info',t.name+' 검증 예산','작업 '+turn.task+' · 전체 시험 '+turn.full+'/'+b.full+' · 사진 '+turn.capture+'/'+(b.photos+b.retakes),
      '다음 작업 전에 매니저 확인(_TEMPLATE.md 「시험 계획」)');
  }
  const due=dueThreads(threads);
  if(due.length) {
    const old=due.filter(t=>t.config==='old');
    add('토큰',old.some(t=>t.activity==='busy')?'warn':'info','Codex thread 교체',threadList(due),'작업 사이에 새 thread로(TOKENS.md X2)',
      old.map(t=>t.name+'('+t.evidence+')').join(', ') || undefined);
  }
  for(const p of providers) {
    const pace=care.pace[p];
    if(!pace)continue;
    const forecast='이 속도면 '+limitTime(pace.hit,now)+'에 100%';
    const existing=issues.find(r=>r.category==='토큰' && [p+' 계정 Limit',p+' Limit 100%'].includes(r.target));
    if(existing)existing.detail+=' · '+forecast;
  }
}

export function careNotificationsEnabled(cfg,port,env=process.env) {
  return env.CONSOLE_PORT===undefined && port===8090 && cfg.port===8090 && cfg.codexCare?.notify===true;
}

// Each server owns one notifier. Only a successful held enqueue advances the on-disk record.
export function notifyCodexCare(file,send,mark=failures('Codex care 알림'),save) {
  const store=noticeStore(file,'care',mark,save);
  let sending=false,retryAt=0;
  return async (notice,cfg,port,now=Date.now(),env=process.env)=>{
    if(!careNotificationsEnabled(cfg,port,env) || sending || now<retryAt)return false;
    sending=true;
    try {
      const previous=await store.read(now);
      if(!previous){retryAt=now+600000;return false;}
      if(!cfg.codexCare.notifyTo || !notice?.keys.length)return false;
      const local=stamp(now),today=local.slice(0,10);
      const daily=previous?.day!==today && local.slice(11,13)>='09';
      if(!daily && notice.keys.every(key=>previous?.keys?.includes(key)))return false;
      const args=[path.join(cfg.paths.system,'inbox','inbox.mjs'),'add','--to',cfg.codexCare.notifyTo,'--from','Ground Station',
        '--hold','--ref','system/agent-console/rules/codex-care.md','--text',notice.text];
      // The command runner rejects non-zero exit codes.
      if(!/^QUEUED\b/.test(await send(process.execPath,args)))throw Error('인박스 대기 등록 실패');
      const keys=[...new Set([...(previous?.day===today?previous.keys:[]),...notice.keys])].sort();
      mark('발송',null,now);
      const saved=await store.commit({sentAt:new Date(now).toISOString(),day:today,keys},now);
      if(!saved)retryAt=now+600000;
      return saved;
    } catch(e) {
      mark('발송',e,now);
      retryAt=now+600000;
      return false;
    } finally {sending=false;}
  };
}
