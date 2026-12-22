// node tools/rulefmt-check.mjs [--cost | --use | --json | --history | --close-lost <id> --by <역할>]
import path from 'node:path';
import {config,root,rulesSource} from '../lib/sources.mjs';
import {closeLost,reportedCount} from '../lib/rule-lost.mjs';
import {watchRosters} from '../lib/rosters.mjs';

function printCost(report) {
  const {load,list}=report;
  if (load.error) throw Error(load.error);
  const sizes=new Map(list.map(r=>[r.file,r.kib]));
  const row=(...cells)=>console.log(cells.join('\t'));
  if (!load.ready) row('비용 · W · 읽기','준비 중');
  else if (!load.codexKnown) row('Codex 읽기','미확인');
  if (load.ready) row('팀','파일','KiB','W Codex','W Claude','W 읽기','읽기 7일','Codex 읽기 7일','비용','목표 KiB','넘음','Codex 주 %p','Claude 하루 token');
  for (const [team,files] of Object.entries(load.teams)) for (const file of files) {
    const f=load.files[file];
    row(team,file,sizes.get(file).toFixed(1),f.wCodex.toFixed(1),f.wClaude.toFixed(1),f.wRead.toFixed(1),f.reads7,load.codexKnown?f.readsCodex7:'미확인',f.cost.toFixed(1),
      f.target?.toFixed(1) ?? '—',f.over?'▲':'—',f.codexPctWeek.toFixed(2),Math.round(f.claudeTokensDay));
  }
  row('역할','provider','창 폴더','창 근거','하루 request','묶음 KiB','파일 수','카드','상태판','못 푼 참조');
  for (const r of load.roles.filter(r=>r.open)) row(r.role,r.provider,r.window ?? '—',r.windowFrom,r.perDay?.toFixed(1) ?? '준비 중',r.bundleKiB.toFixed(1)+(r.bundleKiB>report.bundleKiB?' 넘음':r.bundleKiB>=report.bundleKiB*report.warnRatio?' 주의':''),r.files,r.card,r.board,r.missing);
  if (!load.ready) return;
  row('미등록 session',load.unmapped.sessions,'하루 request',load.unmapped.perDay.toFixed(1));
  row('주 기록',load.weeks.count,'마지막 주',load.weeks.last ?? '—','두 주 이어 넘음',load.twoWeeks.length,...load.twoWeeks.map(f=>f.file));
}

export async function runCheck(cfg,rosters,stateDir,args) {
  const report=await rulesSource(cfg,rosters,()=>false,stateDir)();
  if (report.configError && !args.includes('--json')) throw Error(report.configError);
  const arg=k=>args.includes(k)?args[args.indexOf(k)+1]:undefined;
  if (args.includes('--close-lost')) {
    if (process.env.CONSOLE_PORT==='8095' && path.resolve(stateDir)===path.resolve(root,'state')) throw Error('8095 묶음 닫기에는 임시 RULEFMT_STATE_DIR가 필요합니다.');
    if (report.load?.error && !report.lost) throw Error(report.load.error);
    const sets=Object.values(report.lost).flatMap(team=>team.sets);
    const roles=(await rosters()).teams.flatMap(t=>t.rows.map(r=>r.role));
    const result=await closeLost(path.join(stateDir,'rule-lost-closed.json'),sets,roles,arg('--close-lost'),arg('--by'),arg('--note'));
    console.log('묶음 닫음 · '+result.by+' · '+result.at);
  } else if (args.includes('--history')) {
    if (!report.history || !report.lost) throw Error(report.load?.error ?? '규칙 파일 기록을 읽을 수 없습니다.');
    console.log('살피는 파일 '+report.history.files+'개 · blob '+(report.history.bytes/1024/1024).toFixed(2)+' MiB');
    console.log('팀\t열린 콘솔 묶음\t다 남음');
    for (const team of new Set([...Object.keys(cfg.rulefmt.notify.to),...Object.keys(report.lost)])) {
      const sets=(report.lost[team]?.sets ?? []).filter(s=>s.source==='console' && !s.closed);
      console.log([team,sets.filter(s=>reportedCount(s.counts)>0).length,sets.filter(s=>!reportedCount(s.counts)).length].join('\t'));
    }
  } else if (args.includes('--json')) console.log(JSON.stringify(report));
  else if (args.includes('--cost')) printCost(report);
  else if (args.includes('--use')) {
    if (report.load.error) throw Error(report.load.error);
    console.log(['팀','실림','가리킴','code','auto','안 씀','archive 후보','닫힘','빠진 줄'].join('\t'));
    for (const team of new Set(report.list.map(r=>r.team))) {
      const uses=report.list.filter(r=>r.team===team).map(r=>r.use);
      const tiers=['loaded','pointed','code','auto',null].map(k=>report.load.ready?uses.filter(u=>u.tier===k).length:'준비 중');
      console.log([team,...tiers,report.load.ready?uses.filter(u=>u.candidate).length:'준비 중',
        uses.filter(u=>u.closed).length,report.lost[team]?.count ?? 0].join('\t'));
    }
    for (const {team,file,use} of report.list) if (use.deleteReason)
      console.log([team,file,use.deleteReason].join('\t'));
  } else {
    const {findings,at,files,counts,renames}=report;
    const summary={at,files,counts,renames};
    for (const {team,check,file,detail,note} of findings) console.log([team,check,file,detail,note].join('\t'));
    console.log('뺀 것: 쉬는 팀 '+report.skipped.paused+' · 닫힌 기록 '+report.skipped.closed);
    console.log(JSON.stringify(summary));
  }
}

if (import.meta.main) try {
  const cfg=await config();
  const stateDir=process.env.CONSOLE_PORT==='8095' && process.env.RULEFMT_STATE_DIR || path.join(root,'state');
  await runCheck(cfg,watchRosters(cfg.paths,path.join(root,'templates','TEAM_TYPES.md')),stateDir,process.argv.slice(2));
} catch (e) { console.error('규칙 양식 검사 실패 · '+e.message); process.exitCode=1; }
