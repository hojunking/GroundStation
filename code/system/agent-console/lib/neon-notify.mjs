import {nonLocal} from './local-path.mjs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

export const neonNotificationsEnabled=(cfg,port,env=process.env)=>
  port===8090 && cfg.port===8090 && env.CONSOLE_PORT===undefined &&
  cfg.paths.db!==cfg.paths.testDb && cfg.neonNotify?.enabled===true && Object.keys(cfg.neonNotify.sources ?? {}).length>0;

const safe=name=>!!name && !/[\\/:\x00-\x1f\x7f\u2028\u2029]|[. ]$/.test(name);
const marker=/^neon-[1-9]\d*\.done$/;
const roleName=/^[a-zA-Z0-9_-]+$/;
const same=(a,b)=>a && b && a.size===b.size && a.mtimeMs===b.mtimeMs;

async function inspect(io,root,relative,folder=false) {
  const parts=relative.split('/');
  let file=root, stat=await io.lstat(root);
  if(!stat.isDirectory())throw Error('작업 폴더 확인 필요');
  for(const [i,name] of parts.entries()){
    if(!safe(name))throw Error('경로 확인 필요');
    file=path.join(file,name);
    try {stat=await io.lstat(file);}
    catch(e){if(e.code==='ENOENT')return null;throw e;}
    if(i<parts.length-1 || folder){
      if(!stat.isDirectory())return null;
    }else if(!stat.isFile())return null;
  }
  return stat;
}

export async function scanNeon(cfg,io=fs){
  const {workspace,system}=cfg.paths,{agenda,search,dev}=cfg.neonNotify?.sources ?? {};
  if(!path.isAbsolute(workspace) || nonLocal(workspace,cfg.localDrives) ||
     path.relative(path.join(workspace,'system'),system)!=='')throw Error('로컬 작업 폴더 확인 필요');
  const list=new Map();
  async function names(dir,optional=false){
    if(!await inspect(io,workspace,dir,true)){
      if(optional)return [];
      throw Error('결과 폴더 확인 필요');
    }
    return (await io.readdir(path.join(workspace,dir))).filter(safe);
  }
  async function add(key,item){
    const stat=await inspect(io,workspace,key);
    if(stat)list.set(key.toLowerCase(),{...item,stat});
  }
  for(const id of agenda?await names(agenda):[]){
    const dir=agenda+'/'+id;
    if(!await inspect(io,workspace,dir,true))continue;
    for(const name of await names(dir)){
      if(!marker.test(name))continue;
      const stem=name.slice(0,-5);
      await add(dir+'/'+name,{ref:dir+'/'+stem+'.md',label:id+' '+stem,request:dir+'/agenda.md'});
    }
  }
  for(const base of [search,dev].filter(Boolean))for(const name of await names(base+'/results',base===dev)){
    if(!/^.+\.md$/i.test(name))continue;
    const ref=base+'/results/'+name;
    await add(ref,{result:true,dev:base===dev,ref,label:name.slice(0,-3),request:base+'/requests/'+name});
  }
  return list;
}

// The waiter also uses the final line for search results.
export async function neonComplete(root,ref) {
  const done=marker.test(path.posix.basename(ref));
  if (!done && !/\.md$/i.test(ref)) throw Error('neon-<번호>.done 또는 결과 .md 파일을 지정하세요.');
  const stat=await inspect(fs,root,ref);
  if (!stat) return false;
  return done || finished(fs,root,{ref,stat});
}

// Read backwards past blank lines
// without loading the result body or splitting a UTF-8 character at a boundary.
async function finished(io,root,item){
  if(!item.stat.size)return false;
  if(item.stat.nlink!==1)throw Error('결과 파일 연결 확인 필요');
  const file=await io.open(path.join(root,item.ref),'r');
  try {
    const buffer=Buffer.alloc(512);
    let end=item.stat.size,suffix='';
    while(end){
      const start=Math.max(0,end-buffer.length),length=end-start;
      if((await file.read(buffer,0,length,start)).bytesRead!==length)return false;
      let offset=0;
      while(start && offset<3 && (buffer[offset]&0xc0)===0x80)offset++;
      const text=(buffer.toString('utf8',offset,length)+suffix).trimEnd();
      const split=Math.max(text.lastIndexOf('\n'),text.lastIndexOf('\r'));
      if(split>=0 || !start)return text.slice(split+1).trim()==='끝';
      if(text.trim().length>1)return false;
      suffix=text;
      end=start+offset;
    }
    return false;
  }finally{await file.close();}
}

async function requester(io,root,item){
  const stat=await inspect(io,root,item.request);
  if(!stat)return '';
  if(stat.nlink!==1)throw Error('요청 파일 연결 확인 필요');
  const file=await io.open(path.join(root,item.request),'r');
  try {
    const pattern=item.result?/^\s*(?:[-*+]\s*)?맡긴 쪽\s*:\s*(.*)$/:/^\s*(?:[-*+]\s*)?낸 쪽\s*:\s*(.*)$/;
    for await(const line of file.readLines({autoClose:false})){
      const found=pattern.exec(line);
      if(found)return found[1].split(/결과 파일\s*:/)[0];
    }
    return '';
  }finally{await file.close();}
}

