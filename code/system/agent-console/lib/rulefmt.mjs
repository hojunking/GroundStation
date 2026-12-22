import {nonLocal} from './local-path.mjs';
import {byFolder,byKind,systemFolder} from './teams.mjs';
import {createHash} from 'node:crypto';
import {teamDirectory} from './rule-usage.mjs';
import path from 'node:path';
import {lstat,open,readdir,readFile,realpath} from 'node:fs/promises';

const taskKind='task 목록';
const taskColumns=['task','설명','manager','developer','카드','상태','옛 이름'];
export const isTaskList=(file,teams)=>byKind(teams,'research').some(t=>file.toLowerCase()===t.folder.toLowerCase()+'/task.md');
export const canAutoLoad=row=>row?.kind!=='절차' && !/^system\/agent-console\/staging\//i.test(row?.file);
export const isRuleEntry=row=>canAutoLoad(row) && /^(?:AGENTS|CLAUDE)\.md$/i.test(path.posix.basename(row.file));
const kinds=['팀 규칙','역할 카드','절차','상태판','명부','결정 기록','시스템 정본',taskKind];
const locations={roles:'역할 카드',rules:'절차',status:'상태판',decisions:'결정 기록'};
const detail={'size-warn':'주의 크기 넘음','size-cap':'상한 넘음','head-missing':'머리 세 줄 없음','head-field':'머리 칸 확인 필요',
  'common-cap':'시스템 공통 파일 상한 넘음','order-cap':'order 상한 넘음',
  'task-table':'task 목록 표 확인 필요',
  'path-missing':'고정 경로 없음','old-place':'옛 자리 규칙 파일','old-ref':'옛 경로 참조','old-left':'옛 자리에 파일 남음'};
const consoleOutput=/^system\/agent-console\/(?:(?:staging|status)\/|tasks\/(?:review-[^/]*\/|\d+-[^/]+\.md$))/i;
const skip=/\/(?:\.git|node_modules|(?:scratch|drafts|board|knowledge|notion)\/|archive|history|orders|reports|log|logs|results|tmp|inventory|manifests|demo|work|state|evidence|agenda|search|reviews|test|tests|screens|shots|data|runs|__pycache__|\.venv|venv|exports|template|templates|vendor|dist|build)/i;
export const privatePath=/(?:^|\/)(?:_secrets|keys|private-monitor|\.ssh|\.claude|\.codex|\.gemini|(?:transcripts?|rollouts?)(?:[._-][^/]*)?|\.env(?:\..*)?|[^/]*\.(?:key|pem|p12|pfx)|id_(?:rsa|dsa|ecdsa|ed25519)|auth\.json|[^/]*(?:oauth|tokens?|credentials?)[^/]*\.(?:json|ya?ml|toml|ini|txt))(?:\/|$)/i;
const slash=s=>s.replaceAll('\\','/');
const maxRead=256*1024;
const matchesLine=(line,rule)=>!!rule && line.replaceAll('**','').includes(rule.text);

export async function loadProtectedLine(required,file=new URL('./protected-line.local.mjs',import.meta.url)){
  if(!required)return null;
  try {
    // Check the file before using an imported module, including after edits or removal.
    const version=createHash('sha256').update(await readFile(file)).digest('hex');
    const {label,text,scope,scopeNote,scopeDetail}=await import(file.href+'?v='+version);
    const line=s=>typeof s==='string' && !!s.trim() && !/[\r\n]/.test(s);
    if(!line(label) || !line(text) || (scope!==undefined && (!(scope instanceof RegExp) || scope.global || scope.sticky)) ||
       (scopeNote!==undefined && !line(scopeNote)) || (scopeDetail!==undefined && !line(scopeDetail)))throw Error();
    return {label,text,scope,scopeNote,scopeDetail,version};
  }catch{
    throw Error('보호 문장 파일 확인 필요');
  }
}

