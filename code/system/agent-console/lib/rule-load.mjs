import {nonLocal} from './local-path.mjs';
import {byCode} from './teams.mjs';
import path from 'node:path';
import {readdir,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {references,readMatcher,teamDirectory} from './rule-usage.mjs';
import {canAutoLoad,isRuleEntry,isTaskList,workspaceReader} from './rulefmt.mjs';

const day=86400000, week=7*day, kst=9*3600000;
const weekDate=ms=>new Date(ms+kst).toISOString().slice(0,10);

function monday(ms) {
  const local=new Date(ms+kst);
  return Date.UTC(local.getUTCFullYear(),local.getUTCMonth(),local.getUTCDate()-(local.getUTCDay()+6)%7)-kst;
}
function section(text,title) {
  const lines=[];
  let depth=0,fence;
  for (const line of text.split(/\r?\n/)) {
    const mark=/^\s*(\x60{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {if (mark?.startsWith(fence)) fence=null;continue;}
    if (mark) {fence=mark;continue;}
    const heading=/^(#+)\s+(?:\d+\.?\s+)?(.+?)\s*$/.exec(line.trim());
    if (depth && heading && heading[1].length<=depth) break;
    if (depth) lines.push(line);
    else if (heading?.[2]===title) depth=heading[1].length;
  }
  return lines;
}

function tableApplies(prefix,role) {
  if (!prefix.replace(/[\s,.·]/g,'')) return true;
  for (const match of prefix.matchAll(/[A-Za-z0-9]+-[\w-]+(?:·[\w-]+)*/g)) {
    const [first,...others]=match[0].split('·');
    const base=first.slice(0,first.lastIndexOf('-')+1);
    if (role===first || others.some(n=>(n.includes('-')?n:base+n)===role)) return true;
  }
  return false;
}
const quoted=line=>Array.from(line.matchAll(/`([^`]+)`/g),m=>m[1]);
function roleRegistry(registry) {
  const roles=new Map(), ids=new Map();
  for (const team of registry.teams) for (const row of team.rows) {
    if (!['Claude','Codex','Gemini'].includes(row.kind)) continue;
    const key=[team.name,row.role,row.kind].join('/');
    if (!roles.has(key)) roles.set(key,{role:row.role,job:row.roleType && row.roleType!=='other'?row.roleType:row.role.split('-').at(-1),
      team:team.name,abbr:team.abbr,provider:row.kind,ids:[],open:false,standby:false});
    const entry=roles.get(key);
    entry.open ||= row.status==='진행 중';
    entry.standby=!entry.open && (entry.standby || row.status==='상주 없음');
    if (row.kind!=='Gemini' && row.id) {
      const prefix=row.id.slice(0,8).toLowerCase();
      ids.set(row.kind.toLowerCase()+'/'+prefix,key);
      roles.get(key).ids.push(prefix);
    }
  }
  return {roles,ids};
}

const encodeProject=value=>value.replace(/[^a-zA-Z0-9]/g,'-').toLowerCase();
const byRequests=(a,b)=>b.requests-a.requests || a.id.localeCompare(b.id);

async function sessionWindows(projects,workspace,dirs,rows,localDrives) {
  const sessions=new Map();
  if (!projects) return sessions;
  let folders;
  try {
    // Apply the same local-directory and junction checks as the workspace scanner.
    await workspaceReader(projects,undefined,localDrives);
    folders=await readdir(projects,{withFileTypes:true});
  } catch {return sessions;}
  const root=encodeProject(workspace);
  const known=new Map([...dirs].map(dir=>[encodeProject(path.resolve(workspace,dir)),dir]));
  const requests=new Map();
  for (const {provider,session,n} of rows) if (provider.toLowerCase()==='claude') {
    const id=session.toLowerCase();
    requests.set(id,(requests.get(id) ?? 0)+n);
  }
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    const encoded=encodeProject(folder.name);
    const window=known.get(encoded) ?? null;
    if (window===null && encoded.startsWith(root+'-')) continue;
    let files;
    try {files=await readdir(path.join(projects,folder.name),{withFileTypes:true});}
    catch {continue;}
    for (const file of files) {
      if (!file.isFile() || !/\.jsonl$/i.test(file.name)) continue;
      const id=file.name.slice(0,-6).toLowerCase(), prefix=id.slice(0,8);
      const candidate={id,window,requests:requests.get(id) ?? requests.get(prefix) ?? 0};
      if (!sessions.has(prefix) || byRequests(candidate,sessions.get(prefix))<0) sessions.set(prefix,candidate);
    }
  }
  return sessions;
}

async function buildBundles(reader,list,roles,projects,weeklyRequests,windows,codexWindows,{cardExceptions,geminiWindows,geminiAutoFiles,teams}) {
  const docs=new Map(), stats=new Map(), rosterDirs=new Map(), roleDirs=new Map(), directories=new Set();
  const body=async file=>{
    if (!docs.has(file)) docs.set(file,(await reader.read(file))?.text || '');
    return docs.get(file);
  };
  async function resolve(raw,dir,folder=false) {
    let ref=raw.trim().replaceAll('\\','/');
    if (!ref || ref.startsWith('~') || nonLocal(ref,reader.localDrives)) return;
    const rooted=/^workspace(?:\/|$)/i.test(ref);
    if (rooted) ref=ref.replace(/^workspace(?:\/|$)/i,'') || '.';
    const candidates=rooted || path.isAbsolute(ref) ? [ref] : [path.posix.join(dir,ref),ref];
    for (const candidate of candidates) {
      const rel=reader.relative(candidate);
      if (!rel) continue;
      if (!stats.has(rel)) stats.set(rel,(await reader.inspect(rel))?.info);
      const info=stats.get(rel);
      if (folder?info?.isDirectory():info?.isFile()) return rel;
    }
  }
  for (const {file} of list.filter(row=>path.posix.basename(row.file)==='ROSTER.md')) {
    const directory=path.posix.dirname(file);
    directories.add(directory);
    for (const line of (await body(file)).split(/\r?\n/)) {
      if (!line.startsWith('|')) continue;
      const cells=line.split('|').map(c=>c.trim().replaceAll('`',''));
      const id=cells.find(c=>/^[a-f0-9]{8}(?:-[a-f0-9-]+)?$/i.test(c));
      if (id) rosterDirs.set(id.slice(0,8).toLowerCase(),directory);
      const provider=cells.findIndex(c=>['Claude','Codex','Gemini'].includes(c));
      if (provider>=3) roleDirs.set(cells[provider-2]+'/'+cells[provider],directory);
    }
  }
  const teamDir=teamDirectory(directories);
  const table=section(await body('AGENTS.md'),'팀 → 먼저 읽을 것');
  const rosterDir=role=>role.ids.map(id=>rosterDirs.get(id)).find(Boolean) || roleDirs.get(role.role+'/'+role.provider) ||
    (role.team==='agent-console'?'system/agent-console':role.team);
  const dirs=new Set(['.']);
  for (const {file} of list) {
    let dir=path.posix.dirname(file);
    while (!dirs.has(dir)) {dirs.add(dir); dir=path.posix.dirname(dir);}
  }
  for (const role of roles.values()) dirs.add(rosterDir(role));
  const sessions=await sessionWindows(projects,(await reader.inspect('.')).file,dirs,weeklyRequests,reader.localDrives);
  const bundles=new Map(),byFile=new Map(list.map(f=>[f.file,f]));
  const gitRoots=new Map();
  async function codexChain(dirs) {
    for (let i=dirs.length-1;i>=0;i--) {
      const dir=dirs[i];
      if (!gitRoots.has(dir)) gitRoots.set(dir,!!(await reader.inspect(path.posix.join(dir,'.git'))));
      if (gitRoots.get(dir)) return dirs.slice(i);
    }
    return dirs.slice(-1);
  }
  for (const [key,role] of roles) {
    const dir=rosterDir(role);
    const codex=role.provider==='Codex',gemini=role.provider==='Gemini';
    const override=codex?windows[role.role]:gemini && geminiWindows[role.role]?{window:geminiWindows[role.role]}:null;
    const session=codex?role.ids.map(id=>codexWindows?.get(id)).filter(Boolean).sort((a,b)=>b.last-a.last)[0]:
      role.ids.map(id=>sessions.get(id)).filter(Boolean).sort(byRequests)[0];
    const escaped=role.role.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    const name=new RegExp('(?<![\\w-])'+escaped+'(?![\\w-])');
    const forRole=f=>f.readWhen?name.test(f.readWhen):!f.head && path.posix.basename(f.file,'.md')===role.role;
    const team=byCode(teams,role.abbr);
    const ops=team?.kind==='system'?team.folder:role.team+'/_ops';
    const candidate=override?.card ?? cardExceptions[role.role] ?? ops+'/roles/'+role.job+'.md';
    const card=byFile.get(candidate);
    const cardFile=card?.kind==='역할 카드'?candidate:undefined;
    // FORMATS: 주인 is who edits the board, 읽는 때 names who reads it at window start.
    const boards=list.filter(f=>f.kind==='상태판' && forRole(f));
    const auto=new Set(), instructed=new Set(), missing=new Set();
    let window=session ? (codex?session.cwd:session.window) : override?override.window:codex?'.':dir;
    let windowFrom=session ? (window===null?'outside':'session') : override?'config':codex?'root':'roster';
    async function include(ref,base=dir,required=true,target=instructed) {
      const found=await resolve(ref,base);
      if (!found) {if (required) missing.add(base+'/'+ref);return;}
      const row=byFile.get(found);
      if (isTaskList(found,teams) || target===auto && !canAutoLoad(row ?? {file:found})) return;
      if (target===instructed && found!==cardFile &&
          (row?.kind==='역할 카드' || /(?:^|\/)_TEMPLATE\.md$/i.test(found))) return;
      target.add(found);
      return found;
    }
    if (cardFile) {
      await include(cardFile,'.');
      const text=await body(cardFile);
      const seats=section(text,'자리').map(l=>/연 폴더(?:\(([^)]+)\))?:\s*(.+)/.exec(l)).filter(Boolean);
      const seat=(seats.find(m=>m[1]===role.role) ?? seats.find(m=>!m[1]))?.[2];
      if (seat && !session && !(gemini && override)) {
        windowFrom='card';
        const ref=quoted(seat)[0] ?? seat.trim().split(/\s/)[0];
        const found=await resolve(ref,teamDir(cardFile),true);
        if (found) window=found;
        else { missing.add(ref); window=null; }
      }
      for (const line of section(text,'시작할 때')) {
        const read=/^\s*-\s*읽기(?:\(([^)]+)\))?:/.exec(line);
        if (read && (!read[1] || read[1]===role.role))
          for (const ref of quoted(line)) await include(ref,teamDir(cardFile));
      }
    }
    for (const board of boards) {
      await include(board.file,'.');
      if(board.upperFiles) {
        for(const [i,ref] of board.upperFiles.entries()) {
          if(ref)await include(ref,'.');
          else missing.add(board.file+'#'+i);
        }
      } else {
        for (const ref of references(board.upper || '')) await include(ref,teamDir(board.file));
      }
    }
    if (window!==null) {
      const dirs=['.'];
      if (window!=='.') for (const part of window.split('/')) dirs.push(path.posix.join(dirs.at(-1),part));
      // Claude Code reads AGENTS.md in a folder that has no CLAUDE.md.
      const names=gemini?geminiAutoFiles:codex?['AGENTS.md']:['CLAUDE.md','AGENTS.md'];
      for (const ancestor of codex?await codexChain(dirs):dirs) {
        let doc;
        for (const base of names) {
          doc=await include(path.posix.join(ancestor,base),'.',false,auto);
          if (doc && !gemini) break;
        }
        if (!doc || role.provider!=='Claude') continue;
        for (const line of (await body(doc)).split(/\r?\n/)) {
          const imported=/^\s*@(.+?)\s*$/.exec(line);
          if (imported) await include(imported[1],ancestor,true,auto);
        }
      }
    }
    if (window==='.') for (const line of table) {
      const [,name,,refs]=line.split('|');
      if ([role.abbr,role.team].includes(name?.trim()) && refs)
        for (const part of refs.matchAll(/([^`]*)`([^`]+)`/g)) {
          if (tableApplies(part[1],role.role)) await include(part[2]);
        }
    }
    for (const file of auto) instructed.delete(file);
    const bundle=[...auto,...instructed].sort(), bundleKiB=bundle.reduce((n,file)=>n+stats.get(file).size/1024,0);
    bundles.set(key,{role:role.role,team:role.team,provider:role.provider,open:role.open,standby:role.standby,auto:[...auto],instructed:[...instructed],window,windowFrom,bundle,bundleKiB,
      cardFile,boardFile:boards[0]?.file,files:bundle.length,card:!!cardFile,board:!!boards.length,missing:missing.size});
  }
  return bundles;
}

function lowerBound(times,at) {
  let low=0,high=times.length;
  while (low<high) {
    const mid=Math.floor((low+high)/2);
    if (times[mid]<at) low=mid+1; else high=mid;
  }
  return low;
}
function timeline(db,sql,start,end) {
  const times=new Map();
  for (const {provider,session,at} of db.prepare(sql).iterate(start,end)) {
    const key=provider.toLowerCase()+"/"+session.toLowerCase();
    if (!times.has(key)) times.set(key,[]);
    times.get(key).push(at);
  }
  return times;
}
function addReads(files,history,ids,bundles,start,end,days) {
  if (!history) return;
  for (const [session,reads] of history.sessions) {
    const [provider,sid]=session.split('/');
    const bundle=bundles.get(ids.get(provider+'/'+sid.slice(0,8)))?.bundle ?? [];
    const times=history.turns.get(session) ?? [], cuts=history.cuts.get(session) ?? [];
    const covered=new Map();
    for (const {file,at} of reads) {
      if (at<start || at>=end) continue;
      const f=files[file];
      f.reads7++; if (provider==='codex') f.readsCodex7++;
      if (bundle.includes(file) || at<(covered.get(file) ?? -Infinity)) continue;
      const stop=Math.min(end,cuts[lowerBound(cuts,at+1)] ?? Infinity);
      const weight=(lowerBound(times,stop)-lowerBound(times,at))/days;
      f.wRead+=weight;
      if (provider==='codex') f.wReadCodex+=weight;
      covered.set(file,stop);
    }
  }
}
function readHistory(db,list,moves,inspectors,roles,ids,start,end,recent) {
  const match=readMatcher(list,moves), sessions=new Map(), edited=new Set(), seen=new Set(), matched=new Map();
  const evidence=new Set(),excluded={};
  const codexWindows=new Map();
  for (const {session,cwd,last} of db.prepare("SELECT session,cwd,last FROM cwds WHERE lower(provider)='codex' AND cwd IS NOT NULL AND last<=? ORDER BY last DESC,session,cwd").iterate(end)) {
    const prefix=session.toLowerCase().slice(0,8);
    if (!codexWindows.has(prefix)) codexWindows.set(prefix,{cwd,last});
  }
  function directory(dir) {
    dir=dir.toLowerCase();
    while (dir && !evidence.has(dir)) {evidence.add(dir); if (dir==='.') break; dir=path.posix.dirname(dir);}
  }
  for (const {cwd} of db.prepare("SELECT DISTINCT cwd FROM cwds WHERE lower(provider)<>'gemini' AND last>=? AND first<?").iterate(recent,end)) directory(cwd);
  const readDirs=db.prepare("SELECT 1 FROM sqlite_master WHERE name='read_dirs'").get();
  for (const {session,dir} of readDirs?db.prepare('SELECT session,dir FROM read_dirs WHERE last>=? AND last<?').iterate(recent,end):[]) {
    const role=roles.get(ids.get('claude/'+session.toLowerCase().slice(0,8)));
    if (!inspectors.includes(role?.role)) directory(dir);
  }
  let codexReads=false;
  for (const row of db.prepare("SELECT id,session,provider,at,path,kind,cwd FROM reads WHERE lower(provider)<>'gemini' AND at>=? AND at<? ORDER BY at").iterate(start,end)) {
    const provider=row.provider.toLowerCase(),sid=row.session.toLowerCase(),session=provider+'/'+sid;
    const role=roles.get(ids.get(provider+'/'+sid.slice(0,8)))?.role ?? '미등록';
    if (provider==='codex' && row.kind==='read' && row.at>=recent) codexReads=true;
    if (inspectors.includes(role)) continue;
    if (!matched.has(row.path)) matched.set(row.path,match(row.path));
    const file=matched.get(row.path);
    if (provider==='claude' && row.kind==='read' && row.at>=recent && (file || row.cwd!=null))
      directory(path.posix.dirname(file ?? row.path));
    if (!file) continue;
    if (row.kind==='edit') {if (row.at>=recent) edited.add(session+'/'+file);continue;}
    const key=session+'/'+row.id+'/'+file;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!sessions.has(session)) sessions.set(session,[]);
    sessions.get(session).push({file,at:row.at,role});
  }
  const turns=timeline(db,"SELECT provider,session,min(at) at FROM usage WHERE lower(provider)<>'gemini' AND at>=? AND at<? GROUP BY provider,session,id ORDER BY at",start,end);
  const cuts=timeline(db,"SELECT provider,session,at FROM compactions WHERE lower(provider)<>'gemini' AND at>=? AND at<? ORDER BY at",start,end);
  const codexQueries=["SELECT at FROM usage WHERE lower(provider)='codex'","SELECT at FROM reads WHERE lower(provider)='codex'","SELECT last AS at FROM cwds WHERE lower(provider)='codex'"];
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='codex_turns'").get()) codexQueries.push('SELECT at FROM codex_turns');
  const codexRecent=!codexReads && codexQueries.some(sql=>db.prepare('SELECT 1 FROM ('+sql+') WHERE at>=? AND at<? LIMIT 1').get(recent,end));
  const autoFiles=list.filter(r=>isRuleEntry(r) && evidence.has(path.posix.dirname(r.file).toLowerCase())).map(r=>r.file);
  return {sessions,turns,cuts,edited,excluded,autoFiles,codexWindows,codexKnown:codexReads || !codexRecent};
}

function calculate(rows,days,ids,bundles,list,load,history,end) {
  const requests=new Map(), unknown=new Set();
  let unassigned=0;
  for (const {session,provider,n} of rows) {
    const sid=String(session).toLowerCase(), prefix=String(provider).toLowerCase()+'/';
    const key=ids.get(prefix+sid.slice(0,8)) ?? [...ids].find(([id])=>id.startsWith(prefix) && sid.includes(id.slice(prefix.length)))?.[1];
    if (key) requests.set(key,(requests.get(key) || 0)+n);
    else {unknown.add(session); unassigned+=n;}
  }
  const roles=[],files=Object.create(null),teams=Object.create(null);
  for (const row of list) files[row.file]={wCodex:0,wClaude:0,wRead:0,wReadCodex:0,reads7:0,readsCodex7:0,reads14:0,readsCodex14:0,seedReads:0,top:false,over:false};
  for (const [key,bundle] of bundles) {
    const perDay=bundle.provider==='Gemini'?null:(requests.get(key) || 0)/days;
    roles.push({...bundle,perDay});
    if (perDay===null) continue;
    for (const file of bundle.bundle) if (files[file]) files[file]['w'+bundle.provider]+=perDay;
  }
  addReads(files,history,ids,bundles,end-days*day,end,days);
  for (const {file,team,kib,cap} of list) {
    const f=files[file], w=f.wCodex+f.wClaude+f.wRead;
    const ratio=load.targets.find(([threshold])=>w>=threshold)?.[1] ?? 1;
    Object.assign(f,{w,cost:kib*w,target:cap==null?null:cap*ratio,deferred:w===0,
      codexPctWeek:kib*(f.wCodex+f.wReadCodex)*load.codexPctPerKibReqDay*7,claudeTokensDay:kib*(f.wClaude+(f.wRead-f.wReadCodex))*load.claudeTokensPerKib});
    const candidates=teams[team] ??= [];
    if (w>0) candidates.push(file);
  }
  const sizes=new Map(list.map(r=>[r.file,r.kib]));
  for (const candidates of Object.values(teams)) {
    candidates.sort((a,b)=>files[b].cost-files[a].cost || a.localeCompare(b));
    candidates.splice(3);
    for (const file of candidates) {
      const f=files[file]; f.top=true; f.over=f.target!=null && sizes.get(file)>f.target;
    }
  }
  return {roles,files,teams,unmapped:{sessions:unknown.size,perDay:unassigned/days}};
}

function openMeter(file) {
  try {return new DatabaseSync(file,{readOnly:true,timeout:1500});}
  catch(e) {if (e.errcode!==14) throw e;}
}
function schema(db) {
  const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r=>r.name);
  const backups=tables.filter(name=>/^v\d+_usage$/.test(name));
  const ready=tables.includes('usage') && tables.includes('reads') && !tables.includes('reads_backfill') && !backups.length &&
    db.prepare('PRAGMA table_info(reads)').all().some(c=>c.name==='provider');
  return {tables,backups,ready};
}
export function ruleMeterReady(file) {
  let db;
  try {db=openMeter(file);return !!db && schema(db).ready;}
  catch(e){if(e.code!=='ERR_SQLITE_ERROR')throw e;return false;}
  finally {db?.close();}
}

export async function ruleLoad({reader,list,registry,teams,projects,meterFile,load,usage,moves,windows={},
  cardExceptions={},geminiWindows={},geminiAutoFiles=['AGENTS.md','GEMINI.md'],now=Date.now(),weeksFile,writeWeeks=false}) {
  const {roles,ids}=roleRegistry(registry);
  const previous=monday(now)-week, previousKey=weekDate(previous);
  let weeks=[];
  try {weeks=JSON.parse(await readFile(weeksFile,'utf8'));}
  catch (e) {if (e.code!=='ENOENT') throw e;}
  const record=writeWeeks && (!load.since || previousKey>=load.since) && (!weeks.length || weeks.at(-1).week<previousKey);
  let db,current=[],closed,weeklyRequests=[],history,ready=false;
  const recent=now-(usage?.days ?? 14)*day;
  try {
    db=openMeter(meterFile);
    if (db) {
      db.exec('BEGIN');
      const state=schema(db),{tables,backups}=state;
      ready=state.ready;
      if (usage && ready) history=readHistory(db,list,moves,usage.inspectors,roles,ids,
        Math.min(recent,now-load.days*day,record?previous:Infinity),now,recent);
      if (tables.includes('usage')) {
        const source=backups.length?'('+['usage',...backups].map(t=>'SELECT file,id,session,provider,at FROM '+t).join(' UNION ')+')':'usage';
        const query=db.prepare('SELECT session,provider,count(*) n FROM '+source+" WHERE lower(provider)<>'gemini' AND at>=? AND at<? GROUP BY session,provider");
        current=query.all(now-load.days*day,now);
        weeklyRequests=load.days===7?current:query.all(now-week,now);
        if (ready && record) closed=query.all(previous,previous+week);
      }
    }
  } catch(e) {
    if(e.code!=='ERR_SQLITE_ERROR')throw e;
    ready=false;weeklyRequests=[];
  } finally {db?.close();}
  const bundles=await buildBundles(reader,list,roles,projects,weeklyRequests,windows,history?.codexWindows,{cardExceptions,geminiWindows,geminiAutoFiles,teams});
  const meta={at:new Date(now).toISOString(),days:load.days,ready,readsReady:ready};
  if (!ready) return {...meta,roles:[...bundles.values()].map(r=>({...r,perDay:null})),files:{},teams:{}};
  if (record && (load.since || weeks.length || closed?.length)) {
    const {files,teams}=calculate(closed,7,ids,bundles,list,load,history,previous+week);
    const top=list.filter(r=>teams[r.team].includes(r.file)).map(({file,team,kib})=>{
      const {w,target,over}=files[file]; return {file,team,kib,w,target,over};
    });
    weeks=[...weeks,{week:previousKey,files:top}].slice(-load.keepWeeks);
    const temp=weeksFile+'.'+randomUUID()+'.tmp';
    try {await writeFile(temp,JSON.stringify(weeks)+'\n',{flag:'wx'}); await rename(temp,weeksFile);}
    finally {await rm(temp,{force:true});}
  }
  const [older,last]=weeks.slice(-2);
  const consecutive=older && last && Date.parse(last.week)-Date.parse(older.week)===week;
  const twoWeeks=consecutive?last.files.filter(f=>f.over && older.files.some(old=>old.file===f.file && old.over)):[];
  const currentLoad=calculate(current,load.days,ids,bundles,list,load,history,now);
  if (history) for (const [session,reads] of history.sessions) for (const {file,at,role} of reads) {
    if (at<recent) continue;
    const f=currentLoad.files[file];
    f.reads14++;
    if (session.startsWith('codex/')) f.readsCodex14++;
    if (history.edited.has(session+'/'+file)) history.excluded[role]=(history.excluded[role] ?? 0)+1;
    else f.seedReads++;
  }
  return {...meta,...currentLoad,autoFiles:history?.autoFiles ?? [],excluded:history?.excluded ?? {},codexKnown:history?.codexKnown ?? true,
    twoWeeks,weeks:{last:weeks.at(-1)?.week ?? null,count:weeks.length}};
}
