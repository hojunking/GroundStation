// Claude Code PreToolUse only. This cannot see writes inside script files, paths
// assembled from variables, or other clients. A fully variable destination
// such as cd "$DIR" falls back to the original cwd. Enforce read-only permissions
// at the storage layer as well. Never run a command supplied in tool_input.
import fs from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';

const workspace=path.resolve(import.meta.dirname,'../..');
const advice='다른 길로 돌아가지 말고 사용자에게 알린다.';
const object=v=>v && typeof v==='object' && !Array.isArray(v);
const text=v=>typeof v==='string' && !!v.trim() && !v.includes('\0');
const drive=/^[a-z]:/i;
const fold=s=>s.normalize('NFC').toLowerCase();
const exempt=new Set(['Read','Glob','Grep']);
const readers=new Set(['ls','cat','head','tail','stat','du','wc','grep','rg',
  'get-childitem','get-content','get-item','test-path','select-string','measure-object']);
const treeChanges=new Set(['rm','rmdir','rd','del','erase','ri','mv','move','mi','ren',
  'remove-item','move-item','rename-item','chmod','chown','icacls','takeown','robocopy',
  'rsync','find','format']);
// Translate administrative shares only for comparisons. Keep the UNC form for
// filesystem checks so that the hook never probes a share or its local alias.
const localAlias=s=>s.replace(/^\/\/(?:localhost|127\.0\.0\.1|\.)\/([a-z])\$(?=\/|$)/i,'$1:');

