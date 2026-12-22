import {nonLocal,readLocalDrives} from '../lib/local-path.mjs';
import {closeSync,fstatSync,openSync,readSync} from 'node:fs';
import {saveClaudeLimits} from '../lib/claude-limits-file.mjs';
import {fileURLToPath} from 'node:url';

const file=process.env.GROUNDSTATION_CLAUDE_LIMITS || fileURLToPath(new URL('../state/claude-limits.json',import.meta.url));
function windowOf(r) {
  if (!Number.isFinite(r?.used_percentage) || r.used_percentage<0 || r.used_percentage>100 || !Number.isFinite(r.resets_at)) return null;
  const reset=new Date(r.resets_at*1000);
  return Number.isFinite(reset.getTime())?{used_percentage:r.used_percentage,resets_at:reset.toISOString()}:null;
}
function lastReply(transcript) {
  if(typeof transcript!=='string' || !transcript || nonLocal(transcript,readLocalDrives()))return;
  let fd;
  try {
    fd=openSync(transcript,'r');
    const {size}=fstatSync(fd),tail=Buffer.alloc(Math.min(size,256*1024));
    const n=readSync(fd,tail,0,tail.length,size-tail.length);
    const lines=tail.toString('utf8',0,n).split('\n');
    for(let i=lines.length-1;i>=0;i--) {
      if(!lines[i].trim())continue;
      let row;
      try {row=JSON.parse(lines[i]);} catch {continue;}
      if(row?.type!=='assistant')continue;
      const t=row.timestamp;
      return typeof t==='string' && /^\d{4}-\d\d-\d\dT/.test(t) && Date.parse(t)<=Date.now()+60000?t:undefined;
    }
  } catch { /* Keep the previous snapshot when the transcript is unavailable. */ }
  finally {if(fd!==undefined)closeSync(fd);}
}
function update(input) {
  const payload=JSON.parse(input),raw=payload?.rate_limits, observed={schema:1,observed_at:new Date().toISOString()};
  const labels=[];
  for (const [key,label] of [['seven_day','7d'],['five_hour','5h']]) {
    const r=windowOf(raw?.[key]);
    if (!r) continue;
    observed[key]=r;
    labels.push(label+' '+r.used_percentage+'%');
    if (key==='seven_day') labels.push('reset '+new Date(Date.parse(r.resets_at)+9*3600000).toISOString().slice(5,16).replace('T',' ')+' KST');
  }
  if (!labels.length) return 'Ground Station';
  observed.keys=Object.keys(raw).sort().slice(0,20);
  const windows=Object.entries(raw).filter(([key])=>key!=='seven_day' && key!=='five_hour')
    .map(([key,r])=>[key,windowOf(r)]).filter(([,r])=>r);
  if(windows.length) observed.windows=Object.fromEntries(windows);
  observed.data_at=lastReply(payload.transcript_path);
  if(observed.data_at)saveClaudeLimits(file,observed);
  return labels.join(' · ');
}
let input='',finished=false;
function finish() {
  if (finished) return;
  finished=true;
  clearTimeout(timeout);
  process.stdin.destroy();
  let line='Ground Station';
  try {line=update(input);} catch { /* statusLine must remain usable with incomplete input. */ }
  process.stdout.write(line+'\n');
}
// Start the stdin timeout after Node starts so startup latency cannot discard observations.
const timeout=setTimeout(finish,1000);
process.stdin.setEncoding('utf8').on('data',part=>{input+=part;}).on('end',finish).on('error',finish);