export function validateRulefmt(cfg) {
  const name=s=>typeof s==='string' && !!s.trim();
  const names=a=>Array.isArray(a) && a.every(name);
  const {load,usage,lost,notify,history}=cfg ?? {};
  if(cfg?.protectedLine!==undefined && typeof cfg.protectedLine!=='boolean')throw Error('rulefmt.protectedLine 확인 필요');
  const integer=n=>Number.isSafeInteger(n) && n>0;
  if(load?.since!==undefined){
    const start=Date.parse(load.since+'T00:00:00Z');
    if(!Number.isFinite(start) || new Date(start).toISOString().slice(0,10)!==load.since)throw Error('rulefmt.load.since 확인 필요');
  }
  const date=Date.parse(lost?.since+'T00:00:00Z');
  const positive=n=>Number.isFinite(n) && n>0;
  const object=v=>v!==null && typeof v==='object' && !Array.isArray(v);
  if(object(cfg?.sizesKiB) && !Object.hasOwn(cfg.sizesKiB,taskKind))cfg.sizesKiB[taskKind]=8;
  const auto=cfg?.geminiAutoFiles;
  if (auto!==undefined && (!names(auto) || !auto.length || auto.some(n=>!/^[\w.-]+\.md$/i.test(n)) ||
      new Set(auto.map(n=>n.toLowerCase())).size!==auto.length)) throw Error('rulefmt.geminiAutoFiles 확인 필요');
  for (const key of ['geminiWindows','cardExceptions']) {
    const map=cfg?.[key];
    if (map!==undefined && (!object(map) || Object.entries(map).some(([k,v])=>!name(k) || !name(v))))
      throw Error('rulefmt.'+key+' 확인 필요');
  }
  if (cfg?.windows!==undefined && (!object(cfg.windows) || !Object.entries(cfg.windows).every(([role,v])=>
    name(role) && object(v) && name(v.window) && (v.card===undefined || name(v.card))))) throw Error('규칙 양식 검사 설정 확인 필요 · rulefmt.windows');
  if (!history || ![history.pollSeconds,history.settleMinutes,history.keepDays].every(integer) ||
    !positive(history.maxMiB) || !names(history.kinds) || !history.kinds.length || !history.kinds.every(k=>kinds.includes(k) && k!=='결정 기록') ||
    !positive(cfg?.bundleKiB) || !names(usage?.keep) || !names(usage?.indexes) || !usage || !integer(usage.days) || usage.days>15 || !integer(usage.graceDays) || !names(usage.inspectors) ||
    !lost || !Number.isFinite(date) || new Date(date).toISOString().slice(0,10)!==lost.since ||
    !Number.isFinite(lost.near) || !Number.isFinite(lost.rewritten) || lost.near>1 || lost.rewritten<0 || lost.rewritten>lost.near ||
    !integer(lost.minChars) || !integer(lost.maxLines) || lost.maxLines>100 ||
    (lost.autoCloseDays!==undefined && !integer(lost.autoCloseDays)) ||
    !Array.isArray(lost.aliases) || !lost.aliases.every(p=>names(p) && p.length===2) ||
    !notify || typeof notify.enabled!=='boolean' || !names(notify.paused) ||
    !notify.to || typeof notify.to!=='object' || Array.isArray(notify.to) || !Object.entries(notify.to).every(([k,v])=>name(k) && name(v)) ||
    !names(cfg?.common) || !load || ![load.days,load.memoMinutes,load.keepWeeks].every(n=>Number.isSafeInteger(n) && n>0) ||
    ![load.codexPctPerKibReqDay,load.claudeTokensPerKib].every(positive) ||
    !Array.isArray(load.targets) || !load.targets.every((pair,i,all)=>Array.isArray(pair) && pair.length===2 &&
      positive(pair[0]) && positive(pair[1]) && pair[1]<=1 && (!i || pair[0]<all[i-1][0])) ||
    !Array.isArray(cfg?.roots) || !cfg.roots.every(r=>Array.isArray(r) && r.length===2 && name(r[0]) && Number.isSafeInteger(r[1]) && r[1]>=0) ||
    !names(cfg.ops) || !names(cfg.canon) || !name(cfg.renames) ||
    !kinds.every(k=>Number.isFinite(cfg.sizesKiB?.[k]) && cfg.sizesKiB[k]>0) ||
    !Number.isFinite(cfg.warnRatio) || cfg.warnRatio<0 || cfg.warnRatio>1) throw Error('규칙 양식 검사 설정 확인 필요');
}

