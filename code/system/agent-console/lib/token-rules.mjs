const columns=['id','provider','규칙','기준','근거'];
import {cells} from './files.mjs';

export function parseTokenRules(text) {
  const lines=text.split(/\r?\n/);
  const start=lines.findIndex(line=>/^## 2\./.test(line));
  if(start<0)throw Error('TOKENS.md 2절 없음');
  const section=lines.slice(start+1);
  const end=section.findIndex(line=>/^## /.test(line));
  if(end>=0)section.length=end;
  const head=section.findIndex((line,i)=>line.includes('|') && section[i+1]?.includes('|') &&
    cells(section[i+1]).every(cell=>/^:?-{3,}:?$/.test(cell)));
  if(head<0)throw Error('TOKENS.md 2절 표 없음');
  const names=cells(section[head]),indices=columns.map(name=>names.indexOf(name));
  if(indices.includes(-1))throw Error('TOKENS.md 2절 표 머리 확인 필요');
  const seen=new Set(),rows=[];
  for(const line of section.slice(head+2)) {
    if(!line.includes('|'))break;
    const fields=cells(line);
    const [id,provider,rule,criterion,basis]=indices.map(i=>fields[i] ?? '');
    if(!/^[A-Z]\d+$/.test(id) || seen.has(id))continue;
    seen.add(id);
    rows.push({id,provider,rule,criterion,basis});
  }
  return {rows};
}
