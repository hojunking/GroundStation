import {byFolder} from './teams.mjs';
import {lstat,mkdir,rename,unlink,writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {sessionModel} from '../public/hierarchy.mjs';

const stamp=at=>Number.isFinite(new Date(at).getTime()) && at!=null?
  new Date(new Date(at).getTime()+9*3600000).toISOString().slice(0,16).replace('T',' '):'—';
const clean=(s,n=56)=>String(s??'—').replace(/[\r\n\t<>]/g,' ').slice(0,n);
export function shortGoal(goal,limit) {
  const text=String(goal??'—').replace(/[\r\n\t]/g,' ');
  if(text.length<=limit)return text;
  let prefix=text.slice(0,limit-1);
  if(!/\s/.test(text[prefix.length]))prefix=prefix.replace(/\S+$/u,'');
  const opens=[];
  for(let i=0;i<prefix.length;i++) {
    if(prefix[i]==='(')opens.push(i);
    else if(prefix[i]===')')opens.pop();
  }
  if(opens.length)prefix=prefix.slice(0,opens[0]);
  return prefix.replace(/[\s|·/,:-]+$/u,'')+'…';
}
const idle=(now,at)=>at==null?'미관측':Math.max(0,Math.floor((now-at)/60000))+'분';
const safeName=s=>s && !/[\\/:*?"<>|\x00-\x1f]/.test(s) && !/[. ]$/.test(s) && !/^(?:\.|CON|PRN|AUX|NUL|COM\d|LPT\d)(?:\.|$)/i.test(s);
function section(title,rows,empty,ok=true) {
  return {title,rows:ok?rows:[],empty:ok?empty:'출처 확인 불가',shown:rows.length};
}
function content(sections) {
  return sections.map(s=>{
    const rows=s.rows.slice(0,s.shown);
    if(s.shown<s.rows.length)rows.push('외 '+(s.rows.length-s.shown)+'건 · 콘솔에서 전체 확인');
    if(!rows.length)rows.push(s.empty);
    return '## '+s.title+'\n'+rows.map(v=>'- '+v).join('\n');
  }).join('\n\n');
}
export function teamBoard(team,state,issues,now,teams) {
  const {work,code}=byFolder(teams,team.name) ?? {};
  const data=k=>state[k]?.ok?state[k].data:null;
  const exp=data('exp')?.experiments;
  const matches=s=>String(s??'').toLowerCase()===team.name.toLowerCase();
  const experiments=(exp??[]).filter(r=>matches(r.project) || matches(r.repo?.split('/')[0]) || (team.abbr && r.repo===team.abbr));
  const active=experiments.filter(r=>['running','queued'].includes(r.status));
  const finished=experiments.filter(r=>Date.parse(r.ended_at)>=now-86400000 && Date.parse(r.ended_at)<=now)
    .sort((a,b)=>Date.parse(b.ended_at)-Date.parse(a.ended_at));
  const nodes=sessionModel(state,now).nodes.filter(n=>n.team===team.name);
  const jobs=data('jobs'),orders=data('orders'), meter=data('tokens');
  const relevant=issues.filter(i=>!i.muted && i.level!=='info' && (nodes.some(n=>n.key===i.key) ||
    i.target.startsWith(team.name+' ·') || i.target.startsWith(team.name+'/') ||
    (work==='orders' && /^주문 /.test(i.target)) ||
    experiments.some(r=>i.target.startsWith('#'+r.id+' ') || i.target==='자동 시작 실행기 없음 · #'+r.id || i.target==='자동 시작 멈춤 · '+r.repo)));
  const muted=new Set(issues.filter(i=>i.muted).map(i=>i.subject));
  const stopped=nodes.filter(n=>n.limitStop && !n.archived && n.rosterStatus!=='닫힘' &&
    !muted.has('에이전트 체계/Codex Limit 100%') && !muted.has('session/'+n.key))
    .map(n=>clean(n.name)+' · '+n.status);
  const parts=[
    section('진행 중·대기 실험',active.map(r=>'#'+r.id+(r.run?' 자동 ':' ')+(r.status==='running'?'실행 중':'대기')+' · '+shortGoal(r.goal,40)+' · '+
      clean(r.host||r.target_host)+' / GPU '+clean((r.gpu?.length?r.gpu:r.target_gpu||[]).join(','))+(r.status==='queued'?' · 예상 시작 ':' · 시작 ')+stamp(r.started_at||r.projected_start)+' · ETA '+stamp(r.eta)),'등록된 실험 없음',!!exp),
    section('최근 24시간 종료',finished.map(r=>'#'+r.id+(r.run?' 자동 ':' ')+shortGoal(r.goal,34)+' · '+clean(r.status)+' · 종료 근거 '+clean(r.end_basis||'기록 없음')+' · '+stamp(r.ended_at)),'종료 기록 없음',!!exp),
    section('지금·곧',[...stopped,...relevant.map(i=>(i.level==='bad'?'지금':'곧')+' · '+clean(i.target)+' · '+clean(i.action))],'해당 판정 없음')];
  if(work==='orders')parts.push(section('열린 주문',(orders??[]).map(o=>o.readError?'읽기 오류':clean(o.number)+' · '+clean(o.title)+' · '+clean(o.state)),'열린 주문 없음',!!orders));
  if(work==='ledger')parts.push(section('작업 장부 최근 5건',(jobs??[]).slice(0,5).map(j=>j.readError?'읽기 오류':clean(j.start)+' · '+clean(j.name)+' · '+clean(j.by)+' · '+clean(j.rc)),'장부 기록 없음',!!jobs));
  parts.push(section('세션',nodes.filter(n=>!n.archived && n.rosterStatus!=='닫힘' && n.id).map(n=>{
    if(n.observation)return clean(n.role,24)+' · '+clean(n.name,32)+' · '+n.rosterStatus+' · '+n.observation;
    const m=meter?.sessions?.find(s=>!s.parent && s.provider===n.kind && s.id.startsWith(n.id));
    const localAt=Date.parse(n.context?.at), useMeter=m?.at!=null && (!Number.isFinite(localAt) || m.at>=localAt);
    const at=useMeter?m.at:Number.isFinite(localAt)?localAt:null;
    const ctx=useMeter?m.context:n.context?.tokens;
    return clean(n.role,24)+' · '+clean(n.name,32)+' · 맥락 '+(ctx==null?'미관측':ctx.toLocaleString('ko-KR'))+
      ' · 쉰 시간 '+idle(now,at)+' (마지막 요청 '+stamp(at)+')';
  }),'등록된 활동 세션 없음'));
  const header='# '+clean(team.name)+' 상태판\n\n자동 생성 · 고치지 말 것 · 생성 시각 '+stamp(now)+' KST\n출처 · 팀 명부, 실험 큐, 콘솔 판정, 세션 사용량'+
    (work==='orders'?', '+code+' 주문':work==='ledger'?', '+code+' 작업 장부':'')+'\n'+
    '5분마다 다시 씀 · 생성 시각이 10분 넘게 지났으면 콘솔이 꺼진 것 · 그때는 `node system\\exp_operator\\exp.mjs status --json`으로 확인\n\n';
  let body=content(parts);
  // Keep actionable rows and the five ledger entries while other sections can shrink.
  const trimOrder=[
    p=>p.shown>1 && p.title!=='지금·곧' && p.title!=='작업 장부 최근 5건',
    p=>p.shown>1 && p.title!=='지금·곧',
    p=>p.shown>0 && p.title!=='지금·곧',
    p=>p.shown>0
  ];
  for(const eligible of trimOrder) {
    while(Buffer.byteLength(header+body+'\n')>2500) {
      const longest=parts.filter(eligible).sort((a,b)=>b.shown-a.shown)[0];
      if(!longest)break;
      longest.shown--;body=content(parts);
    }
  }
  return header+body+'\n';
}
export async function publishBoards(dir,state,issues,now=Date.now(),teams) {
  if(!state.teams?.ok)return [];
  await mkdir(dir,{recursive:true});
  if(!(await lstat(dir)).isDirectory())throw Error('상태판 폴더 확인 필요');
  const changed=[];
  for(const team of state.teams.data.teams) {
    if(team.indexed===false || !safeName(team.name))continue;
    const file=path.join(dir,team.name+'.md'), body=teamBoard(team,state,issues,now,teams);
    try {
      if(!(await lstat(file)).isFile())throw Error('상태판 파일 확인 필요');
    } catch(e){if(e.code!=='ENOENT')throw e;}
    const temp=path.join(dir,'.'+randomUUID()+'.tmp');
    try {await writeFile(temp,body,{flag:'wx'});await rename(temp,file);}
    finally {await unlink(temp).catch(e=>{if(e.code!=='ENOENT')throw e;});}
    changed.push(team.name);
  }
  return changed;
}
