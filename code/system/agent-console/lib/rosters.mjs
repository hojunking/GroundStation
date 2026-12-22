import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { clean, entries, fileReader, invalid, table } from './files.mjs';

const standard = ['역할','이름','종류','ID','상위','상태'];
const indexColumns = ['task',...standard,'찾는 법'];
const empty = value => !value || ['—','-','자동'].includes(value);
const observedKinds=['Claude','Codex'];
const uuidShape = '00000000-0000-0000-0000-000000000000';

function member([role,name,kind,id,parent,status]) {
  if (!role || !name || !kind || !['진행 중','닫힘','상주 없음'].includes(status)) invalid('명부 행의 필수 값 확인 필요',role);
  if (observedKinds.includes(kind) && !empty(id) && (id.length<8 || !uuidShape.startsWith(id.replace(/[a-f\d]/gi,'0'))))
    invalid('명부 ID 확인 필요',id);
  return {role,name,kind,id:empty(id)?null:observedKinds.includes(kind)?id.toLowerCase():id,parentRole:empty(parent)?null:parent,status,autoId:id==='자동'};
}

function parseMembers(text) {
  return table(text,standard,cols=>member(cols.map(clean)));
}

function parseIndex(text) {
  return table(text,indexColumns,cols=>{
    const [team,role,name,kind,id,parent,status,lookup] = cols.map(clean);
    if (!team) invalid('색인의 task 확인 필요',role);
    const ref = /^명부\s*:\s*(.+)$/.exec(lookup);
    if (ref && kind==='명부') return {team,ref:ref[1]};
    return {team,member:member([role,name,kind,id,parent,status])};
  });
}

function parseTypes(text) {
  const parse = (head,fn) => table(text,head,cols=>fn(...cols.map(clean)));
  const csv = cell=>cell.split(',').map(s=>s.trim()).filter(Boolean);
  const teams = parse(['team','kind','abbr'],(team,kind,abbr)=>({team,kind,abbr}));
  const kinds = parse(['kind','frame','place','hide','name'],(kind,frame,place,hide,name)=>({kind,frame,place,hide:csv(hide),name}));
  const roles = parse(['kind','role','layer','aliases','token'],(kind,role,layer,aliases,token)=>{
    if (layer!=='side' && !/^\d+$/.test(layer)) invalid('역할 층 확인 필요',layer);
    return {kind,role,layer:layer==='side'?layer:Number(layer),aliases:csv(aliases),token};
  });
  return {teams,kinds,roles};
}

function roleOf(raw,roles) {
  const match = name=>roles.find(r=>[r.role,...r.aliases].some(a=>a.toLowerCase()===name.toLowerCase()));
  const paren = /^([^()]+)\(([^()]+)\)$/.exec(raw);
  const suffix = /^(.+)\s+(\S+)$/.exec(raw);
  const parts=raw.split('-');
  let found,stream='',roleAbbr;
  if (paren) {
    found=match(paren[1].trim());
    stream=paren[2].trim();
  } else if (parts.length>1 && parts.every(Boolean) && !/\s/.test(parts[0])) {
    roleAbbr=parts[0];stream=parts.slice(1,-1).join('-');found=match(parts.at(-1));
  } else if (suffix && (found=match(suffix[2]))) stream=suffix[1];
  else found=match(raw);
  return {roleType:found?.role || 'other',layer:found?.layer,stream:found?stream:'',...(roleAbbr && {roleAbbr})};
}

function configureTeam(team,types,notes) {
  const assignment = types.teams.find(r=>r.team===team.name);
  const kind = assignment?.kind || (types.kinds.some(k=>k.kind==='research')?'research':'task');
  const spec = types.kinds.find(r=>r.kind===kind);
  if (!['band','card'].includes(spec?.frame)) notes.push({target:team.name,detail:'표시 틀 확인 필요 · '+(spec?.frame || kind)+' · 카드로 표시'});
  Object.assign(team,{kind,abbr:assignment?.abbr || team.name,frame:spec?.frame==='band'?'band':'card',hide:spec?.hide || []});
  const roles = types.roles.filter(r=>r.kind===kind);
  for (const [i,row] of team.rows.entries()) {
    const identity=row.id && (observedKinds.includes(row.kind)?row.id:row.kind+'/'+row.id);
    Object.assign(row,roleOf(row.role,roles),{key:team.name+'/'+(identity || row.role+'/'+i)});
    if (row.roleAbbr && assignment?.abbr && row.roleAbbr!==assignment.abbr)
      notes.push({target:row.name,detail:'팀 약칭 확인 필요 · '+row.role,key:row.key});
    if (row.kind!=='Gemini' && !observedKinds.includes(row.kind))
      notes.push({target:row.name,detail:'종류 확인 필요 · '+row.kind,key:row.key});
    if (row.status!=='닫힘' && row.roleType==='other') notes.push({target:row.name,detail:'정의에 없는 역할 · '+row.role,key:row.key});
  }
  return team;
}

