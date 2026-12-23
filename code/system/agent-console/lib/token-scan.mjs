import {createHash,randomUUID} from 'node:crypto';
import {closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {parentPort,workerData} from 'node:worker_threads';
import {firstDay,meterStart,summarizeRequests,toolMask} from './token-usage.mjs';

import {currentMeterFile,meterFilename,meterPointer,meterSlots,meterSnapshot} from './token-meter.mjs';
import {nonLocal} from './local-path.mjs';
import {privatePath} from './rulefmt.mjs';
import {quotaObservation} from '../public/hierarchy.mjs';
import {limitWindows,snapWindows,weekReport,weekAccumulator} from './token-weeks.mjs';
import {dailyAccumulator,dailyUsage,readLedger,writeLedger,hasTeamTable,readWeeks,writeWeeks} from './token-ledger.mjs';

export const meterSchemaVersion=7;
const uuid=/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const hash=v=>createHash('sha256').update(v).digest('hex');
const count=n=>Number.isSafeInteger(n) && n>=0;
// Only these source keys and byte offsets are safe to send to the console.
class GeminiSourceError extends Error {}
function* inventory(paths,oldestClaudeMtime,only) {
  const seen=new Set();
  function* walk(dir,provider,parts=[]) {
    for (const ent of readdirSync(dir,{withFileTypes:true})) {
      const file=path.join(dir,ent.name);
      if(ent.isDirectory()) {
        if (dir!==paths.archived && !ent.name.startsWith('.') && !['_secrets','keys'].includes(ent.name)) yield* walk(file,provider,[...parts,ent.name]);
        continue;
      }
      if(!ent.isFile() || !ent.name.endsWith('.jsonl')) continue;
      const stem=ent.name.slice(0,-6), sub=parts.indexOf('subagents');
      const side=provider==='Claude' && sub>0;
      const session=(provider==='Codex'?stem.slice(-36):side?parts[sub-1]:stem).toLowerCase();
      if(!uuid.test(session)) continue;
      let info;
      try {info=lstatSync(file,{bigint:true});} catch(e){if(e.code==='ENOENT')continue;throw e;}
      if(!info.isFile() || (provider==='Claude' && Number(info.mtimeMs)<oldestClaudeMtime)) continue;
      const key=hash(provider==='Codex'?'Codex/'+session:path.relative(paths.projects,file));
      if(seen.has(key)) continue;
      seen.add(key);yield {file,key,session,side:+side,provider,info};
    }
  }
  for(const [dir,provider] of [[paths.projects,'Claude'],[paths.sessions,'Codex'],[paths.archived,'Codex']]) {
    if(!dir || (only && provider!==only))continue;
    let info;
    try {info=lstatSync(dir);} catch(e){if(e.code==='ENOENT')continue;throw e;}
    if(!info.isDirectory())throw Error('토큰 원본 폴더 확인 필요');
    yield* walk(dir,provider);
  }
  if(!only || only==='Gemini')yield* geminiInventory(paths.geminiBrain);
}
function* geminiInventory(brain) {
  if(!brain)return;
  let folders;
  try {
    if(!lstatSync(brain,{throwIfNoEntry:false})?.isDirectory())return;
    folders=readdirSync(brain,{withFileTypes:true});
  } catch(e){if(e.code==='ENOENT')return;throw new GeminiSourceError('Gemini/brain');}
  for(const ent of folders) {
    if(!ent.isDirectory() || !uuid.test(ent.name))continue;
    const session=ent.name.toLowerCase(),key=hash('Gemini/'+session);
    const generated=path.join(brain,ent.name,'.system_generated'),logs=path.join(generated,'logs');
    const file=path.join(logs,'transcript.jsonl');
    let info;
    try {
      if(!lstatSync(generated,{throwIfNoEntry:false})?.isDirectory() || !lstatSync(logs,{throwIfNoEntry:false})?.isDirectory())continue;
      info=lstatSync(file,{bigint:true,throwIfNoEntry:false});
    } catch(e){if(e.code==='ENOENT')continue;throw new GeminiSourceError(key);}
    if(info?.isFile())yield {file,key,session,side:0,provider:'Gemini',info};
  }
}

const claudeTags=['"cwd"','"assistant"','"user"','"compact_boundary"'];
const geminiTags=['"input_tokens"'];
const codexTags=['"session_meta"','"turn_context"','"token_count"','"task_started"','"task_complete"','"function_call"','"custom_tool_call"','"local_shell_call"','"compacted"'];
const trigger=value=>['auto','manual'].includes(value)?value:null;
const tokens=value=>count(value)?value:null;

// Transcript paths are strings only. Never resolve them through the filesystem.
function localText(raw,localDrives) {
  if (typeof raw!=='string' || !raw || /[\x00-\x1f"'|<>$*?]/.test(raw)) return;
  let file=raw.replaceAll('\\','/');
  if (process.platform==='win32') file=file.replace(/^\/(?:mnt\/)?([a-z])\//i,'$1:/');
  if (file.includes('//') || nonLocal(file,localDrives) || file.startsWith('~') || privatePath.test(file)) return;
  return file;
}
function localCwd(raw,{workspace,localDrives},base) {
  const file=localText(raw,localDrives);
  if (!file || (!path.isAbsolute(file) && (base==null || path.win32.isAbsolute(file)))) return null;
  const rel=path.relative(workspace,path.resolve(workspace,base ?? '.',file)).replaceAll('\\','/');
  return rel==='..' || rel.startsWith('../') || rel.includes(':') || path.isAbsolute(rel) || privatePath.test(rel)?null:rel || '.';
}
function readPath(raw,sql,cwd) {
  const file=localText(raw,sql.localDrives);
  if (!file || !/\.md$/i.test(file)) return;
  if (path.isAbsolute(file) || path.win32.isAbsolute(file) || cwd!=null) {
    const rel=localCwd(file,sql,cwd);
    if (rel) return rel.includes('/')?rel:'./'+rel;
  } else if (!file.includes(':')) return file;
}
function shellPaths(command) {
  const cmd=Array.isArray(command)?command.join(' '):command;
  if (typeof cmd!=='string' || !/(?:^|[;&|(\s])(?:cat|head|tail|sed|less|more|type|gc|Get-Content)\s/i.test(cmd)) return [];
  return Array.from(cmd.matchAll(/"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"';&|()<>,]+)/g),m=>m[1] ?? m[2] ?? m[3]);
}
// Code-mode records contain literal exec_command arguments. Decode strings without executing transcript code.
function literal(s) {
  if (s[0]==='"') {try {return JSON.parse(s);} catch {return null;}}
  return s.slice(1,-1).replace(/\\(['"\\])/g,'$1');
}
function codexCalls(p) {
  const name=p.name?.split('.').at(-1);
  let args=p.arguments;
  if (typeof args==='string') {try {args=JSON.parse(args);} catch {if (name!=='apply_patch') return [];}}
  if (p.type==='local_shell_call' || ['exec_command','shell','shell_command','local_shell'].includes(name)) {
    const a=p.action ?? args ?? {};
    return [{cmd:a.cmd ?? a.command,workdir:a.workdir ?? a.working_directory}];
  }
  if (name==='apply_patch') return [{patch:p.input ?? args?.patch ?? args?.input ?? args}];
  if (name!=='exec' || typeof p.input!=='string') return [];
  const calls=[];
  for (const m of p.input.matchAll(/(?:tools\.)?exec_command\s*\(\s*\{((?:[^{}"'\\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')*)\}/gs)) {
    const fields={};
    for (const field of m[1].matchAll(/["']?(cmd|workdir)["']?\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gs))
      fields[field[1]]=literal(field[2]);
    if (fields.cmd) calls.push(fields);
  }
  for (const m of p.input.matchAll(/(?:tools\.)?apply_patch\s*\(\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60[^\x60]*\x60)/gs))
    calls.push({patch:m[1][0]==='\x60'?m[1].slice(1,-1):literal(m[1])});
  return calls;
}
const metaLimit=1024*1024;
function codexParent(event) {
  const {source,parent_thread_id:id}=event?.payload ?? {};
  return event?.type==='session_meta' && source?.subagent && typeof id==='string' && uuid.test(id)
    ? id.toLowerCase() : null;
}

// Existing cursors start past the metadata. An unfinished line must be retried.
export function readCodexParent(file) {
  const buf=Buffer.allocUnsafe(64*1024),pieces=[];
  let fd;
  try {
    fd=openSync(file,'r');
    for(let size=0;size<=metaLimit;){
      const n=readSync(fd,buf,0,Math.min(buf.length,metaLimit+1-size),size);
      if(!n)return undefined;
      const chunk=buf.subarray(0,n),end=chunk.indexOf(10);
      if(end>=0)return codexParent(JSON.parse(Buffer.concat([...pieces,chunk.subarray(0,end)])));
      pieces.push(Buffer.from(chunk));
      size+=n;
    }
    return null;
  } catch(e) {return e instanceof SyntaxError?null:undefined;}
  finally {if(fd!==undefined)closeSync(fd);}
}

function consume(line,offset,f,state,cutoff,sql) {
  const claude=f.provider==='Claude';
  const gemini=f.provider==='Gemini';
  const header=offset===0 && f.provider==='Codex' && sql.parents && !sql.parents.has(f.session);
  const tags=gemini?geminiTags:claude?claudeTags:codexTags;
  let e;
  if(tags.some(tag=>line.includes(tag))){
    try {e=JSON.parse(line);} catch {}
  }
  if(header)sql.parents.set(f.session,line.length<=metaLimit?codexParent(e):null);
  if(!e)return;
  if(gemini && typeof e?.created_at!=='string')return;
  const at=Date.parse(gemini?e.created_at:e?.timestamp);
  if(!Number.isFinite(at))return;
  if(gemini) {
    const {input_tokens:input,cache_read_tokens:cached,output_tokens:output}=e;
    // Antigravity reports uncached input and cache reads separately.
    if(typeof e.model==='string' && e.model.trim() && [input,cached,output].every(count))
      request(f.key+'/'+offset,input,0,cached,output,0,e.model);
    return;
  }
  const p=e.payload;
  if(!claude && e.type==='event_msg' && p?.type==='task_started' && state.imported==null)
    state.imported=String(p.turn_id??'').startsWith('external-import');
  if (state.imported) {
    sql.forgetCwds.run(f.session,f.provider);
    return;
  }
  function observeCwd(raw,base) {
    const cwd=localCwd(raw,sql,base);
    if (cwd!=null && at>=sql.readStart) sql.cwd.run(f.session,f.provider,cwd,at,at);
    return cwd;
  }
  if (!claude && ['session_meta','turn_context'].includes(e.type) && p && typeof p==='object' && 'cwd' in p) state.cwd=localCwd(p.cwd,sql);
  const cwd=claude?observeCwd(e.cwd):state.cwd;
  if (!claude && cwd!=null && at>=sql.readStart) sql.cwd.run(f.session,f.provider,cwd,at,at);
  function savePaths(id,kind,paths,base=cwd,direct=false) {
    for (const raw of paths) {
      // A Claude read below a folder loads its local instructions, including reads of non-Markdown files.
      if (claude && kind==='read' && typeof raw==='string' && !raw.startsWith('-') && (direct || /\.[\w-]+$/.test(raw)) && !/\.md$/i.test(raw)) {
        const rel=localCwd(raw,sql,base);
        if (rel) sql.readDir.run(f.key,f.session,path.posix.dirname(rel),at);
      }
      const file=readPath(raw,sql,base);
      if (file) sql.read.run(f.key,id,f.session,at,file,f.provider,base ?? null,kind);
    }
  }

  if (!claude && e.type==='event_msg') {
    if (p?.type==='task_started' || (p?.type==='task_complete' && p.error?.codex_error_info==='usage_limit_exceeded')) {
      sql.turn.run(f.key,offset,f.session,at,+(p.type==='task_complete'));
    }
    if (p?.type==='token_count') {
      const limits=p.rate_limits, primary=limits?.primary;
      if (limits?.limit_id==='codex' && Number.isFinite(primary?.used_percent) &&
          primary.used_percent>=0 && primary.used_percent<=100 && Number.isSafeInteger(primary.window_minutes) &&
          primary.window_minutes>0 && Number.isSafeInteger(primary.resets_at) && primary.resets_at>0 &&
          primary.resets_at<=8640000000000) {
        sql.limit.run(f.key,offset,at,primary.used_percent,primary.window_minutes,primary.resets_at*1000);
      }
    }
  }

  if(!f.side && (claude ? e.type==='system' && e.subtype==='compact_boundary' : e.type==='compacted')) {
    const meta=claude?e.compactMetadata:p;
    if(at>=cutoff)sql.compact.run(f.key,offset,f.session,f.provider,at,trigger(meta?.trigger),
      +(claude && meta?.precomputed===true),claude?tokens(meta?.preTokens):state.lastInput??null,
      claude?tokens(meta?.postTokens):null);
    state.afterCompact=true;
    return;
  }
  if(claude && e.type==='user') {
    const blocks=e.message?.content;
    if(Array.isArray(blocks) && blocks.length && blocks.every(b=>b?.type==='tool_result'))return;
    const kind=e.origin?.kind;
    state.origin=kind==='human'||kind==='peer'?kind:'other';
    return;
  }

  function request(id,input,written,cached,output,mask,model=null) {
    if(at>=cutoff)sql.save.run(f.key,id,f.session,f.provider,f.side,at,state.at??null,input,written,cached,output,mask,
      state.context??null,+!!state.afterCompact,state.origin??'other',typeof model==='string'?model:null);
    state.at=at;state.context=input+written+cached;state.afterCompact=false;
  }
  if(claude) {
    const m=e.message,u=m?.usage;
    if(e.type!=='assistant' || !m || m.model==='<synthetic>')return;
    const id=hash(String(m.id || e.uuid || f.key+'/'+offset));
    let mask=0;
    if(at>=Math.min(cutoff,sql.readStart))for(const block of Array.isArray(m.content)?m.content:[]) {
      if (block?.type==='tool_use' && at>=sql.readStart) {
        if (block.name==='Read') savePaths(id,'read',[block.input?.file_path],cwd,true);
        else if (['Edit','Write','MultiEdit','NotebookEdit'].includes(block.name))
          savePaths(id,'edit',[block.input?.file_path ?? block.input?.notebook_path]);
        else if (['Bash','PowerShell'].includes(block.name)) savePaths(id,'read',shellPaths(block.input?.command));
      }
      if(at>=cutoff && (block?.type==='tool_use' || block?.type==='server_tool_use'))mask|=toolMask(block.name,block.input);
    }
    if (!u) return;
    const input=u.input_tokens,written=u.cache_creation_input_tokens??0,cached=u.cache_read_input_tokens??0,output=u.output_tokens??0;
    if(![input,written,cached,output].every(count))return;
    if(state.lastId===id || (at>=cutoff && sql.exists.get(f.key,id))) {
      if(at>=cutoff)sql.merge.run(mask,output,f.key,id);
      return;
    }
    request(id,input,written,cached,output,mask,m.model);
    state.lastId=id;
    return;
  }
  if(e.type==='response_item' && ['function_call','custom_tool_call','local_shell_call'].includes(p?.type)) {
    if (at>=sql.readStart) for (const call of codexCalls(p)) {
      const base=call.workdir==null?cwd:observeCwd(call.workdir,cwd);
      const id=hash(String(p.call_id ?? f.key+'/'+offset));
      if (typeof call.patch==='string') savePaths(id,'edit',Array.from(call.patch.matchAll(/^\*{3} (?:Update|Add) File:\s*([^\r\n]+)/gm),m=>m[1].trim()),base);
      else savePaths(id,'read',shellPaths(call.cmd),base);
    }
    state.mask=(state.mask??0)|toolMask(p.name,p.arguments??p.input??p.action);
    return;
  }
  if(e.type!=='event_msg' || p?.type!=='token_count')return;
  const u=p.info?.last_token_usage,total=p.info?.total_token_usage?.total_tokens;
  if(!count(u?.input_tokens))return;
  const input=u.input_tokens,cached=u.cached_input_tokens??0,output=u.output_tokens??0;
  if((count(total) && total===state.total) || ![cached,output].every(count) || cached>input)return;
  // A zero placeholder or a sample without a cumulative counter cannot establish post.
  const waiting=state.afterCompact || state.pendingPost;
  if(waiting && input>0 && count(total) && total!==state.pendingPost?.total) {
    sql.fillPost.run(input,f.key);
    delete state.pendingPost;
  } else if(waiting) state.pendingPost??={total:state.total};
  if(input>0)state.lastInput=input;
  request(f.key+'/'+offset,input-cached,0,cached,output,state.mask??0);
  state.total=count(total)?total:null;state.mask=0;
}

// Invalidate only old Gemini cursors. Keep the file key stable for per-file replacement.
function fileIdentity(provider,st) {
  return (provider==='Gemini'?'gemini-net-input/':'')+st.ino+'/'+st.birthtimeNs;
}

// Only newline-terminated records advance the durable cursor. A partial UTF-8 line is reread on append.
function scanFile(db,f,cutoff,deadline,sql) {
  db.exec('BEGIN IMMEDIATE');
  let fd,offset=0;
  try {
    fd=openSync(f.file,'r');
    const st=fstatSync(fd,{bigint:true}), size=Number(st.size),mtime=Number(st.mtimeNs/1000n);
    const identity=fileIdentity(f.provider,st);
    const old=db.prepare('SELECT * FROM files WHERE key=?').get(f.key);
    const append=old && old.identity===identity && size>=old.size && (size!==old.size || mtime===old.mtime);
    let state=append?JSON.parse(old.state):{}, bytes=0;
    offset=append?old.offset:0;
    if(!append){for(const clear of sql.clear)clear.run(f.key);}
    if(!append || size!==old.size || !old.finished) {
      const buf=Buffer.allocUnsafe(256*1024);
      let position=offset, pieces=[];
      scan: while(position<size) {
        const n=readSync(fd,buf,0,Math.min(buf.length,size-position),position);
        if(!n)break;
        bytes+=n;
        const chunk=buf.subarray(0,n);
        let start=0;
        for(let end;(end=chunk.indexOf(10,start))>=0;start=end+1) {
          const fragment=chunk.subarray(start,end);
          const line=pieces.length?Buffer.concat([...pieces,fragment]):fragment;
          consume(line,offset,f,state,cutoff,sql);pieces=[];
          offset=position+end+1;
          if(state.imported){offset=size;position=size;break scan;}
          if(performance.now()>=deadline){position=offset;break scan;}
        }
        if(start<n)pieces.push(Buffer.from(chunk.subarray(start)));
        position+=n;
      }
      if(state.imported){for(const clear of sql.clear)clear.run(f.key);}
      db.prepare('INSERT OR REPLACE INTO files VALUES(?,?,?,?,?,?,?,?,?)')
        .run(f.key,identity,size,mtime,offset,JSON.stringify(state),+(position>=size),Number(st.mtimeMs),f.provider);
    }
    db.exec('COMMIT');return bytes;
  } catch(e){
    db.exec('ROLLBACK');
    if(f.provider==='Gemini' && e.code!=='ENOENT')throw new GeminiSourceError(f.key+'/'+offset);
    throw e;
  } finally {if(fd!=null)closeSync(fd);}
}

function atomicJson(file,value) {
  const temp=file+'.'+randomUUID()+'.tmp';
  try {writeFileSync(temp,JSON.stringify(value),{flag:'wx'});renameSync(temp,file);}
  finally {if(existsSync(temp))unlinkSync(temp);}
}

function matchesScope(file,scope) {
  if(!existsSync(file))return false;
  const db=new DatabaseSync(file,{readOnly:true,timeout:1000});
  try {
    return db.prepare('PRAGMA user_version').get().user_version===meterSchemaVersion &&
      db.prepare('PRAGMA table_info(read_workspace)').all().some(c=>c.name==='scope') &&
      !!db.prepare('SELECT 1 FROM read_workspace WHERE scope=?').get(scope);
  } finally {db.close();}
}

// On Windows an open reader can keep the old DB alive. Leave its WAL intact until the DB can be removed.
function removeSlot(file) {
  for(const suffix of ['','-wal','-shm']) {
    try {unlinkSync(file+suffix);}
    catch(e) {
      if(['EBUSY','EPERM'].includes(e.code))return false;
      if(e.code!=='ENOENT')throw e;
    }
  }
  return true;
}
function carryRecords(db,prior) {
  const carried={},skipped=[];
  if(!existsSync(prior))return {carried,skipped};
  db.prepare('ATTACH DATABASE ? AS prior').run(pathToFileURL(prior).href+'?mode=ro');
  try {
    db.exec('BEGIN');
    for(const table of ['usage','compactions','codex_limits','codex_turns']) {
      const columns=schema=>db.prepare('PRAGMA '+schema+'.table_info('+table+')').all().map(r=>r.name);
      const source=columns('prior'),dest=columns('main');
      if(source.length!==dest.length || dest.some((col,i)=>col!==source[i])){skipped.push(table);continue;}
      carried[table]=db.prepare('INSERT OR IGNORE INTO main.'+table+' SELECT * FROM prior.'+table).run().changes;
    }
    db.exec('COMMIT');
  } catch(e){db.exec('ROLLBACK');throw e;}
  finally {db.exec('DETACH DATABASE prior');}
  return {carried,skipped};
}

// Only the long-lived worker opts into reuse. Never persist comparison state.
function fileStamp(file){
  const st=lstatSync(file,{bigint:true,throwIfNoEntry:false});
  // A read-only SQLite connection can create an empty WAL with a new inode.
  if(file.endsWith('-wal') && st?.size===0n)return null;
  return st ? [String(st.ino),String(st.birthtimeNs),String(st.size),String(st.mtimeNs)] : null;
}
function stores(file,ledger){
  const files=[file,file+'-wal'];
  if(ledger)files.push(ledger,ledger+'-wal',path.join(path.dirname(ledger),'token-weeks.csv'));
  return JSON.stringify(files.map(fileStamp));
}
function fingerprint(f){
  return [f.key,fileIdentity(f.provider,f.info),f.info.size,f.info.mtimeNs].join('/');
}
function inputFile(file){
  if(!file)return {stamp:null};
  try {
    const text=readFileSync(file,'utf8');
    return {stamp:hash(text),data:JSON.parse(text.replace(/^\uFEFF/,''))};
  } catch(e){return {stamp:null,uncertain:e.code!=='ENOENT'};}
}
function nextEvent(db,stored,now){
  let next=Infinity;
  for(const table of ['usage','compactions','codex_limits','codex_turns']){
    const at=db.prepare('SELECT min(at) AS at FROM '+table+' WHERE at>?').get(now).at;
    if(at!=null)next=Math.min(next,at);
  }
  for(const r of stored)if(r.end>now)next=Math.min(next,r.end);
  return next;
}
function windowsKey(inputs,recent,now,anchor){
  const quota=quotaObservation({tokens:{data:{quota:recent.quota}},quota:{data:inputs.fileQuota}},now);
  return JSON.stringify([quota,limitWindows(quota,inputs.limits,now,anchor)]);
}
function unchangedProvider(paths,only,previous,now){
  if(!previous || now<previous.at || now>=previous.next || firstDay(now)!==firstDay(previous.at))return false;
  let count=0;
  for(const f of inventory(paths,firstDay(now)-9*86400000,only)){
    if(previous.files.get(f.key)!==fingerprint(f))return false;
    count++;
  }
  return count===(previous.counts[only] ?? 0);
}
export function scanTokens(options,memo,parents=memo ? (memo.parents ??= new Map()) : new Map()) {
  const dir=path.dirname(options.file),current=currentMeterFile(dir);
  const workspace=options.paths.workspace ?? fileURLToPath(new URL('../../../',import.meta.url));
  const scope=hash(path.resolve(workspace));
  mkdirSync(dir,{recursive:true});
  let file=current,rebuild;
  if(!matchesScope(current,scope)) {
    const slot=path.basename(current)===meterSlots[0]?meterSlots[1]:meterSlots[0];
    file=path.join(dir,slot);
    // A dangling pointer must not become valid merely because its target is being built again.
    const pointer=path.join(dir,meterPointer);
    if(path.basename(current)===meterFilename && existsSync(pointer))unlinkSync(pointer);
    if(!matchesScope(file,scope) && !removeSlot(file))
      return {rebuild:{file:slot,startedAt:new Date(lstatSync(file,{throwIfNoEntry:false})?.birthtimeMs ?? Date.now()).toISOString()}};
    rebuild={file:slot};
  }
  const previous=memo?.last;
  const check=memo && {previous,files:new Map(),counts:{},dirty:!!rebuild};
  if(memo){
    memo.last=null; // Errors, partial scans and rebuilds invalidate the fast path.
    if(previous && previous.stores!==stores(file,options.ledgerFile))check.dirty=true;
  }
  const snapshot=path.join(dir,meterSnapshot);
  const save=Date.now()-(lstatSync(snapshot,{throwIfNoEntry:false})?.mtimeMs ?? 0)>=600000;
  // Rebuild the periodic restart snapshot from the DB instead of retaining a second raw report.
  if(check && save)check.dirty=true;
  const raw=scan({...options,file,scope,workspace,current,rebuild,check,parents},false);
  if(raw.rebuild)return raw;
  if(path.basename(file)!==meterFilename) {
    for(const other of [meterFilename,...meterSlots]) if(other!==path.basename(file))removeSlot(path.join(dir,other));
  }
  const stamps=check?.save && stores(file,options.ledgerFile);
  if(raw.unchanged && stamps!==previous.stores)return scanTokens(options,undefined,parents);
  if(check?.save){
    memo.last={...check.save,stores:stamps};
  }
  if(!raw.pending && save)
    atomicJson(snapshot,{format:1,savedAt:new Date().toISOString(),schema:meterSchemaVersion,raw});
  return raw;
}

export function historicalUsage(paths,now=Date.now(),{geminiOnly=false}={}) {
  return scan({paths,file:':memory:',now},true,geminiOnly?geminiInventory(paths.geminiBrain):undefined);
}

function scan({paths,file,ledgerFile,now=Date.now(),ttl=60,budget=Infinity,claudeAnchor,scope,workspace,localDrives,current,rebuild,check,parents},history,inventoryOverride) {
  const started=performance.now(), cutoff=history?Number.MIN_SAFE_INTEGER:meterStart(now);
  const readStart=history?Infinity:firstDay(now)-9*86400000;
  const oldest=Math.min(cutoff,readStart);
  workspace??=paths.workspace ?? fileURLToPath(new URL('../../../',import.meta.url));
  let db=new DatabaseSync(file,{timeout:1000});
  try {
    if(rebuild)rebuild.startedAt=lstatSync(file).birthtime.toISOString();
    if(history)db.exec('PRAGMA temp_store=MEMORY');
    db.exec('PRAGMA journal_mode=WAL; BEGIN IMMEDIATE');
    if(db.prepare('PRAGMA user_version').get().user_version===0) {
      db.exec(`CREATE TABLE reads(file TEXT,id TEXT,session TEXT,at INTEGER,path TEXT,provider TEXT,cwd TEXT,kind TEXT,PRIMARY KEY(file,id,path,kind));
        CREATE TABLE read_dirs(file TEXT,session TEXT,dir TEXT,last INTEGER,PRIMARY KEY(file,dir));
        CREATE TABLE cwds(session TEXT,provider TEXT,cwd TEXT,first INTEGER,last INTEGER,PRIMARY KEY(session,provider,cwd));
        CREATE INDEX read_time ON reads(at);
        CREATE TABLE files(key TEXT PRIMARY KEY,identity TEXT,size INTEGER,mtime INTEGER,offset INTEGER,state TEXT,finished INTEGER,modified INTEGER,provider TEXT);
        CREATE TABLE usage(file TEXT,id TEXT,session TEXT,provider TEXT,side INTEGER,at INTEGER,previous INTEGER,
          input INTEGER,written INTEGER,cached INTEGER,output INTEGER,mask INTEGER,previousContext INTEGER,afterCompact INTEGER,origin TEXT,model TEXT,PRIMARY KEY(file,id));
        CREATE TABLE compactions(file TEXT,offset INTEGER,session TEXT,provider TEXT,at INTEGER,trigger TEXT,precomputed INTEGER,
          pre INTEGER,post INTEGER,PRIMARY KEY(file,offset));
        CREATE TABLE codex_limits(file TEXT,offset INTEGER,at INTEGER,used REAL,windowMinutes INTEGER,reset INTEGER,PRIMARY KEY(file,offset));
        CREATE INDEX limit_time ON codex_limits(at,file,offset);
        CREATE TABLE codex_turns(file TEXT,offset INTEGER,session TEXT,at INTEGER,stopped INTEGER,PRIMARY KEY(file,offset));
        CREATE INDEX turn_time ON codex_turns(session,at,offset);
        PRAGMA user_version=${meterSchemaVersion}`);
      if(!history) {
        db.exec('CREATE TABLE read_workspace(scope TEXT PRIMARY KEY)');
        db.prepare('INSERT INTO read_workspace VALUES(?)').run(scope);
      }
    }
    db.exec('COMMIT');
    const sql={
      parents,
      workspace,localDrives,readStart,read:db.prepare('INSERT OR IGNORE INTO reads VALUES(?,?,?,?,?,?,?,?)'),
      readDir:db.prepare('INSERT INTO read_dirs VALUES(?,?,?,?) ON CONFLICT(file,dir) DO UPDATE SET last=max(last,excluded.last)'),
      cwd:db.prepare('INSERT INTO cwds VALUES(?,?,?,?,?) ON CONFLICT(session,provider,cwd) DO UPDATE SET first=min(first,excluded.first), last=max(last,excluded.last)'),
      forgetCwds:db.prepare('DELETE FROM cwds WHERE session=? AND provider=?'),
      save:db.prepare('INSERT INTO usage VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'),
      exists:db.prepare('SELECT 1 FROM usage WHERE file=? AND id=?'),
      merge:db.prepare('UPDATE usage SET mask=mask|?, output=max(output,?) WHERE file=? AND id=?'),
      compact:db.prepare('INSERT INTO compactions VALUES(?,?,?,?,?,?,?,?,?)'),
      fillPost:db.prepare('UPDATE compactions SET post=? WHERE file=? AND post IS NULL'),
      limit:db.prepare('INSERT INTO codex_limits VALUES(?,?,?,?,?,?)'),
      turn:db.prepare('INSERT INTO codex_turns VALUES(?,?,?,?,?)'),
      clear:['reads','read_dirs','usage','compactions','codex_limits','codex_turns'].map(table=>db.prepare('DELETE FROM '+table+' WHERE file=?'))
    };
    const deadline=started+budget;
    let bytes=0, pending=false, files=0;
    // Skip unchanged files without opening them. The saved offset is read again inside the write transaction.
    const known=new Map(db.prepare('SELECT key,identity,size,mtime,finished,offset FROM files').all().map(s=>[s.key,s]));
    const codex=[];
    for(const f of inventoryOverride ?? inventory(paths,oldest)) {
      files++;
      const old=known.get(f.key);
      if(parents && f.provider==='Codex'){
        codex.push(f.session);
        if(old?.offset && !parents.has(f.session)){
          const parent=readCodexParent(f.file);
          if(parent!==undefined)parents.set(f.session,parent);
          if(check && parent)check.dirty=true;
        }
      }
      if(check){
        check.files.set(f.key,fingerprint(f));
        check.counts[f.provider]=(check.counts[f.provider] ?? 0)+1;
        if(old && old.offset<old.size)check.incomplete=true;
      }
      if(old?.finished && old.size===Number(f.info.size) && old.mtime===Number(f.info.mtimeNs/1000n) &&
          old.identity===fileIdentity(f.provider,f.info))continue;
      if(bytes && performance.now()>=deadline){pending=true;break;}
      if(check)check.dirty=true;
      try {bytes+=scanFile(db,f,cutoff,deadline,sql);}
      catch(e){if(e.code!=='ENOENT')throw e;if(check)check.incomplete=true;}
      if(performance.now()>=deadline){pending=true;break;}
    }
    if(history)return dailyUsage(uniqueRequests(db,cutoff,now));
    if(rebuild && pending)return {rebuild};
    let migration;
    if(rebuild) {
      migration=carryRecords(db,current);
      const checkpoint=db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      if(checkpoint.busy)return {rebuild};
      db.close();db=null;
      atomicJson(path.join(path.dirname(file),meterPointer),{file:rebuild.file,since:new Date().toISOString()});
      db=new DatabaseSync(file,{timeout:1000});
    }
    // Finish any in-place migration already started by the pre-shadow worker.
    if (!pending && !rebuild && db.prepare("SELECT 1 FROM sqlite_master WHERE name='reads_backfill' OR name IN ('v3_usage','v4_usage','v5_usage')").get()) {
      if(check)check.dirty=true;
      db.exec('BEGIN IMMEDIATE');
      for (const prefix of ['v5_','v4_','v3_']) if (db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(prefix+'usage')) {
        for (const table of ['usage','compactions','codex_limits','codex_turns'])
          db.exec('INSERT OR IGNORE INTO '+table+' SELECT * FROM '+prefix+table+'; DROP TABLE '+prefix+table);
      }
      db.exec('DROP TABLE IF EXISTS reads_backfill');
      db.exec('COMMIT');
    }
    const changes=()=>db.prepare('SELECT total_changes() AS n').get().n;
    const before=changes();
    db.prepare('DELETE FROM usage WHERE at<?').run(cutoff);
    db.prepare('DELETE FROM compactions WHERE at<?').run(cutoff);
    db.prepare('DELETE FROM cwds WHERE last<?').run(readStart);
    db.prepare('DELETE FROM read_dirs WHERE last<?').run(readStart);
    db.prepare('DELETE FROM reads WHERE at<?').run(readStart);
    db.prepare("DELETE FROM files WHERE provider='Claude' AND modified<?").run(oldest);
    const limits=inputFile(paths.claudeLimits),q=inputFile(paths.quota);
    const inputs={limits:limits.data,fileQuota:quotaFile(paths,q.data)};
    const key=JSON.stringify([file,scope,ttl,claudeAnchor,firstDay(now),limits.stamp,q.stamp,inputs.fileQuota]);
    const prev=check?.previous;
    const stable=check && !pending && !check.incomplete && !limits.uncertain && !q.uncertain;
    if(stable && !bytes && !check.dirty && before===changes() && prev?.key===key &&
        now>=prev.at && now<prev.next && check.files.size===prev.files.size &&
        [...check.files].every(([id,stamp])=>prev.files.get(id)===stamp) &&
        prev.windows===windowsKey(inputs,prev,now,claudeAnchor)){
      check.save={...prev,at:now};
      return {unchanged:true};
    }
    db.exec('BEGIN');
    const observed=readQuota(db,now);
    const quota=quotaObservation({tokens:{data:{quota:observed}},quota:{data:inputs.fileQuota}},now);
    // A new ledger gets the team table on its first completed write below.
    const legacy=!!ledgerFile && (pending || existsSync(ledgerFile)) && !hasTeamTable(ledgerFile);
    const prior=ledgerFile ? readWeeks(ledgerFile) : [];
    const windows=snapWindows(limitWindows(quota,inputs.limits,now,claudeAnchor),prior);
    const daily=ledgerFile && !pending ? dailyAccumulator() : null;
    const {rows,push}=weekAccumulator(windows,now,prior,legacy);
    function* requests(){
      for(const r of uniqueRequests(db,cutoff,now)){
        daily?.push(r);
        push(r);
        yield r;
      }
    }
    const recent=readMeter(db,now,ttl,requests(),observed);
    if(daily)writeLedger(ledgerFile,daily.rows(),'meter',now);
    const ledger=ledgerFile && (!pending || existsSync(ledgerFile)) ? readLedger(ledgerFile) : undefined;
    const stored=ledgerFile ? pending ? prior : writeWeeks(ledgerFile,rows,now) : rows;
    const weeks=weekReport(windows,stored,pending,now,{legacy});
    if(stable && !db.prepare('SELECT 1 FROM files WHERE offset<size OR finished=0 LIMIT 1').get()){
      check.save={at:now,key,files:check.files,counts:check.counts,next:nextEvent(db,stored,now),
        quota:observed,windows:windowsKey(inputs,recent,now,claudeAnchor)};
    }
    const links={};
    for(const id of codex)if(parents.get(id))links[id]=parents.get(id);
    return {...recent,parents:links,weeks,ledger,ms:Math.round(performance.now()-started),bytes,files,pending,asOf:now,...migration};
  } finally {db?.close();}
}

function quotaFile(paths,q){
  if(Number.isFinite(q?.used_percent) && q.used_percent>=0 && q.used_percent<=100 &&
      Number.isSafeInteger(q.window_minutes) && q.window_minutes>0 && Number.isFinite(Date.parse(q.resets_at))){
    try {return {used:q.used_percent,windowMinutes:q.window_minutes,observed:q.observed_at || lstatSync(paths.quota).mtime.toISOString(),reset:q.resets_at};}
    catch { /* Fall back to rollout observations. */ }
  }
}
export function meterQuota(paths,recent,now) {
  const fileQuota=quotaFile(paths,inputFile(paths.quota).data);
  return quotaObservation({tokens:{data:recent},quota:{data:fileQuota}},now);
}
export function* uniqueRequests(db,cutoff,now) {
  // Keep only cross-file duplicates. The earliest row still owns all other fields.
  const duplicates=new Map();
  // Older replay databases predate tool masks.
  const mask=db.prepare("SELECT 1 FROM pragma_table_info('usage') WHERE name='mask'").get()?'mask':'0';
  for(const r of db.prepare(`SELECT id,max(output) AS output,group_concat(${mask}) AS masks FROM usage
      WHERE at BETWEEN ? AND ? GROUP BY id HAVING count(*)>1`).iterate(cutoff,now)){
    duplicates.set(r.id,{output:r.output,mask:(r.masks || '').split(',').reduce((m,n)=>m|Number(n),0)});
  }
  for(const r of db.prepare('SELECT * FROM usage WHERE at BETWEEN ? AND ? ORDER BY at,side,file').iterate(cutoff,now)) {
    const duplicate=duplicates.get(r.id);
    if(duplicate===null)continue;
    if(duplicate){Object.assign(r,duplicate);duplicates.set(r.id,null);}
    yield r;
  }
}
export function meterCompactions(db,cutoff,now) {
  return db.prepare('SELECT DISTINCT session,provider,at,trigger,precomputed,pre,post FROM compactions WHERE at BETWEEN ? AND ? ORDER BY at').all(cutoff,now);
}
// Query a consistent as-of view from the derived numeric records (also used by the incident replay).
function readQuota(db,now){
  return db.prepare(`SELECT at AS observed,used,windowMinutes,reset FROM codex_limits
    WHERE at<=? ORDER BY at DESC,file DESC,offset DESC LIMIT 1`).get(now) ?? null;
}
export function readMeter(db,now,ttl=60,requests=uniqueRequests(db,firstDay(now),now),quota=readQuota(db,now)) {
  const cutoff=firstDay(now);
  const compactions=meterCompactions(db,cutoff,now);
  // The deduplicated usage rows already include afterCompact and the three context counters.
  const result=summarizeRequests(requests,now,ttl,compactions);
  // A stop remains open until a later start in that session. Keep the historical events for replay.
  const stops=db.prepare(`SELECT t.session AS id,t.at,
      (SELECT l.reset FROM codex_limits l WHERE l.at<=t.at ORDER BY l.at DESC,l.file DESC,l.offset DESC LIMIT 1) AS reset
    FROM codex_turns t WHERE t.stopped=1 AND t.at<=? AND NOT EXISTS (
      SELECT 1 FROM codex_turns newer WHERE newer.session=t.session AND newer.at<=?
      AND (newer.at,newer.offset)>(t.at,t.offset)) ORDER BY t.session`).all(now,now);
  return {...result,quota,stops};
}
const workerMemo={parents:new Map()};
function scanAndReply(options) {
  try {
    if(options.probe){
      let same=false;
      try {same=unchangedProvider(options.paths,options.probe,workerMemo.last,Date.now());} catch {}
      parentPort.postMessage({probe:options.probe,changed:!same});
      return;
    }
    parentPort.postMessage(scanTokens(options,options.reuse?workerMemo:undefined,workerMemo.parents));
  }
  catch(e){workerMemo.last=null;parentPort.postMessage({error:'토큰 계측 실패 · '+(e instanceof GeminiSourceError?e.message:e.code || e.name)});}
}
// The running pre-upgrade console still starts a one-shot worker until its next restart.
if(parentPort) {
  if(workerData?.tokenScan)scanAndReply(workerData.tokenScan);
  else parentPort.on('message',scanAndReply);
}
