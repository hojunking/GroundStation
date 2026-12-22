import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {mkdirSync,statSync} from 'node:fs';
import {claudeLimitAt} from '../public/provider-usage.mjs';

export const historyName='claude-week-history.sqlite';
const schema=`CREATE TABLE IF NOT EXISTS weekly_limits(
  seq INTEGER PRIMARY KEY,data_at INTEGER NOT NULL,used_percentage REAL NOT NULL,
  resets_at INTEGER NOT NULL,source TEXT NOT NULL CHECK(source IN ('check','statusLine')),
  UNIQUE(data_at,used_percentage,resets_at));
  CREATE INDEX IF NOT EXISTS weekly_time ON weekly_limits(data_at,seq)`;
const lastRow='SELECT * FROM weekly_limits ORDER BY data_at DESC,seq DESC LIMIT 1';

function observation(snapshot,now) {
  const w=snapshot?.seven_day;
  if(!Number.isFinite(w?.used_percentage) || w.used_percentage<0 || w.used_percentage>100)return;
  const source=snapshot.source===undefined?'statusLine':snapshot.source;
  if(source!=='check' && source!=='statusLine')return;
  // Never fall back to observed_at: a terminal refresh can replay an old reply.
  const data_at=claudeLimitAt({data_at:snapshot.data_at},now),resets_at=Date.parse(w.resets_at);
  if(Number.isFinite(data_at) && resets_at>now && resets_at>data_at)
    return {data_at,resets_at,used_percentage:w.used_percentage,source};
}
function changed(row,last) {
  return !last || (row.data_at>=last.data_at &&
    (row.used_percentage!==last.used_percentage || row.resets_at!==last.resets_at));
}

function flush(file,pending) {
  mkdirSync(path.dirname(file),{recursive:true});
  const db=new DatabaseSync(file,{timeout:0});
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(schema);
    let last=db.prepare(lastRow).get();
    const put=db.prepare(`INSERT INTO weekly_limits(data_at,used_percentage,resets_at,source) VALUES(?,?,?,?)
      ON CONFLICT(data_at,used_percentage,resets_at) DO NOTHING`);
    for(const row of pending) {
      if(changed(row,last) && put.run(row.data_at,row.used_percentage,row.resets_at,row.source).changes)last=row;
    }
    db.exec('COMMIT');
    return last;
  } finally {db.close();}
}

export function weekRecorder(dir,enabled,log=console.error) {
  const pending=[];
  let last,failed=false;
  return (snapshot,now=Date.now())=>{
    try {
      if(!dir || !enabled?.())return;
      const row=observation(snapshot,now);
      if(row && changed(row,pending.at(-1) ?? last))pending.push(row);
      if(!pending.length)return;
      last=flush(path.join(dir,historyName),pending);
      pending.length=0;
      failed=false;
    } catch {
      if(!failed)log('Claude 주간 이력 저장 실패 · 다음 읽기에서 재시도');
      failed=true;
    }
  };
}

export function readDatabase(file,read) {
  const db=new DatabaseSync(file,{readOnly:true,timeout:1000});
  try {
    db.exec('BEGIN');
    return read(db);
  } finally {db.close();}
}

export function historyStatus(file) {
  if(!statSync(file,{throwIfNoEntry:false}))return {count:0,last:null};
  return readDatabase(file,db=>({
    count:db.prepare('SELECT count(*) AS n FROM weekly_limits').get().n,
    last:db.prepare(lastRow).get() ?? null
  }));
}

function observations(file,from,to) {
  if(!statSync(file,{throwIfNoEntry:false}))return [];
  return readDatabase(file,db=>{
    const first=db.prepare('SELECT * FROM weekly_limits WHERE data_at<? ORDER BY data_at DESC,seq DESC LIMIT 1').get(from);
    const rows=db.prepare('SELECT * FROM weekly_limits WHERE data_at>=? AND data_at<? ORDER BY data_at,seq').all(from,to);
    if(first)rows.unshift(first);
    return rows;
  });
}

const missing='기록 없음';
export function compareEvents(file,from,to,events) {
  const rows=observations(file,from,to);
  let i=0,current;
  return events.sort((a,b)=>a.at-b.at).map(event=>{
    while(i<rows.length && rows[i].data_at<=event.at)current=rows[i++];
    if(!current || event.at>=current.resets_at)return {...event,band:missing,source:missing};
    const low=Math.min(95,5*Math.floor(current.used_percentage/5));
    return {...event,band:'['+low+','+(low+5)+(low===95?']':')'),source:current.source,
      percent:current.used_percentage,data_at:current.data_at,resets_at:current.resets_at};
  });
}
export function groupEvents(events) {
  const counts=(band,source)=>({band,source,idle:0,wakes:0,wakes100k:0,written:0});
  const groups=new Map(),total=counts('Total','');
  for(const e of events) {
    const key=e.band+'/'+e.source;
    if(!groups.has(key))groups.set(key,counts(e.band,e.source));
    for(const row of [groups.get(key),total]) {
      if(e.kind==='idle')row.idle++;
      else {
        row.wakes++;
        if(e.written>=100000)row.wakes100k++;
        row.written+=e.written;
      }
    }
  }
  const order=r=>r.band===missing?101:parseInt(r.band.slice(1),10);
  return [...groups.values()].sort((a,b)=>order(a)-order(b) || a.source.localeCompare(b.source)).concat(total);
}