function expandHome(value,home){
  return value.trim().replace(/^(['"])(.*)\1$/,'$2')
    .replace(/^(?:~|\$(?:HOME|env:USERPROFILE|\{(?:HOME|env:USERPROFILE)\})|%USERPROFILE%)(?=[\\/]|$)/i,()=>home);
}

// Keep the drive or UNC authority outside posix.normalize so ".." cannot drop it.
function canonical(value,cwd='',home){
  let s=expandHome(value,home).replaceAll('\\','/').replace(/^(?:Microsoft\.PowerShell\.Core\/)?FileSystem::/i,'');
  if(/^file:\/\//i.test(s)){
    s=decodeURIComponent(s.slice(5)).replaceAll('\\','/').replace(/^\/\/localhost\/(?![a-z]\$(?:\/|$))/i,'/');
    if(/^\/\/\/(?!\/)/.test(s))s=s.slice(2);
    else s=s.replace(/^\/{4,}/,'//');
    s=s.replace(/^\/+([a-z]:)/i,'$1');
  }
  s=s.replace(/^\/{2}[?.]\/unc\//i,'//').replace(/^\/{2}[?.]\/(?![a-z]\$(?:\/|$))/i,'')
    .replace(/^\/(?:(?:mnt|cygdrive)\/)?([a-z])(?=\/|$)/i,'$1:');
  if(!drive.test(s) && !s.startsWith('/'))s=cwd.replace(/\/$/,'')+'/'+s;
  if(/^\/[^/]/.test(s) && drive.test(cwd))s=cwd.slice(0,2)+s;
  const prefix=s.match(/^(?:[a-z]:|\/\/[^/]+)/i)?.[0] ?? '';
  const tail=s.slice(prefix.length).split('/').map(part=>
    prefix && part!=='..' && part!=='.'?part.replace(/[. ]+$/,''):part).join('/');
  return prefix+path.posix.normalize('/'+tail).replace(/\/$/,'') || '/';
}

export function validateProtection(config,home=homedir()){
  const valid=v=>Array.isArray(v) && v.every(s=>text(s) && !/[\r\n]/.test(s));
  if(!object(config) || !valid(config.paths) || !valid(config.hosts) || !config.paths.length && !config.hosts.length)
    throw Error('보호 경로 설정 확인 필요');
  const unresolved=/^~|\$|%[^%]+%/;
  if(config.paths.some(s=>unresolved.test(expandHome(s,home))))
    throw Error('보호 경로의 홈 표기 또는 변수를 풀 수 없습니다. 현재 홈이나 전체 경로를 사용하세요.');
  for(const label of config.hosts){
    const name=label.trim().replace(/^[\\/]+|[\\/]+$/g,'');
    if(!name || /[\s\\/]/.test(name) || unresolved.test(name))throw Error('보호 호스트 설정 확인 필요');
  }
}

function policy(config,home){
  validateProtection(config,home);
  const resolve=(value,cwd)=>canonical(value,cwd,home);
  const base=resolve(workspace);
  const roots=config.paths.map(label=>({label,root:fold(localAlias(resolve(label,base)))}));
  const hosts=config.hosts.map(label=>{
    const name=fold(label.trim().replace(/^[\\/]+|[\\/]+$/g,''));
    const escaped=name.replace(/[.*+?^$()|[\]\\{}]/g,'\\$&');
    return {label,pattern:new RegExp('(?:^|[^\\w.-])'+escaped+'(?=$|[^\\w.-])','i')};
  });
  const host=s=>hosts.find(h=>h.pattern.test(fold(s)))?.label;
  function match(s){
    const target=fold(localAlias(s));
    return roots.find(({root})=>target===root || target.startsWith(root==='/'?'/':root+'/') ||
      target.startsWith(root+':'))?.label ?? (s.startsWith('//')?host(s.split('/')[2]):undefined);
  }
  function ancestor(value,cwd){
    const name=fold(localAlias(resolve(value,cwd)));
    const wildcard=name.search(/[*?\[]/);
    // An exact parent needs a directory boundary. A glob can begin mid-name.
    const prefix=wildcard<0 ? (name==='/'?'/':name+'/') : name.slice(0,wildcard);
    return roots.find(({root})=>root.startsWith(prefix))?.label;
  }
  const localRoot=fold(path.parse(workspace).root);
  const inspected=new Map(),resolved=new Map();
  function real(file){
    if(!resolved.has(file))resolved.set(file,fs.realpathSync.native(file));
    return resolved.get(file);
  }
  function resolveLocal(s,depth=0){
    // Do not probe UNC names or unknown drive mappings. Check each link's
    // destination before looking up the next component or calling realpath.
    if(s.startsWith('//') || fold(path.parse(s).root.replaceAll('\\','/'))!==localRoot.replaceAll('\\','/'))return;
    if(depth>32)throw Error('링크 확인 필요');
    const root=path.parse(s).root;
    let here=root;
    const parts=s.slice(root.length).split('/');
    for(const [i,part] of parts.entries()){
      const next=path.join(here,part);
      const hit=match(resolve(next));
      if(hit)return hit;
      if(!inspected.has(next))inspected.set(next,fs.lstatSync(next,{throwIfNoEntry:false}));
      const info=inspected.get(next);
      if(!info){
        const parent=real(here);
        return match(resolve(path.join(parent,...parts.slice(i))));
      }
      if(info.isSymbolicLink()){
        const dest=resolve(fs.readlinkSync(next),resolve(here));
        const rest=resolve(parts.slice(i+1).join('/'),dest);
        return match(dest) ?? match(rest) ?? resolveLocal(rest,depth+1);
      }
      here=next;
    }
    return match(resolve(real(here)));
  }
  function target(value,cwd){
    const name=resolve(value,cwd);
    return match(name) ?? resolveLocal(name);
  }
  return {base,host,target,ancestor,resolve,home,literal:(value,cwd)=>match(resolve(value,cwd))};
}

// Tokenize without evaluating, expanding variables or consulting the shell.
function split(command,escape){
  const groups=[];
  let args=[],word='',quote='',uncertain=false;
  function flush(){
    if(word)args.push(word);
    word='';
  }
  for(let i=0;i<command.length;i++){
    const ch=command[i];
    if(ch===escape && i+1<command.length){
      // Keep escaped whitespace inside the same operand.
      word+=command[++i];
    }else if(quote){
      if(ch===quote)quote='';
      else word+=ch;
    }else if(ch==='"' || ch==="'")quote=ch;
    else if(/[;|&\n]/.test(ch)){
      flush();
      if(!args.length && ch!=='\n')uncertain=true;
      if(args.length)groups.push(args);
      args=[];
      if((ch==='|' || ch==='&') && command[i+1]===ch)i++;
    }else if(/[\s()]/.test(ch))flush();
    else word+=ch;
  }
  flush();
  if(args.length)groups.push(args);
  return {groups,uncertain:uncertain || !!quote || /[|&]\s*$/.test(command)};
}

const moves=new Set(['cd','pushd','set-location','sl']);
function location(value,cwd,initial,p){
  const dest=expandHome(value,p.home);
  const variable=dest.search(/\$(?![\\/])|%[^%]+%|^~|[*?\[]/);
  if(variable<0)return {dir:p.resolve(dest,cwd)};
  if(!variable)return {dir:initial};
  // The literal prefix may end halfway through a directory name.
  const prefix=dest.slice(0,variable);
  return {dir:initial,risk:p.literal(prefix,cwd) ?? p.ancestor(prefix+'*',cwd)};
}

// Process fragments in order. A Git location belongs only to this invocation.
function locations(initial,p){
  let current={dir:initial},previous=current;
  const stack=[];
  return ([verb,...args])=>{
    const name=verb.toLowerCase(),before=current;
    if(name==='git'){
      let local=current,hit,index=0;
      while(args[index]==='-C' && index+1<args.length){
        const value=args[index+1];
        local=location(value,local.dir,initial,p);
        hit ??= local.risk ?? p.host(value) ?? p.target(local.dir,p.base);
        index+=2;
      }
      return {cwd:local.dir,words:[verb,...args.slice(index)],hit,risk:before.risk};
    }
    let next;
    if(name==='popd' && !args.length)next=stack.pop() ?? previous;
    if(moves.has(name)){
      if(args.length===2 && /^(?:-literalpath|-path|\/d|--|-L|-P)$/i.test(args[0]))args.shift();
      if(name==='cd' && !args.length)next={dir:p.resolve('~',initial)};
      if(name==='cd' && args.length===1 && args[0]==='-')next=previous;
      if(args.length===1){
        const dest=operand(args[0]);
        if(dest && !dest.startsWith('-'))next=location(dest,current.dir,initial,p);
      }
      if(next && name==='pushd')stack.push(current);
    }
    if(next){
      previous=before;
      current=next;
    }
    return {cwd:before.dir,move:!!next,words:[verb,...args],
      hit:next && !next.risk?p.target(next.dir,p.base):undefined,risk:before.risk};
  };
}

function readOnly(command,parsed,contexts,p,firstGroup=0){
  if(parsed.uncertain || !parsed.groups.length)return false;
  const stripped=command.replace(/(?:>>?)\s*(?:\/dev\/null|\$null)(?=$|[\s;&|])/gi,'')
    .replace(/\$\{(?:HOME|env:USERPROFILE)\}/gi,'HOME');
  if(/[<>`{}()]|\$\(|\\[\r\n]|\\["']/.test(stripped) ||
    /(?:^|[\s;|&])(?:eval|python\d*|node|bash|powershell|pwsh|cmd|xargs|find|--pre|--hostname-bin)(?=$|[\s;|&=])/i.test(stripped))return false;
  return parsed.groups.every(([verb,...args],i)=>{
    if(i<firstGroup)return true;
    const {cwd,move}=contexts[i];
    if(move)return true;
    const name=verb.toLowerCase();
    if(readers.has(name))return !args.some(a=>/^--(?:pre|hostname-bin)(?:=|$)/i.test(a));
    if(!['cp','copy-item'].includes(name) || args.length!==2 || />/.test(command) ||
      args.some(a=>/^-|[$*?%~\[\],]/.test(a)))return false;
    const [from,to]=args;
    return !!p.target(from,cwd) && !p.target(to,cwd) && !p.host(to);
  });
}

function operand(word){
  return word.replace(/^(?:-[a-z](?=[a-z]:|[\\/])|--?[\w-]+:|-[^=]*=|\d*>>?)/i,'');
}

function treeTarget([verb,...args],cwd,p){
  if(!treeChanges.has(verb.toLowerCase()))return;
  for(const arg of args){
    const word=operand(arg);
    if(!word || word.startsWith('-'))continue;
    const parent=p.ancestor(word,cwd);
    if(parent)return parent;
  }
}

function mention(value,cwd,p,parsed=split(value)){
  const flat=value.replace(/["']/g,'');
  const host=p.host(flat);
  if(host)return host;
  // Keep quoted operands intact, including options such as --path="a b".
  const words=new Set(parsed.groups.flat().map(operand));
  for(const s of flat.split(/[\s=;|&<>(){},`]+/))if(s)words.add(s);
  // Compare all spellings before considering any local filesystem lookups.
  const candidates=[];
  for(const word of words){
    if(!word || word.startsWith('-'))continue;
    const hit=p.literal(word,cwd);
    if(hit)return hit;
    candidates.push(word);
  }
  for(const word of candidates){
    const hit=p.target(word,cwd);
    if(hit)return hit;
  }
}

export function decide(config,input,home=homedir()){
  const p=policy(config,home);
  if(!object(input) || !text(input.tool_name) || !object(input.tool_input) ||
     input.hook_event_name!==undefined && input.hook_event_name!=='PreToolUse' ||
     input.cwd!==undefined && !text(input.cwd))throw Error('PreToolUse 입력 확인 필요');
  const {tool_name:tool,tool_input:args}=input;
  if(exempt.has(tool))return;
  const cwd=p.resolve(input.cwd ?? process.cwd(),p.base);
  if(['Write','Edit','NotebookEdit'].includes(tool)){
    const file=tool==='NotebookEdit'?args.notebook_path:args.file_path;
    if(!text(file))throw Error('대상 파일 확인 필요');
    return p.target(file,cwd);
  }
  if(tool==='Bash' || tool==='PowerShell'){
    if(!text(args.command))throw Error('명령 입력 확인 필요');
    const escape=tool==='Bash'?'\\':'`';
    // Always keep the literal pass, including Windows path separators.
    const modes=args.command.includes(escape)?[undefined,escape]:[undefined];
    for(const mode of modes){
      const parsed=split(args.command,mode);
      const contexts=parsed.groups.map(locations(cwd,p));
      let hit=p.target(cwd,p.base),uncertainFrom;
      for(const [i,context] of contexts.entries()){
        const {words,move,risk,cwd:dir}=context;
        if(risk){
          uncertainFrom ??= i;
          if(!move && !readers.has(words[0].toLowerCase()))return risk;
        }
        const parent=treeTarget(words,dir,p);
        if(parent)return parent;
        hit ??= context.hit ?? mention(words.join(' '),dir,p,{groups:[words]});
      }
      if(hit && !readOnly(args.command,parsed,contexts,p))return hit;
      if(!hit && uncertainFrom!==undefined && !readOnly(args.command,parsed,contexts,p,uncertainFrom))
        return contexts[uncertainFrom].risk;
    }
    return;
  }
  const stack=[args];
  while(stack.length){
    const value=stack.pop();
    if(typeof value==='string'){
      const hit=mention(value,cwd,p);
      if(hit)return hit;
    }else if(value && typeof value==='object')for(const item of Object.values(value))stack.push(item);
  }
}

if(import.meta.main){
  let stage='보호 경로 설정';
  try{
    const config=JSON.parse(fs.readFileSync(new URL('./protected-paths.json',import.meta.url),'utf8'));
    stage='PreToolUse 입력';
    const input=JSON.parse(fs.readFileSync(0,'utf8'));
    stage='보호 경로 설정과 도구 대상';
    const hit=decide(config,input);
    if(hit)console.log(JSON.stringify({hookSpecificOutput:{
      hookEventName:'PreToolUse',permissionDecision:'deny',
      permissionDecisionReason:'보호 대상 '+hit+'에 쓰기 위험이 있어 거부한다. '+advice
    }}));
  }catch{
    console.error(stage+' 확인 실패로 거부한다. '+advice);
    process.exitCode=2;
  }
}
