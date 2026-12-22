import {byCode,byKind} from './teams.mjs';
import {acquire,lockInfo} from './file-lock.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,rename,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileReader} from './files.mjs';

export function splitModeOptions(names={codex:'codex',claude:'claude'}) {
  const valid=value=>typeof value==='string' && /^[a-z0-9]+$/.test(value) && value!=='balance';
  if(!valid(names?.codex) || !valid(names?.claude) || names.codex===names.claude)
    throw Error('splitModes 설정 확인 필요');
  return [{name:names.codex,kind:'Codex'},{name:'balance',kind:null},{name:names.claude,kind:'Claude'}];
}
const clock=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Seoul',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
export const liveSplitMode=(cfg,port,fixture=false)=>!fixture && port===(cfg.port ?? 8090) && (!cfg.paths.db || cfg.paths.db!==cfg.paths.testDb);

function modeRules(text,modes) {
  const section=text.split(/^## 3\./m)[1]?.split(/^## /m)[0] ?? '';
  const value=section.match(/처음 값[ \t]+\x60([^\x60\r\n]+)\x60/)?.[1]
    ?? section.match(/^- \*\*지금 mode: \x60([^\x60\r\n]+)\x60\*\*/m)?.[1];
  const meanings={};
  const rows=section.split(/\r?\n/);
  const header=rows.findIndex(line=>/^\|\s*mode\s*\|\s*뜻\s*\|/.test(line));
  if(header>=0 && /^\|\s*:?-+:?\s*\|\s*:?-+:?\s*\|/.test(rows[header+1])) {
    for(const line of rows.slice(header+2)) {
      if(!line.startsWith('|'))break;
      const [,name,meaning]=line.split('|').map(cell=>cell.trim());
      const key=name.replace(/^\x60(.*)\x60$/,'$1');
      if(modes.includes(key) && meaning)meanings[key]=meaning;
    }
  }
  return modes.includes(value)?{meanings,mode:value,initial:true}:{meanings,reason:value?'invalid':'missing'};
}

function recipients(registry,teams,systemLead) {
  if(registry.incomplete || registry.errors?.length)return null;
  const roles=new Set(systemLead?[systemLead]:[]);
  for(const {abbr,rows} of registry.teams) {
    const team=byCode(teams,abbr);
    if(!team)continue;
    const lead=team.kind==='system'?systemLead:abbr+'-lead';
    for(const {role,roleType,kind,status} of rows) {
      if(role===lead || (roleType==='manager' && kind==='Claude' && status==='진행 중'))
        roles.add(role);
    }
  }
  if(!teams.every(t=>roles.has(t.kind==='system'?systemLead:t.code+'-lead')))return null;
  return [...roles].sort();
}

async function save(file,record) {
  const temp=file+'.'+randomUUID()+'.tmp';
  try {
    await writeFile(temp,JSON.stringify(record,null,2)+'\n',{flag:'wx'});
    await rename(temp,file);
  } finally {await rm(temp,{force:true});}
}

const failure=(status,error,extra)=>({status,error,...extra});
const groups=['queued','skipped','failed','pending'];
function parseRecord(text) {
  const record=JSON.parse(text);
  if(record?.schema!==1 || !Array.isArray(record.history) ||
    !record.history.every(row=>typeof row?.id==='string' && ['targets',...groups].every(key=>
      Array.isArray(row[key]) && row[key].every(role=>typeof role==='string'))))throw Error('Invalid history');
  return record;
}

export function splitModeStore({file,tokenRules,rosters,enabled,send,inbox,now=Date.now,write=save,teams,roles,splitModes}) {
  const options=splitModeOptions(splitModes),modes=options.map(m=>m.name);
  const parseRules=text=>modeRules(text,modes);
  const groupsToNotify=byKind(teams,'system','research');
  const systemLead=roles?.systemLead;
  const lock=file+'.lock',read=fileReader();
  async function load() {
    const rules=await read(tokenRules,parseRules).catch(()=>({meanings:{},reason:'rules'}));
    try {
      const record=await read(file,parseRecord);
      return {record,mode:record.mode,meanings:rules.meanings,reason:modes.includes(record.mode)?null:'invalidRecord'};
    } catch(e) {
      if(e.code!=='ENOENT')return {reason:'record',meanings:rules.meanings};
    }
    return {record:{schema:1,history:[]},...rules};
  }
  async function inspect(holding=false) {
    const {record,mode,reason,initial=false,meanings}=await load();
    let targets=null;
    try {targets=groupsToNotify.length?recipients(await rosters(),groupsToNotify,systemLead):[];} catch { /* do not distribute to a partial roster */ }
    const last=record?.history.at(-1);
    const revision=revisionOf(mode,last?.id,targets);
    const current=modes.includes(mode)?mode:'Unknown';
    const busy=holding?null:lockInfo(lock);
    const blocked=!record?'record':!targets?'roster':busy?'locked':!enabled()?'disabled':null;
    return {record,targets,view:{mode:current,modes:options,revision,reason,initial,meanings,targets,count:targets?.length,blocked,lock:busy,
      queuedCount:last?.queued.length,
      skipped:last?.skipped ?? [],failed:last?.failed ?? [],pending:last?.pending ?? []}};
  }
  async function notify(role,entry) {
    const msg='[분담 mode] '+entry.from+'→'+entry.to+' (사용자, '+entry.via+' '+clock.format(new Date(entry.at))+'). 정본 system\\TOKENS.md 3절';
    const args=[inbox,'add','--to',role,'--from','Ground Station','--hold','--ref','system/TOKENS.md','--text',msg];
    try {return /^QUEUED\b/.test(await send(process.execPath,args))?'queued':'failed';}
    catch(e) {return e.code===2?'skipped':'failed';}
  }
  async function changeSplitMode(mode,revision,via='콘솔') {
    if(!modes.includes(mode) || (via!=='콘솔' && (!systemLead || via!==systemLead)) || typeof revision!=='string')
      return failure(400,'invalid');
    if(!enabled())return failure(403,'disabled');
    let handle;
    try {
      await mkdir(path.dirname(file),{recursive:true});
      handle=await acquire(lock,0);
      const {record,targets,view}=await inspect(true);
      if(view.blocked)return failure(503,view.blocked);
      if(view.revision!==revision || view.mode===mode)return failure(409,'changed');
      const entry={id:randomUUID(),from:view.mode,to:mode,at:new Date(now()).toISOString(),actor:'사용자',via,
        targets,queued:[],skipped:[],failed:[],pending:[...targets]};
      // Never mutate the cached document. Publish the decision before the first irreversible delivery.
      const next={...record,mode,history:[...record.history,entry]};
      await write(file,next);
      for(const role of targets) {
        const result=await notify(role,entry);
        entry.pending.shift();
        entry[result].push(role);
        try {await write(file,next);}
        catch {
          // The last durable snapshot still marks this delivery as unconfirmed.
          entry[result].pop();
          entry.pending.unshift(role);
          break;
        }
      }
      return {status:200,mode,revision:revisionOf(mode,entry.id,targets),
        skipped:entry.skipped,failed:entry.failed,pending:entry.pending};
    } catch(e) {
      if(!handle && e.code==='EEXIST')return failure(503,'locked',{lock:lockInfo(lock)});
      return failure(503,'storage');
    } finally {
      await handle?.close();
    }
  }
  return {systemLead,modes:options,read:async()=>(await inspect()).view,changeSplitMode};
}

function revisionOf(mode,id,targets) {
  return createHash('sha256').update(JSON.stringify([mode,id,targets])).digest('hex');
}
