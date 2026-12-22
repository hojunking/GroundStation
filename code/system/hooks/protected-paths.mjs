// Claude Code PreToolUse only. This cannot see writes inside script files, paths
// assembled from variables, or other clients. A fully variable destination
// such as cd "$DIR" falls back to the original cwd. Enforce read-only permissions
// at the storage layer as well. Never run a command supplied in tool_input.
// Copies and archive extraction into a parent may overwrite descendants.
// Links on other drives cannot be checked without probing unknown mappings.
import fs from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';

const workspace=path.resolve(import.meta.dirname,'../..');
const advice='다른 길로 돌아가지 말고 사용자에게 알린다.';
const object=v=>v && typeof v==='object' && !Array.isArray(v);
const text=v=>typeof v==='string' && !!v.trim() && !v.includes('\0');
const drive=/^[a-z]:/i;
const driveRelative=(s,cwd)=>/^[a-z]:[^\\/]/i.test(s) && fold(s.slice(0,2))===fold(cwd.slice(0,2));
const fold=s=>s.normalize('NFC').toLowerCase();
const exempt=new Set(['Read','Glob','Grep']);
const readers=new Set(['ls','cat','head','tail','stat','du','wc','grep','rg',
  'get-childitem','get-content','get-item','test-path','select-string','measure-object']);
const treeChanges=new Set(['rm','rmdir','rd','del','erase','ri','mv','move','mi','ren',
  'remove-item','move-item','rename-item','chmod','chown','icacls','takeown','robocopy',
  'rsync','find','format','unlink','shred','rni','clear-item','cli','rimraf']);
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
  // A drive-relative operand may refer to the drive root or its current folder.
  function compare(value,cwd,check){
    const hit=check(resolve(value,cwd));
    if(hit)return hit;
    const s=expandHome(value,home);
    if(driveRelative(s,cwd))
      return check(resolve('./'+s.slice(2),cwd));
  }
  function parent(s){
    const name=fold(localAlias(s));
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
  const checked=name=>match(name) ?? resolveLocal(name);
  const target=(value,cwd)=>compare(value,cwd,checked);
  // Do not grant a copy exemption based solely on an ambiguous source.
  const copySource=(value,cwd)=>checked(resolve(value,cwd));
  const ancestor=(value,cwd)=>compare(value,cwd,parent);
  const literal=(value,cwd)=>compare(value,cwd,match);
  return {base,host,target,copySource,ancestor,resolve,home,literal};
}

const escapes={a:'\x07',b:'\b',e:'\x1b',E:'\x1b',f:'\f',n:'\n',r:'\r',t:'\t',v:'\v'};
function ansiEscape(command,i){
  const part=command.slice(i,i+9);
  const code=/^(?:x[\da-fA-F]{1,2}|u[\da-fA-F]{1,4}|U[\da-fA-F]{1,8}|[0-7]{1,3})/.exec(part)?.[0];
  if(code){
    const n=/^\d/.test(code)?parseInt(code,8)&255:parseInt(code.slice(1),16);
    return {value:n<=0x10ffff?String.fromCodePoint(n):'',length:code.length};
  }
  const ch=part[0];
  return {value:escapes[ch] ?? ("\\'\"?".includes(ch)?ch:'\\'+ch),length:1};
}

