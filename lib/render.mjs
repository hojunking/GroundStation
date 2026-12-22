import fs from 'node:fs';
import {entries,localFile} from './collect.mjs';

export const json=v=>JSON.stringify(v,null,2)+'\n';
export const configName='system/agent-console/config.json';
const protectionText='보호 경로는 무슨 일이 있어도 읽기만 한다. 수정은 절대 안 된다.';
const row=(...columns)=>'| '+columns.join(' | ')+' |';
const member=m=>row(m.name,m.name,m.kind,'—',m.parent,'상주 없음');
const system=t=>t.kind==='system';
export const ops=t=>system(t)?'system':t.folder+'/_ops';
const index=(t,m)=>row(t.folder,m.name,m.name,m.kind,'—','—',m.parent,'상주 없음');
export const headers={
  'AGENTS.md':'팀|폴더|먼저 읽을 것','system/ROLES.md':'약칭|폴더|하는 일',
  'system/TEAM_TYPES.md':'team|kind|abbr','system/ROSTER.md':'task|역할|이름|종류|찾는 법|ID|상위|상태'
};
export const rosterHeader='역할|이름|종류|ID|상위|상태';
export function rows(t){
  return {
    'AGENTS.md':[row(t.code,t.folder,system(t)?'system/README.md':t.folder+'/AGENTS.md')],
    'system/ROLES.md':[row(t.code,t.folder,t.purpose)],
    'system/TEAM_TYPES.md':[row(t.folder,system(t)?'system':'task',t.code)],
    'system/ROSTER.md':system(t)?t.members.map(m=>index(t,m)):[row(t.folder,'—','—','명부','명부: `'+t.folder+'/ROSTER.md`','—','—','—')],
    ...(!system(t) && {[t.folder+'/ROSTER.md']:t.members.map(member)})
  };
}

