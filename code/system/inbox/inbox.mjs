import { closeSync, fstatSync, openSync, readSync, writeFileSync } from 'node:fs';
import { lstat, open, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const minute = 60_000;
// JS \b only knows ASCII word characters. Match a boundary after a Korean heading.
const actionHeading=/^\[(?:시스템 규칙|요청|반송|\d+차 반송|앞 반송|막힘|질문|검토 요청|콘솔 요청|안건 청함|사용자 지시|사용자 결정)(?![\p{L}\p{N}_])/u;
export const here = path.dirname(fileURLToPath(import.meta.url));
const system = path.dirname(here), workspace = path.dirname(system);
export const safeRole = role => role.replace(/[\\/:*?"<>|\s]+/g, '_');

function rows(text, width, unquote = false) {
  return text.split(/\r?\n/).filter(l => l.startsWith('|') && !/^\|\s*-/.test(l))
    .map(l => l.split('|').slice(1,-1).map(c => unquote ? c.trim().replaceAll('\x60','') : c.trim())).filter(c => c.length === width);
}

async function ordinaryText(file) {
  if (!(await lstat(file)).isFile()) throw Error('일반 파일 필요');
  return readFile(file,'utf8');
}

async function loadAliases() {
  const name=s=>typeof s==='string' && /^[a-z0-9_-]+$/i.test(s);
  const words=a=>Array.isArray(a) && a.every(s=>typeof s==='string' && !!s.trim());
  try {
    const data=JSON.parse(await ordinaryText(path.join(here,'aliases.json')));
    if (!name(data?.defaultTeam) || !words(data.actionHeadings) || !Array.isArray(data.rules) ||
        !data.rules.every(r=>name(r?.title) && (r.team===undefined || name(r.team)) &&
          (r.sub===undefined || r.sub==='' || name(r.sub)) &&
          (r.names===undefined ? name(r.matchSub) && name(r.matchTitle) : words(r.names)))) throw Error();
    return data;
  } catch (e) {
    if (e.code!=='ENOENT') console.error('aliases.json 확인 필요 · 별칭 없이 진행합니다.');
    return {rules:[],actionHeadings:[]};
  }
}
const settings=await loadAliases();
const isAction=text=>actionHeading.test(text) || settings.actionHeadings.some(s=>
  text.startsWith('['+s) && !/^[\p{L}\p{N}_]/u.test(text.slice(1+s.length)));

async function teamRoster(ref) {
  const parts = ref.split(/[\\/]/);
  if (parts.length < 2 || parts.at(-1) !== 'ROSTER.md' ||
      parts.some(p => !p || p.startsWith('.') || /[:*?"<>|]/.test(p) || /^(?:_secrets|keys)$/i.test(p))) return '';
  let dir = workspace;
  for (const part of parts.slice(0,-1)) {
    dir = path.join(dir,part);
    if (!(await lstat(dir)).isDirectory()) return '';
  }
  return ordinaryText(path.join(dir,'ROSTER.md'));
}

async function roleNames() {
  const text = await ordinaryText(path.join(system,'ROLES.md'));
  const table = section => text.split(new RegExp('^## '+section+'\\.','m'))[1]?.split(/^## /m)[0] || '';
  const teams = new Map(), aliases = new Map(), standalone = new Map();
  const lower = s => s.toLowerCase();
  const current = rows(table(2),4,true);
  if (current.length) {
    for (const [,name,abbr] of current.slice(1)) {
      for (const t of [abbr,name]) teams.set(lower(t),abbr);
    }
    for (const [name,cell] of rows(table(7),2,true).slice(1)) {
      const team = teams.get(lower(name));
      for (const term of [name,...cell.split(',').map(s => s.trim())]) {
        if (team) teams.set(lower(term),team);
        else if (name.includes('-')) standalone.set(lower(term),name);
        else aliases.set(lower(term),name);
      }
    }
  } else {
    // Starter tables are identified by their first two headers, independent of section numbers.
    const lines = text.split(/\r?\n/).map(line => line.startsWith('|')
      ? line.split('|').slice(1,3).map(c => c.trim().replaceAll('\x60','')) : []);
    function namedTable(first,second) {
      const index = lines.findIndex(([a,b]) => a===first && b===second);
      if (index<0 || lines[index+1]?.length!==2 || !lines[index+1].every(c => /^:?-+:?$/.test(c))) return [];
      const result = [];
      for (const row of lines.slice(index+2)) {
        if (!row.length) break;
        if (row[0] && row[1]) result.push(row);
      }
      return result;
    }
    for (const [abbr,folder] of namedTable('약칭','폴더')) {
      for (const t of [abbr,folder]) teams.set(lower(t),abbr);
    }
    for (const [title] of namedTable('직책','하는 일')) aliases.set(lower(title),title);
  }
  return {teams,aliases,standalone};
}

function parseRole(raw, names, defaultTeam) {
  let rest = raw.trim().toLowerCase(), team = defaultTeam, sub = '';
  rest = (names.standalone.get(rest) ?? rest).toLowerCase();
  const teams=new Map(names.teams);
  if (defaultTeam) teams.set(defaultTeam.toLowerCase(),defaultTeam);
  for (const [prefix,abbr] of [...teams].sort((a,b) => b[0].length-a[0].length)) {
    if (rest.startsWith(prefix+'-') || rest.startsWith(prefix+' ')) {
      team = abbr; rest = rest.slice(prefix.length+1).trim(); break;
    }
  }
  const paren = /^(.+?)\s*\(([^()]+)\)$/.exec(rest);
  if (paren) { rest = paren[1].trim(); sub = paren[2].trim(); }
  const title=names.aliases.get(rest);
  const rule=settings.rules.find(r=>r.names ? r.names.includes(rest) : r.matchSub===sub && r.matchTitle===title);
  if (rule) return {team:rule.team ?? team ?? settings.defaultTeam,sub:rule.sub ?? sub,title:rule.title};
  if (title) return {team,sub,title};
  for (const [alias,title] of [...names.aliases].sort((a,b) => b[0].length-a[0].length)) {
    if (rest.endsWith('-'+alias) || rest.endsWith(' '+alias)) return {team,sub:rest.slice(0,-alias.length-1).trim(),title};
  }
  return {team,sub,title:rest};
}

export async function claudeRoles() {
  const names = await roleNames(), index = await ordinaryText(path.join(system,'ROSTER.md')), roles = [], others = [];
  function member(task,raw,name,kind,id,status) {
    if (!['Claude','Codex','Gemini'].includes(kind)) return;
    const parts = parseRole(raw,names,names.teams.get(task.toLowerCase()) ?? (task==='agent-console'?settings.defaultTeam:task));
    if (task==='agent-console' && !parts.sub && ['manager','developer'].includes(parts.title)) parts.sub='console';
    const role = [parts.team,parts.sub,parts.title].filter(Boolean).join('-');
    if (kind !== 'Claude') return others.push({role,raw,kind,...parts});
    if (status !== '진행 중' || !/^[0-9a-f]{8}/i.test(id)) return;
    roles.push({role,raw,name,id:id.toLowerCase(),...parts});
  }
  for (const [task,role,name,kind,find,id,,status] of rows(index,8)) {
    member(task,role,name,kind,id,status);
    const ref = kind==='명부' && /`([^`]+ROSTER\.md)`/.exec(find);
    if (!ref) continue;
    let contents;
    try { contents=await teamRoster(ref[1]); } catch { continue; }
    for (const [raw,n,k,i,,s] of rows(contents,6)) member(task,raw,n,k,i,s);
  }
  return {roles,names,others};
}

function recipient(raw,{roles,names,others}) {
  const {team,sub,title} = parseRole(raw,names);
  const exact = roles.filter(r => r.role.toLowerCase()===raw.toLowerCase());
  const matches = exact.length ? exact : roles.filter(r => (!team || r.team===team) && (!sub || r.sub===sub) && r.title===title);
  if (!matches.length) {
    const other=others.find(r=>r.raw.toLowerCase()===raw.toLowerCase());
    if (other) throw Error(other.raw+'은 명부 종류 '+other.kind+'라 인박스로 받을 수 없습니다. Codex는 팀 지시 길(order·작업 파일)로, Gemini는 요청 파일과 사용자 붙임으로 보내세요(system/rules/messaging.md 1절).');
  }
  if (matches.length!==1) throw Error('받을 역할을 하나 지정하세요. 받을 수 있는 역할: '+roles.map(r=>r.role).join(', '));
  return matches[0];
}

function canSend(from,{roles,others,names}) {
  const key=from.trim().toLowerCase(), all=[...roles,...others];
  const exact=all.filter(r=>[r.role,r.raw].some(s=>s.toLowerCase()===key));
  const {team,sub,title}=parseRole(key,names);
  const hits=exact.length ? exact : all.filter(r=>(!team || team===r.team) && (!sub || sub===r.sub) && title===r.title);
  return hits.length===1 && roles.includes(hits[0]);
}

async function presence() {
  try {
    const {inboxPresence}=await import('../agent-console/lib/sources.mjs');
    return await inboxPresence();
  } catch { return ()=>null; }
}

async function paused(team,names) {
  try {
    const {configureDaily}=await import('../agent-console/lib/daily-reports.mjs');
    const {pausePeriods}=JSON.parse(await ordinaryText(path.join(system,'agent-console','config.json')));
    const cfg={issues:{},pausedTeams:[],pausePeriods};
    configureDaily(cfg);
    return cfg.pausedTeams.some(folder=>(names.teams.get(folder.toLowerCase()) ?? folder)===team);
  } catch { return false; }
}

function files(role) {
  const stem = path.join(here,safeRole(role));
  return {items:stem+'.jsonl',receipts:stem+'.delivered.jsonl',nudges:stem+'.nudged.jsonl'};
}

async function records(file,deadline,valid=row=>typeof row?.id==='string' && row.id) {
  let handle;
  try {
    if (!(await lstat(file)).isFile()) throw Error('일반 파일 필요');
    handle=await open(file,'r');
  } catch(e) { if (e.code==='ENOENT') return []; throw e; }
  const result=[];
  try {
    for await (const line of handle.readLines()) {
      if (deadline && Date.now()>=deadline) throw Error('hook 시간 초과');
      try {
        const row=JSON.parse(line);
        if (valid(row)) result.push(row);
      } catch { /* skip damaged lines */ }
    }
  } finally { await handle.close(); }
  return result;
}

async function pending(role,deadline) {
  const paths=files(role);
  const entries=await records(paths.items,deadline);
  const receipts=entries.length ? await records(paths.receipts,deadline) : [];
  const seen=new Set(receipts.map(r=>r.id));
  const items=entries.filter(r=>r.to===role && typeof r.text==='string' && !r.delivered && !seen.has(r.id));
  return {items,receipts,entries};
}

function nudges(role,deadline) {
  return records(files(role).nudges,deadline,row=>typeof row?.nudge==='string' && /^[0-9a-f]{8}$/.test(row.nudge) &&
    Number.isFinite(Date.parse(row.at)) && Array.isArray(row.ids));
}

// Calendar days in Korea, grouped by arrival. Count completed deliveries too.
function actionStatus(role,{items,entries,receipts},now) {
  const action=items.filter(x=>x.hold===false).map(({at,from})=>({at,from}));
  const {oldest_at}=summary(action,now);
  const delivered=new Map(receipts.map(r=>[r.id,Date.parse(r.delivered_at)]));
  const day=86400000, offset=9*3600000;
  const today=Math.floor((now+offset)/day)*day-offset;
  const score=since=>{
    let total=0,count=0;
    for (const row of entries) {
      if (row.to!==role || row.hold!==false || row.live_at_add!==true) continue;
      const at=Date.parse(row.at);
      if (!(at>=since && at<=now)) continue;
      const end=delivered.get(row.id) ?? now;
      total++;
      if (end-at>10*minute) count++;
    }
    return {count,total,ratio:total ? count/total : null};
  };
  return {action_unread:action.length,action_oldest_at:oldest_at,
    action_oldest_from:action.find(x=>x.at===oldest_at)?.from ?? null,action_pending:action,
    live_actionable_gt10m:{today:score(today),last7d:score(today-6*day)}};
}

// SQLite owns only the process lock. The item and receipt JSONL files remain append-only.
async function exclusive(timeout, fn) {
  const db = new DatabaseSync(path.join(here,'.inbox-lock.sqlite'),{timeout});
  try { db.exec('BEGIN IMMEDIATE'); return await fn(); }
  finally { db.close(); }
}

function appendLines(file,lines) {
  const fd=openSync(file,'a+');
  try {
    const size=fstatSync(fd).size, last=Buffer.alloc(1);
    if (size) readSync(fd,last,0,1,size-1);
    const prefix=size && last[0]!==10 ? '\n' : '';
    writeFileSync(fd,prefix+lines.map(row=>JSON.stringify(row)).join('\n')+'\n');
  } finally { closeSync(fd); }
}

function body(items) {
  return items.map(x=>'- '+x.at+' '+x.from+': '+x.text+(x.ref?' ('+x.ref+')':'')).join('\n');
}
function summary(items,now) {
  const oldest=items.reduce((earliest,item)=>earliest===null || item.at<earliest ? item.at : earliest,null);
  return {unread:items.length, oldest_at:oldest, oldest_minutes:oldest ? Math.max(0,Math.floor((now-Date.parse(oldest))/minute)) : null};
}

function lockWait(deadline) {
  return Math.min(120,deadline-Date.now()-50);
}

async function reportReminder(matches,deadline,print) {
  if (!matches.length || lockWait(deadline)<=0) return;
  const file=path.join(here,'report-time.json');
  const info=await lstat(file);
  if (!info.isFile() || info.size>8192) return;
  const {roles,weekdays,time,text}=JSON.parse((await readFile(file,'utf8')).replace(/^\uFEFF/,''));
  if (!Array.isArray(roles) || !roles.every(r=>typeof r==='string' && /^[-\w]+$/.test(r)) ||
      !Array.isArray(weekdays) || !weekdays.every(n=>Number.isInteger(n) && n>=1 && n<=7) ||
      typeof time!=='string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) ||
      typeof text!=='string' || !text.trim() || /[\r\n\u2028\u2029]/.test(text)) return;
  const targets=matches.filter(r=>roles.includes(r.role));
  if (targets.length!==1) return;
  const {role}=targets[0];
  const kst=()=>new Date(Date.now()+9*3600000);
  const now=kst(), iso=now.toISOString(), day=iso.slice(0,10);
  if (!weekdays.includes(now.getUTCDay() || 7) || iso.slice(11,16)<time) return;
  const wait=lockWait(deadline);
  if (wait<=0) return;
  await exclusive(wait,async()=>{
    const log=path.join(here,'report-time.log');
    if (Date.now()>=deadline) return;
    const seen=await records(log,deadline,row=>row?.role===role && row.day===day);
    if (seen.length || kst().toISOString().slice(0,10)!==day || Date.now()+10>=deadline) return;
    print(text+'\n');
    if (Date.now()<deadline) appendLines(log,[{role,day}]);
  });
}

export async function hookDelivery(sid,deadline,print,prompt='',event,report=true) {
  const {roles}=await claudeRoles();
  const matches=roles.filter(r=>sid.startsWith(r.id));
  for (const hit of matches) {
    if (Date.now()>=deadline) return;
    const file=await lstat(files(hit.role).items).catch(e=>{ if (e.code!=='ENOENT') throw e; });
    if (!file?.isFile()) continue;
    const wait=lockWait(deadline);
    if (wait<=0) return;
    const sent=await exclusive(wait,async()=>{
      if (Date.now()>=deadline) return false;
      const {items}=await pending(hit.role,deadline);
      if (!items.length) return false;
      const markers=new Set(Array.from(prompt.matchAll(/\[인박스 묶음 ([0-9a-f]{8})\]/g),m=>m[1]));
      const sentIds=new Map();
      if (markers.size) {
        for (const record of await nudges(hit.role,deadline)) {
          if (markers.has(record.nudge)) for (const id of record.ids) sentIds.set(id,record.nudge);
        }
      }
      const received=items.filter(item=>sentIds.has(item.id));
      const remaining=items.filter(item=>!sentIds.has(item.id));
      const shown=remaining.slice(0,event==='SessionStart'?20:10), more=remaining.length-shown.length;
      if (Date.now()>=deadline) return false;
      if (shown.length) {
        const message='[인박스] '+hit.role+' 앞으로 온 알림 '+shown.length+'건'+
          (more?' (남은 '+more+'건은 다음 턴)':'')+'\n'+body(shown)+'\n';
        if (Date.now()>=deadline) return false;
        print(message);
      }
      const delivered_at=new Date().toISOString(), delivered_to=sid.slice(0,8);
      const receipts=[...received,...shown].map(({id})=>({id,delivered_at,delivered_to,
        via:sentIds.has(id)?'send':'hook',nudge:sentIds.get(id)}));
      if (Date.now()>=deadline) return false;
      appendLines(files(hit.role).receipts,receipts);
      return true;
    });
    if (sent) break;
  }
  // Keep the reminder outside the delivery lock and after its receipts.
  const user=event==='UserPromptSubmit' && prompt.trim() &&
    !/^\s*<cross-session-message(?:\s|>)/i.test(prompt) && !/\[인박스 묶음 [0-9a-f]{8}\]/i.test(prompt);
  if (report && (event==='SessionStart' || user)) await reportReminder(matches,deadline,print);
}

// Only the named receiver's matching direct result may be acknowledged.
// Recheck under the same lock as add and hook, in case the hook won the race.
export async function inboxResult(to,ref,from) {
  const hit=recipient(to,await claudeRoles()), paths=files(hit.role);
  const key=value=>path.resolve(workspace,value.replaceAll('\\','/'));
  const expected=key(ref);
  const match=x=>x.hold===false && x.from===from && typeof x.ref==='string' &&
    path.relative(expected,key(x.ref))==='';
  let previous;
  return async deadline=>{
    const info=await lstat(paths.items).catch(e=>{if(e.code!=='ENOENT')throw e;});
    if (!info?.isFile() || info.size===previous) return false;
    const {items}=await pending(hit.role);
    if (!items.some(match)) { previous=info.size; return false; }
    const wait=Math.min(1000,Math.floor(deadline-performance.now()));
    if (wait<=0) return false;
    return exclusive(wait,async()=>{
      const item=(await pending(hit.role)).items.find(match);
      if (!item || performance.now()>=deadline) return false;
      appendLines(paths.receipts,[{id:item.id,delivered_at:new Date().toISOString(),
        delivered_to:hit.id.slice(0,8),via:'wait-neon'}]);
      return true;
    });
  };
}

async function main([cmd,...args]) {
  const registry=await claudeRoles();
  if (cmd==='status') {
    const {values}=parseArgs({args,options:{json:{type:'boolean'}}});
    const live=values.json && process.env.INBOX_SKIP_PRESENCE!=='1' ? await presence() : ()=>null;
    const now=Date.now(), result=[];
    for (const {role,id} of registry.roles) {
      const data=await pending(role);
      result.push({role,id,...summary(data.items,now),live:live(id),...actionStatus(role,data,now)});
    }
    console.log(values.json ? JSON.stringify(result) : result.map(r=>r.role+' unread='+r.unread+' oldest='+(r.oldest_minutes===null?'—':r.oldest_minutes+'m')).join('\n'));
    return;
  }
  if (cmd!=='add') throw Error('inbox.mjs add --to 역할 --from 역할 --text 한줄 [--ref 경로] [--hold] | status [--json]');
  const {values}=parseArgs({args,options:{...Object.fromEntries(['to','from','text','ref'].map(k=>[k,{type:'string'}])),hold:{type:'boolean'}}});
  const hit=recipient(values.to?.trim() || '',registry);
  if (!values.from?.trim() || !values.text?.trim() || Object.values(values).some(v=>/[\r\n]/.test(v))) throw Error('--from, --text에는 한 줄을 입력하세요.');
  const live=(await presence())(hit.id) ?? null, hold=!!values.hold;
  const actionHold=hold && isAction(values.text.trimStart());
  const resting=(live===null || (live===true && actionHold)) && await paused(hit.team,registry.names);
  if (live===true && (actionHold && !resting || !hold && canSend(values.from,registry)))
    throw Error('SendMessage로 보내라(messaging.md 1절)');
  const output=await exclusive(5000,async()=>{
    const now=Date.now(), item={id:randomUUID(),at:new Date(now).toISOString(),from:values.from,to:hit.role,
      text:values.text,ref:values.ref ?? null,hold,live_at_add:live,delivered:false};
    const {items}=await pending(hit.role);
    appendLines(files(hit.role).items,[item]);
    items.push(item);
    const {unread,oldest_minutes}=summary(items,now);
    return 'QUEUED unread='+unread+' oldest='+oldest_minutes+'m';
  });
  console.log(output);
  if (live===null && !resting) console.log('presence=unknown (창이 열려 있으면 SendMessage로 보내세요)');
}

if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try { await main(process.argv.slice(2)); }
  catch(e) { console.error(e.message); process.exitCode=2; }
}
