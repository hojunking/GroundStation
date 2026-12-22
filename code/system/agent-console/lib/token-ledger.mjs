import {DatabaseSync,backup} from 'node:sqlite';
import {existsSync,mkdirSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {dayMs,firstDay,kstDay,tokenProviders,tokenRosterLookup,tokenTeamRows,sessionKey,teamCandidates} from './token-usage.mjs';

export const ledgerFilename='token-ledger.sqlite';
const metrics=['requests','input','written','cached','output'];
const zero=()=>({requests:0,input:0,written:0,cached:0,output:0,fresh:0});
function add(to,row) {
  for(const field of metrics)to[field]+=row[field];
  to.fresh+=row.input+row.written+row.output;
}
const key=r=>JSON.stringify([r.date,r.provider,r.session,r.side]);

export function dailyAccumulator() {
  const groups=new Map();
  function push(r) {
    const dimensions={date:kstDay(r.at),provider:r.provider,session:r.session,side:r.side};
    const id=key(dimensions);
    if(!groups.has(id))groups.set(id,{...dimensions,...zero()});
    add(groups.get(id),{...r,requests:1});
  }
  return {push,rows:()=>[...groups.values()]};
}
export function dailyUsage(requests) {
  const daily=dailyAccumulator();
  for(const r of requests)daily.push(r);
  return daily.rows();
}

function openLedgerReader(file,{timeout=5000,dryRun=false}={}) {
  // SQLite checks for a hot journal on the first page read. SELECT 1 alone skips it.
  function open(readOnly) {
    const db=new DatabaseSync(file,{readOnly,timeout});
    try {
      db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
      return db;
    } catch(e) {db.close();throw e;}
  }
  try {return open(true);}
  catch(e) {
    if(e.errcode!==776)throw e; // SQLITE_READONLY_ROLLBACK
    if(dryRun)throw Error('토큰 장부 복구가 필요합니다. --dry-run에서는 복구하지 않습니다.',{cause:e});
    open(false).close();
    return open(true);
  }
}

export function readLedger(file,{dryRun=false}={}) {
  const db=openLedgerReader(file,{dryRun});
  try {return db.prepare('SELECT * FROM daily_usage ORDER BY date,provider,session,side').all();}
  finally {db.close();}
}

export function writeLedger(file,rows,source,now=Date.now()) {
  if(!['meter','backfill'].includes(source))throw Error('장부 출처 확인 필요');
  mkdirSync(path.dirname(file),{recursive:true});
  const db=new DatabaseSync(file,{timeout:5000});
  try {
    db.exec('BEGIN IMMEDIATE');
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").get() &&
        !db.prepare("SELECT 1 FROM sqlite_master WHERE name='daily_usage' AND type='table'").get())
      throw Error('토큰 장부가 아닌 DB 파일');
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='daily_usage'").get())db.exec(teamSchema);
    db.exec(`CREATE TABLE IF NOT EXISTS daily_usage(
      date TEXT NOT NULL,provider TEXT NOT NULL,session TEXT NOT NULL,side INTEGER NOT NULL,
      requests INTEGER NOT NULL,input INTEGER NOT NULL,written INTEGER NOT NULL,cached INTEGER NOT NULL,output INTEGER NOT NULL,
      fresh INTEGER GENERATED ALWAYS AS (input+written+output) STORED,updated_at INTEGER NOT NULL,source TEXT NOT NULL,
      PRIMARY KEY(date,provider,session,side)) WITHOUT ROWID`);
    const start=kstDay(firstDay(now)),today=kstDay(now);
    const skip=new Set();
    if(source==='backfill') {
      for(const r of db.prepare('SELECT DISTINCT date FROM daily_usage').iterate())skip.add(r.date);
    } else {
      const incoming=new Map(rows.map(r=>[key(r),r]));
      for(const r of db.prepare('SELECT * FROM daily_usage WHERE date BETWEEN ? AND ?').iterate(start,today)) {
        const candidate=incoming.get(key(r));
        if(!candidate || metrics.some(m=>candidate[m]<r[m]))skip.add(r.date);
      }
    }
    const put=ledgerStatement(db);
    const changed=new Set();
    for(const r of rows) {
      if(skip.has(r.date) || r.date>today || (source==='meter' && r.date<start))continue;
      const result=put.run(r.date,r.provider,r.session,r.side,...metrics.map(m=>r[m]),now,source);
      if(result.changes)changed.add(r.date);
    }
    db.exec('COMMIT');
    return changed;
  } finally {db.close();}
}

