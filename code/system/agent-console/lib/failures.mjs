import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {readFile,writeFile,rename,rm} from 'node:fs/promises';

export function reason(e) {
  const message=e instanceof SyntaxError?'JSON 형식 오류':
    e?.cmd || e?.message?.startsWith('Command failed:')?(e.killed?'명령 시간 초과':'명령 실행 실패'):
    e?.path?'파일 접근 실패':String(e?.message || e || '원인 미확인').split(/[\r\n]/)[0];
  return [e?.code,message.slice(0,160)].filter(Boolean).join(' · ');
}

export function failures(label,log=console.error) {
  const errors=new Map();
  let checked;
  function mark(stage,error,now=Date.now(),key=stage) {
    checked=new Date(now).toISOString();
    if(!error){errors.delete(key);return;}
    const message=reason(error);
    if(errors.get(key)?.message!==message)log(checked,label,stage,message);
    errors.delete(key);
    errors.set(key,{at:checked,stage,message});
  }
  mark.last=()=>[...errors.values()].at(-1) ?? null;
  mark.source=()=>({ok:!!checked && !errors.size,interval:600000,fetched_at:checked,complete_at:checked});
  return mark;
}

export async function independently(mark,work,now) {
  try {if(await work())mark('확인',null,now());}
  catch(e){mark('확인',e,now());}
}

export async function saveJson(file,value) {
  const temp=file+'.'+randomUUID()+'.tmp';
  try {
    await writeFile(temp,JSON.stringify(value)+'\n',{flag:'wx'});
    await rename(temp,file);
  } finally {await rm(temp,{force:true});}
}

const validDay=day=>typeof day==='string' && /^\d{4}-\d\d-\d\d$/.test(day);
const validKeys=row=>Array.isArray(row?.keys) && row.keys.every(key=>typeof key==='string');
const validTime=at=>typeof at==='string' && Number.isFinite(Date.parse(at));

// Keep acknowledged deliveries pending in memory until the atomic write succeeds.
export function noticeStore(file,kind,mark,save=saveJson) {
  const name='state/'+path.basename(file);
  let pending;
  async function commit(value,now) {
    pending=value;
    try {await save(file,value);}
    catch(e){mark('저장 '+name,e,now);return false;}
    pending=undefined;
    mark('저장 '+name,null,now);
    return true;
  }
  async function read(now) {
    if(pending && !await commit(pending,now))return null;
    const stage='읽기 '+name;
    try {
      const row=JSON.parse(await readFile(file,'utf8'));
      const ok=kind==='rules'?row && typeof row==='object' && !Array.isArray(row) &&
        Object.values(row).every(r=>validKeys(r) && validTime(r.at) && (r.day===undefined || validDay(r.day))):
        validKeys(row) && validTime(row.sentAt) && validDay(row.day);
      if(!ok)throw Error('알림 기록 형식 오류');
      mark(stage,null,now);
      return row;
    } catch(e) {
      if(e.code==='ENOENT'){mark(stage,null,now);return {};}
      mark(stage,e,now);
      return null;
    }
  }
  return {read,commit};
}
