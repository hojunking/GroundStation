import {elapsed as minutesText,fullTime} from './format.mjs';
import { roleParts, sessionModel } from './hierarchy.mjs';
import { latestFinish } from './schedule.mjs';

export function rosterMarks(teams=[]) {
  const byKey=new Map(),byName=new Map(),byTeam=new Map();
  for(const team of teams) {
    byTeam.set(team.name,team);
    if(team.abbr)byTeam.set(team.abbr,team);
    for(const row of team.rows) {
      if(row.status==='닫힘')continue;
      const entry={team,node:{...row,...roleParts(row)}};
      byKey.set(row.key || team.name+'/'+row.id,entry);
      for(const name of new Set([row.role,row.name].filter(Boolean)))
        byName.set(name,byName.has(name)?null:entry);
    }
  }
  function issue({subject='',target,category}) {
    if(['서버','출처','점검'].includes(category) || subject.startsWith('group/'))return;
    const key=subject.match(/^(?:compact-need|session)\/(.+)$/)?.[1];
    if(key) {
      if(byKey.has(key))return byKey.get(key);
      const team=byTeam.get(key.split('/')[0]);
      if(team)return {team};
      if(key.startsWith('미등록/'))return {unregistered:true};
      return;
    }
    // Generic diagnostics can carry a default node key unrelated to the target.
    const inbox=subject.match(/^에이전트 체계\/(.+) 인박스$/)?.[1];
    const name=inbox ?? target;
    return byName.get(name) || (byTeam.has(name)?{team:byTeam.get(name)}:undefined);
  }
  return {byKey,issue};
}

export const longOpen=(elapsed,days=3)=>elapsed>days*86400000;

export function inputOnly(row) {
  return (row.reasons?.length ? row.reasons : [row]).every(reason=>reason.category==='입력 대기');
}
// Replies count only from roles the user talks to directly; questions still come from every role.
const replyRoles=new Set(['lead','manager']);
export const olderReply=(item,now=Date.now())=>item.kind==='reply' && now-item.since>86400000;
export function upkeepRequests(judgments,later={},now=Date.now()) {
  const pending=judgments.filter(r=>r.request && !r.muted).map(r=>r.request);
  const requests=[];
  for(const [role,items] of Map.groupBy(pending,r=>r.role)) {
    items.sort((a,b)=>a.id.localeCompare(b.id,'en',{numeric:true}));
    const batch=JSON.stringify(items.map(r=>r.notice?[r.id,r.dueAt,'notice',r.at!=null]:[r.id,r.dueAt]));
    if(later[role]===batch)continue;
    const ids=items.map(r=>r.id).join('·');
    const minutes=Math.max(0,Math.floor((now-Math.min(...items.map(r=>r.dueAt)))/60000));
    const late=minutes>=1440?Math.floor(minutes/1440)+'일':minutes>=60?Math.floor(minutes/60)+'시간':minutes+'분';
    const asleep=items.find(r=>r.at!=null),overdue=items.filter(r=>r.notice);
    const reasons=items.map(r=>r.reason).filter(Boolean);
    if(asleep)reasons.push(role+' 창이 '+fullTime(asleep.at).slice(5,16)+' 뒤로 쉼');
    const groups=Map.groupBy(overdue,({notice:n})=>JSON.stringify([n.count,n.firstAt,n.estimated]));
    for(const group of groups.values()) {
      const {count,firstAt,estimated}=group[0].notice;
      const prefix=group.length===items.length?'':group.map(r=>r.id).join('·')+' ';
      reasons.push(prefix+'알림 '+count+'번('+fullTime(firstAt).slice(5,16)+'부터'+(estimated?' 추정':'')+') 넣었으나 처리 안 됨');
    }
    const instructions=items.map(r=>r.instruction).filter(Boolean);
    const regular=items.filter(r=>!r.instruction);
    if(regular.length)instructions.push((regular.some(r=>r.notice)?'인박스 확인하고 ':'')+
      '점검 '+regular.map(r=>r.id).join('·')+' 하고 결과를 기록해 주세요.');
    requests.push({key:'request/'+role,kind:'request',level:'warn',title:role,batch,
      detail:'점검 '+ids+' 기한 넘김('+(items.length>1?'최대 ':'')+late+')',
      reason:'이유: '+reasons.join(' · '),escalated:overdue.length>0,
      instruction:instructions.join(' ')});
  }
  return requests;
}

export function finishedExperiments(experiments=[],seen={},now=Date.now()) {
  return experiments.filter(({id,status,ended_at})=>{
    if(!['ended','done','failed'].includes(status))return false;
    const age=now-Date.parse(ended_at);
    if(!(age>=0 && age<86400000))return false;
    const previous=seen[id];
    return !previous || (status==='failed' && previous.status!=='failed');
  }).sort(latestFinish);
}

export function waitingOnYou(state,judgments,seen={},now=Date.now(),later={}) {
  const questions=[],replies=[],muted=new Set(judgments.filter(r=>r.muted).map(r=>r.subject));
  for (const n of sessionModel(state,now).nodes) {
    const key='session/'+n.key;
    if (n.archived || muted.has(key)) continue;
    const title=n.role && n.role!=='미등록'?n.role:n.name;
    const action={id:n.id,node:n.key};
    if (n.status==='waiting') {
      const since=Date.parse(n.statusUpdatedAt);
      const elapsed=Number.isFinite(since)?minutesText((now-since)/60000):'Start not observed';
      questions.push({key,kind:'question',level:'bad',title,action,since:Number.isFinite(since)?since:null,
        detail:'Waiting on a question · '+elapsed});
    } else if (n.status==='idle' && n.reply?.at && replyRoles.has(n.roleType)) {
      const since=Date.parse(n.reply.at);
      if (since>(n.humanAt==null?0:Date.parse(n.humanAt)) && since>(seen[n.key]==null?0:Date.parse(seen[n.key])))
        replies.push({key:'reply/'+n.key+'/'+n.reply.at,kind:'reply',level:'bad',title,since,preview:n.reply.preview,
          action:{...action,seenAt:n.reply.at}});
    }
  }
  questions.sort((a,b)=>(a.since??Infinity)-(b.since??Infinity) || a.key.localeCompare(b.key));
  return questions.concat(upkeepRequests(judgments,later,now),replies.sort((a,b)=>b.since-a.since || a.key.localeCompare(b.key)));
}
