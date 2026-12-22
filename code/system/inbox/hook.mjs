import { writeSync } from 'node:fs';
import { lstat,readFile,readdir } from 'node:fs/promises';
import path from 'node:path';

const deadline=Date.now()+250;
const guard=setTimeout(()=>process.exit(0),250);
function print(message) {
  const bytes=Buffer.from(message);
  for (let offset=0;offset<bytes.length;) {
    if (Date.now()>=deadline) throw Error('hook 시간 초과');
    const written=writeSync(1,bytes,offset,bytes.length-offset);
    if (!written) throw Error('출력 실패');
    offset+=written;
  }
}
const consoleDir=path.resolve(import.meta.dirname,'../agent-console');
const state=path.join(consoleDir,'state'),file=path.join(state,'catchup.json');
async function available() {
  try {
    if(!(await lstat(consoleDir)).isDirectory() || !(await lstat(state)).isDirectory())return false;
    const info=await lstat(file);
    return info.isFile() && info.size<=32768;
  } catch {return false;}
}
async function catchup(sid,claudeRoles) {
  const saved=JSON.parse(await readFile(file,'utf8'));
  if(saved?.version!==1 || !Object.keys(saved.teams).length)return;
  const matches=(await claudeRoles()).roles.filter(r=>sid.startsWith(r.id));
  if(matches.length!==1)return;
  const team=/^(.+)-lead$/.exec(matches[0].role)?.[1];
  const row=team && Object.hasOwn(saved.teams,team) && saved.teams[team];
  if(!row || !/^S-\d{3,}$/.test(row.applied) || typeof row.range!=='string' || !/^S-\d{3,}(?:–S-\d{3,})?$/.test(row.range) ||
    Number(row.range.split('–')[0].slice(2))<=Number(row.applied.slice(2)) ||
    !Array.isArray(row.files) || !row.files.length || !row.files.every(f=>typeof f==='string' && /^[\w.-]+\.md$/.test(f)))return;
  return '따라잡기 먼저: 시스템 '+row.range+', '+row.files.map(f=>'system\\decisions\\'+f).join(', ')+'\n';
}
try {
  const entries=await readdir(import.meta.dirname,{withFileTypes:true});
  const report=entries.some(f=>f.isFile() && f.name==='report-time.json');
  const inbox=report || entries.some(f=>f.isFile() && f.name.endsWith('.jsonl') && !/\.(delivered|nudged)\.jsonl$/.test(f.name));
  if (inbox || await available()) {
    let input='';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) input+=chunk;
    const {session_id:sid,prompt,hook_event_name:event,source}=JSON.parse(input.replace(/^\uFEFF/,'').trim());
    if (typeof sid==='string' && /^[0-9a-f]{8}/i.test(sid)) {
      const { hookDelivery,claudeRoles }=await import('./inbox.mjs');
      // SessionStart supplies the first context on startup, resume and compaction.
      // Never repeat the prefix on UserPromptSubmit or delay ordinary deliveries.
      if(event==='SessionStart' && [undefined,'startup','resume','compact'].includes(source)) {
        const prefix=await Promise.race([
          (async()=>await available() && catchup(sid.toLowerCase(),claudeRoles))().catch(()=>null),
          new Promise(resolve=>setTimeout(resolve,60).unref())
        ]);
        if(prefix && Date.now()+10<deadline)print(prefix);
      }
      if(inbox)await hookDelivery(sid.toLowerCase(),deadline,print,typeof prompt==='string'?prompt:'',event,report);
    }
  }
} catch { /* a hook failure must leave the session free to proceed */ }
finally { clearTimeout(guard); }
