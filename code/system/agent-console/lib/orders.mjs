import { join } from 'node:path';
import { clean, invalid, listFolders, table, unreadable } from './files.mjs';

// The allocation table is keyed by the canonical role, independently of session names.
export function parseOrderRanges(text,code) {
  // AGENTS.md: one row per task, `| 직책 | task | order | … |` with "manager·-developer" in 직책.
  const byRole=/\|[ \t]*직책[ \t]*\|/.test(text) && /\|[ \t]*order[ \t]*\|/.test(text);
  const columns=byRole ? ['직책'] : /\|[ \t]*manager·developer[ \t]*\|/.test(text) ? ['manager·developer'] : ['manager','developer'];
  return table(text,[byRole?'order':'order 번호',...columns],([range,...cells])=>{
    const [manager,developer]=cells.flatMap(cell=>clean(cell).split('·')).map(role=>role.trim());
    const paired=developer==='-developer' && manager.endsWith('-manager') ? manager.replace(/-manager$/,'-developer') : developer;
    const roles=[manager,paired].filter(role=>role && role.startsWith(code+'-') && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(role.slice(code.length+1)));
    if (!roles.length) return [];
    const match=/^(\d{3})\s*[–—~-]\s*(\d{3})$/.exec(clean(range));
    if (!match || +match[1]>+match[2]) invalid(code+' order 번호 범위 확인 필요',range);
    return roles.map(role=>({role,first:+match[1],last:+match[2]}));
  }).flat();
}

function parseOrder(text, modified) {
  const title = /^#\s*(?:ORDER\s*)?(\d{3})\s*[-—:·]?\s*(.+)$/im.exec(text);
  const state = /^status:\s*([A-Z_]+)/im.exec(text);
  if (!title || !state) invalid('order 제목 또는 status 확인 필요', text);
  const rank = /^-\s*(?:\*\*)?권한(?:\s*등급)?(?:\*\*)?\s*:\s*(.+)$/m.exec(text)?.[1];
  return { modified, number: title[1], title: clean(title[2]), state: state[1].toUpperCase(), rank: rank && clean(rank) };
}

async function folderOrders({dir,files}, read) {
  const index=await read(join(dir,'INDEX.md'),text=>table(text,['번호','제목','status','권한','보고서','위치'],r=>r))
    .catch(error=>error.code==='ENOENT' ? [] : [unreadable(error,'INDEX.md')]);
  const names=files.filter(entry=>entry.isFile() && /^\d{3}-[^/\\\\]+\.md$/i.test(entry.name));
  const errors=[];
  const rows=new Map();
  for (const row of index) {
    if (row.readError) { errors.push({...row,file:'INDEX.md'}); continue; }
    const [number,title,state,rank,,location]=row;
    rows.set(number,{number,title,state:location==='active' ? state : 'ARCHIVED',rank});
  }
  const documents=await Promise.all(names.map(async ({name})=>{
    const number=name.slice(0,3);
    try {
      const order=await read(join(dir,name),parseOrder,4096);
      if (order.number!==number) invalid('order 번호와 파일명이 다릅니다.',name);
      return {...order,rank:order.rank || rows.get(number)?.rank || '미기재'};
    } catch (error) {
      return {...unreadable(error),number,file:name};
    }
  }));
  for (const row of documents) rows.set(row.number,row);
  return [...rows.values(),...errors];
}

export async function readOrders(paths, read, groups=[]) {
  const folders=await listFolders(paths);
  const batches=await Promise.all(folders.map(folder=>folderOrders(folder,read)));
  const rows=new Map(), errors=[];
  for (const row of batches.flat()) {
    if (row.number) rows.set(row.number,row);
    else errors.push(row);
  }
  for (const row of rows.values()) if (row.readError) errors.push(row);
  return [...rows.values()].filter(row=>!row.readError && !['DONE','SUPERSEDED','CANCELLED','CANCELED','CLOSED','ARCHIVED'].includes(row.state))
    .sort((a,b)=>a.number.localeCompare(b.number))
    .map(row=>({...row,group:groups.find(g=>+row.number>=g.from && +row.number<=g.to)?.label ?? '기타'}))
    .concat(errors.sort((a,b)=>a.file.localeCompare(b.file)));
}
