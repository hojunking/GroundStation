import {lstat,open,readFile,readdir} from 'node:fs/promises';
import path from 'node:path';
import {cells,regular} from './files.mjs';

// Pipes in inline code (for example a regex) are not table separators.
function queueCells(line) {
  return cells(line.replace(/\x60[^\x60]*\x60/g,s=>s.replaceAll('|','│')));
}

function queueRows(text,roles) {
  const sent=[],next=[],errors=[];
  let waiting=0,found=false;
  for(const name of ['사용자 요청',...(roles?.systemLead?[roles.systemLead+' 채택']:[])]) {
    const section=text.split(/^## +/m).slice(1).find(s=>s.startsWith(name));
    const lines=section?.split(/\r?\n/).slice(1) ?? [];
    const start=lines.findIndex(line=>queueCells(line).join('|')==='순서|묶음|항목|들어옴|상태|작업 파일|메모');
    if(start<0) {
      if(section)errors.push(name);
      continue;
    }
    found=true;
    for(const line of lines.slice(start+1)) {
      if(!line.trim() || /^[-*] /.test(line))break;
      const row=queueCells(line);
      if(row.every(s=>/^:?-+:?$/.test(s)))continue;
      const [order,group,,,state,file]=row;
      if(row.length!==7 || !order || !group || !state) {
        errors.push(order?.slice(0,16) || '?');
        continue;
      }
      const item={order:order.slice(0,16),group:group.slice(0,60)};
      if(state==='보냄')sent.push({...item,file});
      else if(/^대기(?:$|\s|\()/.test(state)) {
        waiting++;
        if(next.length<3)next.push(item);
      } else if(!/^(완료|끝|보류|취소|반영)/.test(state))errors.push(item.order);
    }
  }
  if(!found)throw Error('QUEUE.md 표를 찾지 못함');
  return {sent,next,waiting,errors};
}

async function taskStatus(file) {
  const info=await regular(file);
  const handle=await open(file,'r');
  try {
    // Read only the status line, never the task body.
    const buffer=Buffer.alloc(40);
    let n=0;
    while(n<buffer.length && (await handle.read(buffer,n,1,null)).bytesRead)
      if(buffer[n++]===10)break;
    const status=buffer.toString('utf8',0,n).trim().match(/^status:\s*(draft|ready|design|approved|done|blocked)$/)?.[1];
    if(!status)throw Error('status');
    return {status,since:info.mtime.toISOString()};
  } finally {await handle.close();}
}

export function workQueueSource(dir,roles) {
  let previous=new Map();
  return async()=>{
    const file=path.join(dir,'QUEUE.md');
    let text;
    try {
      if(!(await lstat(dir)).isDirectory())throw Error();
      await regular(file);
      text=await readFile(file,'utf8');
    } catch {throw Error('QUEUE.md를 읽지 못함');}
    const {sent,next,waiting,errors}=queueRows(text,roles);
    const current=[],observed=new Map();
    const files=sent.length?await readdir(dir).catch(()=>[]):[];
    for(const {file, ...item} of sent) {
      const ref=file.match(/^\x60?(?:tasks\/(?=\d+-))?(\d+)(-[\w.-]+\.md)?\x60?(?:\s*\(.*\))?$/);
      const id=ref?.[1];
      const matches=id?files.filter(name=>ref[2]?name===id+ref[2]:name.startsWith(id+'-') && name.endsWith('.md')):[];
      try {
        if(matches.length!==1)throw Error();
        const result=await taskStatus(path.join(dir,matches[0]));
        const old=previous.get(matches[0]);
        if(old?.status===result.status)result.since=old.since;
        observed.set(matches[0],result);
        current.push({...item,id,...result});
      } catch {current.push({...item,id,readError:true});}
    }
    previous=observed;
    return {current,next,waiting,errors,incomplete:current.some(r=>r.readError) || errors.length>0};
  };
}
