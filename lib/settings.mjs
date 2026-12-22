import path from 'node:path';
import {read} from './transaction.mjs';
import {json} from './render.mjs';

export function hooksFor(a){
  const command=rel=>'node "'+path.join(a.workspace,'system',rel)+'"';
  const inbox=command('inbox/hook.mjs');
  const hooks={UserPromptSubmit:inbox,SessionStart:inbox};
  if(a.protectedLine)hooks.PreToolUse=command('hooks/protected-paths.mjs');
  return hooks;
}
const object=v=>v && typeof v==='object' && !Array.isArray(v);
export function settings(a,home,tx,apply,check,adding=false){
  const file=path.join(home,'settings.json'),hooks=hooksFor(a);
  if(!apply && !check && !adding){console.log('설정 제안',file,json(hooks));return;}
  const original=read(file);
  let data;
  try{data=original?JSON.parse(original.toString('utf8').replace(/^\uFEFF/,'')):{};}
  catch{throw Error('settings.json JSON 확인 필요');}
  if(!object(data) || (Object.hasOwn(data,'hooks') && !object(data.hooks)))throw Error('settings.json hooks 확인 필요');
  data.hooks ??= {};
  let changed=false;
  for(const [event,command] of Object.entries(hooks)){
    if(Object.hasOwn(data.hooks,event) && !Array.isArray(data.hooks[event]))throw Error('settings.json '+event+' 확인 필요');
    const list=data.hooks[event] ??= [];
    // PreToolUse must also see unlisted tools, including MCP. Keep narrower user entries.
    const exists=list.some(r=>Array.isArray(r?.hooks) &&
      (event!=='PreToolUse' || [undefined,'','*'].includes(r.matcher)) &&
      r.hooks.some(h=>h?.type==='command' && h.command===command && (event!=='PreToolUse' || !h.async)));
    console.log(event,exists?'등록됨':check?'미등록':'등록 예정',command);
    if(!exists){
      list.push({hooks:[{type:'command',command}]});
      changed=true;
    }
  }
  if(adding && !apply && changed)console.log('설정 제안',file,json(hooks));
  if(!apply || !changed || check)return;
  if(original){
    let bak=file+'.bak',i=0;
    while(read(bak))bak=file+'.'+(++i)+'.bak';
    tx.put(bak,original);
  }
  tx.put(file,json(data),original);
}
