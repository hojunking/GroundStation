import fs from 'node:fs';
import path from 'node:path';
import {configureTeams} from '../code/system/agent-console/lib/teams.mjs';
import {validateProtection} from '../code/system/hooks/protected-paths.mjs';

const shapes=JSON.parse(fs.readFileSync(new URL('../shapes.json',import.meta.url)));
const object=v=>v && typeof v==='object' && !Array.isArray(v);
export const tools={claude:'Claude',codex:'Codex',gemini:'Gemini'};
const field=v=>typeof v==='string' && v.trim() && !/[\x00-\x1f|`]|\{\{/.test(v);
function strings(name,input,allowed){
  if(!Array.isArray(input) || input.some(v=>!field(v) || (allowed && !allowed.includes(v))) || new Set(input).size!==input.length)
    throw Error(name+' 목록의 값 또는 중복 확인 필요');
  return input;
}
export function roleFor(team,raw,enabled){
  const spec=typeof raw==='string'?{role:raw}:raw;
  const role=spec?.role;
  if(!field(role) || !/^[a-z0-9_]+(?:-[a-z0-9_]+)*$/i.test(role))throw Error('role 이름 확인 필요');
  const name=role.startsWith(team.code+'-')?role:team.code+'-'+role;
  const title=name.split('-').at(-1);
  if(!['lead','manager','developer','researcher'].includes(title) || (team.kind==='system' && !['lead','developer'].includes(title)))
    throw Error('role 카드 없음 '+name);
  const kind=spec.kind ?? spec.tool ?? (title==='developer' && enabled.includes('codex')?'codex':'claude');
  if(typeof kind!=='string' || !enabled.includes(kind.toLowerCase()))throw Error('role 도구 확인 필요 '+name);
  if(title==='lead' && team.members.some(m=>m.title==='lead'))throw Error('lead 중복 '+name);
  const manager=name.replace(/-developer$/,'-manager');
  const parent=spec.parent ?? (title==='lead'?'—':title==='developer' && team.members.some(r=>r.name===manager)?manager:team.code+'-lead');
  if(parent!=='—' && !team.members.some(r=>r.name===parent))throw Error('상위 역할 확인 필요 '+name);
  if(team.members.some(r=>r.name.toLowerCase()===name.toLowerCase()))throw Error('role 중복 '+name);
  return {name,title,kind:tools[kind.toLowerCase()],parent};
}
export function answers(input,base){
  if(!object(input))throw Error('답 파일 JSON 객체 필요');
  const shape=input.shape ?? 'solo';
  if(typeof shape!=='string' || !Object.hasOwn(shapes,shape))throw Error('shape 확인 필요');
  const preset=shapes[shape],workspace=input.workspace || '../workspace';
  if(!field(workspace) || /[$]/.test(path.resolve(base,workspace)) || /^(?:[\\/]{2}|[a-z]+:\/\/)/i.test(workspace) || /["%!\r\n]/.test(workspace))throw Error('workspace 로컬 경로 확인 필요');
  const enabled=strings('tools',input.tools ?? ['claude'],Object.keys(tools));
  if(!enabled.includes('claude'))throw Error('tools에 claude 필요');
  const servers=strings('servers',input.servers ?? []);
  if(servers.some(s=>!/^[a-z0-9][a-z0-9._-]*$/i.test(s)))throw Error('servers SSH 별칭 확인 필요');
  const modules=strings('modules',input.modules ?? preset.modules,['console','inbox','queue','monitor']);
  const active=[...new Set(['console','inbox',...modules.filter(m=>servers.length || !['queue','monitor'].includes(m))])];
  const guard=input.protected ?? {};
  if(!object(guard))throw Error('protected 확인 필요');
  const protection={paths:strings('protected.paths',guard.paths ?? []),hosts:strings('protected.hosts',guard.hosts ?? [])};
  const protectedLine=protection.paths.length+protection.hosts.length>0;
  if(protectedLine)validateProtection(protection);
  const supplied=input.teams ?? [];
  if(!Array.isArray(supplied))throw Error('teams 배열 확인 필요');
  const teams=preset.system?[{code:'SYS',folder:'system',purpose:'체계 운영',kind:'system',members:[]}]:[];
  const work=supplied.length?[...supplied]:[{code:'WORK',folder:'work'}];
  while(work.length<preset.minimum){
    let n=2;
    while(work.some(t=>String(t?.code).toLowerCase()==='work'+n || String(t?.folder).toLowerCase()==='work'+n))n++;
    work.push({code:'WORK'+n,folder:'work'+n});
  }
  for(const row of work){
    if(!object(row) || !field(row.code) || !field(row.folder) || /^(?:sys)$/i.test(row.code) ||
      /^(?:system|AGENTS\.md|CLAUDE\.md|_secrets)$|^\./i.test(row.folder))throw Error('teams code 또는 folder 확인 필요');
    if(row.purpose!==undefined && !field(row.purpose))throw Error('purpose 확인 필요');
    if(row.color!==undefined && (typeof row.color!=='string' || !/^#[0-9a-f]{6}$/i.test(row.color)))throw Error('color 확인 필요');
    teams.push({code:row.code,folder:row.folder,kind:'research',purpose:row.purpose || '업무',color:row.color,members:[]});
  }
  configureTeams({teams});
  for(const team of teams){
    const extra=work.find(r=>r.code===team.code)?.roles ?? [];
    if(!Array.isArray(extra))throw Error('roles 배열 확인 필요');
    for(const spec of [...(team.kind==='system'?['lead']:preset.roles),...extra])
      team.members.push(roleFor(team,spec,enabled));
  }
  return {shape,workspace:path.resolve(base,workspace),tools:enabled,teams,servers,modules:active,protection,protectedLine};
}