function ledgerStatement(db) {
  return db.prepare(`INSERT INTO daily_usage(date,provider,session,side,requests,input,written,cached,output,updated_at,source)
    VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(date,provider,session,side) DO UPDATE SET
    requests=excluded.requests,input=excluded.input,written=excluded.written,cached=excluded.cached,output=excluded.output,
    updated_at=excluded.updated_at,source=excluded.source
    WHERE (requests,input,written,cached,output,source) IS NOT
          (excluded.requests,excluded.input,excluded.written,excluded.cached,excluded.output,excluded.source)`);
}

async function backupLedger(file,now) {
  const stamp=new Date(now+9*3600000).toISOString().slice(0,16).replaceAll(/[-:]/g,'').replace('T','-');
  const dest=path.join(path.dirname(file),'backup-ledger-'+stamp+'.sqlite');
  writeFileSync(dest,'',{flag:'wx'});
  // The writer holds a reserved lock. A separate reader sees the last commit, including WAL pages.
  const reader=openLedgerReader(file);
  try {await backup(reader,dest);}
  finally {reader.close();}
  return dest;
}

export async function fixGeminiLedger(file,rows,dryRun=true,now=Date.now()) {
  if(!existsSync(file))throw Error('기존 토큰 장부 확인 필요');
  const start=kstDay(firstDay(now));
  const db=dryRun?openLedgerReader(file,{dryRun}):new DatabaseSync(file,{timeout:5000});
  try {
    if(!dryRun)db.exec('BEGIN IMMEDIATE');
    const old=db.prepare("SELECT * FROM daily_usage WHERE provider='Gemini' AND date<?").all(start);
    const current=new Map(old.map(r=>[key(r),r]));
    const changed=[],days=new Map();
    for(const row of rows) {
      if(row.provider!=='Gemini' || row.date>=start)continue;
      const prev=current.get(key(row));
      if(prev && metrics.every(m=>prev[m]===row[m]))continue;
      changed.push(row);
      current.set(key(row),row);
      if(!days.has(row.date))days.set(row.date,{date:row.date,rows:0,before:zero(),after:zero()});
      days.get(row.date).rows++;
    }
    for(const row of old)if(days.has(row.date))add(days.get(row.date).before,row);
    for(const row of current.values())if(days.has(row.date))add(days.get(row.date).after,row);
    const result={days:[...days.values()].sort((a,b)=>a.date.localeCompare(b.date)),rows:changed.length};
    if(!dryRun) {
      if(changed.length) {
        result.backup=await backupLedger(file,now);
        const put=ledgerStatement(db);
        let written=0;
        for(const r of changed)
          written+=put.run(r.date,r.provider,r.session,r.side,...metrics.map(m=>r[m]),now,'backfill').changes;
        if(written!==changed.length)throw Error('Gemini 보정 행 수 불일치');
        result.rows=written;
      }
      db.exec('COMMIT');
    }
    return result;
  } finally {db.close();}
}

export function ledgerGroups(rows,registry,pins,byCode=false) {
  const match=tokenRosterLookup(registry), names=new Map(),groups=new Map();
  for(const r of rows) {
    const session=sessionKey(r.provider,r.session);
    if(!names.has(session)){
      const pin=pins?.get(session), t=pin?null:match(r.provider,r.session)?.team;
      const team=pin?.folder ?? t?.name ?? '명부 밖';
      names.set(session,{team,code:pin?.code ?? (t?.abbr || team)});
    }
    const {team,code}=names.get(session),id=JSON.stringify([r.date,r.provider,team,byCode?code:null]);
    if(!groups.has(id))groups.set(id,{date:r.date,provider:r.provider,team,...(byCode && {code}),...zero(),sideFresh:0,backfill:false});
    const g=groups.get(id);
    add(g,r);
    if(r.side)g.sideFresh+=r.fresh;
    if(r.source==='backfill')g.backfill=true;
  }
  return [...groups.values()].sort((a,b)=>a.date.localeCompare(b.date) || a.provider.localeCompare(b.provider) || a.team.localeCompare(b.team,'ko'));
}

