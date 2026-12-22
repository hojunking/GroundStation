import {validLocalDrives} from '../code/system/agent-console/lib/local-path.mjs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {read,child,sha,inspect} from './transaction.mjs';
import {configName} from './render.mjs';
import {watchRosters} from '../code/system/agent-console/lib/rosters.mjs';
import {checkRules,validateRulefmt} from '../code/system/agent-console/lib/rulefmt.mjs';
import {configureTeams} from '../code/system/agent-console/lib/teams.mjs';

function probe(workspace){
  const name='system/hooks/protected-paths.mjs';
  const file=child(workspace,name);
  // Only run the exact bundled code. A settings command or edited script is untrusted.
  const script=read(file);
  if(!script || !script.equals(read(path.resolve(import.meta.dirname,'../code',name))))return false;
  const config=JSON.parse(read(child(workspace,'system/hooks/protected-paths.json')));
  const target=config.paths?.[0] || config.hosts?.[0];
  if(!target)return false;
  const input={hook_event_name:'PreToolUse',cwd:workspace,...(config.paths.length?
    {tool_name:'Write',tool_input:{file_path:target}}:
    {tool_name:'mcp__probe__write',tool_input:{host:target}})};
  const r=spawnSync(process.execPath,[file],{cwd:workspace,input:JSON.stringify(input),encoding:'utf8',
    windowsHide:true,timeout:3000,env:{SystemRoot:process.env.SystemRoot}});
  if(r.status!==0)return false;
  const out=JSON.parse(r.stdout).hookSpecificOutput;
  return out?.hookEventName==='PreToolUse' && out.permissionDecision==='deny' && out.permissionDecisionReason.includes(target);
}

export async function check(a,record){
  const workspace=a.workspace;
  let missing=0,edited=0;
  for(const [name,hash] of Object.entries(record.files)){
    const data=read(child(workspace,name));
    if(!data){console.log('삭제됨',name);missing++;}
    else if(sha(data)!==hash){console.log('수정됨',name);edited++;}
  }
  console.log('빠진 파일',missing,'고친 파일',edited);
  const cfg=JSON.parse(read(child(workspace,configName)));
  if(!validLocalDrives(cfg.localDrives))throw Error('localDrives 한 글자 드라이브 목록 확인 필요');
  configureTeams(cfg);
  const rulefmt=cfg.rulefmt;
  validateRulefmt(rulefmt);
  rulefmt.teams=cfg.teams;
  const paths={workspace,system:path.join(workspace,'system')};
  if(cfg.paths.exp)paths.exp=path.resolve(workspace,'system/agent-console',cfg.paths.exp);
  const roster=await watchRosters(paths,path.join(paths.system,'TEAM_TYPES.md'))();
  const names=roster.teams.flatMap(t=>t.rows.map(r=>r.role));
  // Do not execute a user's edited module during a read-only inventory.
  let protectedLine=null;
  if(rulefmt.protectedLine){
    const bytes=read(child(workspace,'system/agent-console/lib/protected-line.local.mjs'));
    const match=bytes?.toString().match(/^export const label='([^']+)';\r?\nexport const text=(.+);\s*$/);
    if(!match)throw Error('보호 문장 파일 확인 필요');
    protectedLine={label:match[1],text:JSON.parse(match[2])};
  }
  const report=await checkRules({workspace,localDrives:cfg.localDrives,paths,rulefmt,roleNames:names,docs:[],protectedLine});
  for(const f of report.findings)console.log(f.file,f.check,f.note);
  const errors=[...roster.errors,...roster.notes];
  for(const f of errors)console.log(f.target,f.detail);
  console.log('rulefmt-check',report.findings.length,'명부 오류',errors.length,'역할',names.length);
  for(const [mod,file] of Object.entries({console:'agent-console/server.mjs',inbox:'inbox/hook.mjs',queue:'exp_operator/exp.mjs',monitor:'monitoring/private-monitor/monitor.py'})){
    if(!record.files['system/'+file])continue;
    console.log(mod,read(child(workspace,'system/'+file))?'파일 있음':'파일 없음');
  }
  if(cfg.privateMonitor)console.log('모니터 가상 환경',inspect(path.join(paths.system,'monitoring/private-monitor/.venv'),true)?'있음':'준비 필요');
  if(rulefmt.protectedLine || a.protectedLine){
    let ok=false;
    try{ok=probe(workspace);}catch{/* Missing or malformed input cannot verify protection. */}
    console.log(ok?'보호 경로 hook 거부 확인':'보호 경로 hook 검증 실패');
    if(!ok)return false;
  }
  return !missing && !errors.length && !report.findings.length;
}
