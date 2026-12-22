import fs from 'node:fs';
import path from 'node:path';
import {homedir} from 'node:os';
import {parseArgs} from 'node:util';
import {answers,roleFor} from './lib/answers.mjs';
import {render,installDrives,rows,headers,rosterHeader,configName,json,ops} from './lib/render.mjs';
import {Transaction,appendRows,read,child,sha,diff,inspect} from './lib/transaction.mjs';
import {settings} from './lib/settings.mjs';
import {check} from './lib/check.mjs';
import {watchRosters} from './code/system/agent-console/lib/rosters.mjs';

function parse(bytes,label){
  try{return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));}
  catch{throw Error(label+' JSON 확인 필요');}
}

async function additions(a,cfg,command,v,args,date){
  const workspace=a.workspace;
  const current=await watchRosters({workspace,system:path.join(workspace,'system')},path.join(workspace,'system/TEAM_TYPES.md'))();
  const existing=new Set(current.teams.flatMap(t=>t.rows.map(r=>r.role)));
  const added=[],tables=new Map();
  function append(file,lines){
    tables.set(file,[...(tables.get(file) ?? []),...lines]);
  }
  for(const team of a.teams){
    const installed=cfg.teams.find(t=>t.code===team.code);
    if(!installed){
      if(command!=='add-team' || team.kind==='system')throw Error('먼저 add-team 실행 필요 '+team.code);
      added.push(team);
      for(const key of Object.keys(headers))append(key,rows(team)[key]);
      continue;
    }
    if(team.folder!==installed.folder || team.kind!==installed.kind)throw Error('기존 팀 folder 확인 필요 '+team.code);
    if(command!=='add-role')continue;
    const supplied=team.members.filter(m=>!existing.has(m.name) && !read(child(workspace,ops(team)+'/status/'+m.name+'.md')));
    const known=current.teams.flatMap(t=>t.rows).filter(r=>r.role.startsWith(team.code+'-'));
    if(known.length)team.members=known.map(r=>({name:r.role,title:r.role.split('-').at(-1),kind:r.kind,parent:r.parentRole ?? '—'}));
    if(team.code===(v.team ?? args[0])){
      const spec={role:v.role ?? args[1],kind:v.kind,parent:v.parent};
      const role=roleFor({...team,members:[...team.members,...supplied]},spec,a.tools);
      if(!supplied.some(m=>m.name===role.name))supplied.push(role);
    }
    if(!supplied.length)continue;
    team.members.push(...supplied);
    const file=team.folder+'/ROSTER.md';
    append(file,rows({...team,members:supplied})[file]);
    added.push({...team,members:supplied});
  }
  if(command==='add-role' && (v.team ?? args[0]) && !a.teams.some(t=>t.code===(v.team ?? args[0])))throw Error('team 확인 필요');
  if(!added.length)throw Error(command+' 추가할 항목 필요 (답의 teams 또는 roles 확인)');
  const all=render(import.meta.dirname,a,date);
  const plan=new Map();
  for(const team of added){
    for(const [file,bytes] of all){
      if(command==='add-team' && file.startsWith(team.folder+'/'))plan.set(file,bytes);
      if(command==='add-role' && team.members.some(m=>file===ops(team)+'/roles/'+m.title+'.md' ||
        file===ops(team)+'/status/'+m.name+'.md'))plan.set(file,bytes);
    }
  }
  if(command==='add-team'){
    const next=parse(all.get(configName),configName);
    for(const {code} of added){
      cfg.teams.push(next.teams.find(t=>t.code===code));
      cfg.teamStyle[code]=next.teamStyle[code];
    }
    plan.set(configName,Buffer.from(json(cfg)));
  }
  for(const [file,lines] of tables){
    const before=read(child(workspace,file));
    const warn=line=>console.log('직접 추가 필요',file,line);
    if(!before){lines.forEach(warn);continue;}
    const text=appendRows(before.toString(),headers[file] ?? rosterHeader,lines,warn);
    plan.set(file,Buffer.from(text));
  }
  return {plan,merged:new Set([...tables.keys(),configName]),show:added};
}

