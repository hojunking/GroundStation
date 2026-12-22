import {systemFolder} from './teams.mjs';
import {acquire} from './file-lock.mjs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {readdir,readFile,writeFile,rename,rm} from 'node:fs/promises';
import {teamOf,wasStatusBoard} from './rulefmt.mjs';

export const inArchive=file=>/(?:^|\/)archive\//i.test(file);

const norm=s=>s.replaceAll('\\','/').replace(/^\s*(?:[-*+]|\d+\.|#+|>)\s*/,'').replace(/\*\*|\x60/g,'').replace(/\s+/g,' ').trim();
const tokens=s=>new Set(s.toLowerCase().match(/[\p{L}\p{N}_.\-/§]+/gu) || []);
const counts=()=>({same:0,renamed:0,near:0,'near-diff':0,rewritten:0,gone:0});

async function entries(reader,dir) {
  const local=await reader.inspect(dir);
  return local?.info.isDirectory()?readdir(local.file,{withFileTypes:true}):[];
}
async function markdown(reader,dir,depth=0) {
  const files=[];
  for (const e of await entries(reader,dir)) {
    const child=path.posix.join(dir,e.name);
    if (!reader.relative(child) || e.isSymbolicLink()) continue;
    if (e.isFile() && /\.md$/i.test(e.name)) files.push(child);
    if (e.isDirectory() && depth>0) files.push(...await markdown(reader,child,depth-1));
  }
  return files.sort();
}
function substitutions(moves,aliases,teams=[]) {
  const pairs=[...aliases];
  const short=p=>{
    const team=teams.find(t=>t.subfolders?.length && p.startsWith(t.folder+'/'));
    if(!team)return p;
    const rel=p.slice(team.folder.length+1),sub=team.subfolders.find(s=>rel.startsWith(s+'/'));
    return sub?rel.slice(sub.length+1):rel;
  };
  for (const [old,next] of moves) {
    const from=old.replace(/ \(.*\)$/,'').trim(),to=next.split(',')[0].trim();
    pairs.push([from,to],[short(from),short(to)]);
    const base=path.posix.basename(from),dest=path.posix.basename(to);
    if (base!==dest && /\.md$/i.test(base)) pairs.push([base,dest]);
  }
  return pairs.filter(([from,to])=>from && from!==to).sort((a,b)=>b[0].length-a[0].length);
}
function essentials(text) {
  const collect=re=>[...new Set(Array.from(text.matchAll(re),m=>(m[1] ?? m[0]).trim()))];
  return {
    numbers:collect(/\d+(?:[.,:]\d+)*/g),
    paths:[...new Set([...collect(/\x60([^\x60\r\n]+)\x60/g).filter(s=>/[\\/]|\.\w+\b/.test(s)),
      ...collect(/[\w.-]+[\\/][\w./\\-]+|\b[\w-]+\.(?:md|mjs|js|json|py|sh|ps1|tsv|toml|ya?ml|txt|csv)\b/gi)])],
    decisions:collect(/\b[A-Z]{1,2}-\d{2,}\b/g),
    negations:collect(/않|못|금지|없|아니|절대|말고|말 것|말라|(?:^|\s)(안)(?= )|\b(?:must not|never|not|no|don't|without)\b/gi).map(s=>s.toLowerCase())};
}
function missingDetails(old,nearby) {
  const from=essentials(old),to=essentials(nearby);
  return Object.fromEntries(Object.entries(from).map(([k,values])=>[k,values.filter(v=>!to[k].includes(v))]));
}
export const reportedCount=c=>c.rewritten+c.gone+c['near-diff'];
export async function readClosed(file) {
  if (!file) return {};
  try {return JSON.parse(await readFile(file,'utf8'));} catch(e) {if (e.code==='ENOENT') return {};throw e;}
}
export async function closeLost(file,sets,roles,id,by,note='',now=Date.now()) {
  if (!sets.some(s=>s.id===id)) throw Error('목록에 없는 묶음');
  if (!roles.includes(by)) throw Error('명부에 없는 역할');
  return (await recordClosures(file,[id],by,note,now))[id];
}
export const expiredLost=(set,settings,now)=>now-Date.parse(set.createdAt)>=(settings?.autoCloseDays ?? 7)*86400000;
export async function closeExpired(file,sets,settings,now) {
  const due=sets.filter(s=>!s.closed && reportedCount(s.counts)>0 && expiredLost(s,settings,now));
  if (!due.length) return;
  const note='묶음 생성 후 '+(settings.autoCloseDays ?? 7)+'일 경과';
  const records=await recordClosures(file,due.map(s=>s.id),'자동',note,now);
  for (const s of due) s.closed=records[s.id];
}
async function recordClosures(file,ids,by,note,now) {
  // Serialize the read/modify/rename so concurrent commands cannot overwrite another closure.
  const lock=file+'.lock',temp=file+'.'+randomUUID()+'.tmp';
  const handle=await acquire(lock);
  try {
    const previous=await readClosed(file);
    const fresh=ids.filter(id=>!Object.hasOwn(previous,id));
    if (fresh.length) {
      for (const id of fresh) previous[id]={at:new Date(now).toISOString(),by,note};
      await writeFile(temp,JSON.stringify(previous)+'\n',{flag:'wx'}); await rename(temp,file);
    }
    return previous;
  } finally {await handle.close();await rm(temp,{force:true});}
}

async function liveIndex(reader,files,archiveDirs) {
  const lines=[],words=new Map(),exact=new Set(),source=new Map();
  for (const file of files) {
    const doc=await reader.read(file,Infinity);
    if (!doc) continue;
    const physical=doc.text.split(/\r?\n/);
    source.set(file,physical);
    for (const [i,text] of physical.entries()) {
      const n=norm(text);
      if (n.length<8) continue;
      const id=lines.length,t=tokens(n);
      lines.push({n,t,file,line:i+1,text:text.slice(0,200)});exact.add(n);
      for (const w of t) {
        if (!words.has(w)) words.set(w,[]);
        const hits=words.get(w);
        if (hits && hits.push(id)>800) words.set(w,null);
      }
    }
  }
  // An archived copy proves an exact move. It must never win a fuzzy
  // match against a live instruction whose numbers or prohibitions changed.
  for (const dir of archiveDirs) for (const file of await markdown(reader,dir,Infinity)) {
    const doc=await reader.read(file,Infinity);
    if (doc) for (const line of doc.text.split(/\r?\n/)) exact.add(norm(line));
  }
  const joined=lines.map(l=>l.n).join('\n');
  return {
    has(n) {
      if (exact.has(n)) return true;
      for (let i=joined.indexOf(n);i>=0;i=joined.indexOf(n,i+1)) {
        const word=c=>c!=null && /[\p{L}\p{N}_]/u.test(c);
        if (!(word(joined[i-1]) && word(n[0])) && !(word(n.at(-1)) && word(joined[i+n.length]))) return true;
      }
      return false;
    },
    nearby(hit) {return hit?source.get(hit.file).slice(Math.max(0,hit.line-3),hit.line+2).join('\n').replaceAll('\\','/') : '';},
    best(n) {
      const t=tokens(n),scores=new Map();
      for (const w of t) for (const id of words.get(w) ?? []) scores.set(id,(scores.get(id) ?? 0)+1);
      let score=0,closest=lines[0];
      for (const [id,hits] of scores) {
        const candidate=lines[id],dice=2*hits/(t.size+candidate.t.size);
        if (dice>score) {score=dice;closest=candidate;}
      }
      return {score,closest:closest?{file:closest.file,line:closest.line,text:closest.text}:null};
    }
  };
}

async function archives(reader,rulefmt) {
  const since=Date.parse(rulefmt.lost.since+'T00:00:00+09:00'),sets=[];
  for (const ops of rulefmt.ops) for (const entry of await entries(reader,ops+'/archive')) {
    if (!entry.isDirectory() || !/^.+-pre-.+/.test(entry.name)) continue;
    const dir=ops+'/archive/'+entry.name,local=await reader.inspect(dir);
    const created=local && (local.info.birthtimeMs || local.info.mtimeMs);
    if (created!=null && created>=since) sets.push({id:dir,dir,source:'archive',team:teamOf(dir,rulefmt.common,rulefmt.teams),createdAt:new Date(created).toISOString()});
  }
  return sets;
}
export async function archiveCoverage(reader,rulefmt,cache) {
  const matches=new Map();
  for (const set of await archives(reader,rulefmt)) for (const file of await markdown(reader,set.dir,2)) {
    const local=await reader.inspect(file);
    if (!local?.info.isFile()) continue;
    const version=local.info.mtimeMs+'/'+local.info.size;
    let item=cache.get(file);
    if (item?.version!==version) {
      item={version,hash:createHash('sha256').update(await readFile(local.file)).digest('hex')};cache.set(file,item);
    }
    const key=set.team+':'+item.hash;
    if (!matches.has(key)) matches.set(key,set.dir);
  }
  return matches;
}

function compareFile(index,text,file,set,subs,settings,result) {
  const total=counts();
  for (const [i,rawLine] of text.split(/\r?\n/).entries()) {
    const n=norm(rawLine);
    if (n.length<settings.minChars || /^\|?\s*-{3}/.test(n)) continue;
    let kind='same';
    if (!index.has(n)) {
      let fixed=n;
      for (const [a,b] of subs) fixed=fixed.replaceAll(a,()=>b);
      kind='renamed';
      if (!index.has(fixed)) {
        const {score,closest}=index.best(fixed);
        kind=score>=settings.near?'near':score>=settings.rewritten?'rewritten':'gone';
        const show=!set.closed && result.lines.length<settings.maxLines;
        let missing;
        if (kind==='near' || show) {
          let raw=rawLine.replaceAll('\\','/');
          for (const [a,b] of subs) raw=raw.replaceAll(a,()=>b);
          missing=missingDetails(raw,index.nearby(closest));
          if (kind==='near' && Object.values(missing).some(v=>v.length)) kind='near-diff';
        }
        if (kind!=='near' && show) {
          const key=createHash('sha256').update(set.id+'\n'+file+'\n'+(i+1)+'\n'+n).digest('hex');
          result.lines.push({key,set:set.id,file,line:i+1,text:rawLine.slice(0,200),kind,score,closest,missing});
        }
      }
    }
    total[kind]++;result.counts[kind]++;
  }
  return total;
}

export async function lostLines({reader,list,rulefmt,moves=new Map(),closed={},history,saveResults=false,archiveMemo,refreshOpen=false,now=Date.now()}) {
  const settings=rulefmt.lost,subs=substitutions(moves,settings.aliases,rulefmt.teams),teams={};
  const teamResult=team=>teams[team]??={sets:[],lines:[],count:0};
  for (const ops of rulefmt.ops) teamResult(teamOf(ops+'/archive',rulefmt.common,rulefmt.teams));
  const kinds=new Map(list.map(r=>[r.file,r.kind]));
  // Keep previously closed manual sets visible, without comparing their contents.
  const sets=[...(await archives(reader,rulefmt)).filter(s=>closed[s.id]),...(history?await history.sets():[])];
  for (const s of sets) teamResult(s.team).sets.push({...s,closed:closed[s.id] ?? null});
  const reports=new Map();
  for (const [team,result] of Object.entries(teams)) {
    if (!result.sets.length) continue;
    const files=new Set([...rulefmt.common,...list.filter(r=>r.team===team).map(r=>r.file)]);
    const opsTeam=['common','agent-console'].includes(team)?systemFolder(rulefmt.teams):team;
    const roots=rulefmt.ops.filter(p=>teamOf(p+'/archive',rulefmt.common,rulefmt.teams)===opsTeam);
    let index;
    async function currentIndex() {
      if (!index) {
        for (const ops of roots)
          for (const dir of ['log','decisions']) for (const f of await markdown(reader,ops+'/'+dir)) files.add(f);
        for (const s of result.sets) for (const f of s.files ?? []) {
          const dest=moves.get(f.file),rel=dest && reader.relative(dest);
          if (rel && /\.md$/i.test(rel)) files.add(rel);
        }
        index=await liveIndex(reader,[...files].filter(f=>!inArchive(f)).sort(),roots.map(p=>p+'/archive'));
      }
      return index;
    }
    for (const set of result.sets) {
      if (set.source==='archive') {set.counts=counts();set.files=[];continue;}
      let report=await history.comparison(set.id);
      // The server starts with an empty memo, even when an old comparison
      // on disk is less than an hour old. Recheck open sets on this first pass.
      const first=archiveMemo && !archiveMemo.has(set.id);
      if (!report || !set.closed && reportedCount(report.counts)>0 && (first || refreshOpen || now-Date.parse(report.at)>=rulefmt.load.memoMinutes*60000)) {
        report={at:new Date(now).toISOString(),counts:counts(),files:[],lines:[]};
        for (const f of set.files) {
          if (inArchive(f.file) || kinds.get(f.file)==='상태판') continue;
          const text=f.coveredBy?null:await history.blob(f.from);
          if (text!=null && wasStatusBoard(f.file,text,rulefmt)) continue;
          const total=text==null?counts():compareFile(await currentIndex(),text,f.file,set,subs,settings,report);
          report.files.push({...f,counts:total});
        }
        if (saveResults) await history.saveComparison(set.id,report);
      }
      if (saveResults) archiveMemo?.set(set.id,true);
      set.dir=null;
      set.counts=report.counts;set.files=report.files;
      reports.set(set.id,report);
    }
  }
  if (saveResults) await history?.closeExpired?.(Object.values(teams).flatMap(r=>r.sets),settings,now);
  for (const result of Object.values(teams)) {
    result.sets=result.sets.filter(s=>s.closed || reportedCount(s.counts)>0)
      .sort((a,b)=>Number(!!a.closed)-Number(!!b.closed) || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
    for (const set of result.sets) {
      const count=reportedCount(set.counts);
      if (!set.closed && count>0) {
        result.count+=count;
        result.lines.push(...reports.get(set.id).lines.slice(0,settings.maxLines-result.lines.length));
      }
    }
  }
  return teams;
}