export function ledgerSummary(rows,registry,now,pins) {
  const groups=ledgerGroups(rows,registry,pins,true);
  const first=groups[0]?.date ?? null, today=kstDay(now);
  const span=first?1+Math.round((Date.parse(today)-Date.parse(first))/dayMs):0;
  const zeros=Object.fromEntries(tokenProviders.map(p=>[p,0]));
  const days=new Map(),total={...zeros,sideFresh:0,fresh:0,cached:0};
  const summary=()=>({input:0,written:0,cached:0,output:0,fresh:0});
  const byProvider=Object.fromEntries(tokenProviders.map(p=>[p,summary()]));
  const cachedZeros=Object.fromEntries(tokenProviders.map(p=>[p+'Cached',0]));
  const teams=tokenTeamRows(registry,()=>({...zeros,...cachedZeros,cached:0}),pins?.values());
  for(const r of groups) {
    total[r.provider]+=r.fresh;total.sideFresh+=r.sideFresh;total.fresh+=r.fresh;total.cached+=r.cached;
    const provider=byProvider[r.provider];
    for(const key of Object.keys(provider))provider[key]+=r[key];
    const t=teams.get(r.code);
    t[r.provider+'Cached']+=r.cached;t[r.provider]+=r.fresh;t.cached+=r.cached;
    if(!days.has(r.date))days.set(r.date,{date:r.date,...zeros});
    days.get(r.date)[r.provider]+=r.fresh;
  }
  const teamTotal=t=>tokenProviders.reduce((sum,p)=>sum+t[p],0);
  return {first,today,span,total,byProvider,backfill:groups.some(g=>g.backfill),days:[...days.values()],
    teams:[...teams.values()].sort((a,b)=>teamTotal(b)-teamTotal(a))};
}

export function ledgerCsv(groups) {
  const cols=['date','provider','team',...metrics,'fresh','sideFresh'];
  const quote=v=>'"'+String(v).replaceAll('"','""')+'"';
  return [cols.join(','),...groups.map(r=>cols.map(k=>typeof r[k]==='string'?quote(r[k]):r[k]).join(','))].join('\r\n')+'\r\n';
}

const weekSelect='SELECT provider,window_start AS start,window_end AS end,basis,requests,input,written,cached,output,updated_at FROM weekly_usage ORDER BY window_start DESC,provider';
export function readWeeks(file) {
  if (!file || !existsSync(file)) return [];
  const db=openLedgerReader(file);
  try {return db.prepare("SELECT 1 FROM sqlite_master WHERE name='weekly_usage' AND type='table'").get() ? db.prepare(weekSelect).all() : [];}
  finally {db.close();}
}
export function weeksCsv(rows) {
  const iso=ms=>new Date(ms).toISOString();
  const header='source,provider,window_start,window_end,basis,as_of,input,cache_write,cache_read,output,total';
  return [header,...rows.map(r=>['this-pc',r.provider,iso(r.start),iso(r.end),r.basis,iso(r.updated_at),
    r.input,r.written,r.cached,r.output,r.input+r.written+r.output].join(','))].join('\r\n')+'\r\n';
}

