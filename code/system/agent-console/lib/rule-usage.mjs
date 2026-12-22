import {nonLocal} from './local-path.mjs';
import path from 'node:path';
import {readdir} from 'node:fs/promises';

const day=86400000;
const normalize=s=>path.posix.normalize(s.replaceAll('\\','/')).replace(/^workspace\//i,'');
export function references(text) {
  return Array.from(text.matchAll(/`([^`]+)`|(?:\]\()?(?:@)?([^\s,;`()\[\]"'<>]+\.md)\b/gi),m=>m[1] || m[2]);
}

export function readMatcher(list,moves=new Map()) {
  const exact=new Map(),suffix=new Map(),renamed=new Map();
  function index(name,target) {
    const parts=name.split('/');
    for (let i=0;i<parts.length;i++) {
      const key=parts.slice(i).join('/');
      if (!suffix.has(key)) suffix.set(key,new Set());
      suffix.get(key).add(target);
    }
  }
  for (const {file} of list) exact.set(normalize(file).toLowerCase(),file);
  for (const [from,to] of moves) if (/\.md$/i.test(from) && /\.md$/i.test(to))
    renamed.set(normalize(from).toLowerCase(),normalize(to).toLowerCase());
  function resolve(name) {
    const seen=new Set();
    while (renamed.has(name) && !seen.has(name)) {seen.add(name);name=renamed.get(name);}
    return exact.get(name);
  }
  for (const key of new Set([...exact.keys(),...renamed.keys()])) {
    const target=resolve(key);
    if (target) index(key,target);
  }
  return raw=>{
    const key=normalize(raw).toLowerCase(), found=resolve(key);
    if (found && /[/\\]/.test(raw)) return found;
    const hits=suffix.get(key);
    if (hits?.size===1) return [...hits][0];
  };
}

export function teamDirectory(rosters) {
  const dirs=[...rosters].sort((a,b)=>b.length-a.length);
  return file=>dirs.find(dir=>file.startsWith(dir+'/')) ??
    (file.startsWith('system/agent-console/')?'system/agent-console':file.includes('/')?file.split('/')[0]:'.');
}

// Recursive name globs use the configured scanner inventory. Fixed directory globs
// also cover indexes deliberately outside that inventory (for example topics).
async function indexFiles(reader,patterns,list,ops) {
  const files=new Set(list.filter(r=>patterns.some(p=>path.posix.matchesGlob(r.file,p))).map(r=>r.file));
  // The rule list omits most historical logs. Their local indexes can still protect an artifact.
  for (const dir of ops) for (const folder of ['log','decisions']) for (const name of ['README.md','LOG.md']) {
    const file=path.posix.join(dir,folder,name);
    if (patterns.some(p=>path.posix.matchesGlob(file,p)) && reader.relative(file)) files.add(file);
  }
  for (const pattern of patterns) {
    const dir=path.posix.dirname(pattern);
    if (dir.includes('*')) continue;
    if (!pattern.includes('*')) {const rel=reader.relative(pattern);if (rel) files.add(rel);continue;}
    const local=await reader.inspect(reader.relative(dir));
    if (local?.info.isDirectory()) for (const entry of await readdir(local.file,{withFileTypes:true})) {
      const file=path.posix.join(dir,entry.name);
      if (entry.isFile() && reader.relative(file) && path.posix.matchesGlob(file,pattern)) files.add(file);
    }
  }
  return files;
}

export async function ruleUsage({reader,list,load,fixed,rulefmt,now=Date.now()}) {
  const rows=new Map(list.map(r=>[r.file,r])), use=Object.create(null),docs=new Map();
  const body=async file=>{
    if (!docs.has(file)) docs.set(file,(await reader.read(file,Infinity))?.text ?? '');
    return docs.get(file);
  };
  const date=ms=>new Date(ms+9*3600000).toISOString().slice(0,10),today=date(now);
  const teamDir=teamDirectory(list.filter(r=>path.posix.basename(r.file)==='ROSTER.md').map(r=>path.posix.dirname(r.file)));
  const bundle=new Set(load.roles.filter(r=>r.open).flatMap(r=>r.bundle)),auto=new Set(load.autoFiles),code=new Set(fixed);
  const names=Map.groupBy(list,r=>path.posix.basename(r.file).toLowerCase());
  const pending=!load.ready;
  for (const row of list) {
    const log=rulefmt.ops.some(ops=>row.file.startsWith(ops+'/log/')),decision=row.kind==='결정 기록';
    let closedBy=null;
    if (log || decision) {
      const lines=(await body(row.file)).split(/\r?\n/),h=lines.findIndex(l=>/^#\s/.test(l));
      if (h>=0 && lines.slice(h+1,h+6).some(l=>/^\s*(?:[-*+]\s+|\d+[.)]\s+)?닫힘/.test(l))) closedBy='line';
      else if (row.mtime && (log?date(Date.parse(row.mtime))<today:date(Date.parse(row.mtime)).slice(0,7)<today.slice(0,7))) closedBy='mtime';
    }
    const f=load.files[row.file],why=[];
    if (bundle.has(row.file)) why.push('bundle');
    if (!pending && f?.seedReads) why.push('read');
    if (auto.has(row.file)) why.push('cwd');
    let tier=why.length?'loaded':null;
    if (!tier && code.has(row.file)) {tier='code';why.push('code');}
    if (!tier && /^(AGENTS|CLAUDE)\.md$/i.test(path.posix.basename(row.file))) tier='auto';
    const keep=(rulefmt.usage.keep ?? []).find(p=>path.posix.matchesGlob(row.file,p));
    use[row.file]={tier,why,from:null,reads14:pending?null:f?.reads14 ?? 0,readsCodex14:pending || !load.codexKnown?null:f?.readsCodex14 ?? 0,
      closed:!!closedBy,closedBy,candidate:false,headless:false,keep:keep?{why:'glob',from:keep}:null,pending};
  }
  // A move notice can still be needed by a document outside the startup bundle.
  const moved=new Map(list.filter(r=>r.moved).map(r=>[r.file.toLowerCase(),r]));
  const unreferenced=new Set(moved.values());
  for (const file of code) unreferenced.delete(moved.get(file.toLowerCase()));
  function targets(file,text) {
    const found=new Set();
    for (const raw of references(text)) {
      if (!/\.md$/i.test(raw)) continue;
      const ref=raw.replaceAll('\\','/'),rooted=/^workspace\//i.test(ref);
      if (ref.startsWith('~') || nonLocal(ref,reader.localDrives)) continue;
      const choices=rooted || path.isAbsolute(ref)?[ref.replace(/^workspace\//i,'')]:[
        path.posix.join(path.posix.dirname(file),ref),path.posix.join(teamDir(file),ref),ref];
      let row=choices.map(p=>{
        const rel=reader.relative(p);
        return rows.get(rel) ?? moved.get(rel?.toLowerCase());
      }).find(Boolean);
      if (!row && !ref.includes('/')) {
        const matches=names.get(ref.toLowerCase());
        if (matches?.length===1) row=matches[0];
      }
      if (row?.moved && row.file!==file) unreferenced.delete(row);
      if (row?.kind==='종류 모름' && !ref.includes('/') && names.get(ref.toLowerCase())?.length!==1) continue;
      if (row) found.add(row);
    }
    return found;
  }
  for (const row of list.filter(r=>use[r.file].tier==='loaded' && r.kind!=='종류 모름' && r.kind!=='결정 기록' && !use[r.file].closed)) {
    for (const target of targets(row.file,await body(row.file))) {
      const u=use[target.file];
      if (u.tier && u.tier!=='pointed') continue;
      u.tier='pointed';u.from??=row.file;
      if (!u.why.includes('pointer')) u.why.push('pointer');
      if (target.kind==='종류 모름' && row.head && !target.head) u.headless=true;
    }
  }
  const guards=await indexFiles(reader,rulefmt.usage.indexes ?? [],list,rulefmt.ops);
  for (const [file,u] of Object.entries(use)) if (u.closed || ['loaded','pointed','code'].includes(u.tier)) guards.add(file);
  for (const file of guards) for (const target of targets(file,await body(file))) {
    if (target.kind==='종류 모름') use[target.file].keep??={why:'가리킴',from:file};
  }
  for (const {file} of list) {
    if (!unreferenced.size) break;
    if (!guards.has(file)) {
      targets(file,await body(file));
      docs.delete(file);
    }
  }
  for (const row of unreferenced) use[row.file].deleteReason='참조 0 · 지움 후보';
  for (const row of list) {
    const u=use[row.file];
    const eligible=row.kind==='종류 모름'?!u.keep:['팀 규칙','역할 카드','절차','상태판'].includes(row.kind);
    u.candidate=!pending && !u.tier && !u.closed && !row.stub && !row.moved && eligible &&
      !rulefmt.notify.paused.includes(row.team) && now-Date.parse(row.mtime)>rulefmt.usage.graceDays*day;
  }
  return use;
}

// Claude imports and files above the team's working folder can be outside
// the rule scan. Include those bytes in the per-window total as well.
export async function autoSizes(reader,report) {
  const sizes=new Map(report.list.map(r=>[r.file,r.kib]));
  for (const role of report.load?.roles ?? []) for (const file of role.auto ?? []) {
    if (!sizes.has(file)) sizes.set(file,((await reader.inspect(file))?.info.size ?? 0)/1024);
  }
  return sizes;
}

export function applyUsage(report,use,rulefmt,sizes=new Map(report.list.map(r=>[r.file,r.kib]))) {
  const roles=(report.load?.roles ?? []).filter(r=>r.open),bundle=new Set(roles.flatMap(r=>r.bundle));
  const paused=new Set(rulefmt.notify.paused),closedChecks=new Set(['head-missing','head-field','old-place']);
  const keepSize=(file,check)=>check!=='size-warn' && (check!=='size-cap' || bundle.has(file) && !use[file]?.closed);
  const skip=(team,file,check)=>paused.has(team)?'paused':use[file]?.closed && closedChecks.has(check)?'closed':null;
  const caps=(report.load?.roles ?? []).filter(r=>r.open || r.provider==='Gemini' && r.standby);
  for (const r of caps) {
    const auto=[...new Set(r.auto)].reduce((sum,f)=>sum+(sizes.get(f) ?? 0),0);
    for (const [check,label,kib,cap] of [['auto-cap','자동 실림',auto,32],['bundle-cap','시작 묶음',r.bundleKiB,rulefmt.bundleKiB]]) {
      if (!(kib>cap)) continue;
      const file=r.cardFile ?? r.boardFile ?? 'AGENTS.md',row=report.list.find(f=>f.file===file);
      report.findings.push({team:r.team,file,kind:row?.kind,check,level:'info',
        detail:r.role+' '+label+' '+kib.toFixed(1)+' KiB / '+cap+' KiB',note:''});
      if (row && !row.checks.includes(check)) row.checks.push(check);
    }
  }
  report.bundleKiB=rulefmt.bundleKiB;
  report.warnRatio=rulefmt.warnRatio;
  report.counts={};
  report.skipped={paused:0,closed:0};
  report.findings=report.findings.filter(({team,file,check})=>{
    if (!keepSize(file,check)) return false;
    const reason=skip(team,file,check);
    if (reason) report.skipped[reason]++;
    return !reason;
  });
  for (const f of report.findings) report.counts[f.check]=(report.counts[f.check] ?? 0)+1;
  for (const row of report.list) {
    row.use=use[row.file];
    row.sizeLabel=row.cap!=null && row.kib>row.cap && !bundle.has(row.file)?'상한 넘음':
      row.cap!=null && row.kib>=row.cap*rulefmt.warnRatio?'주의':null;
    row.checks=row.checks.filter(check=>keepSize(row.file,check) && !skip(row.team,row.file,check));
  }
}