// Tokenize without evaluating, expanding variables or consulting the shell.
function split(command,escape,bash=false,plain=false){
  const groups=[];
  let words=[],word='',quote='',uncertain=false,start=0,piped=false,syntax=false;
  function flush(){
    if(word)words.push(word);
    word='';
  }
  function finish(end){
    flush();
    if(words.length)groups.push({words,piped,syntax,raw:command.slice(start,end)});
    words=[];
    syntax=false;
  }
  for(let i=0;i<command.length;i++){
    const ch=command[i],next=command[i+1];
    if(quote==='ansi'){
      if(ch==="'")quote='';
      else if(ch==='\\' && next){
        const {value,length}=ansiEscape(command,i+1);
        if(!value || value==='\0')uncertain=true;
        else word+=value;
        i+=length;
      }else word+=ch;
    }else if(ch===escape && next){
      if(!quote && ch==='`')syntax=true;
      word+=command[++i];
    }else if(quote){
      if(ch===quote)quote='';
      else word+=ch;
    }else if(!plain && bash && ch==='$' && (next==="'" || next==='"')){
      quote=next==="'"?'ansi':'"';
      i++;
    }else if(ch==='"' || ch==="'")quote=ch;
    else if(!plain && (ch==='>' || ch==='<')){
      if(/^\d+$/.test(word))word='';
      flush();
      words.push(ch==='>' && (next==='>' || next==='|')?ch+command[++i]:ch);
    }else if(/[;|&\n]/.test(ch)){
      if(!words.length && !word && ch!=='\n')uncertain=true;
      finish(i);
      piped=ch==='|' && next!=='|';
      if((ch==='|' || ch==='&') && next===ch)i++;
      start=i+1;
    }else{
      if(/[(){}`]/.test(ch))syntax=true;
      if(/[\s()]/.test(ch) || !plain && bash && ch==='`')flush();
      else word+=ch;
    }
  }
  finish(command.length);
  return {groups,uncertain:uncertain || !!quote || /[|&]\s*$/.test(command)};
}

// Readers must be bare command names. An executable with the same basename
// gets no read exemption.
function commandName(word,exact=false){
  const name=word.toLowerCase();
  return exact?name:name.split(/[\\/]/).at(-1).replace(/\.(?:exe|cmd|bat)$/,'');
}
const reader=word=>readers.has(commandName(word,true));
const moves=new Set(['cd','pushd','set-location','sl']);
function location(value,cwd,initial,p){
  const dest=expandHome(value,p.home);
  const variable=dest.search(/\$(?![\\/])|%[^%]+%|^~|[*?\[]/);
  if(variable<0){
    const dir=p.resolve(dest,cwd);
    if(driveRelative(dest,cwd)){
      const relative=p.resolve('./'+dest.slice(2),cwd);
      return {dir,risk:p.target(relative,cwd) ?? p.ancestor(relative,cwd)};
    }
    return {dir};
  }
  if(!variable)return {dir:initial};
  // The literal prefix may end halfway through a directory name.
  const prefix=dest.slice(0,variable);
  return {dir:initial,risk:p.literal(prefix,cwd) ?? p.ancestor(prefix+'*',cwd)};
}

const gitValues=new Set(['-c','-C','--git-dir','--work-tree','--namespace','--exec-path','--super-prefix','--config-env']);
function gitLocation([verb,...args],current,initial,p,plain){
  const options=[];
  let local=current,hit,i=0;
  while(i<args.length && args[i].startsWith('-')){
    const option=args[i];
    if(option==='-C' && i+1<args.length){
      const value=args[i+1];
      local=location(value,local.dir,initial,p);
      hit ??= local.risk ?? p.host(value) ?? p.target(local.dir,p.base);
      i+=2;
    }else{
      if(plain)break;
      options.push(args[i++]);
      if(gitValues.has(option) && i<args.length)options.push(args[i++]);
    }
  }
  return {cwd:local.dir,words:[verb,...options,...args.slice(i)],git:args.slice(i),hit,risk:current.risk};
}

// Process fragments in order. A Git location belongs only to this invocation.
function locations(initial,p,plain){
  let current={dir:initial},previous=current;
  const stack=[];
  return ({words:[verb,...args]})=>{
    const name=commandName(verb,plain),before=current;
    if(name==='git')return gitLocation([verb,...args],current,initial,p,plain);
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
    return {cwd:before.dir,move:!!next && name===commandName(verb,true),words:[verb,...args],
      hit:next && !next.risk?p.target(next.dir,p.base):undefined,risk:before.risk};
  };
}

function readOnly(command,parsed,contexts,p,firstGroup=0){
  if(parsed.uncertain || !parsed.groups.length)return false;
  const stripped=command.replace(/(?:>>?)\s*(?:\/dev\/null|\$null)(?=$|[\s;&|])/gi,'')
    .replace(/\$\{(?:HOME|env:USERPROFILE)\}/gi,'HOME');
  if(/[<>`{}()]|\$\(|\\[\r\n]|\\["']/.test(stripped) ||
    /(?:^|[\s;|&])(?:eval|python\d*|node|bash|powershell|pwsh|cmd|xargs|find|--pre|--hostname-bin)(?=$|[\s;|&=])/i.test(stripped))return false;
  return parsed.groups.every(({words:[verb,...args]},i)=>{
    if(i<firstGroup)return true;
    const {cwd,move}=contexts[i];
    if(move)return true;
    const name=commandName(verb,true);
    if(reader(verb))return !args.some(a=>/^--(?:pre|hostname-bin)(?:=|$)/i.test(a));
    if(!['cp','copy-item'].includes(name) || args.length!==2 || />/.test(command) ||
      args.some(a=>/^-|[$*?%~\[\],]/.test(a)))return false;
    const [from,to]=args;
    return !!p.copySource(from,cwd) && !p.target(to,cwd) && !p.host(to);
  });
}

function operand(word){
  return word.replace(/^(?:-[a-z](?=[a-z]:|[\\/])|--?[\w-]+:|-[^=]*=|\d*>>?\|?|<)/i,'');
}

// Keep the original spelling as well as each bounded expansion. A nested or
// oversized expression can only establish the prefix before its first brace.
function* forms(arg){
  const values=new Set([arg,operand(arg)]);
  const equal=arg.indexOf('=');
  if(equal>0)values.add(arg.slice(equal+1));
  for(const word of values){
    if(!word || word.startsWith('-') || /^(?:>>?|>\||<)$/.test(word))continue;
    yield word;
    const first=word.indexOf('{');
    if(first<0 || !word.includes(','))continue;
    let choices=[''],offset=0;
    while(true){
      const open=word.indexOf('{',offset);
      if(open<0)break;
      const close=word.indexOf('}',open+1),body=word.slice(open+1,close);
      const items=body.split(',',65);
      if(close<0 || body.includes('{') || choices.length*items.length>64){
        yield word.slice(0,first)+'*';
        choices=[];
        break;
      }
      const prefix=word.slice(offset,open);
      choices=choices.flatMap(head=>items.map(item=>head+prefix+item));
      offset=close+1;
    }
    for(const head of choices)yield head+word.slice(offset);
  }
}

function parentIn(args,cwd,p){
  for(const arg of args)for(const word of forms(arg)){
    const parent=p.ancestor(word,cwd);
    if(parent)return parent;
  }
}

const wrappers=new Set(['sudo','command','builtin','exec','env','nohup','time','timeout','nice',
  'xargs','if','then','else','do','while','!','{']);
function wrapped(words,syntax){
  return syntax || wrappers.has(commandName(words[0])) || /^[a-z_]\w*=/i.test(words[0]);
}
function treeTarget(words,syntax,cwd,p,pipeParent){
  const i=wrapped(words,syntax)?words.findIndex(w=>treeChanges.has(commandName(w))):
    treeChanges.has(commandName(words[0]))?0:-1;
  if(i>=0)return pipeParent ?? parentIn(words.slice(i+1),cwd,p);
}

function gitTarget([sub,...args],cwd,p){
  if(sub==='rm' || sub==='mv')return parentIn(args,cwd,p);
  if(sub==='worktree' && args[0]==='remove')return parentIn(args.slice(1),cwd,p);
  const end=args.indexOf('--');
  const flags=end<0?args:args.slice(0,end);
  const option=re=>flags.some(arg=>re.test(arg));
  const destructive=sub==='clean' && !option(/^(?:--dry-run|-[^-]*n.*)$/) ||
    sub==='reset' && flags.includes('--hard') ||
    sub==='stash' && option(/^(?:--include-untracked|--all|-[^-]*[ua].*)$/);
  if(!destructive)return;
  const paths=[];
  if(end>=0)paths.push(...args.slice(end+1));
  else for(let i=0;i<args.length;i++){
    const arg=args[i];
    if(sub==='clean' && ['-e','--exclude'].includes(arg) ||
       sub==='stash' && ['-m','--message'].includes(arg))i++;
    else if(!arg.startsWith('-'))paths.push(arg);
  }
  if(sub==='stash' && ['push','save'].includes(paths[0]))paths.shift();
  if(sub==='reset' && /^(?:HEAD\b|[a-f0-9]{7,64}$)/i.test(paths[0]))paths.shift();
  return parentIn(paths.length?paths:['.'],cwd,p);
}

function mention(value,cwd,p,groups=split(value).groups){
  const flat=value.replace(/["']/g,'');
  const host=p.host(flat);
  if(host)return host;
  // Keep quoted operands intact, including options such as --path="a b".
  const words=new Set();
  for(const group of groups)for(const arg of group.words)for(const word of forms(arg)){
    words.add(word);
    if(word.endsWith('*') && arg.includes('{')){
      const parent=p.ancestor(word,cwd);
      if(parent)return parent;
    }
  }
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

function uncertainTarget(raw,words,cwd,p){
  const pieces=raw.split(/[\s="'();|&<>,{}`]+/);
  return parentIn([...words,...pieces],cwd,p) ?? mention(raw,cwd,p,[{words}]);
}

const shells=new Map([['bash','Bash'],['sh','Bash'],['zsh','Bash'],['cmd','cmd'],
  ['powershell','PowerShell'],['pwsh','PowerShell']]);
const scripts=new Set(['node','python','python3']);
function codeTarget(code,cwd,p){
  if(!/\b(?:rmtree|rmsync|rmdir|rm|unlink|remove|removedirs|rename|move|delete)\b/i.test(code))return;
  for(const [,,value] of code.matchAll(/(["'])(.*?)\1/g)){
    const hit=p.literal(value,cwd) ?? p.ancestor(value,cwd);
    if(hit)return hit;
  }
}

function nestedTarget({words,syntax,raw},cwd,p,tool,depth){
  if(tool==='PowerShell' && /\[[\w.]+\]::(?:Delete|Move)\b/i.test(raw)){
    const hit=codeTarget(raw,cwd,p);
    if(hit)return hit;
  }
  const count=wrapped(words,syntax)?words.length:1;
  for(let i=0;i<count;i++){
    const name=commandName(words[i]);
    const shell=shells.get(name);
    if(!shell && !scripts.has(name) && name!=='eval')continue;
    const args=words.slice(i+1);
    if(scripts.has(name)){
      const code=args.findIndex(arg=>name==='node'?['-e','--eval','-p'].includes(arg):arg==='-c');
      if(code>=0)return codeTarget(args.slice(code+1).join(' '),cwd,p);
      return;
    }
    const flag=shell==='cmd'?/^\/[ck]$/i:shell==='PowerShell'?/^-(?:command|c)$/i:/^-c$/;
    const start=name==='eval'?0:args.findIndex(arg=>flag.test(arg))+1;
    if(name!=='eval' && !start)return;
    const rest=args.slice(start),source=rest.join(' ');
    if(depth>=3)return uncertainTarget(source,rest,cwd,p);
    return inspectCommand(source,cwd,p,shell ?? tool,depth+1);
  }
}

function inspectGroups(command,parsed,cwd,p,tool,depth,plain){
  const contexts=parsed.groups.map(locations(cwd,p,plain));
  let hit=p.target(cwd,p.base),uncertainFrom,pipeParent;
  for(const [i,context] of contexts.entries()){
    const {words,move,risk,cwd:dir,git}=context;
    const group=parsed.groups[i];
    if(risk){
      uncertainFrom ??= i;
      if(!move && !reader(words[0]))return risk;
    }
    if(!group.piped)pipeParent=undefined;
    const parent=treeTarget(words,group.syntax,dir,p,pipeParent);
    if(parent)return parent;
    if(!plain){
      if(git){
        const threat=gitTarget(git,dir,p);
        if(threat)return threat;
      }
      const nested=nestedTarget(group,dir,p,tool,depth);
      if(nested)return nested;
      if(parsed.uncertain){
        const visible=uncertainTarget(group.raw,group.words,dir,p);
        if(visible)return visible;
      }
      if(parsed.groups[i+1]?.piped)pipeParent ??= parentIn(group.words,dir,p);
    }
    hit ??= context.hit ?? mention(words.join(' '),dir,p,[{words}]);
  }
  if(hit && !readOnly(command,parsed,contexts,p))return hit;
  if(!hit && uncertainFrom!==undefined && !readOnly(command,parsed,contexts,p,uncertainFrom))
    return contexts[uncertainFrom].risk;
}

function inspectCommand(command,cwd,p,tool,depth=0){
  const escape=tool==='Bash'?'\\':tool==='cmd'?'^':'`';
  // Check literal Windows separators as well as shell escapes. Keep the
  // original word boundaries and cwd interpretation as an additional check
  // when decoding syntax or a qualified command could change either.
  for(const mode of command.includes(escape)?[undefined,escape]:[undefined]){
    const parsed=split(command,mode,tool==='Bash');
    const hit=inspectGroups(command,parsed,cwd,p,tool,depth,false);
    if(hit)return hit;
    if(/\$['"]|[<>`]/.test(command) || parsed.groups.some(({words:[verb]})=>{
      const name=commandName(verb);
      return name==='git' || name!==commandName(verb,true) && (moves.has(name) || name==='popd');
    })){
      const original=inspectGroups(command,split(command,mode,false,true),cwd,p,tool,depth,true);
      if(original)return original;
    }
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
    return inspectCommand(args.command,cwd,p,tool);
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
