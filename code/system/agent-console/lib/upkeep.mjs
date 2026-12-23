import {steady,value} from '../public/freshness.mjs';
import {careTime,stamp} from '../public/codex-threads.mjs';
import {failures,reason,saveJson,noticeStore} from './failures.mjs';
import {acquire} from './file-lock.mjs';
import path from 'node:path';
import {open,readdir,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {cells,regular} from './files.mjs';
import {nonLocal} from './local-path.mjs';
import {workspaceReader} from './rulefmt.mjs';
import {catchupEvidence,catchupLimit} from './catchup.mjs';

const hour=3600000;
const deadlines=new Map([['매일',36*hour],['매주',9*24*hour],['매월',35*24*hour],['알림 때',null],['일 생길 때',null]]);
const recorders=roles=>['사용자',roles?.systemLead,roles?.consoleManager].filter(Boolean);
const heading='id|항목|누가|주기|근거';

export function parseMaintenance(text,roles) {
  const lines=text.split(/\r?\n/);
  const head=lines.findIndex(line=>line.trim().startsWith('|') && cells(line).join('|')===heading);
  const items=[],notes=[],seen=new Set(),duplicates=new Set();
  if(head<0)return {items,notes:[{id:'표',detail:'점검 표 머리 확인 필요'}]};
  for(const line of lines.slice(head+1)) {
    if(!line.trim().startsWith('|'))break;
    const fields=cells(line);
    if(fields.every(v=>/^:?-{3,}:?$/.test(v)))continue;
    const [id,name,who,cycle,basis]=fields;
    if(seen.has(id)) {
      duplicates.add(id);
      notes.push({id,detail:'점검 id 중복'});
      continue;
    }
    seen.add(id);
    if(!line.trim().endsWith('|') || fields.length!==5 || fields.some(v=>!v) ||
      ![...recorders(roles),'자동'].includes(who) || !deadlines.has(cycle)) {
      notes.push({id:id || '빈 id',detail:'점검 표의 항목·누가·주기·근거 확인 필요'});
      continue;
    }
    items.push({id,name,who,cycle,basis,side:who==='사용자'?'people':'system'});
  }
  return {items:items.filter(r=>!duplicates.has(r.id)),notes};
}

async function readRecords(file,roles) {
  try {await regular(file);}
  catch(e) {if(e.code==='ENOENT')return {};throw e;}
  const rows=JSON.parse(await readFile(file,'utf8'));
  if(!rows || typeof rows!=='object' || Array.isArray(rows) || Object.values(rows).some(r=>
    !recorders(roles).includes(r?.by) || typeof r.at!=='string' || !Number.isFinite(Date.parse(r.at))))throw Error('점검 기록 형식 확인 필요');
  return rows;
}

// Absent until the first check finishes. Null means checked but never healthy.
const live=new Map();
const fiveMinutes=300000;
export function noteEvidence(id,at) {
  const time=Date.parse(at);
  if(Number.isFinite(time) && (!live.get(id) || time-Date.parse(live.get(id))>=fiveMinutes))
    live.set(id,new Date(time).toISOString());
}
export const liveEvidence=()=>Object.fromEntries(live);
export const resetEvidence=()=>live.clear();

const SCHED_S_TASK_RUNNING=0x41301;

export function serviceVerdict(rows,specs,now) {
  const tasks=specs.map(spec=>{
    const row=rows.find(r=>r.name===spec.name);
    const {state=null,lastRun=null,result=null}=row ?? {};
    const at=Date.parse(lastRun),running=result===SCHED_S_TASK_RUNNING;
    let reason=null;
    if(!row?.found)reason='Not found';
    else if(spec.state) {
      if(state!==spec.state)reason='Expected '+spec.state;
    } else {
      const age=now-at;
      if(!(age>=0 && age<=spec.lastRunMinutes*60000))reason='Last run outside window';
      else if(result!==spec.result && !running)reason='Unexpected result';
    }
    const detail=!row?.found?'작업 스케줄러에 없음':
      (state ?? '—')+' · 마지막 실행 '+(Number.isFinite(at)?careTime(at):'—')+' · '+
      (running && !reason?'실행 중':'결과 '+(result ?? '—'));
    return {name:spec.name,ok:reason===null,state,lastRun,result,reason,detail};
  });
  return {checkedAt:new Date(now).toISOString(),ok:tasks.every(t=>t.ok),tasks};
}

export function scheduledServices(specs,interval,run,now=Date.now) {
  const names=specs.map(s=>"'"+s.name+"'").join(',');
  const script=`$ErrorActionPreference='Stop'
$rows=foreach($name in @(${names})) {
  $task=Get-ScheduledTask -TaskPath '\\' -TaskName $name -ErrorAction SilentlyContinue
  $state=$null
  $last=$null
  $result=$null
  if($task) {
    $state=[string]$task.State
    $info=Get-ScheduledTaskInfo -InputObject $task -ErrorAction Stop
    if($info.LastRunTime){$last=$info.LastRunTime.ToUniversalTime().ToString('o')}
    $result=$info.LastTaskResult
  }
  [pscustomobject]@{name=$name;found=[bool]$task;state=$state;lastRun=$last;result=$result}
}
ConvertTo-Json -Compress -InputObject @($rows)`;
  async function check() {
    const output=await run('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      ['-NoProfile','-NonInteractive','-Command',script],{timeout:30000});
    const rows=JSON.parse(output);
    if(!Array.isArray(rows))throw Error('작업 스케줄러 응답 형식 확인 필요');
    const verdict=serviceVerdict(rows,specs,now());
    if(verdict.ok)noteEvidence('A2',verdict.checkedAt);
    return verdict;
  }
  const problem=failures('작업 스케줄러');
  let pending,memo;
  return (force=false)=>{
    if(pending)return pending;
    if(!force && memo && now()-Date.parse(memo.checkedAt)<(typeof interval==='function'?interval():interval))return memo;
    memo=null;
    return pending=check().then(result=>{
      problem('조회',null,now());
      return memo=result;
    },e=>{
      problem('조회',e,now());
      throw Error(reason(e));
    }).finally(()=>{
      if(!live.has('A2'))live.set('A2',null);
      pending=null;
    });
  };
}

async function evidenceTime(local,root,{file,dir,suffix,jsonl,mtime}) {
  const location=dir ?? file;
  if(!location || nonLocal(location,local.localDrives))return null;
  const rel=local.relative(path.resolve(root,location));
  const entry=await local.inspect(rel);
  if(dir) {
    if(!entry?.info.isDirectory())return null;
    let latest=null;
    for(const child of await readdir(entry.file,{withFileTypes:true})) {
      if(!child.isFile() || !child.name.endsWith(suffix))continue;
      const item=await local.inspect(path.posix.join(rel,child.name));
      if(item?.info.isFile() && (!latest || item.info.mtime>latest))latest=item.info.mtime;
    }
    return latest?.toISOString() ?? null;
  }
  if(!entry?.info.isFile())return null;
  if(mtime)return entry.info.mtime.toISOString();
  const handle=await open(entry.file,'r');
  try {
    const {size}=await handle.stat(),length=Math.min(size,65536);
    const tail=Buffer.alloc(length);
    const {bytesRead}=await handle.read(tail,0,length,size-length);
    const line=tail.toString('utf8',0,bytesRead).trimEnd().split('\n').at(-1);
    const at=JSON.parse(line)?.[jsonl];
    return typeof at==='string' && Number.isFinite(Date.parse(at))?new Date(at).toISOString():null;
  } catch(e) {
    if(e instanceof SyntaxError)return null;
    throw e;
  } finally {await handle.close();}
}

const checks={A3:'rules',A7:'inbox'};
const checkFile=(root,id)=>path.join(root,'state','upkeep-'+checks[id]+'.json');

// Only Claude has a delivery hook. A human turn is stronger evidence than
// transcript growth, a background tool result or a running process.
export function inboxCheck(state,now) {
  const fresh=key=>state[key]?.ok && (key==='contexts' || !state[key].partial) && steady(state[key],now);
  if(!fresh('inbox'))return null;
  const grace=5*60000;
  let oldest=Infinity;
  for(const row of state.inbox.data) {
    if(!Number.isSafeInteger(row.unread) || row.unread<0)throw Error('미전달 건수 확인 필요');
    if(!row.unread)continue;
    const arrival=Date.parse(row.oldest_at);
    if(!Number.isFinite(arrival) || arrival>now)throw Error('미전달 시각 확인 필요');
    if(!row.id)continue;
    if(!fresh('contexts'))return null;
    const matches=Object.entries(state.contexts.data).filter(([id])=>id.toLowerCase().startsWith(row.id.toLowerCase()));
    if(matches.length!==1)continue;
    const context=matches[0][1];
    if(context.error && !context.missing)return null;
    const turn=Date.parse(context.humanAt);
    if(turn>=arrival+grace && turn<=now-grace)oldest=Math.min(oldest,arrival);
  }
  return {checkedAt:new Date(now).toISOString(),oldestUnreadAt:Number.isFinite(oldest)?new Date(oldest).toISOString():null};
}

export function checkRecorder(root,specs={},now=Date.now) {
  const problem=failures('점검 근거'),saved=new Map();
  async function record(id,value) {
    const prev=saved.get(id);
    if(id==='A7' && prev && prev.oldestUnreadAt===value.oldestUnreadAt &&
      Date.parse(value.checkedAt)-Date.parse(prev.checkedAt)<fiveMinutes && !problem.last())return;
    await saveJson(checkFile(root,id),value);
    saved.set(id,value);
    problem(id,null,now());
  }
  return {
    async rules(report) {
      if(specs.A3?.check!=='rules' || report.configError || !report.load?.ready || report.load.error ||
          report.list.some(r=>r.use?.pending))return;
      try {await record('A3',{checkedAt:new Date(now()).toISOString()});}
      catch(e){problem('A3',e,now());}
    },
    async inbox(state) {
      if(specs.A7?.check!=='inbox')return;
      try {
        const value=inboxCheck(state,now());
        if(!value)return false;
        await record('A7',value);
        return true;
      } catch(e){problem('A7',e,now());return false;}
    },
    error:problem.last
  };
}

async function readCheck(root,id) {
  const file=checkFile(root,id);
  try {
    await regular(file);
    const data=JSON.parse(await readFile(file,'utf8'));
    if(!Number.isFinite(Date.parse(data?.checkedAt)) || (id==='A7' && data.oldestUnreadAt!==null &&
        !Number.isFinite(Date.parse(data.oldestUnreadAt))))throw Error('검사 시각 확인 필요');
    return id==='A7'?{checkedAt:data.checkedAt,oldestUnreadAt:data.oldestUnreadAt}:{checkedAt:data.checkedAt};
  } catch(e) {
    if(e.code==='ENOENT')return null;
    const error=path.basename(file)+' · '+reason(e);
    console.error('점검 근거 읽기 실패',error);
    return {error};
  }
}

// Keep author credits separate from parenthesized mentions.
function tokenLogTime(log,now,systemLead) {
  if(!Array.isArray(log?.rows))return {unknown:true};
  let latest=null;
  for(const [day,topic,,author] of log.rows) {
    if(!topic.split('·').some(v=>v.trim()==='tokens-cache') ||
       !author.replace(/\([^()]*\)|（[^（）]*）/g,'').split(/[·,]/).some(v=>v.trim()===systemLead))continue;
    if(!/^\d{4}-\d\d-\d\d$/.test(day))continue;
    const at=Date.parse(day+'T00:00:00+09:00');
    if(at<=now && new Date(at+9*hour).toISOString().startsWith(day) && (latest===null || at>latest))latest=at;
  }
  return latest===null?null:new Date(latest).toISOString();
}

// fetched_at dates the successful RAM sample. detailAt belongs to the slower process scan.
function sourceTime(source,now) {
  if(source?.interval===0 || typeof source?.fetched_at!=='string')return null;
  const at=Date.parse(source.fetched_at);
  return at<=now?new Date(at).toISOString():null;
}

export async function readEvidence(root,specs={},workspace=root,log,now=Date.now(),pcMemory,options) {
  // The cache entry can change while the file evidence is being read.
  const memoryAt=sourceTime(pcMemory,now);
  // Only A8 measures time since the last success, even after a failed poll.
  const freshMemoryAt=pcMemory?.ok && !pcMemory.partial && !pcMemory.error && pcMemory.data && steady(pcMemory,now)
    ?memoryAt:null;
  const local=await workspaceReader(workspace,undefined,options?.localDrives),files=new Map(),observed=liveEvidence();
  return Object.fromEntries(await Promise.all(Object.entries(specs).map(async ([id,spec])=>{
    if(spec.source)return [id,spec.source==='pcMemory'?(id==='A8'?memoryAt:freshMemoryAt):null];
    if(id==='A10' && spec.check==='catchup') {
      try {return [id,await catchupEvidence(root,workspace,now,options)];}
      catch(e) {return [id,{error:'팀 반영 확인 실패 · '+reason(e)}];}
    }
    if(id==='A9' && spec.check==='groundStation') {
      const {groundStationEvidence}=await import('../tools/gs-backup.mjs');
      return [id,await groundStationEvidence(spec,now)];
    }
    if(id==='S11' && spec.check==='optimizationLog')return [id,tokenLogTime(log,now,options?.roles?.systemLead)];
    if(Object.hasOwn(checks,id) && spec.check===checks[id])return [id,(await readCheck(root,id)) ?? {}];
    if(spec.live || spec.scheduler)return [id,Object.hasOwn(observed,id)?observed[id]:{pending:true}];
    const key=JSON.stringify([spec.file,spec.dir,spec.suffix,spec.jsonl,spec.mtime]);
    if(!files.has(key))files.set(key,evidenceTime(local,root,spec).catch(e=>{if(e.code==='ENOENT')return null;throw e;}));
    return [id,await files.get(key)];
  })));
}

async function readSeen(file) {
  try {await regular(file);}
  catch(e) {if(e.code==='ENOENT')return {};throw e;}
  const data=JSON.parse(await readFile(file,'utf8'));
  if(!data || typeof data!=='object' || Array.isArray(data) || Object.values(data).some(at=>
    typeof at!=='string' || !Number.isFinite(Date.parse(at)) || new Date(at).toISOString()!==at))
    throw Error('처음 본 시각 형식 확인 필요');
  return data;
}

async function firstSeen(root,table,now,{live,save=saveJson}) {
  const file=path.join(root,'state','upkeep-first-seen.json');
  const ids=table.items.filter(r=>deadlines.get(r.cycle)!=null).map(r=>r.id);
  let seen={};
  try {
    seen=await readSeen(file);
    if(!live?.() || ids.every(id=>Object.hasOwn(seen,id)))return seen;
    const lock=await acquire(file+'.lock');
    try {
      seen=await readSeen(file);
      const missing=ids.filter(id=>!Object.hasOwn(seen,id));
      if(missing.length && live()) {
        const at=new Date(now).toISOString();
        const next={...seen,...Object.fromEntries(missing.map(id=>[id,at]))};
        await save(file,next);
        seen=next;
      }
    } finally {await lock.close();}
  } catch(e) {
    table.notes.push({id:'first-seen',check:true,detail:path.basename(file)+' · '+reason(e)});
  }
  return seen;
}

export function upkeepItems(table,records,evidence,now=Date.now(),seen={},memoryStart) {
  const items=table.items.map(row=>{
    const {id,cycle}=row,hasEvidence=Object.hasOwn(evidence,id);
    const record=Object.hasOwn(records,id)?records[id]:null,auto=hasEvidence && evidence[id];
    const dueMs=id==='A10'?catchupLimit:id==='A9'?7*24*hour:deadlines.get(cycle);
    const firstSeenAt=dueMs!=null && Object.hasOwn(seen,id)?seen[id]:null;
    if(firstSeenAt)row={...row,firstSeenAt};
    let last=record?{at:record.at,by:record.by,source:'record'}:null;
    if(auto?.pending || (id==='A10' && !auto))return {...row,hasEvidence,last,dueMs,overdue:false,overdueMs:0};
    if(id==='A8' && !auto && !last && memoryStart)row={...row,serverStartedAt:memoryStart};
    const baseline=row.side==='people' || id==='A9'?null:row.serverStartedAt ?? firstSeenAt;
    if(auto && typeof auto==='object' && !auto.unknown) {
      const last=auto.checkedAt?{at:auto.checkedAt,by:'자동',source:'auto'}:null;
      const since=id==='A10'?auto.workedAt:id==='A7'?auto.oldestUnreadAt:auto.checkedAt ?? (auto.error?null:baseline);
      const overdueMs=since && dueMs!=null?Math.max(0,now-Date.parse(since)-dueMs):0;
      return {...row,hasEvidence,last,dueMs,overdue:overdueMs>0,overdueMs,...auto};
    }
    if(typeof auto==='string' && (!last || Date.parse(auto)>Date.parse(last.at)))last={at:auto,by:'자동',source:'auto'};
    const unknown=auto?.unknown && !last;
    const since=last?.at ?? (unknown?null:baseline);
    const overdueMs=since && dueMs!=null?Math.max(0,now-Date.parse(since)-dueMs):0;
    return {...row,hasEvidence,last,dueMs,overdue:overdueMs>0,overdueMs,...(unknown && {unknown:true})};
  });
  return {items,notes:table.notes};
}

const automaticCheck=id=>/^A\d+$/.test(id);

export function upkeepTracker(row,roles) {
  if(row.id==='A10')return roles?.systemLead;
  if(row.id==='A9')return '사용자';
  if(automaticCheck(row.id))return roles?.consoleManager;
  if(/^U\d+$/.test(row.id))return '사용자';
  return row.who;
}

const startedAt=row=>Date.parse(row.workedAt ?? row.oldestUnreadAt ?? row.last?.at ?? row.serverStartedAt ?? row.firstSeenAt);
const deadline=row=>startedAt(row)+row.dueMs;

// The first upkeep read can finish before the concurrent scheduler query.
export function overdueNow(row,state,now) {
  if(!row.overdue)return false;
  const services=row.id==='A2' && state.services?.ok && value(state.services,now);
  const age=now-Date.parse(services?.checkedAt);
  return !(services?.ok && age>=0 && age<=row.dueMs);
}

// Per diagnosis, not per upkeep revision. Session activity can change between checks.
export function upkeepOwners(state,now,roles) {
  const fresh=key=>state[key]?.ok && !state[key].partial && steady(state[key],now);
  const latest=new Map();
  function lastActivity({status,kind,id}) {
    if(status!=='진행 중' || !id)return;
    const matches=key=>state[key].data.filter(s=>s.id?.toLowerCase().startsWith(id));
    if(kind==='Codex' && fresh('rollouts')) {
      const hits=matches('rollouts'),r=hits[0];
      if(hits.length!==1 || r.archived || r.externalImport || r.error || r.missing || r.readError ||
          r.activity==='busy')return;
      return {at:Date.parse(r.last_event)};
    }
    if(kind!=='Claude' || !fresh('agents') || state.agents.data.some(r=>r.readError))return;
    const live=matches('agents');
    if(!live.length) {
      if(!fresh('transcripts'))return;
      const files=matches('transcripts');
      if(files.length===1)return {at:Date.parse(files[0].modified)};
      return;
    }
    if(live.length!==1 || live[0].statusError || !fresh('contexts'))return;
    const context=state.contexts.data[live[0].id];
    if(!context || context.error || context.missing)return;
    const times=[context.lastEvent,context.growthAt,context.humanAt,context.at].filter(at=>at!=null);
    if(times.length)return {at:Math.max(...times.map(Date.parse)),awake:live[0].status!=='idle'};
  }
  return row=>{
    const role=upkeepTracker(row,roles);
    if(!/^[ASC]\d+$/.test(row.id) || !role || role==='사용자' || role==='자동' ||
        !fresh('upkeep') || !fresh('teams'))return;
    const registry=state.teams.data;
    if(registry.incomplete || registry.errors?.length)return;
    if(!latest.has(role)) {
      const owners=registry.teams.flatMap(team=>team.rows.filter(r=>r.role===role && r.status!=='닫힘'));
      // An unknown session makes the maximum unknown, so the warning stays visible.
      const sessions=owners.map(lastActivity);
      const claude=owners.flatMap((r,i)=>r.kind==='Claude' && r.status==='진행 중'?[sessions[i]]:[]);
      latest.set(role,{recipient:claude.length===1,at:Math.max(...sessions.map(s=>s?.at)),awake:sessions.some(s=>s?.awake),
        recipientAt:claude.length===1?claude[0]?.at:undefined});
    }
    const {at,awake,recipient,recipientAt}=latest.get(role),since=startedAt(row);
    if(!Number.isFinite(since))return;
    // Automatic evidence does not depend on the manager's last session activity.
    if(automaticCheck(row.id))return recipient?{notify:true}:undefined;
    if(Number.isFinite(at) && at<since && !awake)return {resting:true,at,dueAt:since+row.dueMs};
    if(recipientAt>=since)return {notify:true};
  };
}

export function upkeepLate(ms){
  const hours=Math.floor(ms/hour);
  return hours>=24?Math.floor(hours/24)+'일':hours?hours+'시간':Math.floor(ms/60000)+'분';
}

function noticeBatches(ledger) {
  return (ledger.keys ?? []).map(key=>{
    const batch=JSON.parse(key);
    if(!Array.isArray(batch) || batch.length<2 || batch.some(id=>typeof id!=='string'))
      throw Error('점검 알림 묶음 형식 오류');
    return batch;
  });
}

// The old ledger has only the last send time for all batches on its KST day.
function deliveries(ledger,items,now,batches,roles) {
  const active={};
  const legacy=ledger.notices===undefined;
  if(!legacy && (!ledger.notices || typeof ledger.notices!=='object' || Array.isArray(ledger.notices)))
    throw Error('점검 알림 기록 형식 오류');
  for(const row of items) {
    if(!row.overdue || !/^[ASC]\d+$/.test(row.id))continue;
    const role=upkeepTracker(row,roles),dueAt=deadline(row);
    if(!Number.isFinite(dueAt))continue;
    if(legacy) {
      const firstAt=Date.parse(ledger.sentAt);
      const count=batches.filter(([to,...ids])=>to===role && ids.includes(row.id)).length;
      if(count && firstAt>=dueAt && firstAt<=now)active[row.id]={role,dueAt,firstAt,count,estimated:true};
      continue;
    }
    const sent=ledger.notices[row.id];
    if(!sent || sent.role!==role || sent.dueAt!==dueAt)continue;
    if(!Number.isSafeInteger(sent.count) || sent.count<1 || !Number.isFinite(sent.firstAt) ||
        sent.firstAt<dueAt || sent.firstAt>now)throw Error('점검 알림 기록 형식 오류');
    active[row.id]=sent;
  }
  return active;
}

async function attachNotices(root,report,now,roles) {
  const file=path.join(root,'state','upkeep-notify.json');
  const warn=(_,e)=>{if(e)report.notes.push({id:'notify',check:true,detail:path.basename(file)+' · '+reason(e)});};
  const ledger=await noticeStore(file,'upkeep',warn).read(now);
  if(!ledger)return;
  try {
    const notices=deliveries(ledger,report.items,now,noticeBatches(ledger),roles);
    for(const row of report.items)if(Object.hasOwn(notices,row.id))row.notice=notices[row.id];
  } catch(e){warn(null,e);}
}

// One held line per distinct owner/batch and KST day. A failed enqueue stays eligible.
export function notifyUpkeep(file,send,mark=failures('점검 알림')) {
  const store=noticeStore(file,'upkeep',mark);
  let sending=false;
  return async (state,cfg,now,current)=>{
    if(sending || !current())return;
    const owner=upkeepOwners(state,now,cfg.roles);
    const rows=state.upkeep?.data?.items?.filter(r=>overdueNow(r,state,now) && owner(r)?.notify) ?? [];
    if(!rows.length)return;
    sending=true;
    try {
      const previous=await store.read(now);
      if(!previous)return;
      const day=stamp(now).slice(0,10),keys=previous.day===day?previous.keys:[];
      const batches=noticeBatches(previous);
      const notices=deliveries(previous,state.upkeep.data.items,now,batches,cfg.roles);
      for(const [role,group] of Map.groupBy(rows,row=>upkeepTracker(row,cfg.roles))) {
        // A new manual batch must not resend the same automatic check that day.
        const sent=previous.day===day?batches.filter(([to])=>to===role):[];
        const sorted=group.sort((a,b)=>a.id.localeCompare(b.id,'en',{numeric:true}));
        const manual=sorted.filter(r=>!automaticCheck(r.id));
        const automatic=sorted.filter(r=>automaticCheck(r.id) && !sent.some(batch=>batch.includes(r.id)));
        const manualKey=manual.map(r=>r.id).join();
        const sameManual=sent.some(([, ...ids])=>ids.filter(id=>!automaticCheck(id)).join()===manualKey);
        const items=automatic.concat(sameManual?[]:manual);
        if(!items.length)continue;
        const ids=items.map(r=>r.id);
        const key=JSON.stringify([role,...ids]);
        const late=upkeepLate(Math.max(...items.map(r=>r.overdueMs)));
        const catchup=items.find(r=>r.id==='A10');
        const commands=ids.filter(id=>id!=='A10').map(id=>'node system/agent-console/tools/upkeep.mjs done '+id+' --by '+role);
        const text='점검 '+ids.join('·')+' 기한 '+(ids.length>1?'최대 ':'')+late+' 넘김'+
          (catchup?' · 시스템 반영 밀림 확인 · '+catchup.lateTeams.join(', '):'')+
          (commands.length?' · 하고 나서 '+commands.join(' · '):'');
        const args=[path.join(cfg.paths.system,'inbox','inbox.mjs'),'add','--to',role,'--from','Ground Station',
          '--hold','--ref','system/MAINTENANCE.md','--text',text];
        if(!current())return;
        try {
          if(!/^QUEUED\b/.test(await send(process.execPath,args)))throw Error('인박스 대기 등록 실패');
          mark('발송 '+role,null,now);
        } catch(e){mark('발송 '+role,e,now);continue;}
        keys.push(key);
        for(const row of items) {
          const sent=notices[row.id] ?? {role,dueAt:deadline(row),firstAt:now,count:0};
          notices[row.id]={...sent,count:sent.count+1};
        }
        if(!await store.commit({day,keys,notices,sentAt:new Date(now).toISOString()},now))return;
      }
    } finally {sending=false;}
  };
}

// Diagnostics use the exact elapsed time. Only the overdue transition is content.
export function upkeepSignature(data){
  return JSON.stringify(data,(key,value)=>{
    if(key==='overdueMs')return;
    // Rechecking the same decision ranges alone does not change the snapshot.
    if(value?.id==='A10' && value.catchup)return {...value,last:undefined,checkedAt:undefined};
    if(value?.id && value.overdue===false)
      return {...value,checkedAt:undefined,last:value.last?.source==='auto'?{...value.last,at:undefined}:value.last};
    return value;
  });
}

export async function readUpkeep(cfg,root,now=Date.now(),options={}) {
  const memoryStart=cfg.upkeep?.evidence?.A8?.source==='pcMemory' && options.pcMemory?.interval!==0 &&
    Number.isFinite(options.serverStartedAt) && options.serverStartedAt<=now?new Date(options.serverStartedAt).toISOString():null;
  const [text,records,evidence]=await Promise.all([
    readFile(cfg.paths.maintenance,'utf8'),readRecords(cfg.paths.upkeep,cfg.roles),
    readEvidence(root,cfg.upkeep?.evidence,cfg.paths.workspace,options.log,now,options.pcMemory,
      {...options,teams:cfg.teams,roles:cfg.roles,localDrives:cfg.localDrives})
  ]);
  const table=parseMaintenance(text,cfg.roles);
  if(cfg.upkeep?.since || cfg.tools)table.items=table.items.filter(row=>
    !automaticCheck(row.id) || (Object.hasOwn(evidence,row.id) && (row.id!=='A4' || !cfg.tools || cfg.tools.includes('codex'))));
  const seen=await firstSeen(root,table,now,options);
  if(cfg.upkeep?.since)for(const row of table.items)seen[row.id] ??= cfg.upkeep.since;
  const report=upkeepItems(table,records,evidence,now,seen,memoryStart);
  if(options.live?.() && report.items.some(r=>r.overdue))await attachNotices(root,report,now,cfg.roles);
  return report;
}

export async function recordDone(file,table,id,by,at,now=Date.now(),roles) {
  if(!table.items.some(r=>r.id===id))throw Error('표에 있는 점검 id를 지정하세요.');
  if(!recorders(roles).includes(by))throw Error('--by에 점검을 기록한 역할을 지정하세요.');
  const time=Date.parse(at);
  if(typeof at!=='string' || !/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?)?$/.test(at) ||
    !Number.isFinite(time) || new Date(at.slice(0,10)).toISOString().slice(0,10)!==at.slice(0,10) || time>now)
    throw Error('--at은 현재까지의 유효한 ISO 날짜여야 합니다.');
  return changeRecord(file,id,roles,previous=>previous && Date.parse(previous.at)>time?previous:{at:new Date(time).toISOString(),by});
}

export async function undoDone(file,table,id,roles) {
  if(!table.items.some(r=>r.id===id))throw Error('표에 있는 점검 id를 지정하세요.');
  return changeRecord(file,id,roles,previous=>{
    if(!previous)throw Error('점검 기록이 없는 id입니다.');
    return null;
  });
}

async function changeRecord(file,id,roles,edit) {
  const lock=file+'.lock',temp=file+'.'+randomUUID()+'.tmp';
  const handle=await acquire(lock);
  try {
    const records=await readRecords(file,roles);
    const previous=Object.hasOwn(records,id)?records[id]:null;
    const next=edit(previous);
    if(next===previous)return previous;
    if(!next)delete records[id];
    const updated=next?{...records,[id]:next}:records;
    await writeFile(temp,JSON.stringify(updated,null,2)+'\n',{flag:'wx'});
    await rename(temp,file);
    return next ?? previous;
  } finally {await handle.close();await rm(temp,{force:true});}
}
