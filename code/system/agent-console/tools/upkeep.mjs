import {readFile} from 'node:fs/promises';
import {config,root} from '../lib/sources.mjs';
import {parseMaintenance,readUpkeep,recordDone,undoDone} from '../lib/upkeep.mjs';

export async function upkeepCommand(cfg,[action,id,...options],now=Date.now()) {
  if(action==='list' && id===undefined)return (await readUpkeep(cfg,root,now)).items;
  if(!id || !(action==='done' || (action==='undo' && !options.length)))
    throw Error('upkeep 명령은 list, done <id> --by <누가> [--at <ISO>], undo <id>입니다.');
  const table=parseMaintenance(await readFile(cfg.paths.maintenance,'utf8'),cfg.roles);
  if(action==='undo')return undoDone(cfg.paths.upkeep,table,id,cfg.roles);
  const fields={};
  for(let i=0;i<options.length;i+=2) {
    const key=options[i],value=options[i+1];
    if(!['--by','--at'].includes(key) || Object.hasOwn(fields,key) || !value)throw Error('점검 명령 옵션 확인 필요 · '+key);
    fields[key]=value;
  }
  return recordDone(cfg.paths.upkeep,table,id,fields['--by'],fields['--at'] ?? new Date(now).toISOString(),now,cfg.roles);
}

export async function main(args,cfg) {
  try {console.log(JSON.stringify(await upkeepCommand(cfg ?? await config(),args),null,2));return 0;}
  catch(error) {console.error(error.message);return 1;}
}
if(import.meta.main)process.exitCode=await main(process.argv.slice(2));
