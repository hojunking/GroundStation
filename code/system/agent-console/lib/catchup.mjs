import {byKind,systemFolder} from './teams.mjs';
import {readdir,readFile} from 'node:fs/promises';
import path from 'node:path';
import {regular} from './files.mjs';
import {saveJson} from './failures.mjs';
import {workspaceReader} from './rulefmt.mjs';
import {steady} from '../public/freshness.mjs';

function recipients(teams){
  // Orders precede ledger entries in the published backlog.
  return byKind(teams,'research','report').sort((a,b)=>Number(b.work==='orders')-Number(a.work==='orders'));
}
export const catchupLimit=72*3600000;

export function decisions(text,file,configured) {
  const codes=new Set(recipients(configured).map(t=>t.code));
  const rows=[];
  for(const section of text.split(/^##[ \t]+/m).slice(1)) {
    const heading=/^(S-\d{3,})[ \t]+([^\r\n]+)/.exec(section);
    if(!heading)continue;
    const line=/^- 적용 팀:[ \t]*([^\r\n]*)/m.exec(section)?.[1] ?? '';
    const teams=line.split('(')[0].split(/[·,\s]+/).filter(t=>codes.has(t));
    const title=heading[2].replace(/\s+\(\d{4}-\d\d-\d\d.*$/,'').trim();
    rows.push({id:heading[1],title,file,teams});
  }
  return rows;
}

export function appliedLine(text) {
  // Only the header of an open team record can advance the system cursor.
  const lines=text.split(/\r?\n/,12),first=lines.findIndex(line=>line.startsWith('- '));
  if(first<0)return;
  const header=lines.slice(first).join('\n').split(/\n(?!- )/,1)[0];
  if(!/^- 종류: 결정 기록(?:\s|$)/m.test(header) || /^- 닫힘/m.test(header))return;
  return /^- 시스템 반영:[ \t]*시스템 (S-\d{3,})까지[ \t]*\(\d{4}-\d\d-\d\d\)[ \t]*$/m.exec(header)?.[1] ?? null;
}

async function files(reader,dir) {
  const local=await reader.inspect(dir);
  if(local===null)return [];
  if(!local?.info.isDirectory())throw Error(dir+' 경로 확인 필요');
  return (await readdir(local.file,{withFileTypes:true})).filter(e=>e.isFile() && e.name.endsWith('.md'))
    .map(e=>e.name).sort();
}

async function teamLine(reader,folder) {
  const dir=folder+'/_ops/decisions';
  // A split month continues in -b, -c, ... after the unsuffixed file.
  const names=await files(reader,dir);
  for(const name of names.sort((a,b)=>b.slice(0,-3).localeCompare(a.slice(0,-3)))) {
    const doc=await reader.read(dir+'/'+name,8192);
    if(!doc)throw Error(folder+' 결정 기록 확인 필요');
    const line=appliedLine(doc.text);
    if(line!==undefined)return line;
  }
  return null;
}

const number=id=>Number(id.slice(2));
export function backlog(team,applied,all) {
  if(!applied)return {team,applied:null,count:null};
  const items=all.filter(r=>r.teams.includes(team) && number(r.id)>number(applied))
    .sort((a,b)=>number(a.id)-number(b.id)).map(({id,title,file})=>({id,title,file}));
  const range=items.length>1?items[0].id+'–'+items.at(-1).id:items[0]?.id ?? '';
  return {team,applied,count:items.length,range,items};
}

export async function readBacklogs(workspace,teams,localDrives) {
  const targets=recipients(teams);
  if(!targets.length)return [];
  const reader=await workspaceReader(workspace,undefined,localDrives),dir=systemFolder(teams)+'/decisions';
  const all=[];
  for(const file of await files(reader,dir)) {
    const doc=await reader.read(dir+'/'+file);
    if(!doc || doc.truncated)throw Error('시스템 결정 기록 확인 필요');
    all.push(...decisions(doc.text,file,teams));
  }
  if(!all.length || new Set(all.map(r=>r.id)).size!==all.length)throw Error('시스템 결정 번호 확인 필요');
  return Promise.all(targets.map(async ({code:team,folder})=>
    backlog(team,await teamLine(reader,folder),all)));
}

// A process start or file timestamp alone does not prove that the lead worked.
function leadWork(team,state,seenAt,now) {
  const {teams,contexts}=state ?? {};
  if(!teams?.ok || teams.partial || !steady(teams,now) || !contexts?.ok || !steady(contexts,now))return;
  const leads=teams.data.teams.flatMap(t=>t.rows).filter(r=>r.role===team+'-lead' &&
    r.status==='진행 중' && r.kind==='Claude' && r.id);
  const turns=[];
  for(const lead of leads) {
    const hits=Object.entries(contexts.data).filter(([id])=>id.toLowerCase().startsWith(lead.id.toLowerCase()));
    if(hits.length!==1 || hits[0][1].error)continue;
    const {humanAt,at}=hits[0][1];
    for(const t of [humanAt,at].map(Date.parse))if(t>seenAt && t<=now)turns.push(t);
  }
  return turns.length?Math.min(...turns):undefined;
}

export async function catchupEvidence(root,workspace,now,{live,state,teams:configured,localDrives}={}) {
  const catchup=await readBacklogs(workspace,configured,localDrives);
  if(!catchup.length)return {catchup,lateTeams:[],workedAt:null,checkedAt:new Date(now).toISOString()};
  const file=path.join(root,'state','catchup.json');
  let prior;
  try {
    await regular(file);
    prior=JSON.parse(await readFile(file,'utf8'));
    if(prior?.version!==1 || !prior.teams || typeof prior.teams!=='object')throw Error('따라잡기 기록 확인 필요');
  } catch(e) {if(e.code!=='ENOENT')throw e;}
  const teams={},lateTeams=[];
  let oldest=Infinity;
  for(const {team,applied,count,range,items} of catchup) {
    if(!count)continue;
    const prev=prior?.teams[team];
    const same=prev?.applied===applied && Number.isSafeInteger(prev.seenAt) && prev.seenAt>0 && prev.seenAt<=now;
    const seenAt=same?prev.seenAt:now;
    const workedAt=same && Number.isSafeInteger(prev.workedAt) && prev.workedAt>seenAt && prev.workedAt<=now
      ?prev.workedAt:leadWork(team,state,seenAt,now);
    teams[team]={applied,range,files:[...new Set(items.map(i=>i.file))],seenAt,workedAt};
    if(workedAt) {
      oldest=Math.min(oldest,workedAt);
      if(now-workedAt>catchupLimit)lateTeams.push(team+' '+range);
    }
  }
  // Publish only changed ranges and clocks. The hook never scans decision files.
  if(live?.() && JSON.stringify(prior?.teams)!==JSON.stringify(teams))await saveJson(file,{version:1,teams});
  return {catchup,lateTeams,workedAt:Number.isFinite(oldest)?new Date(oldest).toISOString():null,
    checkedAt:new Date(now).toISOString()};
}
