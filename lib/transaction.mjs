import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

export const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
export function stat(file){
  try{return fs.lstatSync(file);}catch(e){if(e.code!=='ENOENT')throw e;}
}
export function inspect(file,dir=false){
  const abs=path.resolve(file),root=path.parse(abs).root;
  if(root.startsWith('\\\\'))throw Error('로컬 폴더 필요');
  let here=root,info;
  for(const part of abs.slice(root.length).split(path.sep)){
    here=path.join(here,part);
    info=stat(here);
    if(!info)return;
    if(info.isSymbolicLink() || (here===abs && !dir?!info.isFile() || info.nlink>1:!info.isDirectory()))
      throw Error('일반 로컬 경로 확인 필요 '+here);
  }
  return info;
}
export function read(file){
  if(inspect(file))return fs.readFileSync(file);
}
export function child(base,name){
  const file=path.resolve(base,name);
  if(!file.startsWith(base+path.sep) || name.split('/').some(p=>!p || p==='..' || p==='.' || /[\\:]/.test(p)))throw Error('설치 경로 확인 필요 '+name);
  return file;
}

export class Transaction {
  changes=new Map();
  put(file,after,before=read(file)){
    if(this.changes.has(file))throw Error('중복 파일 '+file);
    const bytes=Buffer.from(after);
    if(!before?.equals(bytes))this.changes.set(file,{before,bytes});
  }
  commit(){
    const undo=[];
    function ensure(dir){
      if(inspect(dir,true))return;
      ensure(path.dirname(dir));
      fs.mkdirSync(dir);
      undo.push(()=>fs.rmdirSync(dir));
    }
    try{
      for(const [file,{before,bytes}] of this.changes){
        ensure(path.dirname(file));
        const current=read(file);
        if(before?!current?.equals(before):current)throw Error('쓰기 전 파일 변경 '+file);
        const fd=fs.openSync(file,before?'r+':'wx',0o600);
        undo.push(()=>before?fs.writeFileSync(file,before):fs.unlinkSync(file));
        try{
          if(before)fs.ftruncateSync(fd);
          fs.writeFileSync(fd,bytes);
        }finally{fs.closeSync(fd);}
      }
    }catch(error){
      const errors=[error];
      for(const action of undo.reverse())try{action();}catch(e){errors.push(e);}
      if(errors.length>1)throw new AggregateError(errors,errors.map(e=>e.message).join('\n'));
      throw error;
    }
  }
}

// A single unified hunk avoids invoking git or writing temporary files.
export function diff(name,before,after){
  if(before.includes(0) || after.includes(0))return 'Binary files differ '+name;
  const lines=bytes=>bytes.toString('utf8').match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const a=lines(before),b=lines(after);
  let first=0,last=0;
  while(first<a.length && a[first]===b[first])first++;
  while(last<Math.min(a.length,b.length)-first && a[a.length-last-1]===b[b.length-last-1])last++;
  const range=n=>(n?first+1:first)+','+n;
  const prefix=(list,p)=>list.slice(first,list.length-last).map(line=>p+line+(line.endsWith('\n')?'':'\n\\ No newline at end of file\n')).join('');
  return '--- a/'+name+'\n+++ b/'+name+'\n@@ -'+range(a.length-first-last)+' +'+range(b.length-first-last)+' @@\n'+prefix(a,'-')+prefix(b,'+');
}

export function appendRows(text,header,rows,warn){
  const lines=text.split('\n');
  const fields=s=>s.trim().slice(1,-1).split('|').map(v=>v.trim());
  const start=lines.findIndex((s,i)=>s.trim().startsWith('|') && fields(s).join('|')===header &&
    lines[i+1]?.trim().startsWith('|') && fields(lines[i+1]).length===fields(s).length &&
    fields(lines[i+1]).every(v=>/^:?-{3,}:?$/.test(v)));
  if(start<0){rows.forEach(warn);return text;}
  let end=start+2;
  while(lines[end]?.trim().startsWith('|'))end++;
  const key=s=>{const cells=fields(s);return cells[header.startsWith('task|') && cells[3]!=='명부'?1:0].replaceAll('`','').toLowerCase();};
  const keys=new Set(lines.slice(start+2,end).map(key));
  const add=rows.filter(s=>!keys.has(key(s)));
  if(add.length){
    const cr=lines[start].endsWith('\r')?'\r':'';
    if(end===lines.length && cr)lines[end-1]+='\r';
    lines.splice(end,0,...add.map((s,i)=>s+(end===lines.length && i===add.length-1?'':cr)));
  }
  return lines.join('\n');
}
