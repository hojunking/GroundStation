import {nonLocal,readLocalDrives,validLocalDrives} from './local-path.mjs';
import {configureTeams,byKind,byWork} from './teams.mjs';
import {failures,reason} from './failures.mjs';
import {weekRecorder} from './claude-week-history.mjs';
import {claudeLimitAt} from '../public/provider-usage.mjs';
import {parseTokenRules} from './token-rules.mjs';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lstat, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import { promisify } from 'node:util';
import { cells, digest, entries, fileReader, fileStamp, gated, invalid, json, recentFiles, RecentMap, regular, unreadable } from './files.mjs';
import { parseJobs, parseLead } from './team-lead.mjs';
import { parseOrderRanges, readOrders } from './orders.mjs';
import { parseIndex, watchThreads } from './codex.mjs';
import { watchRosters } from './rosters.mjs';
import {splitModeStore,liveSplitMode,splitModeOptions} from './split-mode.mjs';
import { claudeLive, watchClaudeStatus } from './claude-status.mjs';
import { watchSubagents } from './agent-health.mjs';
import {applyUsage,autoSizes,ruleUsage} from './rule-usage.mjs';
import {ruleHistory} from './rule-history.mjs';
import {configureDaily,dailyReports,dailyDue} from './daily-reports.mjs';
import {lostLines,readClosed} from './rule-lost.mjs';
import {ruleLoad} from './rule-load.mjs';
import {currentMeterFile} from './token-meter.mjs';
import { bundleOptions, checkRules, loadProtectedLine, readRenames, ruleWindows, validateRulefmt, workspaceReader } from './rulefmt.mjs';
import { existsSync } from 'node:fs';
const sweep=new URL('../tools/tmp-sweep.mjs',import.meta.url);
const {AREAS=[],keepReview}=existsSync(sweep)?await import(sweep):{};
import {claudeTranscripts} from './claude-transcripts.mjs';
import { watchClaudeContext } from './claude-context.mjs';
import { readExperiments } from './experiments.mjs';
import { getJson, parseStatus, trackGpuIdle } from './monitor.mjs';

import {verifyDefaults} from './verify-count.mjs';
import {memoryDefaults,pcMemory} from './pc-memory.mjs';
import {withCleanup} from './pc-suggestions.mjs';
import {readUpkeep,scheduledServices} from './upkeep.mjs';
import {workQueueSource} from './work-queue.mjs';
import {readMuted} from './mute.mjs';
import { careDefaults } from './codex-care.mjs';
import { defaultClaudeAnchor } from './token-weeks.mjs';
import {readAgyQuota} from './agy-usage.mjs';

