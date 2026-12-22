import {acquire} from './file-lock.mjs';
import {randomUUID} from 'node:crypto';
import {dirname} from 'node:path';
import {mkdir,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {regular} from './files.mjs';

const dayKST=now=>new Date(now+9*3600000).toISOString().slice(0,10);
function check(row) {
  for (const key of ['subject','reason','by']) {
    if (typeof row?.[key]!=='string' || !row[key].trim()) throw Error(key+' 값이 필요합니다.');
  }
  const date=Date.parse(row.until+'T00:00:00Z');
  if (!/^\d{4}-\d\d-\d\d$/.test(row.until) || !Number.isFinite(date) || new Date(date).toISOString().slice(0,10)!==row.until)
    throw Error('until에는 유효한 YYYY-MM-DD 날짜가 필요합니다.');
}

export async function readMuted(file) {
  try {await regular(file);}
  catch (error) {if (error.code==='ENOENT') return [];throw error;}
  const rows=JSON.parse(await readFile(file,'utf8'));
  if (!Array.isArray(rows)) throw Error('숨긴 항목 목록 형식 확인 필요');
  for (const row of rows) {
    check(row);
    if (!Number.isFinite(Date.parse(row.at))) throw Error('숨긴 시각 확인 필요');
  }
  return rows;
}

export function activeMutes(rows,now) {
  const today=dayKST(now);
  return new Map(rows.filter(row=>row.until>=today).map(({subject,reason,until,by})=>[subject,{reason,until,by}]));
}

export async function updateMuted(file,action,fields,now=Date.now()) {
  if (action==='add') {
    check(fields);
    if (fields.until<dayKST(now)) throw Error('until이 이미 지났습니다.');
  } else if (action!=='remove' || !fields.subject?.trim()) throw Error('remove에는 subject가 필요합니다.');
  const lock=file+'.lock',temp=file+'.'+randomUUID()+'.tmp';
  await mkdir(dirname(file),{recursive:true});
  const handle=await acquire(lock);
  try {
    const before=await readMuted(file),rows=before.filter(row=>row.subject!==fields.subject);
    if (action==='add') rows.push({...fields,at:new Date(now).toISOString()});
    else if (rows.length===before.length) return rows;
    await writeFile(temp,JSON.stringify(rows,null,2)+'\n',{flag:'wx'});
    await rename(temp,file);
    return rows;
  } finally {
    await handle.close();await rm(temp,{force:true});
  }
}