function linkParents(teams,notes) {
  const rows=teams.flatMap(t=>t.rows);
  const byKey=new Map(rows.map(r=>[r.key,r]));
  for(const team of teams) {
    const peers=teams.filter(t=>t!==team && t.abbr===team.abbr);
    for (const row of team.rows.filter(r=>r.parentRole)) {
      const matches=r=>r.role===row.parentRole && r.status!=='닫힘';
      let parents=team.rows.filter(matches);
      if(!parents.length)parents=peers.flatMap(t=>t.rows.filter(matches));
      if(parents.length===1 && parents[0]!==row)row.parent=parents[0].key;
      else notes.push({target:row.name,detail:'상위 역할 확인 필요 · '+row.parentRole,key:row.key});
    }
  }
  for (const team of teams) for (const row of team.rows) {
    const seen = new Set([row.key]);
    let parent = byKey.get(row.parent), depth = 0;
    while (parent && !seen.has(parent.key)) {
      seen.add(parent.key); depth++; parent=byKey.get(parent.parent);
    }
    row.depth = row.layer==='side'?0:row.layer ?? depth;
    const parentLayer=byKey.get(row.parent)?.layer;
    const expected=Number.isInteger(parentLayer)?parentLayer+1:depth;
    const gap=row.layer>expected && Number.isInteger(parentLayer);
    const skipped=gap && team.rows.some(r=>r.status!=='닫힘' && Number.isInteger(r.layer) &&
      r.layer>parentLayer && r.layer<row.layer);
    if (parent || (row.parent && Number.isInteger(row.layer) && (gap?skipped:row.layer!==expected)))
      notes.push({target:row.name,detail:'역할 층과 상위 관계 확인 필요',key:row.key});
  }
}

// Read only a local roster beneath ordinary directories. Never resolve a junction to inspect its target.
async function rosterFile(workspace,system,ref) {
  const parts = ref.split(/[\\/]/);
  const protectedPath=parts.some(p=>p.toLowerCase()==='_secrets') || /(?:^|\/)private-monitor\/keys(?:\/|$)/i.test(parts.join('/'));
  if (protectedPath || parts.at(-1)!=='ROSTER.md' || parts.length<2 || parts.some(p=>!p || p.startsWith('.') || /[:*?"<>|]/.test(p)))
    throw Error('workspace 팀 명부 경로 확인 필요');
  let dir = workspace;
  if (parts[0]==='system') { dir=system; parts.shift(); }
  for (const part of parts.slice(0,-1)) {
    dir=path.join(dir,part);
    if (!(await lstat(dir)).isDirectory()) throw Error('정션 또는 일반 폴더가 아닌 명부 경로');
  }
  return path.join(dir,'ROSTER.md');
}

export function watchRosters(paths, fallback) {
  let stamps;
  const read=fileReader((file,stamp)=>stamps.push([file,stamp]));
  async function load() {
    stamps=[];
    let incomplete=false;
    const notes=[],errors=[],teams=new Map(),indexed=new Set();
    const team=name=>{
      if (!teams.has(name)) teams.set(name,{name,rows:[]});
      return teams.get(name);
    };
    const issue=(target,error)=>errors.push({target,detail:'읽지 못함 · '+(error.readError || error.message),sample:error.sample});
    let definitions='system/TEAM_TYPES.md';
    const types=await read(path.join(paths.system,'TEAM_TYPES.md'),parseTypes).catch(e=>{
      if (e.code!=='ENOENT') throw e;
      definitions='templates/TEAM_TYPES.md'; return read(fallback,parseTypes);
    });
    for (const rows of Object.values(types)) for (const row of rows.filter(r=>r.readError)) issue(definitions,row);
    const index=await read(path.join(paths.system,'ROSTER.md'),parseIndex).catch(e=>{incomplete=true;issue('system/ROSTER.md',e);return [];});
    async function addFile(name,ref,discovered) {
      try {
        const file=await rosterFile(paths.workspace,paths.system,ref);
        if (indexed.has(file.toLowerCase())) return;
        indexed.add(file.toLowerCase());
        const members=await read(file,parseMembers);
        const target=team(name);
        if (discovered) notes.push({target:name,detail:'색인에 없음 · '+ref});
        for (const row of members) {
          if (row.readError) issue(ref,row);
          else target.rows.push({...row});
        }
      } catch(e) { if (!discovered || e.code!=='ENOENT') {incomplete=true;issue(ref,e);} }
    }
    for (const row of index) {
      if (row.readError) {issue('system/ROSTER.md',row);continue;}
      team(row.team).indexed=true;
      if (row.ref) await addFile(row.team,row.ref,false);
      else team(row.team).rows.push({...row.member});
    }
    for (const entry of await entries(paths.workspace)) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || path.join(paths.workspace,entry.name)===paths.system ||
          ['system','exp_operator','agent-console','data'].includes(entry.name)) continue;
      await addFile(entry.name,entry.name+'/ROSTER.md',true);
    }
    const configured=[...teams.values()].map(t=>configureTeam({...t,indexed:!!t.indexed},types,notes));
    linkParents(configured,notes);
    return {teams:configured,notes,errors,definitions,incomplete};
  }
  let pending;
  const watch=()=>pending ??= load().finally(()=>{pending=null;});
  watch.stamps=()=>stamps;
  return watch;
}