export const root = fileURLToPath(new URL('../', import.meta.url));
const exec = promisify(execFile);
export async function run(exe, args, options = {}) {
  if (!path.isAbsolute(exe)) throw new Error('실행 파일 절대 경로 확인 필요');
  const { stdout } = await exec(exe, args, { cwd: root, shell: false, windowsHide: true,
    timeout: 15000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', ...options });
  return stdout;
}

function checkUsageIntervals(intervalMs) {
  intervalMs.claudeCheck ??= 1800000;
  if(!Number.isSafeInteger(intervalMs.claudeCheck) || intervalMs.claudeCheck<0)
    throw Error('intervalMs.claudeCheck 설정 확인 필요');
  intervalMs.codexCheck ??= 0;
  if(!Number.isSafeInteger(intervalMs.codexCheck) || intervalMs.codexCheck<0)
    throw Error('intervalMs.codexCheck 설정 확인 필요');
  intervalMs.agyUsage ??= 0;
  if(!Number.isSafeInteger(intervalMs.agyUsage) || intervalMs.agyUsage<0)
    throw Error('intervalMs.agyUsage 설정 확인 필요');
}

export const testDatabase = paths => !!paths.db && paths.db === paths.testDb;

export async function config(requested = process.env.EXP_OPERATOR_DB, file = path.join(root,'config.json')) {
  const version = (await stat(file)).mtimeMs;
  const cfg = JSON.parse(await readFile(file, 'utf8'));
  if (!cfg.privateMonitor && !cfg.publicMonitor) cfg.aliases ??= {};
  if (!Number.isInteger(cfg.port ?? 8090) || (cfg.port ?? 8090)<1 || (cfg.port ?? 8090)>65535 ||
      !cfg.paths || !cfg.intervalMs || !cfg.aliases || !cfg.issues) {
    throw Error('콘솔 설정 형식 확인 필요');
  }
  if(!validLocalDrives(cfg.localDrives))throw Error('localDrives 한 글자 드라이브 목록 확인 필요');
  cfg.localDrives ??= [];
  if(cfg.orderGroups!==undefined && (!Array.isArray(cfg.orderGroups) || !cfg.orderGroups.every(g=>
    Number.isSafeInteger(g?.from) && Number.isSafeInteger(g.to) && g.from>=0 && g.from<=g.to &&
    typeof g.label==='string' && g.label.trim())))throw Error('orderGroups 번호 구간과 이름 확인 필요');
  configureTeams(cfg);
  splitModeOptions(cfg.splitModes);
  if(cfg.tools!==undefined && (!Array.isArray(cfg.tools) || cfg.tools.some(t=>!['claude','codex','gemini'].includes(t))))
    throw Error('tools 설정 확인 필요');
  if(cfg.upkeep?.since!==undefined && !Number.isFinite(Date.parse(cfg.upkeep.since)))throw Error('upkeep.since 확인 필요');
  cfg.cacheTtlMinutes ??= 60;
  if (cfg.teamStyle!==undefined && (!cfg.teamStyle || typeof cfg.teamStyle!=='object' || Array.isArray(cfg.teamStyle) ||
      Object.values(cfg.teamStyle).some(s=>typeof s?.color!=='string' || !/^#[0-9a-f]{6}$/i.test(s.color) ||
        typeof s.subtitle!=='string' || !s.subtitle.trim() || [...s.subtitle].length>40)))
    throw Error('teamStyle의 색(#rrggbb)과 설명(1–40자)을 확인하세요.');
  if (cfg.slowLog===undefined) cfg.slowLog={};
  if (!cfg.slowLog || typeof cfg.slowLog!=='object' || Array.isArray(cfg.slowLog))
    throw Error('slowLog 설정 확인 필요');
  cfg.slowLog={thresholdMs:1000,maxKiB:256,...cfg.slowLog};
  if(cfg.neonNotify===undefined)cfg.neonNotify={};
  if(!cfg.neonNotify || typeof cfg.neonNotify!=='object' || Array.isArray(cfg.neonNotify) ||
     (cfg.neonNotify.enabled!==undefined && typeof cfg.neonNotify.enabled!=='boolean'))
    throw Error('neonNotify.enabled 값은 true 또는 false여야 합니다.');
  cfg.neonNotify.enabled??=true;
  cfg.issues={handoffMinutes:15,inboxStaleMinutes:10,longOpenDays:3,settleMinutes:5,unfinishedWarnDays:3,
    diskWarnPct:90,diskBadPct:95,...memoryDefaults,...cfg.issues};
  const {diskWarnPct,diskBadPct}=cfg.issues;
  if(![diskWarnPct,diskBadPct].every(n=>Number.isSafeInteger(n) && n>=1 && n<=100) || diskBadPct<=diskWarnPct)
    throw Error('issues.diskWarnPct와 issues.diskBadPct는 1~100 정수이고 diskBadPct가 더 커야 합니다.');
  if(!Number.isSafeInteger(cfg.issues.settleMinutes) || cfg.issues.settleMinutes<0)
    throw Error('issues.settleMinutes는 0 이상의 정수여야 합니다.');
  if(!Number.isSafeInteger(cfg.issues.unfinishedWarnDays) || cfg.issues.unfinishedWarnDays<=0)
    throw Error('issues.unfinishedWarnDays는 양의 정수여야 합니다.');
  if(!Number.isSafeInteger(cfg.issues.inboxStaleMinutes) || cfg.issues.inboxStaleMinutes<=0)
    throw Error('issues.inboxStaleMinutes는 양의 정수여야 합니다.');
  if(!Number.isSafeInteger(cfg.issues.longOpenDays) || cfg.issues.longOpenDays<=0)
    throw Error('issues.longOpenDays는 양의 정수여야 합니다.');
  if(!Number.isSafeInteger(cfg.issues.handoffMinutes) || cfg.issues.handoffMinutes<=0)
    throw Error('issues.handoffMinutes는 양의 정수여야 합니다.');
  if (cfg.intervalMs.memory===undefined) cfg.intervalMs.memory=60000;
  if (![cfg.intervalMs.memory,...Object.keys(memoryDefaults).map(key=>cfg.issues[key])].every(n=>Number.isSafeInteger(n) && n>0) ||
      cfg.issues.memorySevereMB>cfg.issues.memoryLowMB ||
      cfg.issues.memoryCommitWarnPct>=cfg.issues.memoryCommitBadPct || cfg.issues.memoryCommitBadPct>100) throw Error('PC 메모리 설정의 양의 정수와 경고 기준을 확인하세요.');
  if (![cfg.slowLog.thresholdMs,cfg.slowLog.maxKiB].every(n=>Number.isSafeInteger(n) && n>0))
    throw Error('slowLog 문턱과 최대 KiB는 양의 정수여야 합니다.');
  if (cfg.pausedTeams===undefined) cfg.pausedTeams=cfg.rulefmt?.notify?.paused;
  if (!Array.isArray(cfg.pausedTeams) || !cfg.pausedTeams.every(s=>typeof s==='string' && s.trim()))
    throw Error('pausedTeams는 팀 폴더 이름의 배열이어야 합니다.');
  configureDaily(cfg);
  if (cfg.rulefmt?.notify && typeof cfg.rulefmt.notify==='object') cfg.rulefmt.notify.paused=cfg.pausedTeams;
  validateRulefmt(cfg.rulefmt);
  cfg.rulefmt.teams=cfg.teams;
  cfg.tokenWeeks ??= {};
  const anchor=cfg.tokenWeeks.claudeAnchor ??= defaultClaudeAnchor;
  if (!Number.isInteger(anchor.weekday) || anchor.weekday<0 || anchor.weekday>6 ||
      typeof anchor.time!=='string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(anchor.time))
    throw Error('tokenWeeks.claudeAnchor의 요일(0–6)과 KST 시각(HH:mm) 확인 필요');
  cfg.context ??= {};
  cfg.context.compactTokens ??= 300000;
  if(cfg.context.compactIdleMinutes===undefined)cfg.context.compactIdleMinutes=10;
  if(!Number.isSafeInteger(cfg.context.compactIdleMinutes) || cfg.context.compactIdleMinutes<=0)
    throw Error('context.compactIdleMinutes는 양의 정수여야 합니다.');
  cfg.context.idleCompactTokens ??= 200000;
  if (cfg.context.compactHintHour===undefined) cfg.context.compactHintHour=17;
  if (!Number.isInteger(cfg.context.compactHintHour) || cfg.context.compactHintHour<0 || cfg.context.compactHintHour>23)
    throw Error('context.compactHintHour의 KST 시각(0–23) 확인 필요');
  if (cfg.context.compactNeedRatio===undefined) cfg.context.compactNeedRatio=0.8;
  if (!Number.isFinite(cfg.context.compactNeedRatio) || cfg.context.compactNeedRatio<=0 || cfg.context.compactNeedRatio>1)
    throw Error('context.compactNeedRatio는 0 초과 1 이하의 수여야 합니다.');
  cfg.context.codexWindowRatio ??= 0.95;
  if (![cfg.cacheTtlMinutes,cfg.context.compactTokens,cfg.context.idleCompactTokens].every(n=>Number.isSafeInteger(n) && n>0) ||
      !Number.isFinite(cfg.context.codexWindowRatio) || cfg.context.codexWindowRatio<=0 || cfg.context.codexWindowRatio>1)
    throw Error('Cache 유지 시간과 Auto-compaction 기준 확인 필요');
  cfg.codexCare={...careDefaults,notifyTo:cfg.roles.systemLead,...cfg.codexCare};
  const verify=cfg.codexCare.verify===undefined?{...verifyDefaults}:cfg.codexCare.verify;
  if (![verify?.keepTurns,verify?.showTurns].every(n=>Number.isSafeInteger(n) && n>0) || verify.showTurns>verify.keepTurns)
    throw Error('codexCare.verify의 보관·표시 turn 수를 확인하세요.');
  cfg.codexCare.verify=verify;
  const holds=cfg.holdMs ??= {};
  if (typeof holds!=='object' || Array.isArray(holds) || Object.values(holds).some(v=>!Number.isSafeInteger(v) || v<=0))
    throw Error('holdMs 설정 확인');
  cfg.intervalMs.processes ??= 300000;
  cfg.paths.codexConfig ??= '~/.codex/config.toml';
  if(![cfg.codexCare.compactLimit,cfg.codexCare.idleHours,cfg.codexCare.rotateBaseline,cfg.intervalMs.processes]
    .every(n=>Number.isSafeInteger(n) && n>0) || typeof cfg.codexCare.notify!=='boolean' ||
    (cfg.codexCare.notifyTo!==undefined && (typeof cfg.codexCare.notifyTo!=='string' || !cfg.codexCare.notifyTo.trim())) ||
    (cfg.codexCare.limitSince!==undefined && !Number.isFinite(Date.parse(cfg.codexCare.limitSince))))throw Error('codexCare 설정 확인 필요');
  cfg.paths.claudeLimits ??= 'state/claude-limits.json';
  cfg.paths.agy ??= '~/.gemini/bin/agy.exe';
  cfg.paths.geminiBrain ??= '~/.gemini/antigravity/brain';
  cfg.paths.agyUsage ??= 'state/agy-usage.json';
  checkUsageIntervals(cfg.intervalMs);
  cfg.paths.maintenance ??= '../MAINTENANCE.md';
  cfg.intervalMs.services ??= 300000;
  const scheduler=cfg.upkeep?.evidence?.A2?.scheduler;
  if(!Number.isSafeInteger(cfg.intervalMs.services) || cfg.intervalMs.services<=0 ||
    (scheduler!==undefined && (!Array.isArray(scheduler) || !scheduler.length ||
      scheduler.some(s=>typeof s?.name!=='string' || !/^[\w .-]+$/.test(s.name)))))
    throw Error('작업 스케줄러 설정 확인 필요');
  cfg.paths.upkeep ??= 'state/upkeep.json';
  cfg.paths.muted ??= 'state/muted.json';
  cfg.paths.workspace ??= '../..';
  cfg.paths.system ??= '..';
  cfg.paths.optimizationLog ??= path.join(cfg.paths.system,'optimization','LOG.md');
  cfg.paths.tokenRules ??= path.join(cfg.paths.system,'TOKENS.md');
  if(cfg.paths.cleanupSizes!==undefined && (typeof cfg.paths.cleanupSizes!=='string' ||
     !cfg.paths.cleanupSizes.trim() || nonLocal(cfg.paths.cleanupSizes,cfg.localDrives)))
    throw Error('paths.cleanupSizes 로컬 파일 확인 필요');
  const resolvePath = value => value.startsWith('~/') ? path.join(homedir(), value.slice(2)) : path.resolve(root, value);
  for (const [key, value] of Object.entries(cfg.paths)) {
    if(key==='dailyReports')continue; // Workspace-relative template for the local rule reader.
    cfg.paths[key] = Array.isArray(value) ? value.map(resolvePath) : resolvePath(value);
  }
  const local=await workspaceReader(root,undefined,cfg.localDrives),muted=local.relative(cfg.paths.muted);
  if (!muted || await local.inspect(path.posix.dirname(muted))===undefined) throw Error('muted 목록의 로컬 콘솔 경로 확인 필요');
  if(cfg.paths.cleanupSizes){
    const sizes=local.relative(cfg.paths.cleanupSizes);
    if(!sizes || await local.inspect(path.posix.dirname(sizes))===undefined)throw Error('paths.cleanupSizes 로컬 콘솔 경로 확인 필요');
  }
  const upkeep=local.relative(cfg.paths.upkeep);
  if(!upkeep || await local.inspect(path.posix.dirname(upkeep))===undefined)throw Error('점검 기록의 로컬 콘솔 경로 확인 필요');
  const testPort = Number(process.env.CONSOLE_PORT ?? cfg.port) === 8095;
  if (testPort && !requested) requested = cfg.paths.testDb;
  if (cfg.paths.db && requested) {
    const candidates = [path.resolve(requested), path.resolve(root, requested)];
    const db = [cfg.paths.testDb, cfg.paths.db].find(p => p && candidates.some(c => path.relative(p, c) === ''));
    if (!db) throw new Error('EXP_OPERATOR_DB는 설정된 실제 DB 또는 시험 DB 경로여야 합니다.');
    cfg.paths.db = db;
  }
  if (testPort && cfg.paths.db && !testDatabase(cfg.paths)) throw Error('시험 콘솔 8095에는 시험 DB를 지정하세요.');
  if (testDatabase(cfg.paths)) cfg.paths.exp = path.join(root, 'staging', 'exp_operator', 'exp.mjs');
  Object.defineProperty(cfg,'configFile',{value:{file,version,requested}});
  return cfg;
}

// PATH 탐색 중 네트워크 드라이브를 조회하지 않는다.
export function* claudeCandidates(home,entries,localDrives) {
  const dirs = [path.join(home, '.local', 'bin'), ...entries];
  for (const raw of dirs) {
    const dir = raw.replace(/^"|"$/g, '');
    if (!/^[a-z]:[\\/]/i.test(dir) || nonLocal(dir,localDrives)) continue;
    yield path.join(dir, 'claude.exe');
  }
}

export async function findClaude(localDrives=readLocalDrives()) {
  const entries=(process.env.PATH || '').split(path.delimiter);
  for (const exe of claudeCandidates(homedir(),entries,localDrives)) {
    try { await regular(exe); return exe; } catch { /* try next local install */ }
  }
  return null;
}

function claudeInventory(dir,claude,command,interval,options={},teams) {
  return watchClaudeStatus(dir,async()=>{
    if (!claude) throw Error('claude.exe를 찾을 수 없습니다.');
    return parseAgents(await command(claude,['agents','--json'],{...options,env:{...process.env,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1'}}),teams);
  },interval);
}

const liveFile=path.join(root,'state','claude-live.json');
export async function saveClaudeLive(file,rows,collectedAt) {
  if (!(await lstat(path.dirname(file))).isDirectory()) throw Error('접속 목록 폴더 확인 필요');
  const agents=rows.map(r=>({id:r.id ?? null,status:r.readError || r.statusError ? null : r.status}));
  const temp=file+'.'+randomUUID()+'.tmp';
  try {
    await writeFile(temp,JSON.stringify({collectedAt,agents}),{flag:'wx'});
    await rename(temp,file);
  } finally { await rm(temp,{force:true}); }
}

async function cachedClaude(file) {
  if (!file || !(await lstat(path.dirname(file))).isDirectory() || (await regular(file)).size>1024*1024) return;
  const {collectedAt,agents}=JSON.parse(await readFile(file,'utf8'));
  const age=Date.now()-collectedAt;
  if (!Number.isSafeInteger(collectedAt) || age<0 || age>90000 || !Array.isArray(agents) ||
      !agents.every(r=>r && (r.id===null && r.status===null ||
        typeof r.id==='string' && r.id && (r.status===null || typeof r.status==='string' && r.status)))) return;
  return agents.map(({id,status})=>id ? {id,statusError:status===null} : {readError:true});
}

export async function inboxPresence({dir=path.join(homedir(),'.claude','sessions'),exe,command=run,
  cache=command===run ? liveFile : null}={}) {
  const cached=await cachedClaude(cache).catch(()=>null);
  if (cached) return id=>claudeLive(cached,id);
  const rows=await claudeInventory(dir,exe ?? await findClaude(),command,60000,{timeout:5000})();
  return id=>claudeLive(rows,id);
}

export const claudeCheckCwd=path.join(root,'state','claude-check');
const cwdKey=dir=>path.win32.normalize(dir).replace(/\\+$/,'').toLowerCase();
const checkKey=cwdKey(claudeCheckCwd);
export function parseAgents(text,teams) {
  const research=byKind(teams,'research');
  const raw = json(text, 'Claude');
  if (!Array.isArray(raw)) invalid('Claude 세션 배열 확인 필요', text);
  return raw.filter(s=>typeof s?.cwd!=='string' || cwdKey(s.cwd)!==checkKey).map(s => {
    if (typeof s?.sessionId!=='string' || !s.sessionId || typeof s.cwd!=='string' || !s.cwd ||
        !Number.isFinite(new Date(s.startedAt).getTime())) {
      return unreadable(Error('Claude 세션 형식 확인 필요'),JSON.stringify(Object.keys(s || {})));
    }
    const parts = s.cwd.toLowerCase().split(/[\\/]/);
    return { pid:s.pid, name: s.name || '이름 없음', id: s.sessionId, cwd: s.cwd, status: s.status || '모름',
      system: research.find(t=>parts.includes(t.folder.toLowerCase()))?.folder ?? '기타',
      started: new Date(s.startedAt).toISOString() };
  });
}

const processQuery=`
$ErrorActionPreference='Stop'
$rows=@(Get-CimInstance Win32_Process -Filter "Name='codex.exe'" | Where-Object { $_.CommandLine -match ' app-server(?:\\s|$)' } | ForEach-Object {
  $parent=Get-CimInstance Win32_Process -Filter ("ProcessId="+$_.ParentProcessId) -Property Name
  [pscustomobject]@{pid=$_.ProcessId;parentPid=$_.ParentProcessId;startedAt=$_.CreationDate.ToUniversalTime().ToString('o');parentName=$parent.Name}
})
ConvertTo-Json -Compress -InputObject $rows`;
// config.toml mtime moves whenever Codex itself rewrites the file,
// so the live source takes the known limit time from codexCare.limitSince.
export async function codexProcesses(configPath,execute=run,since=null) {
  const configChangedAt=Number.isFinite(since)?since:(await stat(configPath)).mtimeMs;
  try {
    const exe=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    const rows=JSON.parse(await execute(exe,['-NoProfile','-NonInteractive','-Command',processQuery]));
    const windows=rows.map(({pid,startedAt,parentName})=>{
      const at=Date.parse(startedAt);
      if(!Number.isInteger(pid) || !Number.isFinite(at))throw Error();
      const kind={'code.exe':'VS Code','chatgpt.exe':'Codex app'}[parentName?.toLowerCase()] ?? parentName ?? 'Unknown';
      return {pid,startedAt:at,kind,stale:at<configChangedAt};
    }).sort((a,b)=>a.pid-b.pid);
    return {configChangedAt,windows};
  } catch {throw Error('Codex app-server 프로세스 조회 실패');}
}

// Record the actual safe walk, including directories (new names) and absent targets.
function ruleStamp(local){
  const s=local?.info;
  return s?[s.ino,s.mtimeMs,s.size,s.isDirectory()].join('/'):local===null?'missing':'excluded';
}
async function unchangedRules(reader,stamps){
  const entries=[...stamps];
  for(let i=0;i<entries.length;i+=8){
    const same=await Promise.all(entries.slice(i,i+8).map(async ([rel,stamp])=>ruleStamp(await reader.inspect(rel))===stamp));
    if(!same.every(Boolean))return false;
  }
  return true;
}
export function rulesSource(cfg,rosters,writeWeeks=()=>false,stateDir=path.join(root,'state'),writeHistory=writeWeeks,calculate=ruleLoad,readProtection=loadProtectedLine) {
  const problem=failures('규칙 부하');
  const {paths,rulefmt}=cfg;
  let gate;
  const history=ruleHistory(stateDir),archiveMemo=new RecentMap(1024);
  let expires=0,previous,closedKey;
  return async ()=>{
    const registry=await rosters();
    const meterFile=currentMeterFile(stateDir),kst=Date.now()+9*3600000;
    const stamps=new Map();
    const protectedLine=await readProtection(rulefmt.protectedLine);
    const inputs=digest(JSON.stringify([protectedLine?.version,registry,rosters.stamps?.(),meterFile,
      await Promise.all([meterFile,meterFile+'-wal',meterFile+'-journal',...['team-pauses.json','rule-lost-closed.json'].map(name=>path.join(stateDir,name))].map(fileStamp)),
      await history.version(),Math.floor(kst/86400000),dailyDue(cfg,kst),writeWeeks(),writeHistory()]));
    const reader=await workspaceReader(paths.workspace,(rel,local)=>{
      if(!stamps.has(rel))stamps.set(rel,ruleStamp(local));
    },cfg.localDrives);
    if(gate?.inputs===inputs && await unchangedRules(reader,gate.stamps))return previous;
    gate=null;
    stamps.clear();
    const roleNames=registry.teams.flatMap(t=>t.rows.map(r=>r.role));
    const {windows,configError:windowError}=await ruleWindows(reader,rulefmt.windows,roleNames);
    const report=await checkRules({workspace:paths.workspace,paths,rulefmt,roleNames,windows,protectedLine,sourceReader:reader,docs:AREAS.flatMap(area=>area.docs)});
    try {
      report.daily=await dailyReports(reader,stateDir,cfg.pausedTeams,writeWeeks(),Date.now(),cfg);
    } catch (e) { report.daily={error:reason(e)}; }
    const {options,errors}=await bundleOptions(reader,rulefmt,roleNames,report.list);
    const configError=[windowError,...errors].filter(Boolean).join(' / ') || null;
    report.configError=configError;
    let use={};
    try {
      const refresh=Date.now()>=expires;
      const closed=await readClosed(path.join(stateDir,'rule-lost-closed.json')),nextKey=JSON.stringify(closed);
      const list=report.list;
      const moves=readRenames((await reader.read(report.renames))?.text || '');
      if (refresh || closedKey!==nextKey) archiveMemo.clear();
      report.lost=await lostLines({reader,list,rulefmt,moves,closed,history,archiveMemo,
        refreshOpen:!!previous && refresh,saveResults:writeHistory()});
      report.load=await calculate({...options,teams:cfg.teams,reader,list,registry,projects:paths.projects,windows,usage:rulefmt.usage,moves,
        meterFile,weeksFile:path.join(stateDir,'rule-load-weeks.json'),load:rulefmt.load,writeWeeks:writeWeeks()});
      if(!report.load.error)use=await ruleUsage({reader,list,load:report.load,fixed:report.fixed,rulefmt});
      closedKey=nextKey;
      if (refresh) expires=Date.now()+rulefmt.load.memoMinutes*60000;
      report.history=await history.stats();
      if (report.history.bytes>rulefmt.history.maxMiB*1024*1024) report.findings.push({team:'agent-console',
        file:'state/rule-history',kind:'규칙 파일 기록',check:'history-size',level:'info',
        detail:(report.history.bytes/1024/1024).toFixed(1)+' MiB / '+rulefmt.history.maxMiB+' MiB',note:''});
      report.usageDays=rulefmt.usage.days;
      report.usageInspectors=rulefmt.usage.inspectors;
      for (const row of report.list) {
        const file=report.load.files?.[row.file];
        if (file) {
          const {w,wCodex,wClaude,wRead,reads7,cost,target,top,over,deferred}=file;
          row.load={w,wCodex,wClaude,wRead,reads7,cost,target,top,over,deferred};
        }
      }
    } catch(e) {report.load={error:reason(e)};}
    if(report.load.error)problem('계산',Error(report.load.error));
    else if(report.load.ready)problem('계산',null);
    if(problem.last()) {
      report.loadError=problem.last().message;
      report.load={...report.load,error:report.loadError};
    }
    applyUsage(report,report.load.error?{}:use,rulefmt,await autoSizes(reader,report));
    if(!report.load.error && !report.daily.error && !registry.incomplete && !registry.errors?.length)gate={inputs,stamps};
    previous=report;
    return report;
  };
}

export function consoleSplitMode(cfg,port,rosters=watchRosters(cfg.paths,path.join(root,'templates','TEAM_TYPES.md'))) {
  return splitModeStore({splitModes:cfg.splitModes,file:path.join(root,'state','split-mode.json'),tokenRules:cfg.paths.tokenRules,
    teams:cfg.teams,roles:cfg.roles,rosters,enabled:()=>liveSplitMode(cfg,port()),send:run,inbox:path.join(cfg.paths.system,'inbox','inbox.mjs')});
}

export function processSource(cfg,command,collect=codexProcesses) {
  return [sourceIntervals(cfg.intervalMs).codexProcesses,()=>collect(cfg.paths.codexConfig,command,Date.parse(cfg.codexCare.limitSince))];
}

function parseOptimizationLog(text,modified) {
  const lines=text.split(/\r?\n/);
  const header=['Date','Topic','Kind','누가','물음','답(한 줄, 수치)','결과','원문'];
  function matches(line,check) {
    if(!line?.trimStart().startsWith('|'))return false;
    const fields=cells(line);
    return fields.length===header.length && fields.every(check);
  }
  const start=lines.findIndex((line,i)=>matches(line,(v,j)=>v===header[j]) &&
    matches(lines[i+1],v=>/^:?-{3,}:?$/.test(v)));
  if(start<0)return {unavailable:true};
  const rows=[],invalidLines=[];
  for(let i=start+2;lines[i]?.trimStart().startsWith('|');i++){
    const fields=cells(lines[i]);
    if(fields.length!==header.length)invalidLines.push(i+1);
    else rows.push(fields);
  }
  return {modified,rows,invalidLines};
}

// The same mapping drives initial registration and live changes (including splitMode).
export function sourceIntervals(every) {
  const intervals={
    agents:every.agents, services:every.services, pcMemory:every.memory, codexProcesses:every.processes,
    tmpKeep:every.tmpKeep ?? 600000, optimizationLog:every.optimizationLog ?? 600000,
    subagents:every.subagents, rules:every.rules, quota:every.quota, exp:every.exp ?? 60000, status:every.status ?? 60000
  };
  intervals.upkeep=60000;
  for(const key of ['teams','muted','agyUsage','tokenRules','inbox','transcripts','contexts',
    'lead','jobs','orderRanges','orders','handoffs','reports','index','rollouts','splitMode'])intervals[key]=every.files;
  return intervals;
}

export function experimentGate(db,load){
  const dbStamp=async()=>(await Promise.all([db,db+'-wal',db+'-journal'].map(fileStamp))).join('|');
  let lastQueueStamp;
  const queue=gated(async()=>lastQueueStamp=await dbStamp(),load,300000);
  // An early notification probe must not renew the regular refresh deadline.
  queue.probe=async previous=>(await dbStamp())===lastQueueStamp ? previous : queue(false);
  return queue;
}

export async function makeSources(cfg,writeWeeks,meterDir,writeHistory) {
  const { paths: p, intervalMs: every } = cfg;
  const recordWeek=weekRecorder(meterDir,writeWeeks);
  checkUsageIntervals(every);
  const intervals=sourceIntervals(every);
  const read = fileReader(), watch = watchThreads(p.sessions, p.archived, Date.now, cfg.codexCare?.verify), context = watchClaudeContext(p.projects);
  const claude = !cfg.tools || cfg.tools.includes("claude") ? await findClaude(cfg.localDrives) : null, node = process.execPath;
  const children=watchSubagents(p.projects);
  const rosters=cfg.teams?.length?watchRosters(p,path.join(root,'templates','TEAM_TYPES.md')):
    async()=>({teams:[],notes:[],errors:[],incomplete:false});
  const ledger=byWork(cfg.teams,'ledger'),orders=byWork(cfg.teams,'orders');
  const prefixes=byKind(cfg.teams,'research').flatMap(t=>t.boardPrefixes ?? [t.code]);
  const handoff=new RegExp('^(?:'+prefixes.join('|')+')-.+\\.md$','i');
  let rolloutCollection;
  const collectRollouts=()=>rolloutCollection ??= rosters().then(registry=>{
    const tracked=registry.teams.flatMap(t=>t.rows.filter(r=>r.kind==='Codex' && r.id));
    return watch(tracked.map(r=>({id:r.id})));
  }).finally(()=>{rolloutCollection=null;});
  const inboxDir=path.join(p.system,'inbox');
  const inboxStamp=async()=>{
    const names=(await entries(inboxDir)).filter(e=>e.isFile() && e.name.endsWith('.jsonl')).map(e=>e.name).sort();
    return JSON.stringify(await Promise.all(names.map(async name=>[name,await fileStamp(path.join(inboxDir,name))])));
  };
  const loadQueue=()=>readExperiments(node,p,run);
  const queue=p.db?experimentGate(p.db,loadQueue):loadQueue;
  // Only an actual inventory refresh renews the 90s window, never a PID-only poll.
  let discoveredAt, savedAt;
  const status=cfg.tools && !claude ? async()=>[] : claudeInventory(p.claudeSessions,claude,async(...args)=>{
    const result=await run(...args);
    discoveredAt=Date.now();
    return result;
  },()=>every.discovery ?? 60000,{},cfg.teams);
  let sessions=[],collecting;
  const inventory=async()=>(await (collecting ?? sessions)).filter(s=>!s.readError);
  const testing=testDatabase(p) || Number(process.env.CONSOLE_PORT ?? cfg.port)===8095;
  const port=process.env.CONSOLE_PORT ?? cfg.port ?? 8090;
  const idleFile=testing ? meterDir && path.join(meterDir,'gpu-idle.json')
    : process.env.CONSOLE_GPU_IDLE || path.join(root,'state','gpu-idle-'+port+'.json');
  const recordIdle=trackGpuIdle(idleFile);
  const privateGet = route => getJson(cfg.privateMonitor, route);
  const fleet = new Set(Object.entries(cfg.aliases).flatMap(([key, names]) => [key, ...names]).map(s => s.toLowerCase()));
  const known = name => fleet.has(String(name).toLowerCase());
  const sources={
    agents: [intervals.agents, async force=>{
      collecting=status(force);
      try {
        sessions=await collecting;
        if (!testing && writeWeeks?.() && discoveredAt && discoveredAt!==savedAt && !sessions.some(r=>r.readError)) {
          const at=discoveredAt;
          try { await saveClaudeLive(liveFile,sessions,at); savedAt=at; }
          catch { /* The inbox falls back to discovery if the cache expires. */ }
        }
        return sessions;
      } finally {collecting=null;}
    }],
    teams:[intervals.teams,rosters],
    ...(cfg.upkeep?.evidence?.A2?.scheduler && {services:[intervals.services,
      scheduledServices(cfg.upkeep.evidence.A2.scheduler,()=>every.services,run)]}),
    upkeep:[intervals.upkeep,(_force,options)=>readUpkeep(cfg,root,options?.now,options)],
    ...(!cfg.tools && {workQueue:[60000,workQueueSource(path.join(root,'tasks'),cfg.roles)]}),
    muted:[intervals.muted,()=>readMuted(p.muted)],
    pcMemory:[intervals.pcMemory,withCleanup(pcMemory(cfg,{run}),p.cleanupSizes)],
    codexProcesses:processSource(cfg,run),
    ...(keepReview && {tmpKeep:[intervals.tmpKeep,()=>keepReview(p.workspace)]}),
    agyUsage:[intervals.agyUsage,()=>readAgyQuota(p.agyUsage,Date.now(),every.agyUsage)],
    claudeLimits:[10000,async()=>{
      let snapshot;
      try {snapshot=JSON.parse(await readFile(p.claudeLimits,'utf8'));}
      catch(e) {
        recordWeek();
        if(e.code==='ENOENT')return {every_ms:every.claudeCheck};
        throw e;
      }
      const result={observed_at:snapshot.observed_at,every_ms:every.claudeCheck};
      if(snapshot.source==='check')result.source='check';
      const now=Date.now();
      const {data_at}=snapshot;
      if(Number.isFinite(claudeLimitAt({data_at},now)))result.data_at=data_at;
      const current=w=>Number.isFinite(w?.used_percentage) && w.used_percentage>=0 && w.used_percentage<=100 && Date.parse(w.resets_at)>now;
      for(const key of ['five_hour','seven_day']) {
        if(current(snapshot[key]))result[key]=snapshot[key];
      }
      if(Array.isArray(snapshot.keys) && snapshot.keys.every(k=>typeof k==='string'))result.keys=snapshot.keys;
      const match=Object.entries(snapshot.windows ?? {}).find(([key,w])=>/fable/i.test(key) && current(w));
      if(match)result.fable=match[1];
      recordWeek(snapshot,now);
      return result;
    }],
    tokenRules:[intervals.tokenRules,()=>read(p.tokenRules,parseTokenRules)],
    optimizationLog:[intervals.optimizationLog,async()=>{
      try {
        const ws=await workspaceReader(p.workspace,undefined,cfg.localDrives);
        const local=await ws.inspect(ws.relative(p.optimizationLog));
        if(local?.info.isFile())return await read(local.file,parseOptimizationLog);
      } catch { /* Keep missing or unreadable logs local to the Details tab. */ }
      return {unavailable:true};
    }],
    inbox:[intervals.inbox,gated(inboxStamp,async()=>json(await run(node,[path.join(inboxDir,'inbox.mjs'),'status','--json'],
      {env:{...process.env,INBOX_SKIP_PRESENCE:'1'}}),'inbox status'),300000)],
    transcripts:[intervals.transcripts,async()=>{
      if(cfg.tools && !nonLocal(p.projects,cfg.localDrives))await stat(p.projects);
      return claudeTranscripts(p.projects,cfg.localDrives);
    }],
    contexts:[intervals.contexts,async()=>Object.fromEntries(await Promise.all((await inventory()).map(async s=>[s.id,await context(s)])))],
    subagents:[intervals.subagents,async()=>children(await inventory())],
    rules:[intervals.rules,rulesSource(cfg,rosters,writeWeeks,meterDir,writeHistory)],
    lead: [intervals.lead, () => ledger && p.lead?read(p.lead,(text,at)=>parseLead(text,at,ledger.code)):null],
    jobs: [intervals.jobs, () => ledger && p.jobs?read(p.jobs,parseJobs):[]],
    orderRanges: [intervals.orderRanges,async()=>{
      if(!orders)return [];
      const folder=path.join(p.workspace,orders.folder),ranges=text=>parseOrderRanges(text,orders.code);
      try { return await read(path.join(folder,'AGENTS.md'),ranges); }
      catch (e) { if (e.code!=='ENOENT' && !e.message.startsWith('표 머리글 확인 필요')) throw e; }
      try { return await read(path.join(folder,'CLAUDE.md'),ranges); }
      catch (e) { e.message='AGENTS.md·CLAUDE.md 모두 · '+e.message; throw e; }
    }],
    orders: [intervals.orders, () => orders && p.orders?readOrders(p.orders,read,cfg.orderGroups):[]],
    handoffs: [intervals.handoffs, () => prefixes.length && p.handoffs?recentFiles(p.handoffs,handoff,p.workspace):[]],
    reports: [intervals.reports, () => cfg.teams?.length && p.reports?recentFiles(p.reports,/\.md$/i,p.workspace):[]],
    index: [intervals.index,async()=>{
      const [names,rollouts]=await Promise.all([read(p.index,parseIndex),collectRollouts()]);
      return rollouts.filter(t=>!t.externalImport && names.has(t.id)).map(({id})=>({id,name:names.get(id)}));
    }],
    rollouts:[intervals.rollouts,collectRollouts],
    quota: [intervals.quota, () => read(p.quota, (text, modified) => {
      const q = json(text, 'quota');
      if (!Number.isFinite(q.used_percent) || q.used_percent<0 || q.used_percent>100 || !Number.isFinite(Date.parse(q.resets_at))) invalid('Limit Usage / Reset 시각 확인 필요', text);
      return { used: q.used_percent, reset: q.resets_at, windowMinutes:q.window_minutes, observed: q.observed_at, unverified: q.unverified, modified };
    })],
    exp: [intervals.exp, queue],
    status: [intervals.status, Object.assign(async () => {
      if (!cfg.privateMonitor) return [];
      try { return recordIdle(parseStatus(await privateGet('/api/status')).filter(s => known(s.name))); }
      catch (error) { recordIdle([]); throw error; }
    },{setExceptions:recordIdle.setExceptions})],
  };
  if(cfg.tools){
    const optional=async (fn,empty)=>{
      try{return await fn();}catch(e){if(e.code==='ENOENT')return empty;throw e;}
    };
    for(const [tool,keys] of Object.entries({
      claude:['agents','transcripts','contexts','subagents','claudeLimits'],
      codex:['index','rollouts','quota','codexProcesses'],gemini:['agyUsage']
    }))for(const key of keys){
      if(!cfg.tools.includes(tool))delete sources[key];
      else if(['transcripts','index','rollouts','quota','codexProcesses'].includes(key)){
        const load=sources[key][1];
        sources[key][1]=()=>optional(load,key==='quota' || key==='codexProcesses'?{}:[]);
      }
    }
  }
  return sources;
}