// Inspect ancestors before resolving a path, including configured roots below junctions.
async function localStat(file) {
  let current=path.parse(file).root, info;
  for (const part of path.relative(current,file).split(path.sep)) {
    current=path.join(current,part);
    try { info=await lstat(current); }
    catch (e) { if (e.code==='ENOENT' || e.code==='ENOTDIR') return null; throw e; }
    if (info.isSymbolicLink()) return undefined;
  }
  return info;
}
const outside=rel=>rel==='..' || rel.startsWith('..'+path.sep) || path.isAbsolute(rel);
export async function workspaceReader(workspace,observe,localDrives) {
  const remote=value=>nonLocal(value,localDrives);
  if (remote(workspace) || !path.isAbsolute(workspace) || !(await localStat(workspace))?.isDirectory())
    throw Error('규칙 양식 검사에는 로컬 workspace가 필요합니다.');
  const base=await realpath(workspace);
  if (remote(base)) throw Error('규칙 양식 검사에는 로컬 workspace가 필요합니다.');
  function relative(input) {
    if (!input || input.startsWith('~') || remote(input)) return;
    const rel=path.relative(workspace,path.resolve(workspace,slash(input)));
    if (!outside(rel) && !privatePath.test(slash(rel))) return slash(rel) || '.';
  }
  async function locate(rel) {
    if (!rel || relative(rel)!==rel) return;
    const file=path.resolve(workspace,rel), info=await localStat(file);
    if (!info) return info; // null is absent, undefined is deliberately unvisited.
    const actual=await realpath(file);
    if (!remote(actual) && !outside(path.relative(base,actual))) return {file,info};
  }
  async function inspect(rel) {
    const local=await locate(rel);
    if(rel)observe?.(rel,local);
    return local;
  }
  async function read(rel,limit=maxRead) {
    const local=await inspect(rel);
    if (!local?.info.isFile()) return;
    const file=await open(local.file,'r');
    try {
      const {size,mtime}=await file.stat(), buffer=Buffer.alloc(Math.min(size,limit));
      let used=0;
      while (used<buffer.length) {
        const {bytesRead}=await file.read(buffer,used,buffer.length-used,used);
        if (!bytesRead) break;
        used+=bytesRead;
      }
      return {size,mtime:mtime.toISOString(),truncated:size>limit,text:buffer.toString('utf8',0,used).replace(/^\uFEFF/,'')};
    } finally { await file.close(); }
  }
  return {relative,inspect,read,localDrives};
}

export async function bundleOptions(reader,config,roleNames,list) {
  const errors=[],options={geminiAutoFiles:config.geminiAutoFiles};
  for (const key of ['geminiWindows','cardExceptions']) {
    const map=options[key]=Object.create(null);
    for (const [role,value] of Object.entries(config[key] ?? {})) {
      if (!roleNames.includes(role)) continue;
      const rel=!path.win32.isAbsolute(value) && !/^[a-z]:/i.test(value) && reader.relative(value);
      const info=rel && (await reader.inspect(rel))?.info;
      if (key==='geminiWindows'?info && info.isDirectory():
          info && info.isFile() && list.some(row=>row.file===rel && row.kind==='역할 카드')) map[role]=rel;
      else errors.push('rulefmt.'+key+' · '+role+' 경로 확인 필요');
    }
  }
  return {options,errors};
}

export async function ruleWindows(reader,configured,roleNames) {
  const windows=Object.create(null),errors=[];
  async function local(raw) {
    if (path.win32.isAbsolute(raw) || /^[a-z]:/i.test(raw)) return;
    const rel=reader.relative(raw);
    if (rel) return {rel,info:(await reader.inspect(rel))?.info};
  }
  for (const [role,entry] of Object.entries(configured ?? {})) {
    const window=await local(entry.window);
    const card=entry.card && await local(entry.card);
    const issue=!roleNames.includes(role)?'명부 역할 없음':!window?.info?.isDirectory()?'창 폴더 확인 필요':
      entry.card && (!card?.info?.isFile() || !/\.md$/i.test(card.rel))?'카드 파일 확인 필요':null;
    if (issue) errors.push(role+' · '+issue);
    else windows[role]=card?{window:window.rel,card:card.rel}:{window:window.rel};
  }
  return {windows,configError:errors.length?'rulefmt.windows · '+errors.join(' / '):null};
}

export function skipCodeFolder(file,teams=[]) {
  const lower=file.toLowerCase();
  return teams.some(t=>t.codeFolders?.some(name=>{
    const prefix=(t.folder+'/'+name+'/').toLowerCase();
    return lower.startsWith(prefix) && !/^(?:AGENTS|CLAUDE|GEMINI)/i.test(file.slice(prefix.length));
  }));
}

