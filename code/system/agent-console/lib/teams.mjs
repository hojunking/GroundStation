const object=value=>value && typeof value==='object' && !Array.isArray(value);
const code=value=>typeof value==='string' && /^[a-z0-9][a-z0-9_]*$/i.test(value);
const folder=value=>typeof value==='string' && !!value && value===value.trim() &&
  !/[\\/:*?"<>|\x00-\x1f]/.test(value) && !value.includes('..') && !value.endsWith('.') &&
  !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(value);
const local=value=>typeof value==='string' && value.split('/').every(folder);
const role=value=>typeof value==='string' && /^[a-z0-9][a-z0-9_-]*$/i.test(value);

export const byCode=(teams=[],code)=>teams.find(t=>t.code===code);
export const byFolder=(teams=[],folder)=>teams.find(t=>t.folder===folder);
export const byKind=(teams=[],...kinds)=>teams.filter(t=>kinds.includes(t.kind));
export const byWork=(teams=[],work)=>teams.find(t=>t.work===work);
export const systemFolder=teams=>byKind(teams,'system')[0]?.folder ?? 'system';

export function configureTeams(cfg){
  if(cfg.teams===undefined)cfg.teams=[];
  if(!Array.isArray(cfg.teams))throw Error('teams는 팀 배열이어야 합니다.');
  const codes=new Set(),folders=new Set();
  for(const [i,t] of cfg.teams.entries()){
    const fail=key=>{throw Error('teams['+i+'].'+key+' 설정 확인 필요');};
    if(!code(t?.code))fail('code');
    if(!folder(t.folder))fail('folder (한 폴더 이름만 허용)');
    for(const [key,seen] of [['code',codes],['folder',folders]]){
      const value=t[key].toLowerCase();
      if(seen.has(value))fail(key+' 중복');
      seen.add(value);
    }
    if(!['system','research','report'].includes(t.kind))fail('kind');
    if(t.work!==undefined && !['orders','ledger'].includes(t.work))fail('work');
    for(const key of ['subfolders','codeFolders','boardPrefixes']){
      if(t[key]!==undefined && (!Array.isArray(t[key]) || !t[key].every(key==='boardPrefixes'?role:folder)))fail(key);
    }
  }
  const roles=cfg.roles===undefined?{}:cfg.roles;
  if(!object(roles) || !Object.values(roles).every(role))throw Error('roles 역할 이름 확인 필요');
  const first=byKind(cfg.teams,'system')[0] ?? cfg.teams[0];
  const systemLead=roles.systemLead ?? (first?first.code+'-lead':undefined);
  cfg.roles={systemLead,consoleManager:systemLead,consoleDeveloper:systemLead,gpuExceptions:systemLead,...roles};

  const daily=cfg.paths?.dailyReports;
  if(daily!==undefined && (!local(daily) || !daily.includes('{code}')))
    throw Error('paths.dailyReports는 {code}가 있는 workspace 상대 경로여야 합니다.');
  const sources=cfg.neonNotify?.sources;
  if(sources!==undefined && (!object(sources) || Object.entries(sources).some(([key,value])=>
    !['agenda','search','dev'].includes(key) || !local(value))))
    throw Error('neonNotify.sources의 workspace 상대 경로 확인 필요');
}
