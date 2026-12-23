import {failures,independently} from './lib/failures.mjs';
import {checkRecorder,noteEvidence,notifyUpkeep} from './lib/upkeep.mjs';
import http from 'node:http';
import { gzip } from 'node:zlib';
import net from 'node:net';
import {once} from 'node:events';
import {errorLog} from './lib/err-log.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { config, makeSources, testDatabase, sourceIntervals, root, run, findClaude, claudeCheckCwd, consoleSplitMode } from './lib/sources.mjs';
import {refreshClaudeLimits} from './lib/claude-check.mjs';
import {claudeLimitAt,claudeUsedAfter} from './public/provider-usage.mjs';
import {refreshAgyUsage} from './lib/agy-usage.mjs';
import { ledgerCsv, ledgerFilename, ledgerGroups, readLedger, readTeams, readWeeks, weeksCsv } from './lib/token-ledger.mjs';
import { tokenMeter, meterFilename } from './lib/token-meter.mjs';
import { publishBoards } from './lib/team-status.mjs';
import { codexChecks } from './lib/codex-check.mjs';
import { observedState, diagnose, weeklyResetTracker } from './lib/diagnostics.mjs';
import {pcSuggestions} from './lib/pc-suggestions.mjs';
import {issueTracker} from './lib/issue-tracking.mjs';
import {sessionModel} from './public/hierarchy.mjs';
import {steady,usable,view} from './public/freshness.mjs';
import {careDefaults,codexCare,careNotificationsEnabled,notifyCodexCare} from './lib/codex-care.mjs';
import {ruleHistory} from './lib/rule-history.mjs';
import {dailyDue} from './lib/daily-reports.mjs';
import {workspaceReader} from './lib/rulefmt.mjs';
import {notifyRules,ruleNotificationsEnabled} from './lib/rule-notify.mjs';
import {neonNotificationsEnabled,neonNotifier} from './lib/neon-notify.mjs';
import {slowLog} from './lib/slow-log.mjs';
import {memoryDefaults} from './lib/pc-memory.mjs';
import { SourceCache, expForWire } from './lib/cache.mjs';
import { reconcile } from './lib/experiments.mjs';

const host = '127.0.0.1';
const versionOf = value => createHash('sha1').update(JSON.stringify(value)).digest('hex').slice(0,12);
function acceptsGzip(header=''){
  let wildcard=false;
  for(const item of header.split(',')){
    const match=/^\s*(gzip|\*)\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(item);
    if(!match)continue;
    const allowed=Number(match[2] ?? 1)>0;
    if(match[1]!=='*')return allowed;
    wildcard=allowed;
  }
  return wildcard;
}
export const csp = "default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const assets = new Map([['/', ['index.html', 'text/html']], ['/index.html', ['index.html', 'text/html']],
  ['/fonts/PretendardVariable.woff2', ['fonts/PretendardVariable.woff2', 'font/woff2']],
  ['/fonts/GoogleSansFlex-latin-wght.woff2', ['fonts/GoogleSansFlex-latin-wght.woff2', 'font/woff2']],
  ['/boot.js', ['boot.js','text/javascript']], ['/format.mjs', ['format.mjs','text/javascript']],
  ['/labels.mjs', ['labels.mjs', 'text/javascript']],
  ['/markdown.mjs', ['markdown.mjs','text/javascript']],
  ['/freshness.mjs', ['freshness.mjs', 'text/javascript']],
  ['/turns.mjs', ['turns.mjs', 'text/javascript']],
  ['/orders.mjs', ['orders.mjs', 'text/javascript']],
  ['/optimize.mjs', ['optimize.mjs','text/javascript']],
  ['/kit.js', ['kit.js', 'text/javascript']],
  ['/exp-parts.mjs', ['exp-parts.mjs','text/javascript']],
  ['/dashboard.mjs', ['dashboard.mjs', 'text/javascript']], ['/hierarchy.mjs', ['hierarchy.mjs', 'text/javascript']],
  ['/schedule.mjs', ['schedule.mjs', 'text/javascript']], ['/dashboard.css', ['dashboard.css', 'text/css']],
  ['/server-cards.mjs', ['server-cards.mjs', 'text/javascript']],
  ['/provider-usage.mjs', ['provider-usage.mjs','text/javascript']],
  ['/codex-threads.mjs', ['codex-threads.mjs','text/javascript']],
  ['/token-rules.mjs', ['token-rules.mjs','text/javascript']],
  ['/token-panel.mjs', ['token-panel.mjs','text/javascript']],
  ['/token-split.mjs', ['token-split.mjs','text/javascript']],
  ['/logo.svg', ['brand/logo.svg','image/svg+xml']],
  ['/marks/claude.svg', ['marks/claude.svg','image/svg+xml']],
  ['/marks/codex-light.svg', ['marks/codex-light.svg','image/svg+xml']],
  ['/marks/codex-dark.svg', ['marks/codex-dark.svg','image/svg+xml']],
  ['/marks/antigravity.svg', ['marks/antigravity.svg','image/svg+xml']],
  ['/tokens.css', ['tokens.css', 'text/css']], ['/components.css', ['components.css', 'text/css']]]);