function directory(data,systemLead){
  if(!data?.teams?.length)throw Error('명부 확인 필요');
  const partial=data.incomplete || data.errors?.length;
  const byRole=new Map(),inactive=new Set();
  for(const team of data.teams)for(const row of team.rows){
    if(!roleName.test(row.role))continue;
    if(row.status!=='진행 중'){inactive.add(row.role);continue;}
    byRole.set(row.role,byRole.has(row.role)?null:{...row,abbr:team.abbr});
  }
  // Keep inactive names recognizable so a closed requester cannot fall through
  // to another role mentioned in the description or to the unknown fallback.
  for(const role of inactive)if(!byRole.has(role))byRole.set(role,null);
  // watchRosters omits rejected rows. Its sample is either the role itself
  // or a raw table row (task precedes role in the system index).
  for(const {target,sample} of data.errors ?? []){
    if(!sample)continue;
    const cells=sample.replace(/^\s*\|/,'').split('|');
    const index=cells.length>1 && /^system[\\/]ROSTER\.md$/i.test(target)?1:0;
    const role=cells[index]?.replace(/[*\x60]/g,'').trim();
    if(role && roleName.test(role))byRole.set(role,null);
  }
  const lead=abbr=>{
    const r=byRole.get(abbr+'-lead');
    return r?.abbr===abbr && r.roleType==='lead' && r.kind==='Claude'?r.role:null;
  };
  function target(to,cc=false){
    return {to:to || systemLead,cc,unknown:!to,failed:false,sentAt:null};
  }
  function plan(line,dev){
    const role=line.match(/[a-zA-Z0-9_-]+/g)?.find(name=>byRole.has(name) || (partial && /^[a-z0-9]+-[a-z]/i.test(name)));
    const r=byRole.get(role);
    // Preserve the legacy unknown-requester notice only with a complete directory.
    if(!r)return (role || partial || dev || !systemLead)?null:[target(null)];
    if(r.kind!=='Claude'){
      const leader=lead(r.abbr);
      return leader?[target(leader)]:null;
    }
    const targets=[target(role)];
    if(r.roleType==='manager')targets.push(target(r.abbr+'-lead',true));
    return targets;
  }
  function refresh(entry){
    for(const t of entry.targets){
      if(t.sentAt!==null || t.unknown)continue;
      const r=byRole.get(t.to);
      if(r && r.kind!=='Claude'){
        const leader=lead(r.abbr);
        if(leader)Object.assign(t,target(leader,t.cc));
      }
    }
    const [a,b]=entry.targets;
    if(b && a.to===b.to)entry.targets=[b.sentAt!==null?{...b,cc:false}:a];
  }
  function allowed(t){
    const row=byRole.get(t.to);
    if(t.unknown)return t.to===systemLead && row?.kind==='Claude' && row.roleType==='lead' && row.role.startsWith(row.abbr+'-');
    return row?.kind==='Claude' && (!t.cc || lead(row.abbr)===t.to);
  }
  return {plan,refresh,allowed};
}

export function baseline(list){
  return {version:1,devBaseline:true,lastSentAt:null,entries:Object.fromEntries([...list.keys()].map(k=>[k,{phase:'baseline'}]))};
}

const time=n=>Number.isSafeInteger(n) && n>=0 && n<8.64e15;
function valid(key,e,cfg){
  const {agenda,search,dev}=cfg.neonNotify.sources;
  const matches=(dir,re)=>dir && key.startsWith(dir.toLowerCase()+'/') && re.test(key.slice(dir.length+1));
  if(!key.split('/').every(safe) || key!==key.toLowerCase() ||
     !(matches(agenda,/^[^/]+\/neon-[1-9]\d*\.done$/) ||
       [search,dev].some(dir=>matches(dir,/^results\/[^/]+\.md$/))))return false;
  if(e?.phase==='baseline' || e?.phase==='watching')return Object.keys(e).length===1;
  if(typeof e?.ref!=='string' || e.ref.toLowerCase()!==key.replace(/\.done$/,'.md'))return false;
  if(e.phase==='done')return e.unknownAt===null || time(e.unknownAt);
  return e.phase==='pending' && Array.isArray(e.targets) && [1,2].includes(e.targets.length) &&
    (e.targets.length===1 || e.targets[0]?.to!==e.targets[1]?.to) &&
    e.targets.every((t,i)=>typeof t?.to==='string' && roleName.test(t.to) && t.cc===(i===1) &&
      typeof t.failed==='boolean' && typeof t.unknown==='boolean' && (!t.unknown || t.to===cfg.roles?.systemLead) &&
      (t.sentAt===null || time(t.sentAt)));
}
async function readBook(io,file,cfg){
  let book;
  try {book=JSON.parse(await io.readFile(file,'utf8'));}
  catch(e){if(e.code==='ENOENT' || e instanceof SyntaxError)return null;throw e;}
  if(book?.version!==1 || !(book.lastSentAt===null || time(book.lastSentAt)) ||
     !book.entries || typeof book.entries!=='object' || Array.isArray(book.entries))return null;
  for(const [key,e] of Object.entries(book.entries)){
    // Old v1 search entries can carry an obsolete file-stability sample.
    if(e && typeof e==='object')delete e.watch;
    if(!valid(key,e,cfg))return null;
  }
  return book;
}