export function fill(text,values,flags){
  let on=true,inside=false;
  const result=[];
  for(const line of text.split(/\r?\n/)){
    const cond=line.match(/^\{\{#if (\w+)\}\}$/);
    if(cond){
      if(inside || !Object.hasOwn(flags,cond[1]))throw Error('조건 확인 필요 '+line);
      inside=true;on=flags[cond[1]];continue;
    }
    if(/^\{\{\/if\}\}$/.test(line)){
      if(!inside)throw Error('조건 시작 없음');
      inside=false;on=true;continue;
    }
    if(!on || (!flags.protected && /\{\{PROTECTED_LINE\}\}/.test(line)))continue;
    result.push(line.replace(/\{\{(\w+)\}\}/g,(s,k)=>values[k] ?? s));
  }
  if(inside || result.some(line=>/\{\{/.test(line)))throw Error('채우지 못한 틀 확인 필요');
  return result.join('\n');
}

// Keep an existing installation's choice, including an absent setting.
export function installDrives(workspace,existing,log=console.log){
  if(existing)return existing.localDrives;
  const letter=/^([a-z]):[\\/]/i.exec(workspace)?.[1].toUpperCase();
  if(!letter || letter==='C')return;
  log('localDrives · 설치 폴더 드라이브 허용',letter);
  return [letter];
}

function configuration(a,date){
  const cfg=JSON.parse(fs.readFileSync(new URL('../config.base.json',import.meta.url)));
  const {paths,rulefmt:r}=cfg;
  cfg.tools=a.tools;
  cfg.roles.systemLead=a.teams[0].code+'-lead';
  cfg.upkeep.since=date;
  if(a.tools.includes('codex'))cfg.upkeep.evidence.A4={live:true};
  Object.assign(paths,{workspace:'../..',system:'..',projects:'~/.claude/projects',claudeSessions:'~/.claude/sessions',
    sessions:'~/.codex/sessions',archived:'~/.codex/archived_sessions',index:'~/.codex/session_index.jsonl',quota:'state/quota.json'});
  r.protectedLine=a.protectedLine;
  r.lost.since=date;
  const monday=new Date(date+'T00:00:00Z');
  monday.setUTCDate(monday.getUTCDate()-(monday.getUTCDay()+6)%7);
  r.load.since=monday.toISOString().slice(0,10);
  r.teamRoots=true;
  r.optionalFiles=['quota','db'];
  r.roots=[['.',0],['system',1]];
  r.ops=['system'];
  r.canon=[...['README','ROLES','TEAM_TYPES','FORMATS'].map(k=>'system/'+k+'.md')];
  for(const [i,t] of a.teams.entries()){
    cfg.teams.push({code:t.code,folder:t.folder,kind:t.kind});
    cfg.teamStyle[t.code]={color:t.color ?? ['#6ab0af','#86c8ff','#e6bc80','#a897da'][i%4],subtitle:[...t.purpose].slice(0,40).join('')};
  }
  if(a.modules.includes('queue'))Object.assign(paths,{db:'../exp_operator/experiments.sqlite',exp:'../exp_operator/exp.mjs'});
  if(a.modules.includes('monitor'))cfg.privateMonitor='http://127.0.0.1:8080';
  cfg.aliases=Object.fromEntries(a.servers.map(name=>[name,[]]));
  return cfg;
}

export function render(base,a,date){
  const out=new Map(),cfg=configuration(a,date);
  const put=(name,body)=>out.set(name,Buffer.from(body));
  const flags={sys:a.teams.some(system),codex:a.tools.includes('codex'),gemini:a.tools.includes('gemini'),servers:!!a.servers.length,protected:a.protectedLine};
  const table=name=>a.teams.flatMap(t=>rows(t)[name]).join('\n');
  const values={DATE:date,WORKSPACE:a.workspace,SYS_LEAD:cfg.roles.systemLead,PROTECTED_LINE:'**'+protectionText+'**',
    PROTECTED_LIST:[...a.protection.paths,...a.protection.hosts].map(s=>'- '+s).join('\n'),
    DEVELOPER_KIND:flags.codex?'Codex':'Claude',TEAM_ENTRY_ROWS:table('AGENTS.md'),TEAM_ROWS:table('system/ROLES.md'),
    TEAM_TYPE_ROWS:table('system/TEAM_TYPES.md'),INDEX_ROWS:table('system/ROSTER.md')};
  for(const {target,module,transform} of entries()){
    if(module && !a.modules.includes(module))continue;
    if(target.startsWith('code/system/hooks/') && !a.protectedLine)continue;
    if(target.startsWith('code/')){
      const bytes=fs.readFileSync(localFile(base,target));
      const file=target.slice(5);
      if(transform==='queue'){
        const cap=file.endsWith('/README.md')?'16KB(올림: 큐 명령과 사용 예를 함께 읽음)':'15KB';
        const [title,...body]=bytes.toString('utf8').split('\n');
        put(file,fill([title,'','- 종류: 절차 · 주인: '+values.SYS_LEAD+' · 고침: '+date+' (처음 만듦) · 상한: '+cap,
          '- 읽는 때: 실험 큐를 사용할 때 · 위 문서: system/README.md',...(flags.protected?['- '+values.PROTECTED_LINE]:[]),...body].join('\n'),values,flags));
      }else put(file,bytes);
      continue;
    }
    if(!target.startsWith('templates/'))continue;
    const file=target.slice(10,-5).replace('/MONTH.md','/'+date.slice(0,7)+'.md');
    if(!flags.sys && file==='system/rules/propagation.md')continue;
    const raw=fs.readFileSync(localFile(base,target),'utf8');
    const title=file.match(/\/roles\/(\w+)\.md$/)?.[1];
    if(file.startsWith('system/roles/') && !a.teams.some(t=>system(t) && t.members.some(m=>m.title===title)))continue;
    if(!file.startsWith('team/')){put(file,fill(raw,values,flags));continue;}
    for(const t of a.teams){
      const names={...values,TEAM:t.code,TEAM_FOLDER:t.folder,TEAM_PURPOSE:t.purpose,MEMBER_ROWS:t.members.map(member).join('\n')};
      if(file.endsWith('/ROLE.md')){
        for(const m of t.members)put(ops(t)+'/status/'+m.name+'.md',fill(raw,{...names,ROLE:m.name,ROLE_CARD:ops(t)+'/roles/'+m.title+'.md'},flags));
      }else if(!system(t) && (!title || t.members.some(m=>m.title===title)))
        put(t.folder+file.slice(4),fill(raw,names,flags));
    }
  }
  put(configName,json(cfg));
  if(a.protectedLine){
    put('system/hooks/protected-paths.json',json(a.protection));
    put('system/agent-console/lib/protected-line.local.mjs',"export const label='보호 경로';\nexport const text="+JSON.stringify(protectionText)+";\n");
  }
  if(a.modules.includes('queue'))put('system/exp_operator/hosts.json',json({aliases:Object.fromEntries(a.servers.map(s=>[s,s])),
    exceptions:[],auto_start:false,busy_memory_mib:1024,busy_util_pct:5,fresh_seconds:120,idle_minutes:30}));
  if(a.modules.includes('monitor')){
    put('system/monitoring/private-monitor/monitoring.json',json({notifications:{enabled:false}}));
    put('system/monitoring/private-monitor/monitor-hosts.json',json(a.servers.map(name=>({name,host:name,user:'',ssh_alias:name}))));
  }
  return out;
}