async function markdownFiles(reader,rulefmt) {
  const files=new Set(), visited=new Map();
  async function walk(rel,depth) {
    if (!rel || consoleOutput.test(rel+'/') || visited.get(rel)>=depth) return;
    const local=await reader.inspect(rel);
    if (!local?.info.isDirectory()) return;
    visited.set(rel,depth);
    for (const e of await readdir(local.file,{withFileTypes:true})) {
      const child=path.posix.join(rel,e.name);
      if (e.isSymbolicLink() || privatePath.test(child)) continue;
      if (e.isDirectory() && depth>0 && !skip.test('/'+child+'/') && !skipCodeFolder(child+'/',rulefmt.teams)) await walk(child,depth-1);
      else if (e.isFile() && /\.md$/i.test(e.name)) files.add(child);
    }
  }
  if(rulefmt.teamRoots)for(const team of byKind(rulefmt.teams,'research'))await walk(reader.relative(team.folder),2);
  for (const [root,depth] of rulefmt.roots) await walk(reader.relative(root),depth);
  for (const file of rulefmt.canon) {
    const rel=reader.relative(file);
    if (rel) files.add(rel);
  }
  return files;
}

function fields(line='') {
  const values=new Map();
  if (line.startsWith('- ')) for (const cell of line.slice(2).split(' · ')) {
    const colon=cell.indexOf(': ');
    if (colon>=0) values.set(cell.slice(0,colon),cell.slice(colon+2).trim());
  }
  return values;
}
function validTaskTable(lines,start) {
  const body=lines.slice(start).join('\n').trim().split('\n');
  const divider=row=>row.every(cell=>/^:?-{3,}:?$/.test(cell));
  if(body.length<2)return false;
  return body.every((line,index)=>{
    const row=line.trim().replace(/^\||\|$/g,'').split(/(?<!\\)\|/).map(cell=>cell.trim());
    if(row.length!==taskColumns.length)return false;
    if(index===0)return row.every((cell,j)=>cell===taskColumns[j]);
    return index===1?divider(row):!divider(row);
  });
}
function unquote(value) {
  return value?.trim().replace(/^\x60([^\x60]*)\x60$/, '$1').trim();
}

// Tarjan's components distinguish an edge into a cycle from an edge on it.
function markCycles(nodes) {
  const stack=[];
  let next=0;
  function visit(node) {
    node.index=node.low=next++;
    stack.push(node);
    node.active=true;
    for (const target of node.edges.keys()) {
      if (target.index===undefined) {
        visit(target);
        node.low=Math.min(node.low,target.low);
      } else if (target.active) node.low=Math.min(node.low,target.index);
    }
    if (node.low!==node.index) return;
    let member;
    do {
      member=stack.pop();
      member.active=false;
      member.component=node.index;
    } while (member!==node);
  }
  for (const node of nodes.values()) if (node.index===undefined) visit(node);
  for (const node of nodes.values()) for (const [target,name] of node.edges)
    if (target.component===node.component) node.errors.add(name+' (고리)');
}

const upperKey=file=>process.platform==='win32'?file.toLowerCase():file;
const upperNode=(file,upper)=>({file,upper,edges:new Map(),errors:new Set()});

