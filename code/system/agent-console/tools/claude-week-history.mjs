import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {readFileSync} from 'node:fs';
import {currentMeterFile} from '../lib/token-meter.mjs';
import {meterCompactions,uniqueRequests} from '../lib/token-scan.mjs';
import {meterStart,wakeClass} from '../lib/token-usage.mjs';
import {historyName,historyStatus,readDatabase,compareEvents,groupEvents} from '../lib/claude-week-history.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const kst=t=>t==null?'':new Date(t+9*3600000).toISOString().slice(0,-1)+'+09:00';
function boundary(value) {
  if(!/^\d{4}-\d\d-\d\d(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d))?$/.test(value))return NaN;
  const date=value.slice(0,10);
  if(new Date(date).toJSON()?.slice(0,10)!==date)return NaN;
  return Date.parse(value.length===10?date+'T00:00:00+09:00':value);
}
function meterEvents(db,from,to,now,ttl) {
  const events=[];
  for(const c of meterCompactions(db,from,to-1)) {
    if(c.provider==='Claude' && c.precomputed)events.push({at:c.at,kind:'idle'});
  }
  for(const r of uniqueRequests(db,meterStart(now),now)) {
    if(r.at>=from && r.at<to && r.provider==='Claude' && wakeClass(r,ttl).wake)
      events.push({at:r.at,kind:'wake',written:r.written});
  }
  return events;
}

export function runHistory(args,{dir=path.join(root,'state'),now=Date.now(),ttl,log=console.log,notice=console.error}={}) {
  const {values}=parseArgs({args,options:{from:{type:'string'},to:{type:'string'},events:{type:'boolean'},status:{type:'boolean'}}});
  const file=path.join(dir,historyName);
  if(values.status) {
    if(Object.keys(values).length!==1)throw Error('status');
    const {count,last}=historyStatus(file);
    log(JSON.stringify({count,last:last && {...last,data_at:kst(last.data_at),resets_at:kst(last.resets_at)}}));
    return;
  }
  const start=boundary(values.from),end=boundary(values.to);
  if(!(start<end))throw Error('range');
  const from=Math.max(start,meterStart(now)),to=Math.min(end,now+1);
  if(from>=to){notice('대조 기간에 보존 자료 없음');return;}
  notice('대조 범위 KST ['+kst(from)+', '+kst(to)+')'+(start<from?' · 앞부분은 meter 보존 범위 밖':''));
  ttl??=JSON.parse(readFileSync(path.join(root,'config.json'),'utf8')).cacheTtlMinutes ?? 60;
  if(!Number.isSafeInteger(ttl) || ttl<=0)throw Error('ttl');
  const events=readDatabase(currentMeterFile(dir),db=>meterEvents(db,from,to,now,ttl));
  const matched=compareEvents(file,from,to,events);
  if(values.events) {
    log('at_kst\tkind\twritten\tpercent\tband\tsource\tdata_at_kst\tresets_at_kst');
    for(const e of matched)log([kst(e.at),e.kind,e.written,e.percent,e.band,e.source,kst(e.data_at),kst(e.resets_at)].join('\t'));
  } else {
    log('percent_band\tsource\tidle_compactions\twakes\twakes_written_ge_100000\twritten');
    for(const g of groupEvents(matched))log([g.band,g.source,g.idle,g.wakes,g.wakes100k,g.written].join('\t'));
  }
}
if(import.meta.main) {
  try {runHistory(process.argv.slice(2));}
  catch {
    console.error('Claude 주간 이력 조회 실패 · --status 또는 --from KST날짜 --to KST날짜 [--events] 및 DB 확인');
    process.exitCode=1;
  }
}