function summary(book,errors,at){
  let failed=errors.size;
  const unknown=[];
  for(const e of Object.values(book?.entries || {})){
    if(e.phase==='pending'){
      failed+=e.targets.filter(t=>t.failed).length;
      const t=e.targets.find(t=>t.unknown);
      if(t && (t.sentAt===null || at-t.sentAt<86400000))unknown.push({ref:e.ref,delivered:t.sentAt!==null});
    }else if(e.phase==='done' && e.unknownAt!==null && at-e.unknownAt<86400000)
      unknown.push({ref:e.ref,delivered:true});
  }
  return {failed,unknown,lastSentAt:book?.lastSentAt ?? null};
}

export function neonNotifier(file,send,now=Date.now,io=fs){
  let working,book,dirty=false,saved,report=null;
  async function save(){
    const json=JSON.stringify(book);
    if(json===saved && !dirty)return;
    dirty=true;
    const temp=file+'.'+randomUUID()+'.tmp';
    try{
      await io.writeFile(temp,json,{flag:'wx'});
      await io.rename(temp,file);
      saved=json;
      dirty=false;
    }finally{await io.rm(temp,{force:true}).catch(()=>{});}
  }
  async function poll(cfg,roster,current){
    const paths=cfg.paths,errors=new Set();
    try {
      if(dirty)await save();
      const previous=await readBook(io,file,cfg);
      saved=JSON.stringify(previous);
      let list;
      try{
        list=await scanNeon(cfg,io);
        for(const [key,item] of list){
          if(!item.result)continue;
          const phase=previous?.entries[key]?.phase;
          if(phase==='baseline' || phase==='done')continue;
          try{
            if(!await finished(io,paths.workspace,item))list.delete(key);
          }catch(err){
            if(!previous || (item.dev && !previous.devBaseline))throw err;
            errors.add(key);
            list.delete(key);
          }
        }
      }
      catch{
        errors.add('scan');
        if(previous)book=previous;
        return;
      }
      if(!current())return;
      book=previous || baseline(list);
      // Upgrade a v1 ledger without baselining new agenda or search arrivals.
      if(!book.devBaseline){
        for(const [key,item] of list)if(item.dev)book.entries[key]??={phase:'baseline'};
        book.devBaseline=true;
      }
      if(!previous){await save();return;}
      let roles;
      for(const [key,item] of list){
        const e=book.entries[key]??={phase:'watching'};
        if(e.phase==='done' || e.phase==='baseline')continue;
        if(!current())return;
        if(roles===undefined){
          try{roles=directory(await roster(),cfg.roles?.systemLead);}
          catch{errors.add('roster');roles=null;}
        }
        if(!roles)continue;
        try{
          if(!item.result && !await inspect(io,paths.workspace,item.ref))continue;
          if(e.phase==='watching'){
            const line=await requester(io,paths.workspace,item);
            const targets=roles.plan(line,item.dev);
            if(!targets){errors.add('roster');continue;}
            Object.assign(e,{phase:'pending',ref:item.ref,targets});
          }
          if(item.result){
            const result=await inspect(io,paths.workspace,item.ref);
            if(!same(item.stat,result)){
              if(e.targets.every(t=>t.sentAt===null && !t.failed))book.entries[key]={phase:'watching'};
              continue;
            }
          }
          roles.refresh(e);
        }catch{errors.add('scan');continue;}
        await save();
        for(const t of e.targets){
          if(t.sentAt!==null)continue;
          if(!current())return;
          const prefix=(t.unknown?'[받는 쪽을 못 찾음] ':'')+(t.cc?'[참조 · '+e.targets[0].to+'] ':'');
          const text=prefix+'[neon 결과] '+item.label+' 끝 · 결과 '+item.ref;
          const args=[path.join(paths.system,'inbox','inbox.mjs'),'add','--to',t.to,'--from','Ground Station',
            ...(t.cc?['--hold']:[]),'--ref',item.ref,'--text',text];
          try{
            t.failed=!roles.allowed(t) || !/^QUEUED\b/.test(await send(process.execPath,args));
            if(!t.failed)t.sentAt=book.lastSentAt=now();
          }catch{t.failed=true;}
          await save();
        }
        if(e.targets.every(t=>t.sentAt!==null)){
          const unknownAt=e.targets.find(t=>t.unknown)?.sentAt ?? null;
          book.entries[key]={phase:'done',ref:item.ref,unknownAt};
        }
      }
      await save();
    }catch{errors.add('store');}
    finally{report=summary(book,errors,now());}
  }
  return {summary:()=>report,tick:(cfg,roster,current)=>{
    if(!current() || !Object.keys(cfg.neonNotify?.sources ?? {}).length)return;
    return working??=poll(cfg,roster,current).finally(()=>{working=null;});
  }};
}