async function checkUpper(reader,nodes,teams) {
  const teamDir=teamDirectory([...nodes.values()].filter(n=>path.posix.basename(n.file)==='ROSTER.md')
    .map(n=>path.posix.dirname(n.file)));
  let reads=0;
  const missing=new Map();
  async function resolve(rel) {
    const key=upperKey(rel);
    if (nodes.has(key)) return nodes.get(key);
    if (missing.has(key)) return missing.get(key);
    const local=await reader.inspect(rel);
    if (!local?.info.isFile()) {
      const reason=local===undefined?'확인 불가':'없음';
      missing.set(key,reason);
      return reason;
    }
    let upper;
    if (!consoleOutput.test(rel) && !skip.test('/'+rel) && !skipCodeFolder(rel,teams)) {
      const doc=await reader.read(rel);
      if (!doc) return '확인 불가';
      reads++;
      upper=header(doc.text.split(/\r?\n/),[],false).upper;
    }
    const node=upperNode(rel,upper);
    nodes.set(key,node);
    return node;
  }
  // Iteration includes newly discovered parents without adding them to the report list.
  for (const node of nodes.values()) {
    if (!node.upper || unquote(node.upper)==='—') continue;
    const dir=teamDir(node.file);
    node.upperFiles=[];
    for (const [i,item] of node.upper.split(',').entries()) {
      const name=unquote(item), raw=slash(name), ordinal=(i+1)+'번째 항목';
      if (!name) node.errors.add(ordinal+' (빈 값)');
      else if (name==='—') node.errors.add('— (단독 사용)');
      else if (/^[~/]|^workspace\/\/|[:*?"<>|\x00-\x1f]/i.test(raw) || privatePath.test(raw)) node.errors.add(ordinal+' (확인 불가)');
      else if (/[§「」]/.test(raw)) node.errors.add(name+' (꼬리표)');
      else if (raw.split('/').includes('..')) node.errors.add(name+' (상위 이동)');
      else if (!/\.md$/i.test(raw)) node.errors.add(name+' (.md 필요)');
      else {
        const rel=reader.relative(raw.replace(/^workspace\//i,''));
        // Only a missing team file permits fallback. Never bypass a blocked path.
        const local=rel && dir!=='.' && !/^workspace\//i.test(raw);
        let target=local?await resolve(path.posix.join(dir,rel)):'없음';
        if(target==='없음')target=rel?await resolve(rel):'확인 불가';
        node.upperFiles.push(typeof target==='string'?null:target.file);
        if (typeof target==='string') node.errors.add((target==='확인 불가'?ordinal:name)+' ('+target+')');
        else node.edges.set(target,name);
      }
    }
  }
  markCycles(nodes);
  return reads;
}

function header(lines,roleNames,taskList,rule) {
  const h1=lines.findIndex(l=>/^# /.test(l));
  const head=[];
  let bodyStart=h1+1;
  while(h1>=0 && bodyStart<lines.length && head.length<3) {
    const line=lines[bodyStart++];
    if(!rule && head.length===2 && line.trim() && !line.trimStart().startsWith('- ')){bodyStart--;break;}
    if(line.trim())head.push(line);
  }
  const first=fields(head[0]), second=fields(head[1]);
  const kind=first.get('종류'), owner=unquote(first.get('주인'));
  // The last field's one-line reason may itself contain the field separator.
  const capText=head[0]?.match(/(?:^- | · )상한: (\d+(?:\.\d+)?KB\(올림: .*\))\s*$/)?.[1] ?? first.get('상한') ?? '';
  const cap=/^(\d+(?:\.\d+)?)KB(?:\(올림: (.+)\))?$/.exec(capText);
  const raised=!!cap?.[2]?.trim() && Number.isFinite(+cap[1]) && +cap[1]>0;
  const warning=head[2] && matchesLine(head[2],rule)?head[2]:undefined;
  const validKind=taskList?kind===taskKind:kind!==taskKind && kinds.includes(kind);
  const valid={'종류':validKind,'주인':owner && roleNames.includes(owner),'고침':/^\d{4}-\d\d-\d\d/.test(first.get('고침') || ''),
    '상한':cap && Number.isFinite(+cap[1]) && +cap[1]>0 && (cap[2]===undefined || raised),
    '읽는 때':second.get('읽는 때'),'위 문서':second.get('위 문서')};
  if(rule)valid[rule.label]=!!warning;
  const present=['종류','주인','고침','상한'].some(k=>first.has(k)) || second.has('읽는 때') || second.has('위 문서') || !!warning;
  return {kind,validKind,bodyStart,owner,warning,readWhen:second.get('읽는 때'),upper:second.get('위 문서'),
    raised,badRaise:capText.includes('올림') && !raised,cap:valid['상한']?Number(cap[1]):Infinity,
    present,invalid:Object.keys(valid).filter(k=>!valid[k])};
}
function location(file,ops,canon,teams) {
  if (isTaskList(file,teams)) return {kind:taskKind};
  const name=path.posix.basename(file);
  if (canon.has(file)) return {kind:'시스템 정본'};
  for (const dir of ops) {
    if (!file.startsWith(dir+'/')) continue;
    const parts=file.slice(dir.length+1).split('/'), folder=parts[0];
    if (folder==='handoff') return {kind:'상태판',old:true};
    if (parts.length===2 && Object.hasOwn(locations,folder)) return {kind:locations[folder]};
  }
  if (/^(?:HANDOFF_.*|STATUS.*)\.md$/i.test(name)) return {kind:'상태판',old:true};
  if (/^(?:DECISIONS|.*user-approvals.*)\.md$/i.test(name)) return {kind:'결정 기록',old:true};
  if (/^(?:AGENTS|CLAUDE|GEMINI)\.md$/i.test(name)) return {kind:'팀 규칙'};
  if (/^ROSTER\.md$/i.test(name)) return {kind:'명부'};
  return {};
}
// Deleted files no longer have a row in the current scan. Use the same
// header and location precedence for their previous version.
export function wasStatusBoard(file,text,rulefmt) {
  const head=header(text.split(/\r?\n/),[],isTaskList(file,rulefmt.teams));
  return (head.validKind?head.kind:location(file,rulefmt.ops,new Set(rulefmt.canon),rulefmt.teams).kind)==='상태판';
}
export function readRenames(text,{warningsOnly=false}={}) {
  const moves=new Map();
  for (const line of text.split(/\r?\n/)) {
    const [date,,from,to,decision]=line.split('\t');
    if (warningsOnly && decision?.includes('제자리')) continue;
    if (/^\d{4}-\d\d-\d\d$/.test(date) && from && to && decision) moves.set(slash(from),slash(to));
  }
  return moves;
}

export function teamOf(file,common,teams) {
  if (!file.includes('/') || common.includes(file)) return 'common';
  if (file.startsWith(systemFolder(teams)+'/agent-console/')) return 'agent-console';
  const top=file.split('/')[0];
  return byFolder(teams,top)?.folder ?? 'other';
}

export async function checkRules({workspace,localDrives,paths,rulefmt,docs,roleNames=[],windows={},sourceReader,protectedLine}) {
  const rule=protectedLine===undefined?await loadProtectedLine(rulefmt.protectedLine):protectedLine;
  const reader=sourceReader ?? await workspaceReader(workspace,undefined,localDrives);
  const nodes=new Map(),heads=[];
  const renamePath=reader.relative(rulefmt.renames), renamesFile=await reader.read(renamePath);
  const moves=readRenames(renamesFile?.text || '',{warningsOnly:true}), findings=[], counts={}, list=[];
  const canon=new Set(rulefmt.canon.map(reader.relative)), ops=rulefmt.ops.map(reader.relative).filter(Boolean);
  if(rulefmt.teamRoots)for(const t of byKind(rulefmt.teams,'research'))ops.push(t.folder+'/_ops');
  const scopeCheck=rule?.scope && rule.label.toLowerCase()+'-scope';
  function add(file,kind,check,note) {
    const team=teamOf(file,rulefmt.common,rulefmt.teams);
    findings.push({team,file,kind,check,level:'info',detail:check===scopeCheck?(rule.scopeDetail ?? rule.label+' 줄에 범위 없음'):detail[check],note});
    counts[check]=(counts[check] || 0)+1;
  }
  let files=0;
  const cardFiles=new Set(Object.values(windows).map(w=>w.card).filter(Boolean));
  const scanned=await markdownFiles(reader,rulefmt);
  for (const file of cardFiles) scanned.add(file);
  for (const file of scanned) {
    if (consoleOutput.test(file)) continue;
    const doc=await reader.read(file);
    if (!doc) continue;
    const lines=doc.text.split(/\r?\n/), place=location(file,ops,canon,rulefmt.teams);
    const head=header(lines,roleNames,place.kind===taskKind,rule);
    const declared=head.validKind;
    const moved=!doc.truncated && /^옮김:[^\S\r\n]*(\S[^\r\n]*)$/.exec(doc.text.trimEnd())?.[1];
    const stub=!declared && /^CLAUDE\.md$/i.test(path.posix.basename(file)) && lines.filter(l=>l.trim()).length<=2 && lines.some(l=>l.trim()==='@AGENTS.md');
    const promptCard=cardFiles.has(file) && place.kind!==taskKind;
    const kind=promptCard?'역할 카드':(declared?head.kind:place.kind) || '종류 모름';
    const standard=rulefmt.sizesKiB[kind],kib=doc.size/1024;
    const cap=!standard?null:head.raised?head.cap:promptCard?standard:Math.min(standard,head.cap);
    const team=teamOf(file,rulefmt.common,rulefmt.teams);
    list.push({key:createHash('sha1').update(file).digest('hex').slice(0,12),file,team,
      kind,kib,head:!!head.present,moved:moved || undefined,mtime:doc.mtime,cap,stub:stub?'AGENTS.md':undefined,owner:head.owner,readWhen:head.readWhen,upper:head.upper,checks:[]});
    const node=upperNode(file);
    nodes.set(upperKey(file),node);
    const warning=stub?lines.find(line=>matchesLine(line,rule)):head.warning;
    if (rule && stub && !warning) add(file,kind,'head-field',rule.label);
    if (rule?.scope && !moved && isRuleEntry({file,kind})) {
      // A standalone warning can also be the first line of a headerless entry.
      const line=warning ?? (!head.present && lines.find(l=>l.trim()));
      if (line && matchesLine(line,rule) && !rule.scope.test(line)) add(file,kind,scopeCheck,rule.scopeNote ?? rule.label+' 범위 확인 필요');
    }
    if (stub || moved || kind==='종류 모름') continue;
    node.upper=head.upper;
    heads.push({file,kind,node,row:list.at(-1),invalid:promptCard?(head.badRaise?['상한']:[]):head.invalid,present:head.present});
    files++;
    if (kib>cap || kib>=cap*rulefmt.warnRatio) {
      // Common rules have a cap even when no open role loads the file.
      const check=kib<=cap?'size-warn':team==='common'?'common-cap':'size-cap';
      add(file,kind,check,kib.toFixed(1)+' KiB / '+cap+' KiB');
    }
    if (kind===taskKind && !validTaskTable(lines,head.bodyStart)) add(file,kind,'task-table','머리 뒤 표 하나 · '+taskColumns.join(' / '));
    if (place.old) add(file,kind,'old-place',kind);
    if (!place.old && moves.size && !moves.has(file)) {
      const body=slash(doc.text), refs=[];
      for (const [from,to] of moves) {
        const n=body.split(from).length-1;
        if (n) refs.push(from+' → '+to+' · '+n+'곳');
      }
      if (refs.length) add(file,kind,'old-ref',refs.join(', '));
    }
  }
  // Orders stay outside the rule list and startup bundles. Only inspect their size.
  const orderDirs=new Set([...ops.map(dir=>dir+'/orders'),...(paths.orders ?? []).map(reader.relative)]);
  for (const dir of orderDirs) {
    const local=dir && await reader.inspect(dir);
    if (!local?.info.isDirectory()) continue;
    for (const entry of await readdir(local.file,{withFileTypes:true})) {
      if (!entry.isFile() || !/^\d{3}-.+\.md$/i.test(entry.name)) continue;
      const file=dir+'/'+entry.name,bytes=(await reader.inspect(file))?.info.size;
      if (bytes>20*1024) add(file,'order','order-cap',(bytes/1024).toFixed(1)+' KiB / 20 KiB');
    }
  }
  const upperReads=await checkUpper(reader,nodes,rulefmt.teams);
  for (const {file,kind,node,row,invalid,present} of heads) {
    if(node.upperFiles)row.upperFiles=node.upperFiles;
    if (node.errors.size) invalid.push('위 문서 — '+[...node.errors].join(' · '));
    if (invalid.length) add(file,kind,present?'head-field':'head-missing',invalid.join(', '));
  }
  const keys=['lead','jobs','orders','handoffs','reports','quota','exp','db'].filter(k=>!rulefmt.optionalFiles?.includes(k));
  const fixed=[...new Set([...docs,...rulefmt.canon,...keys.flatMap(key=>paths[key] ?? [])].map(reader.relative).filter(Boolean))];
  for (const file of fixed) {
    if (await reader.inspect(file)===null) add(file,'고정 경로','path-missing','');
  }
  for (const [from,to] of moves) {
    const rel=reader.relative(from), doc=await reader.read(rel);
    if (doc && (doc.size>maxRead || !/^옮김:[^\S\r\n]*\S[^\r\n]*$/.test(doc.text.trimEnd())))
      add(rel,'옛 경로','old-left',from+' → '+to);
  }
  findings.sort((a,b)=>a.team.localeCompare(b.team) || a.file.localeCompare(b.file) || a.check.localeCompare(b.check));
  const commonOrder=file=>{const index=rulefmt.common.indexOf(file); return index<0?Infinity:index;};
  list.sort((a,b)=>commonOrder(a.file)-commonOrder(b.file) || a.file.localeCompare(b.file));
  const entries=new Map(list.map(entry=>[entry.file,entry]));
  for (const finding of findings) entries.get(finding.file)?.checks.push(finding.check);
  return {files,list,findings,counts,fixed,upperReads,renames:renamesFile?renamePath:null};
}