function instructions(a,teams){
  console.log('작업 폴더',a.workspace,'\nnode system/agent-console/server.mjs');
  if(a.modules.includes('queue'))console.log('큐 준비 · system/exp_operator/hosts.json 확인 후 node system/exp_operator/exp.mjs watch');
  if(a.modules.includes('monitor'))console.log('system/monitoring/private-monitor 에서\npython -m venv .venv\n.venv\\Scripts\\python -m pip install -r requirements.txt\n$env:MONITOR_SERVERS_FILE = (Resolve-Path ./monitor-hosts.json).Path\n.venv\\Scripts\\python monitor.py');
  for(const team of teams)for(const m of team.members)
    console.log(m.kind,team.kind==='system'?a.workspace:path.join(a.workspace,team.folder),'\n```\n너는 '+m.name+'다. AGENTS.md의 순서대로 시작해.\n```');
  console.log('자동 시작이 필요하면 작업 스케줄러에 작업 폴더와 위 실행 명령을 직접 등록하세요.');
}

async function main(){
  const options={'dry-run':{type:'boolean'},'apply-settings':{type:'boolean'}};
  for(const name of ['answers','claude-home','code','folder','purpose','color','team','role','kind','parent'])options[name]={type:'string'};
  const {values:v,positionals:[command='init',...args]}=parseArgs({options,allowPositionals:true});
  if(!['init','check','add-team','add-role'].includes(command))throw Error('명령 확인 필요');
  if((process.env.NODE_TEST_CONTEXT || process.env.GROUNDSTATION_TEST) && !v['claude-home'])throw Error('시험용 --claude-home 필요');
  const home=v['claude-home']?path.resolve(v['claude-home']):path.join(homedir(),'.claude');
  const source=path.resolve(v.answers ?? 'groundstation.json');
  const raw=read(source),input=parse(raw,source),base=path.dirname(source);
  let a=answers(input,base);
  const workspace=a.workspace;
  const marker=child(workspace,'system/.groundstation/installed.json');
  const exists=inspect(workspace,true),prior=read(marker);
  if(!prior && exists && fs.readdirSync(workspace).length)throw Error('처음 설치는 빈 폴더 필요');
  if(!prior && command!=='init')throw Error('설치 기록 필요');
  const record=prior?parse(prior,marker):{version:1,date:new Date().toLocaleDateString('sv-SE'),files:{}};
  if(record.version!==1 || !record.files || Array.isArray(record.files) || typeof record.files!=='object' ||
     !/^\d{4}-\d{2}-\d{2}$/.test(record.date))throw Error('설치 기록 확인 필요');
  const tx=new Transaction();
  if(command==='check'){
    settings(a,home,tx,false,true);
    if(!await check(a,record))process.exitCode=1;
    return;
  }
  const extended=new Set(record.extensions);
  let plan,merged=new Set(),show;
  if(command==='init'){
    plan=render(import.meta.dirname,a,record.date);
    const before=prior && read(child(workspace,configName));
    if(!prior || before){
      const cfg=parse(plan.get(configName),configName);
      cfg.localDrives=installDrives(workspace,before && parse(before,configName));
      plan.set(configName,Buffer.from(json(cfg)));
    }
    show=a.teams;
  }else{
    const cfg=parse(read(child(workspace,configName)),configName);
    const teams=cfg.teams.filter(t=>t.kind!=='system').map(t=>({code:t.code,folder:t.folder,
      purpose:cfg.teamStyle[t.code]?.subtitle,color:cfg.teamStyle[t.code]?.color}));
    for(const row of input.teams ?? []){
      const old=teams.find(t=>t.code===row.code);
      if(old)Object.assign(old,row);
      else teams.push(row);
    }
    if(command==='add-team' && (v.code || args.length))teams.push({code:v.code ?? args[0],folder:v.folder ?? args[1],purpose:v.purpose,color:v.color});
    a=answers({...input,teams,tools:cfg.tools},base);
    ({plan,merged,show}=await additions(a,cfg,command,v,args,record.date));
  }
  for(const [name,bytes] of plan){
    const file=child(workspace,name),before=read(file),hash=record.files[name];
    if(hash && !before){console.log('삭제됨 · 건너뜀',name);continue;}
    const edited=before && sha(before)!==hash;
    if(before && !merged.has(name) && (edited || extended.has(name))){
      if(!before.equals(bytes))console.log('건너뜀',name,'\n'+diff(name,before,bytes));
      continue;
    }
    tx.put(file,bytes,before);
    if(merged.has(name) && tx.changes.has(file))extended.add(name);
    if(!edited)record.files[name]=sha(bytes);
  }
  record.extensions=[...extended];
  record.answersHash=sha(raw);
  settings(a,home,tx,v['apply-settings'],false,command!=='init');
  tx.put(marker,json(record),prior);
  for(const [file,change] of tx.changes)console.log(change.before?'변경':'생성',file);
  if(v['dry-run'])return;
  tx.commit();
  const ok=await check(a,record);
  if(!ok && !prior)process.exitCode=1;
  instructions(a,show);
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
