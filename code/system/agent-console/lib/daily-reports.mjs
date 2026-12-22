import {byKind} from './teams.mjs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {readdir,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {acquire} from './file-lock.mjs';

const day=86400000, kst=9*3600000;
const date=ms=>new Date(ms).toISOString().slice(0,10);
const valid=s=>typeof s==='string' && /^\d{4}-\d\d-\d\d$/.test(s) && Number.isFinite(Date.parse(s)) && date(Date.parse(s))===s;
const validPeriod=p=>typeof p?.team==='string' && !!p.team.trim() && valid(p.from) &&
  (p.reopened===undefined || valid(p.reopened) && p.reopened>=p.from);
const defaults={minDays:1,level:'info',after:'00:00'};

export function dailyDue(cfg,kstMs) {
  const [hour,minute]=(cfg.issues?.dailyGap?.after ?? defaults.after).split(':').map(Number);
  return kstMs%day>=(hour*60+minute)*60000;
}

export function configureDaily(cfg,now=Date.now()) {
  const options=cfg.issues.dailyGap;
  if (options!==undefined && (!options || typeof options!=='object' || Array.isArray(options))) throw Error('issues.dailyGap 설정 확인 필요');
  const gap=cfg.issues.dailyGap={...defaults,...options};
  if (typeof gap.after!=='string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(gap.after))
    throw Error('issues.dailyGap.after KST 시각(HH:mm) 확인 필요');
  if (!Number.isSafeInteger(gap.minDays) || gap.minDays<1 || !['info','warn'].includes(gap.level))
    throw Error('issues.dailyGap.minDays와 level 확인 필요');
  if (cfg.pausePeriods===undefined) cfg.pausePeriods=[];
  const today=date(now+kst);
  if (!Array.isArray(cfg.pausePeriods) || !cfg.pausePeriods.every(p=>validPeriod(p) && p.from<=today && (!p.reopened || p.reopened<=today)))
    throw Error('pausePeriods 팀·시작일·재개일 확인 필요');
  // A backfilled pause still in progress must also reach Work and rule notifications.
  for (const p of cfg.pausePeriods) if (!p.reopened && !cfg.pausedTeams.includes(p.team)) cfg.pausedTeams.push(p.team);
}

async function readPeriods(file) {
  let rows;
  try { rows=JSON.parse(await readFile(file,'utf8')); }
  catch(e) { if (e.code==='ENOENT') return []; throw e; }
  if (!Array.isArray(rows) || !rows.every(validPeriod)) throw Error('팀 휴식 기록 확인 필요');
  return rows;
}

export async function pauseHistory(dir,paused,save,now=Date.now()) {
  const file=path.join(dir,'team-pauses.json'),today=date(now+kst);
  const current=new Set(paused);
  function changed(rows) {
    const open=new Set(rows.filter(r=>!r.reopened).map(r=>r.team));
    return open.size!==current.size || [...current].some(team=>!open.has(team));
  }
  const previous=await readPeriods(file);
  if (!save || !changed(previous)) return previous;
  const lock=await acquire(file+'.lock'),tmp=file+'.'+randomUUID()+'.tmp';
  try {
    const rows=await readPeriods(file);
    if (!changed(rows)) return rows;
    for (const row of rows) if (!row.reopened && !current.has(row.team)) row.reopened=today;
    for (const team of current) if (!rows.some(r=>r.team===team && !r.reopened)) rows.push({team,from:today});
    await writeFile(tmp,JSON.stringify(rows)+'\n',{flag:'wx'});
    await rename(tmp,file);
    return rows;
  } finally {await lock.close();await rm(tmp,{force:true});}
}

// Only the leading range describes coverage. Dates later in the header may be plans.
function rangeEnd(line) {
  const range=/^(\d{4}-\d\d-\d\d)(?:\s+\d{1,2}:\d\d)?\s*[–—~\-]\s*(?:(\d{4})-)?(\d\d-\d\d)\b/.exec(line);
  if (!range || !valid(range[1])) return;
  const start=range[1],year=range[2] ?? (+start.slice(0,4)+(range[3]<start.slice(5)?1:0));
  const end=year+'-'+range[3];
  if (valid(end) && end>=start) return end;
}

export function reportEnd(name,text) {
  const start=/^(\d{4}-\d\d-\d\d)-.+-daily\.md$/i.exec(name)?.[1];
  if (!valid(start)) return;
  const [title,...lines]=text.split(/\r?\n/,20);
  const head=[];
  for (const line of lines) {
    if (!line.trim()) {if (head.length) break;continue;}
    if (!/^(?:- |\s)/.test(line)) break;
    head.push(line.trimEnd());
  }
  if (!head.includes('- 종류: 세부 페이지')) return;
  const status=head.find(s=>/^- 상태: 완료(?:\s|\(|$)/.test(s));
  if (!status) return;
  const scope=head.find(s=>s.startsWith('- 다룬 범위: '))?.slice('- 다룬 범위: '.length);
  const through=/^- 상태: 완료\s*\((\d{4}-\d\d-\d\d)\b/.exec(status)?.[1];
  return rangeEnd(scope ?? '') ?? rangeEnd(title.replace(/^#\s+/,'')) ?? (valid(through)?through:start);
}

export async function dailyReports(reader,dir,paused,save,now=Date.now(),cfg={}) {
  const template=cfg.paths?.dailyReports;
  if(!template || !byKind(cfg.teams,'research').length)return {last:{},periods:[]};
  const periods=await pauseHistory(dir,paused,save,now),last={};
  for (const {folder:team,code:abbr} of byKind(cfg.teams,'research')) {
    const folder=template.replaceAll('{code}',abbr),local=await reader.inspect(folder);
    if (!local?.info.isDirectory()) continue;
    for (const entry of await readdir(local.file,{withFileTypes:true})) {
      if (!entry.isFile() || !/^\d{4}-\d\d-\d\d-.+-daily\.md$/i.test(entry.name)) continue;
      const doc=await reader.read(folder+'/'+entry.name,8192);
      const end=doc && reportEnd(entry.name,doc.text);
      if (end && end<=date(now+kst) && (!last[team] || end>last[team])) last[team]=end;
    }
  }
  return {last,periods};
}

export function dailyGaps(data,cfg,now) {
  if (!data?.last) return [];
  const {minDays,level}=cfg.issues.dailyGap ?? defaults;
  const today=date(now+kst),cutoff=Date.parse(today)-(dailyDue(cfg,now+kst)?0:day);
  const gaps=[];
  for (const {folder:team,code:abbr} of byKind(cfg.teams,'research')) {
    const last=data.last[team];
    if (!last || cfg.pausedTeams?.includes(team)) continue;
    const periods=[...data.periods,...(cfg.pausePeriods ?? [])].filter(p=>p.team===team);
    let count=0;
    for (let ms=Date.parse(last)+day;ms<=cutoff;ms+=day) {
      const weekday=new Date(ms).getUTCDay(),stamp=date(ms);
      if (weekday!==0 && weekday!==6 && !periods.some(p=>stamp>=p.from && stamp<(p.reopened ?? today))) count++;
    }
    if (count>=minDays) gaps.push({team,abbr,last,count,level});
  }
  return gaps;
}