export function agyUsagePoller(refresh=refreshAgyUsage) {
  let next=0,lastAuto=-Infinity,lastRun=-Infinity,busy,lastError;
  const skipped={ran:false,ok:true};
  async function check(cfg,sources,port,at,collect,manual,read,current=()=>cfg.intervalMs) {
    if(sources || testDatabase(cfg.paths) || port!==8090) return skipped;
    const interval=cfg.intervalMs.agyUsage;
    const allowed=()=>manual || (interval>0 && current()?.agyUsage===interval);
    if(!manual) {
      if(!(interval>0) || busy || at<next || at-lastRun<60000 || at-lastAuto<interval)return skipped;
      next=at+60000;
      const {quota,sessions,latest}=await read();
      if(!allowed())return skipped;
      const observed=quota===null?0:Date.parse(quota?.observed_at);
      if(!Number.isFinite(observed) || (quota && at-observed<interval))return skipped;
      const activity=latest?await latest():sessions;
      if(!allowed() || !activity?.some(s=>s.provider==='Gemini' && Number.isFinite(s.at) && s.at>observed && s.at<=at))return skipped;
    }
    // A manual check may have started while the automatic check read its sources.
    if(busy) return manual?busy:skipped;
    if(at-lastRun<60000 || (!manual && at-lastAuto<interval)) return skipped;
    next=at+60000;
    if(manual) lastRun=at;
    busy=(async()=>{
      const result=await refresh({exe:cfg.paths.agy,file:cfg.paths.agyUsage,everyMs:manual?0:interval,now:at,run,allowed});
      const {ran,ok,reason}=result;
      if(ran) {
        lastRun=at;
        if(!manual || !ok)lastAuto=at;
      }
      if(!ok && reason!==lastError) console.error('agy usage 조회 실패 · '+reason);
      lastError=ok?undefined:reason;
      await collect();
      return result;
    })().finally(()=>{busy=null;});
    return busy;
  }
  const poll=(cfg,sources,port,at,collect,read,current)=>check(cfg,sources,port,at,collect,false,read,current);
  poll.checkNow=(cfg,sources,port,at,collect)=>check(cfg,sources,port,at,collect,true);
  return poll;
}

const detailKeys=new Map([['/api/exp/history','exp'],['/api/optimization/log','optimizationLog'],['/api/rules/detail','rules']]);
function sourceKey(state,at,keys=Object.keys(state)){
  return keys.map(key=>{
    const s=state[key];
    return [key,s?.rev,s?.ok,s?.partial,s?.interval,view(s,at),s?.error];
  });
}
// Keep one result only. Freshness can change between two polls within the same minute.
export function snapshotMemo(){
  let last;
  return (state,settings,at,extra,compute)=>{
    const key=JSON.stringify([Math.floor(at/60000),sourceKey(state,at),extra]);
    if(last?.key!==key || last.settings!==settings)last={key,settings,value:compute()};
    return last.value;
  };
}
// Inputs to teamBoard, including team-specific issues and their mute state.
const boardSources=['teams','exp','status','orders','reports','jobs','tokens','agents','rollouts','index',
  'transcripts','contexts','subagents','quota','claudeLimits','muted'];
export function collectBoardSources(cache) {
  return Promise.all(boardSources.filter(key=>cache.sources.has(key)).map(key=>cache.collect(key)));
}

export function claudeCheckPoller(refresh=refreshClaudeLimits,resolveExe=findClaude) {
  let next=0,failedAt=-Infinity,lastRun=-Infinity,busy,lastError;
  const skipped={ran:false,ok:true};
  async function check(cfg,sources,port,at,collect,manual,read,current=()=>cfg.intervalMs) {
    if(!manual && at<next)return skipped;
    if(sources || testDatabase(cfg.paths) || port!==8090)return skipped;
    const interval=cfg.intervalMs.claudeCheck;
    const allowed=()=>manual || (interval>0 && current()?.claudeCheck===interval);
    if(!manual) {
      if(!interval || busy || at-failedAt<interval)return skipped;
      next=at+60000;
      const {limits,sessions,latest}=await read();
      if(!allowed())return skipped;
      const observed=claudeLimitAt(limits,at);
      if(Number.isFinite(observed) && at-observed<interval)return skipped;
      const activity=latest?await latest():sessions;
      if(!allowed() || !claudeUsedAfter(activity,Number.isFinite(observed)?observed:0))return skipped;
    }
    if(busy)return manual?busy:skipped;
    if(at-lastRun<60000)return skipped;
    lastRun=at;
    next=at+60000;
    busy=(async()=>{
      const exe=await resolveExe(cfg.localDrives);
      if(!allowed())return skipped;
      const result=await refresh({exe,file:cfg.paths.claudeLimits,cwd:claudeCheckCwd,now:at,run});
      if(!result.ok) {
        failedAt=at;
        if(result.reason!==lastError)console.error('Claude 한도 확인 실패 · '+result.reason);
        lastError=result.reason;
      } else {
        failedAt=-Infinity;
        lastError=undefined;
        await collect();
      }
      return result;
    })().finally(()=>{busy=null;});
    return busy;
  }
  const poll=(cfg,sources,port,at,collect,read,current)=>check(cfg,sources,port,at,collect,false,read,current);
  poll.checkNow=(cfg,sources,port,at,collect)=>check(cfg,sources,port,at,collect,true);
  return poll;
}

async function modeRequest(req) {
  if(req.headers['content-type']?.split(';')[0].trim()!=='application/json')return;
  const chunks=[];
  let size=0;
  for await(const chunk of req) {
    size+=chunk.length;
    if(size<=1024)chunks.push(chunk);
  }
  if(size>1024)return;
  try {
    const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if(typeof input?.mode==='string' && typeof input.revision==='string' && Object.keys(input).length===2)return input;
  } catch { /* Never echo a request body. */ }
}

export function operating(cfg,port,sources) {
  return !sources && cfg.paths.db!==cfg.paths.testDb && port===8090;
}

export function upkeepNotificationsEnabled(cfg,port,sources,env=process.env) {
  return operating(cfg,port,sources) && cfg.port===8090 && env.CONSOLE_PORT===undefined;
}

