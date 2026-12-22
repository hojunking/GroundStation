import {mkdir} from 'node:fs/promises';
import {saveClaudeLimits} from './claude-limits-file.mjs';

function windowOf(value,seconds=value?.resetsAt) {
  const used=value?.utilization;
  if(!Number.isFinite(used) || used<0 || used>1 || !Number.isFinite(seconds))return null;
  const reset=new Date(seconds*1000);
  if(!Number.isFinite(reset.getTime()))return null;
  return {used_percentage:Math.round(used*100),resets_at:reset.toISOString()};
}

export function parseRateLimitEvent(stdout) {
  let info;
  for(const line of stdout.split(/\r?\n/)) {
    let event;
    try {event=JSON.parse(line);} catch {continue;}
    if(event?.type==='rate_limit_event')info=event.rate_limit_info;
  }
  const all=info?.unifiedWindows,seven_day=windowOf(all?.seven_day);
  if(!seven_day)return null;
  const result={seven_day,keys:Object.keys(all).sort().slice(0,20)};
  const five=windowOf(all.five_hour);
  if(five)result.five_hour=five;
  const windows=[],scopes=[];
  for(const [key,value] of Object.entries(all)) {
    if(key==='seven_day' || key==='five_hour')continue;
    const w=windowOf(value);
    if(w)windows.push([key,w]);
    if(windows.length===10)break;
  }
  groups: for(const [group,items] of Object.entries(info.usageScopes ?? {})) {
    for(const [id,value] of Object.entries(items ?? {})) {
      const w=windowOf(value,value?.resets_at ?? null);
      if(!w)continue;
      if(typeof value.at_limit==='boolean')w.at_limit=value.at_limit;
      scopes.push([group+'/'+id,w]);
      if(scopes.length===10)break groups;
    }
  }
  if(windows.length)result.windows=Object.fromEntries(windows);
  if(scopes.length)result.scopes=Object.fromEntries(scopes);
  return result;
}

export async function refreshClaudeLimits({exe,file,cwd,now=Date.now(),run}) {
  const fail=reason=>({ran:true,ok:false,reason});
  if(!exe)return fail('claude 없음');
  try {await mkdir(cwd,{recursive:true});} catch {return fail('실행 폴더');}
  let stdout;
  try {
    stdout=await run(exe,['-p','Reply with OK','--model','haiku','--output-format','stream-json',
      '--verbose','--no-session-persistence','--setting-sources','project','--max-turns','1'],
      {cwd,timeout:60000,maxBuffer:1024*1024,env:{...process.env,DISABLE_AUTOUPDATER:'1'}});
  } catch(e) {
    if(e.killed || e.code==='ETIMEDOUT' || e.signal)return fail('시간 초과');
    // A refused turn can still report the current limits.
    if(!e.stdout)return fail('실행 실패');
    stdout=e.stdout;
  }
  const parsed=parseRateLimitEvent(stdout);
  if(!parsed)return fail('형식');
  const stamp=new Date(now).toISOString();
  try {saveClaudeLimits(file,{schema:1,observed_at:stamp,data_at:stamp,source:'check',...parsed});}
  catch {return fail('저장 실패');}
  return {ran:true,ok:true};
}