export function writeWeeks(file,rows,now) {
  const db=new DatabaseSync(file,{timeout:5000});
  const csv=path.join(path.dirname(file),'token-weeks.csv');
  try {
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS weekly_usage(provider TEXT NOT NULL,window_start INTEGER NOT NULL,window_end INTEGER NOT NULL,
        basis TEXT NOT NULL,requests INTEGER NOT NULL,input INTEGER NOT NULL,written INTEGER NOT NULL,cached INTEGER NOT NULL,
        output INTEGER NOT NULL,updated_at INTEGER NOT NULL,PRIMARY KEY(provider,window_start)) WITHOUT ROWID`);
    const put=db.prepare(`INSERT INTO weekly_usage VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(provider,window_start) DO UPDATE SET window_end=excluded.window_end,basis=excluded.basis,requests=excluded.requests,
        input=excluded.input,written=excluded.written,cached=excluded.cached,output=excluded.output,updated_at=excluded.updated_at
      WHERE ${metrics.map(k=>'excluded.'+k+'>='+k).join(' AND ')}
        AND (window_end,basis,requests,input,written,cached,output) IS NOT
        (excluded.window_end,excluded.basis,excluded.requests,excluded.input,excluded.written,excluded.cached,excluded.output)`);
    const cut=db.prepare(`UPDATE weekly_usage SET window_end=?,requests=?,input=?,written=?,cached=?,output=?,updated_at=?
      WHERE provider='Codex' AND basis='observed' AND window_start=? AND window_end=?`);
    for (const r of rows) {
      if(r.cutFrom!==undefined) {
        if(r.provider!=='Codex' || !(r.start<r.end && r.end<r.cutFrom) ||
            !rows.some(w=>w.provider===r.provider && w.start===r.end && w.basis==='observed'))
          throw Error('주간 마감 경계 확인 필요');
        cut.run(r.end,...metrics.map(k=>r[k]),r.preserve?r.updated_at:now,r.start,r.cutFrom);
      } else put.run(r.provider,r.start,r.end,r.basis,...metrics.map(k=>r[k]),now);
    }
    db.exec('COMMIT; BEGIN IMMEDIATE');
    const stored=db.prepare(weekSelect).all(), content=weeksCsv(stored);
    if (!existsSync(csv) || readFileSync(csv,'utf8')!==content) {
      const tmp=csv+'.'+randomUUID()+'.tmp';
      try {writeFileSync(tmp,content,{flag:'wx'});renameSync(tmp,csv);}
      finally {rmSync(tmp,{force:true});}
    }
    db.exec('COMMIT');
    return stored;
  } finally {db.close();}
}

const teamSchema=`CREATE TABLE IF NOT EXISTS session_team(
  provider TEXT NOT NULL,session TEXT NOT NULL,folder TEXT NOT NULL,code TEXT NOT NULL,
  kind TEXT,role_type TEXT,assigned_at INTEGER NOT NULL,PRIMARY KEY(provider,session)) WITHOUT ROWID`;

function teamMap(db) {
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_team'").get())return null;
  return new Map(db.prepare('SELECT * FROM session_team').all().map(r=>[sessionKey(r.provider,r.session),r]));
}
export function hasTeamTable(file) {
  if(!existsSync(file))return false;
  const db=openLedgerReader(file);
  try {return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_team'").get();}
  finally {db.close();}
}
export function readTeams(file) {
  if(!existsSync(file))return null;
  const db=openLedgerReader(file,{timeout:0});
  try {return teamMap(db);} finally {db.close();}
}
function insertTeams(db,rows) {
  const put=db.prepare(`INSERT INTO session_team(provider,session,folder,code,kind,role_type,assigned_at)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(provider,session) DO NOTHING`);
  let changed=0;
  for(const r of rows)changed+=put.run(r.provider,r.session,r.folder,r.code,r.kind,r.role_type,r.assigned_at).changes;
  return changed;
}

// Retain the first match across writer contention, even if the roster changes meanwhile.
export function teamTracker(file) {
  const waiting=new Map();
  let pinned;
  return (raw,registry,now)=>{
    const remember=()=>{
      if(!registry || !pinned)return;
      const {candidates}=teamCandidates(raw,registry,pinned,now);
      for(const [k,v] of candidates)if(!waiting.has(k))waiting.set(k,v);
    };
    let read=false;
    try {
      pinned=readTeams(file);
      read=true;
      if(!pinned)return null;
      if(!registry)return waiting.size?new Map([...waiting,...pinned]):pinned;
      remember();
      if(!waiting.size)return pinned;
      const db=new DatabaseSync(file,{timeout:0});
      try {
        db.exec('BEGIN IMMEDIATE');
        insertTeams(db,waiting.values());
        const saved=teamMap(db);
        db.exec('COMMIT');
        waiting.clear();
        return pinned=saved;
      } finally {db.close();}
    } catch(e) {
      if(![5,6].includes(e.errcode & 255))throw e;
      if(!read)remember();
      return new Map([...waiting,...(pinned ?? [])]);
    }
  };
}

export async function migrateTeams(file,raw,registry,dryRun=true,now=Date.now()) {
  if(!existsSync(file) || !registry?.teams?.length || registry.incomplete || registry.errors?.length)
    throw Error('기존 토큰 장부와 전체 명부 확인 필요');
  const db=dryRun?openLedgerReader(file,{dryRun}):new DatabaseSync(file,{timeout:5000});
  try {
    db.exec(dryRun?'BEGIN':'BEGIN IMMEDIATE');
    const saved=teamMap(db),pins=saved ?? new Map();
    const ledger=db.prepare('SELECT DISTINCT provider,session FROM daily_usage').all();
    const weeks=db.prepare(weekSelect).all();
    const {candidates,unknown}=teamCandidates({...raw,ledger},registry,pins,now);
    const result={weeks,pins:new Map([...pins,...candidates]),create:!saved,rows:candidates.size,unknown};
    if(!dryRun && (!saved || candidates.size)) {
      result.backup=await backupLedger(file,now);
      db.exec(teamSchema);
      if(insertTeams(db,candidates.values())!==candidates.size)throw Error('팀 귀속 행 수 불일치');
    }
    db.exec('COMMIT');
    return result;
  } finally {db.close();}
}