export function checkPort(cfg,port) {
  if(port===8090 && testDatabase(cfg.paths))throw Error('8090에는 시험 DB를 지정할 수 없습니다.');
  if(port===8095 && cfg.paths.db && !testDatabase(cfg.paths))throw Error('시험 콘솔 8095에는 시험 DB를 지정하세요.');
}

export async function createConsole(cfg, sources = null, fixtureAssets = undefined, now = Date.now, fixtureLedger, pollClaude=claudeCheckPoller(), fixtureMode, fixtureNeon, notices={rules:failures('규칙 알림'),care:failures('Codex care 알림')}, fixtureCodex) {
  const serverStartedAt=now();
  const codex=codexChecks(sources?fixtureCodex:undefined,now);
  const resets=weeklyResetTracker();
  let meter,cache,testMeterDir,logger,history,historyIsTest;
  const slowSettings={...cfg.slowLog};
  const stateDir=path.join(root,'state');
  await mkdir(stateDir,{recursive:true});
  if(!(await lstat(stateDir)).isDirectory())throw Error('상태 폴더 경로 확인 필요');
  const testRoot=path.join(stateDir,'test-tmp');
  const memoryIssues=issueTracker();
  let persistedIssues;
  async function build(settings) {
    // Captured by collectors for this generation only.
    settings={...settings,intervalMs:{...settings.intervalMs}};
    const testing=testDatabase(settings.paths);
    const isolated=testing || Number(process.env.CONSOLE_PORT ?? settings.port)===8095 || !!sources;
    if (isolated && !testMeterDir) {
      await mkdir(testRoot,{recursive:true});
      if(!(await lstat(testRoot)).isDirectory())throw Error('시험 폴더 경로 확인 필요');
      testMeterDir=await mkdtemp(path.join(testRoot,'test-meter-'+process.pid+'-'));
    }
    const meterDir=isolated?testMeterDir:stateDir;
    history=ruleHistory(meterDir);historyIsTest=isolated;
    const defs=typeof sources==='function'?sources(settings):sources || await makeSources(settings,
      ()=>operating(settings,server.address()?.port,sources),meterDir,()=>isolated || server.address()?.port===8090);
    if (!sources) {
      await meter?.close();
      const inputs={...settings.paths};
      if(settings.tools){
        if(!settings.tools.includes('codex'))inputs.sessions=inputs.archived=inputs.quota=undefined;
        if(!settings.tools.includes('gemini'))inputs.geminiBrain=undefined;
        if(!settings.tools.includes('claude'))inputs.projects=inputs.claudeLimits=undefined;
      }
      meter=tokenMeter(inputs,path.join(meterDir,meterFilename),
        settings.cacheTtlMinutes ?? 60,settings.tokenWeeks?.claudeAnchor,{adaptive:true,now,localDrives:settings.localDrives});
      defs.tokens=[60000,()=>{
        const teams=cache?.sources.get('teams');
        return meter.read(teams && {rev:teams.rev,ok:usable(teams,now()),partial:!teams.ok || teams.partial,data:teams.data});
      }];
    }
    const mode=sources ? fixtureMode : consoleSplitMode(settings,()=>server.address()?.port,defs.teams[1]);
    const instanceCache=new SourceCache(mode?{...defs,splitMode:[sourceIntervals(settings.intervalMs).splitMode,mode.read]}:defs,now,settings.holdMs);
    const quota=instanceCache.sources.get('quota');
    if(quota)quota.load=codex.wrap(quota.load);
    if(!isolated) {
      const checks=checkRecorder(root,settings.upkeep?.evidence,now);
      const live=()=>server.address()?.port===8090 && cache===instanceCache;
      const rules=instanceCache.sources.get('rules'),scan=rules.load;
      rules.load=async force=>{
        const report=await scan(force);
        if(live())await checks.rules(report);
        return report;
      };
      const upkeep=instanceCache.sources.get('upkeep'),read=upkeep.load;
      upkeep.load=async force=>{
        const state=instanceCache.snapshot();
        const observed=live() && settings.upkeep?.evidence?.A7?.check==='inbox'
          ?await checks.inbox(state):undefined;
        const log=instanceCache.sources.get('optimizationLog');
        const result=await read(force,{live,state,now:now(),serverStartedAt,pcMemory:instanceCache.sources.get('pcMemory'),
          log:settings.upkeep?.evidence?.S11?.check==='optimizationLog' &&
          log?.ok && usable(log,now())?log.data:undefined});
        if(observed===false) {
          const row=result.items.find(r=>r.id==='A7');
          if(row)Object.assign(row,{last:null,overdue:false,overdueMs:0,unknown:true});
        }
        const error=checks.error();
        if(error)result.notes.push({id:error.stage,check:true,detail:'근거 기록 실패 · '+error.message});
        return result;
      };
    }
    instanceCache.meter=meter ?? sources?.meter;
    instanceCache.every=settings.intervalMs;
    instanceCache.splitMode=mode;
    return instanceCache;
  }
  cache=await build(cfg);
  const token=randomBytes(32).toString('hex');
  const serverStarted=randomBytes(12).toString('hex');
  let instance=serverStarted;
  const startupPort=cfg.port ?? 8090;
  let configError=null, checking=null, nextCheck=now()+10000;
  async function reload() {
    const meta=cfg.configFile;
    if (!meta || (await stat(meta.file)).mtimeMs===meta.version) { configError=null; return; }
    const updated=await config(meta.requested,meta.file);
    if(testDatabase(updated.paths)!==testDatabase(cfg.paths))
      throw Error('DB 모드 변경은 다시 시작해야 합니다.');
    const effective=c=>JSON.stringify([c.paths,c.localDrives,c.orderGroups,c.issues.dailyGap?.after,c.tools,c.teams,c.roles,c.upkeep,c.aliases,c.privateMonitor,c.publicMonitor,c.rulefmt,c.codexCare?.verify?.keepTurns,c.codexCare?.verify?.tasksDir,c.codexCare?.limitSince,c.cacheTtlMinutes,c.tokenWeeks?.claudeAnchor,
      c.slowLog.thresholdMs,...Object.keys(memoryDefaults).map(key=>c.issues[key])]);
    if (effective(cfg)!==effective(updated)) {
      const previous=cache;
      cache=await build(updated);
      if (!sources) previous.sources.get('pcMemory')?.load.close();
      instance=randomBytes(12).toString('hex');
    } else {
      const before=sourceIntervals(cache.every), after=sourceIntervals(updated.intervalMs);
      const changed=new Map(Object.entries(after).filter(([key,ms])=>ms!==before[key]));
      cache.reschedule(changed,updated.holdMs);
      for(const key of Object.keys(cache.every))if(!Object.hasOwn(updated.intervalMs,key))delete cache.every[key];
      Object.assign(cache.every,updated.intervalMs);
    }
    cfg=updated;
    Object.assign(slowSettings,updated.slowLog);
    syncCareTimer();
    configError=null;
  }
  function checkConfig() {
    if (checking || now()<nextCheck) return checking;
    nextCheck=now()+10000;
    checking=reload().catch(e=>{configError=e.message;}).finally(()=>{checking=null;});
    return checking;
  }
  const matches=new WeakMap(),derived=snapshotMemo();
  function currentMatch(active,state,settings,at) {
    const {exp,status}=state;
    if (exp?.data?.configured===false) { matches.delete(active); return null; }
    if (steady(exp,at) && steady(status,at)) {
      const rules=exp.data.exceptions?.rules ?? [];
      if(!matches.has(active))matches.set(active,{memo:snapshotMemo()});
      const entry=matches.get(active);
      entry.value=entry.memo({exp,status},settings,at,null,()=>{
        const value=reconcile(exp.data.experiments,status.data,settings.aliases,at,rules);
        active.sources.get('status').load.setExceptions?.(rules,settings.aliases);
        return value;
      });
    } else if (!usable(exp,at) || !usable(status,at)) matches.delete(active);
    return matches.get(active)?.value ?? null;
  }
  let nextBoards=0,boardWork,closed=false,lastBoard;
  async function syncTokens(active,work){
    if(!active.meter)return;
    await work;
    await active.sources.get('tokens')?.pending;
    if(!closed && active===cache && active.meter.changed(active.sources.get('teams')))
      await active.collect('tokens',true);
  }
  async function activity(active,provider){
    await syncTokens(active,active.meter?.supplement(provider));
    const tokens=active.sources.get('tokens');
    if(!closed && active===cache && tokens?.ok && !tokens.partial)return tokens.data?.sessions;
  }
  async function updateBoards() {
    const active=cache, settings=cfg;
    await syncTokens(active,active.meter?.due());
    if(closed || active!==cache)return;
    await collectBoardSources(active);
    if(closed || active!==cache)return;
    const state=active.snapshot();
    if(usable(state.teams,now()) && usable(state.tokens,now()) && state.tokens.data?.loading){nextBoards=now()+1000;return;}
    const at=now(),kst=at+9*3600000;
    const key=JSON.stringify([sourceKey(state,at,boardSources),Math.floor(kst/86400000),dailyDue(settings,kst)]);
    if(at-active.lastRequest>=30000 && lastBoard?.settings===settings && lastBoard.key===key)return;
    const match=currentMatch(active,state,settings,at);
    await publishBoards(path.join(root,'status'),observedState(state,at),diagnose(state,settings,match,at,undefined,{resets:resets(state,at)}),at,settings.teams);
    lastBoard={settings,key};
  }
  const upkeepMark=failures('점검 알림');
  const sendUpkeep=notifyUpkeep(path.join(stateDir,'upkeep-notify.json'),run,upkeepMark);
  const upkeepEnabled=()=>!closed && upkeepNotificationsEnabled(cfg,server.address()?.port,sources);
  let nextUpkeep=0;
  async function checkUpkeep(){
    if(!upkeepEnabled() || now()<nextUpkeep)return;
    nextUpkeep=now()+600000;
    const active=cache,settings=cfg;
    const current=()=>active===cache && settings===cfg && upkeepEnabled();
    // With no open dashboard these sources may all be stale at the ten-minute tick.
    await Promise.all(['teams','agents','transcripts','contexts'].map(k=>active.collect(k)));
    if(current())await active.collect('upkeep');
    if(current())await sendUpkeep(active.snapshot(),settings,now(),current);
    return true;
  }
  const notifyCare=notifyCodexCare(path.join(stateDir,'codex-care-notified.json'),run,notices.care);
  const notifyRuleLeads=notifyRules(path.join(stateDir,'rule-notify.json'),run,notices.rules);
  const neon=neonNotifier(path.join(stateDir,'neon-notify.json'),run,now);
  const neonEnabled=()=>!closed && !sources && neonNotificationsEnabled(cfg,server.address()?.port);
  let nextNeon=0;
  function checkNeon(){
    const active=cache,settings=cfg;
    const current=()=>active===cache && settings===cfg && neonEnabled();
    return neon.tick(settings,async()=>{
      await active.collect('teams');
      const teams=active.snapshot().teams;
      return teams?.ok && steady(teams,now())?teams.data:null;
    },current);
  }
  let careTimer,careWork,historyWork,nextCare=0,nextHistory=0,nextCareTick=0,timerKey;
  async function checkHistory() {
    const active=cache,settings=cfg,store=history;
    if (!active.sources.get('rules')?.data?.list) await active.collect('rules');
    const rules=active.sources.get('rules');
    if (closed || active!==cache || !rules?.ok || !Array.isArray(rules.data?.list)) return;
    const reader=await workspaceReader(settings.paths.workspace,undefined,settings.localDrives);
    const changed=await store.poll({reader,list:rules.data.list,rulefmt:settings.rulefmt,now:now()});
    if (!closed && active===cache && (changed.added || changed.removed)) {
      await rules.pending;
      if (!closed && active===cache) await active.collect('rules',true);
    }
  }
  function syncCareTimer() {
    const port=server.address()?.port;
    const watch=cfg.rulefmt?.history && cache.sources.has('rules') && (historyIsTest?!!port:port===8090);
    const notify=!sources && (upkeepEnabled() || careNotificationsEnabled(cfg,port) || ruleNotificationsEnabled(cfg,port));
    const interval=Math.min(60000,watch?cfg.rulefmt.history.pollSeconds*1000:60000);
    const enabled=neonEnabled(), idle=!watch && !notify && !enabled;
    const key=[!!watch,notify,enabled,interval].join('/');
    if (idle || timerKey!==key) {clearInterval(careTimer);careTimer=null;}
    if (!enabled)nextNeon=0;
    if (idle) return;
    function pollNeon(at){
      if(enabled && at>=nextNeon){
        nextNeon=at+60000;
        checkNeon();
      }
    }
    pollNeon(now());
    timerKey=key;
    careTimer??=setInterval(()=>{
      const at=now();
      pollNeon(at);
      if (watch && !historyWork && at>=nextHistory) {
        const period=cfg.rulefmt.history.pollSeconds*1000;
        nextHistory=at+period-(nextHistory?(at-nextHistory)%period:0);
        historyWork=checkHistory().catch(e=>console.error('규칙 직전 판 수집 실패 · '+e.message)).finally(()=>{historyWork=null;});
      }
      if (notify && !careWork && at>=nextCareTick) {
        nextCareTick=at+60000;
        careWork=Promise.all([independently(notices.rules,checkRules,now),independently(notices.care,checkCare,now),
          independently(upkeepMark,checkUpkeep,now)]).finally(()=>{careWork=null;});
      }
    },interval).unref();
  }
  async function checkRules() {
    const active=cache;
    const port=server.address()?.port;
    if (ruleNotificationsEnabled(cfg,port) && active.sources.has('rules')) {
      await active.meter?.due();
      if(closed || active!==cache)return;
      await active.collect('rules');
      const rules=active.snapshot().rules;
      if (!closed && active===cache && steady(rules,now()) && rules.ok) {
        await notifyRuleLeads(rules.data,cfg,port,now());
        return !!rules.data?.load?.ready && !rules.data.load.error;
      }
    }
  }
  async function checkCare() {
    const active=cache,port=server.address()?.port;
    if ((cfg.tools && !cfg.tools.includes('codex')) || !careNotificationsEnabled(cfg,port) || now()<nextCare) return;
    nextCare=now()+600000;
    await syncTokens(active,active.meter?.due());
    if(closed || active!==cache)return;
    const keys=['teams','rollouts','tokens','quota','claudeLimits','codexProcesses'].filter(k=>active.sources.has(k));
    await Promise.all(keys.map(k=>active.collect(k)));
    if(closed || active!==cache || !careNotificationsEnabled(cfg,server.address()?.port))return;
    const at=now(),care=codexCare(observedState(active.snapshot(),at),cfg,at);
    noteEvidence('A4',new Date(at).toISOString());
    await notifyCare(care.notice,cfg,server.address()?.port,at);
    return true;
  }
  const pollAgy=agyUsagePoller();
  async function collectCodex(commit) {
    const active=cache;
    await active.collect('quota');
    if(closed || active!==cache)return;
    resets(active.snapshot(),now());
    commit();
    await active.collect('quota',true);
    resets(active.snapshot(),now());
  }
  async function readClaude() {
    const active=cache;
    await active.collect('claudeLimits');
    const limits=active.sources.get('claudeLimits');
    if(closed || active!==cache || !limits?.ok)return {};
    return {limits:limits.data,latest:()=>activity(active,'Claude')};
  }
  async function collectClaude() {
    const active=cache;
    await active.sources.get('claudeLimits')?.pending;
    if(!closed && active===cache)await active.collect('claudeLimits',true);
  }
  async function readAgy() {
    const active=cache;
    await active.collect('agyUsage');
    const quota=active.sources.get('agyUsage'),tokens=active.sources.get('tokens');
    if(closed || active!==cache || !quota?.ok || !tokens?.ok || tokens.partial)return {};
    return {quota:quota.data,latest:()=>activity(active,'Gemini')};
  }
  async function collectAgy() {
    const active=cache;
    await active.sources.get('agyUsage')?.pending;
    if(!closed && active===cache) await active.collect('agyUsage',true);
  }
  const timer=setInterval(()=>{
    if(checkConfig())return;
    cache.poll();
    if (cache.sources.has('services')) cache.collect('services');
    if (cache.sources.has('pcMemory')) cache.collect('pcMemory');
    if(cache.meter?.changed(cache.sources.get('teams'))) cache.collect('tokens',true);
    const active=cache;
    const current=()=>!closed && !checking && cache===active && cfg.intervalMs;
    if(!cfg.tools || cfg.tools.includes('gemini'))pollAgy(cfg,sources,server.address()?.port,now(),collectAgy,readAgy,current);
    if(!cfg.tools || cfg.tools.includes('claude'))pollClaude(cfg,sources,server.address()?.port,now(),collectClaude,readClaude,current);
    if((!cfg.tools || cfg.tools.includes('codex')) && operating(cfg,server.address()?.port,sources))codex.check(cfg.intervalMs.codexCheck,collectCodex);
    if(!sources && cfg.paths.db!==cfg.paths.testDb && !boardWork && now()>=nextBoards) {
      nextBoards=now()+300000;
      boardWork=updateBoards().catch(()=>console.error('팀 상태판 갱신 실패')).finally(()=>{boardWork=null;});
    }
  },1000).unref();
  const server = http.createServer(async (req, res) => {
    const started=performance.now();
    let pathname='', bytes=0, parts;
    res.once('finish',()=>logger.request({path:pathname,ms:performance.now()-started,status:res.statusCode,bytes,parts}));
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const send = (code, body, type = 'application/json') => {
      const sendStarted=performance.now();
      const buffer=Buffer.isBuffer(body) ? body : Buffer.from(type === 'application/json' ? JSON.stringify(body) : body);
      const finish=(data,compressed=false)=>{
        if(res.destroyed)return;
        if(compressed)res.setHeader('Content-Encoding','gzip');
        bytes=data.length;
        res.writeHead(code, { 'Content-Type': Buffer.isBuffer(body) ? type : type + '; charset=utf-8', 'Content-Length':bytes });
        res.end(data);
        if (parts) parts.sendMs=performance.now()-sendStarted;
      };
      if(type==='application/json' && buffer.length>=4096){
        res.setHeader('Vary','Accept-Encoding');
        if(acceptsGzip(req.headers['accept-encoding']))
          return gzip(buffer,{level:1},(err,data)=>err?finish(buffer):finish(data,true));
      }
      finish(buffer);
    };
    try {
      const url = new URL(req.url, 'http://' + host);
      pathname=url.pathname;
      const port = req.socket.localPort;
      if (![host + ':' + port, 'localhost:' + port].includes(req.headers.host)) return send(403, { error: 'Host 확인 필요' });
      if (req.method === 'POST' && ['/api/refresh','/api/split-mode'].includes(url.pathname)) {
        if (req.headers.origin !== 'http://' + req.headers.host || req.headers['x-console-token'] !== token)
          return send(403, { error: 'Origin 또는 토큰 확인 필요' });
        if(url.pathname==='/api/split-mode') {
          const input=await modeRequest(req);
          if(!input || url.search)return send(400,{error:'invalid'});
          const active=cache;
          if(!active.splitMode)return send(403,{error:'disabled'});
          const result=await active.splitMode.changeSplitMode(input.mode,input.revision);
          if([200,409,503].includes(result.status)) {
            await active.sources.get('splitMode').pending;
            await active.collect('splitMode',true);
          }
          return send(result.status,result);
        }
        const requested=url.searchParams.get('source');
        const source=requested==='codexCheck'?'quota':requested;
        if (source !== null && !cache.sources.has(source)) return send(400, { error: '알 수 없는 출처' });
        if(requested==='codexCheck' && (operating(cfg,port,sources) || (sources && fixtureCodex))) {
          if(!await codex.check(0,collectCodex,true))return send(502,{error:'Codex 한도 조회 실패'});
        }
        if(source==='claudeLimits') {
          const {ok,reason}=await pollClaude.checkNow(cfg,sources,port,now(),collectClaude);
          if(!ok)return send(502,{error:'Claude check 실패 · '+reason});
        }
        if(source==='agyUsage') {
          const {ran,ok,reason}=await pollAgy.checkNow(cfg,sources,port,now(),collectAgy);
          if(ran && !ok) return send(502,{error:'agy usage 실패 · '+reason});
        }
        // A targeted refresh also renews interest, without forcing unrelated sources.
        await cache.refresh(source ? [source] : undefined,true);
        return send(200, { ok: true });
      }
      if (req.method !== 'GET') return send(404, { error: '경로 없음' });
      if (assets.has(url.pathname)) {
        const [name, type] = assets.get(url.pathname);
        const font = type === 'font/woff2';
        const directory=sources && fixtureAssets || path.join(root,'public');
        let filename=path.join(directory,name);
        if (!font) {
          const meta=await stat(filename,{bigint:true}).catch(e=>{
            if(e.code!=='ENOENT')throw e;
            if(name==='brand/logo.svg'){
              filename=path.join(directory,'marks/gs.svg');
              return stat(filename,{bigint:true});
            }
            if(!name.startsWith('marks/'))throw e;
          });
          if(!meta){
            const initial=name.includes('antigravity')?'G':name.split('/')[1][0].toUpperCase();
            return send(200,'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><text x="10" y="16" text-anchor="middle" fill="#74899c">'+initial+'</text></svg>',type);
          }
          const {mtimeNs,size}=meta;
          // The HTML also contains this server's request token.
          const generation=name==='index.html'?'-'+serverStarted:'';
          const tag='"'+mtimeNs+'-'+size+generation+'"';
          const matches=req.headers['if-none-match']?.split(',').some(item=>{
            const value=item.trim();
            return value==='*' || value.replace(/^W\//,'')===tag;
          });
          if(matches){
            res.writeHead(304,{'Cache-Control':'no-cache',ETag:'W/'+tag});
            return res.end();
          }
          const file=await readFile(filename,'utf8');
          res.setHeader('Cache-Control','no-cache');
          res.setHeader('ETag','W/'+tag);
          return send(200, name === 'index.html' ? file.replace('__CONSOLE_TOKEN__', token).replace('<!--layout-->',
            '<link rel="stylesheet" href="/dashboard.css"><script type="module" src="/dashboard.mjs"></script>') : file, type);
        }
        const fontBytes=await readFile(filename);
        res.setHeader('Cache-Control','max-age=86400');
        return send(200,fontBytes,type);
      }
      const detailKey=detailKeys.get(url.pathname);
      if (detailKey) {
        if (req.headers['x-console-token']!==token) return send(403,{error:'Forbidden'});
        const query=url.searchParams, rev=Number(query.get('rev'));
        if (!query.get('instance') || !/^\d+$/.test(query.get('rev')) || !Number.isSafeInteger(rev) ||
            query.size!==2) return send(400,{error:'Invalid revision'});
        const source=cache.sources.get(detailKey);
        if (!source?.data) return send(503,{error:'Source unavailable'});
        if (query.get('instance')!==instance || source.rev!==rev) return send(409,{error:'Source changed'});
        if(detailKey==='exp')return send(200,{instance,rev,experiments:expForWire(source.data).experiments});
        if(detailKey==='optimizationLog')return send(200,{instance,rev,log:source.data});
        const {load,lost,list}=source.data;
        return send(200,{instance,rev,load,lost,list});
      }
      if (url.pathname === '/api/rules/file') {
        const key=url.searchParams.get('key'), missing={error:'목록에 없는 파일'};
        const row=cache.sources.get('rules')?.data?.list?.find(f=>f.key===key);
        if (!row || url.searchParams.has('path')) return send(404,missing);
        const reader=await workspaceReader(cfg.paths.workspace,undefined,cfg.localDrives);
        let doc;
        try {doc=await reader.read(row.file);}
        catch(e) {if (!['ENOENT','ENOTDIR'].includes(e.code)) throw e;}
        if (!doc) return send(404,missing);
        const {size,mtime,text,truncated}=doc;
        return send(200,{file:row.file,kind:row.kind,kib:size/1024,mtime,text,truncated});
      }
      if (url.pathname === '/api/token-weeks.csv') {
        const file=sources ? fixtureLedger : path.join(testMeterDir ?? stateDir,ledgerFilename);
        res.setHeader('Content-Disposition','attachment; filename="token-weeks.csv"');
        return send(200,weeksCsv(readWeeks(file)),'text/csv');
      }
      if (url.pathname === '/api/token-ledger.csv') {
        const file=sources?fixtureLedger:path.join(testMeterDir ?? stateDir,ledgerFilename);
        if(!file || !cache.sources.has('teams'))return send(503,{error:'토큰 장부 준비 중'});
        await cache.collect('teams');
        const teams=cache.sources.get('teams');
        if(!teams.ok)return send(503,{error:'팀 명부 확인 필요'});
        let rows;
        try {rows=readLedger(file);} catch(e) {
          if(e.errcode===14)return send(503,{error:'토큰 장부 준비 중'});
          throw e;
        }
        res.setHeader('Content-Disposition','attachment; filename="token-ledger.csv"');
        return send(200,ledgerCsv(ledgerGroups(rows,teams.data,readTeams(file))),'text/csv');
      }
      if (url.pathname === '/api/snapshot') {
        parts={checkMs:0,waitMs:0,buildMs:0,sendMs:0};
        const checkStarted=performance.now();
        await checkConfig();
        parts.checkMs=performance.now()-checkStarted;
        const active=cache, settings=cfg, generation=instance;
        const same=url.searchParams.get('instance')===generation;
        let since=same ? Number(url.searchParams.get('since') ?? -1) : -1;
        if (!Number.isSafeInteger(since)) since=-1;
        const resumed=now()-active.lastRequest>=30000;
        let waiting=false;
        const hidden=url.searchParams.get('hidden')==='1';
        const waitForSources=hidden ? active.hiddenDue() : resumed || since<0;
        const scan=active.meter?.touch();
        const pending=[];
        if(scan)pending.push(syncTokens(active,scan));
        if(hidden)pending.push(active.hidden());
        else active.touch();
        if (waitForSources) {
          for (const [key,s] of active.sources) if (s.pending && (hidden || !steady(s,now()))) {
            active.rechecking.add(key);
            pending.push(s.pending);
          }
          if (pending.length) {
            const waitStarted=performance.now();
            let timer;
            try { await Promise.race([Promise.all(pending),new Promise(resolve=>{timer=setTimeout(()=>{waiting=true;resolve();},1000);})]); }
            finally { clearTimeout(timer); parts.waitMs=performance.now()-waitStarted; }
          }
        }
        const buildStarted=performance.now();
        const state=active.snapshot(), changed=active.changes(since);
        const at=now(),checkedAt=new Date(at).toISOString();
        const match=currentMatch(active,state,settings,at);
        noteEvidence('A4',checkedAt);
        const {compactLimit,rotateBaseline,idleHours}={...careDefaults,...settings.codexCare};
        const teams=(settings.teams ?? []).map(({code,folder,kind,work})=>({
          code,folder,kind,work,...(work==='orders' && {orderIndex:folder+'\\_ops\\orders\\INDEX.md'})
        }));
        const layout={teams,tools:settings.tools,systemLead:settings.roles?.systemLead,codexCheck:settings.intervalMs.codexCheck,codexCare:{compactLimit,rotateBaseline,idleHours},work:settings.work,teamStyle:settings.teamStyle,pausedTeams:settings.pausedTeams,issues:settings.issues,context:settings.context,verifyShowTurns:settings.codexCare?.verify?.showTurns,cacheTtlMinutes:settings.cacheTtlMinutes ?? 60,
          aliases:settings.aliases,statusLabels:settings.statusLabels,privateMonitor:settings.privateMonitor,publicMonitor:settings.publicMonitor};
        const notify={rules:notices.rules.last(),care:notices.care.last()};
        const changes=resets(state,at);
        const matchVersion=versionOf(match);
        const {care,tracking,pc,judgments:allJudgments}=derived(state,settings,at,[notify,changes,matchVersion],()=>{
          const model=sessionModel(state,at);
          const care=settings.tools && !settings.tools.includes('codex')?undefined:codexCare(observedState(state,at),settings,at,model.nodes);
          const tracking=new Map(),pc=pcSuggestions(state,settings,at);
          const judgments=diagnose(state,settings,match,at,undefined,{model,care,tracking,pc,notify,resets:changes});
          return {care,tracking,pc,judgments};
        });
        const cursor=active.cursor;
        const persistent=operating(settings,server.address()?.port,sources);
        const trackIssues=persistent?(persistedIssues ??= issueTracker(path.join(stateDir,'issue-tracking.json'))):memoryIssues;
        // Timed notices expire by clock alone. Keep mute metadata without permanent unresolved records.
        const tracked=changes.length?allJudgments.filter(row=>!row.subject.startsWith('reset/')):allJudgments;
        const result=await trackIssues({judgments:tracked,tracking,settleMinutes:settings.issues.settleMinutes,roles:settings.roles,state:{...state,ruleNotify:notices.rules.source(),careNotify:notices.care.source()},at,current:()=>active===cache && settings===cfg});
        const {settling,...history}=result ?? {};
        const issueTracking=result && history;
        const settlingSubjects=new Set(settling);
        const judgments=settlingSubjects.size?allJudgments.filter(row=>!settlingSubjects.has(row.subject)):allJudgments;
        if(issueTracking)for(const {provider,until} of changes) {
          const openedAt=new Date(until-86400000).toISOString();
          issueTracking.active['reset/'+provider]={firstSeenAt:openedAt,openedAt,reopens:0,owner:'사용자',condition:'관측 후 24시간 경과',missing:[]};
        }
        const neonNotify=sources?fixtureNeon?.() ?? null:neonEnabled()?neon.summary():null;
        const versions={layout:versionOf(layout),judgments:versionOf([judgments,pc,neonNotify,notify]),
          issueTracking:versionOf(issueTracking ?? null),match:matchVersion};
        const have=since<0 ? [] : (url.searchParams.get('have') || '').split('.');
        const [haveLayout,haveJudgments,haveTracking,haveMatch]=have.length===4 ? have : [];
        const payload={instance:generation,serverStarted,cursor,sources:changed,
          issueTracking:haveTracking===versions.issueTracking ? undefined : issueTracking,
          notify:haveJudgments===versions.judgments ? undefined : notify,
          neonNotify:haveJudgments===versions.judgments ? undefined : neonNotify,
          pcSuggestions:haveJudgments===versions.judgments ? undefined : pc,
          match:haveMatch===versions.match ? undefined : match,
          versions,layout:haveLayout===versions.layout ? undefined : layout,aliases:haveLayout===versions.layout ? undefined : settings.aliases,
          judgments:haveJudgments===versions.judgments ? undefined : judgments,codexCare:since<0 ? care : undefined,
          checkedAt,rechecking:waiting || active.rechecking.size>0,
          restartRequired:(settings.port ?? 8090)!==startupPort,configError,
          db:settings.paths.db,test:testDatabase(settings.paths)};
        parts.buildMs=performance.now()-buildStarted;
        return send(200,payload);
      }
      send(404, { error: '경로 없음' });
    } catch (e) { send(e.status || 500, { error: e.message }); }
  });
  server.once('listening',()=>{
    logger=slowLog(path.join(testMeterDir ?? stateDir,'slow-'+server.address().port+'.jsonl'),slowSettings,{now,sources:()=>cache.sources});
    syncCareTimer();
  });
  server.cleaned=new Promise(resolve=>server.once('close',resolve)).then(async()=>{
    closed=true;
    clearInterval(timer);
    await checking;
    clearInterval(careTimer);
    if (!sources) cache.sources.get('pcMemory')?.load.close();
    await Promise.allSettled([historyWork,careWork,boardWork,...Array.from(cache.sources.values(),s=>s.pending)]);
    await logger?.close();
    await meter?.close();
    if(testMeterDir && path.dirname(testMeterDir)===testRoot)
      await rm(testMeterDir,{recursive:true,force:true,maxRetries:5});
  });
  return server;
}

function listenFailure(port,error) {
  const reason=error.code==='EADDRINUSE'?'in use — another console is running':error.message;
  console.error('port '+port+' '+reason+', exiting ('+error.code+')');
}

export async function claimPort(port,host) {
  const probe=net.createServer(socket=>socket.destroy());
  try {
    probe.listen(port,host);
    await once(probe,'listening');
    await new Promise(resolve=>probe.close(resolve));
  } catch(error) {
    listenFailure(port,error);
    process.exit(1);
  }
}

export function listenOrExit(server,port,host,{exit=process.exit}={}) {
  let started=false;
  server.on('error',error=>{
    if(started)return console.error(error.message);
    listenFailure(port,error);
    exit(1);
  });
  server.listen(port,host,()=>{
    started=true;
    console.log('에이전트 콘솔 http://'+host+':'+server.address().port);
  });
}

export function handleSignals(server,proc=process) {
  let stopping=false;
  const stop=()=>{
    if(stopping)return proc.exit(1);
    stopping=true;
    const deadline=setTimeout(()=>proc.exit(1),10000);
    server.close();
    server.cleaned.then(()=>{
      clearTimeout(deadline);
      proc.exit(0);
    },error=>{
      console.error(error);
      proc.exit(1);
    });
  };
  proc.on('SIGINT',stop);
  proc.on('SIGTERM',stop);
}

if (import.meta.main) {
  const settings=await config();
  const port = Number(process.env.CONSOLE_PORT ?? settings.port ?? 8090);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('CONSOLE_PORT는 1~65535 사이의 정수여야 합니다.');
  checkPort(settings,port);
  if(port===8090)errorLog(path.join(root,'state','console-8090.err.log')).install();
  await claimPort(port,host);
  const server = await createConsole(settings);
  handleSignals(server);
  listenOrExit(server,port,host,{exit:process.exit});
}
