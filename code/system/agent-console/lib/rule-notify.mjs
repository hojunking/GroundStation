import path from 'node:path';
import {failures,noticeStore} from './failures.mjs';

import {expiredLost,reportedCount} from './rule-lost.mjs';

export const ruleNotificationsEnabled=(cfg,port,env=process.env)=>
  env.CONSOLE_PORT===undefined && port===8090 && cfg.port===8090 && cfg.paths.db!==cfg.paths.testDb && cfg.rulefmt.notify.enabled;

const kstDate=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Seoul'});

function teamChanges(team,report,prev,settings,now) {
  const candidates=report.list.filter(r=>r.team===team && r.use?.candidate).map(r=>r.file).sort();
  const sets=(report.lost?.[team]?.sets ?? []).filter(s=>s.source!=='archive' && !s.closed &&
    reportedCount(s.counts)>0 && !expiredLost(s,settings,now));
  const keys=[...candidates,...sets.map(s=>s.id)].sort();
  if (!Array.isArray(prev?.keys) || !prev.at) return {team,keys,retained:keys};
  const files=candidates.filter(f=>!prev.keys.includes(f)),fresh=sets.filter(s=>!prev.keys.includes(s.id));
  const retained=prev.keys.filter(k=>keys.includes(k));
  if (!files.length && !fresh.length) return {team,keys,retained};
  const names=files.slice(0,3).map(f=>path.posix.basename(f)).join(' · ')+(files.length>3?' 외 '+(files.length-3):'');
  const message=team+': 새 archive 후보 '+files.length+'개'+(names?': '+names:'')+
    ' · 새 빠진 줄 묶음 '+fresh.length+'개(줄 '+fresh.reduce((n,s)=>n+reportedCount(s.counts),0)+')';
  return {team,keys,retained,message};
}

export function notifyRules(file,send,mark=failures('규칙 알림'),save) {
  const store=noticeStore(file,'rules',mark,save);
  const retry=new Map();
  let sending=false;
  return async (report,cfg,port,now=Date.now(),env=process.env)=>{
    if (sending || !ruleNotificationsEnabled(cfg,port,env) || !report?.load?.ready || report.configError || report.load.error ||
        report.list.some(row=>row.use?.pending)) return;
    const {notify}=cfg.rulefmt;
    sending=true;
    try {
      let state=await store.read(now);
      if(!state)return;
      const today=kstDate.format(now),at=new Date(now).toISOString();
      const recipients=Map.groupBy(Object.keys(notify.to),team=>notify.to[team]);
      for (const [to,teams] of recipients) {
        if (now<(retry.get(to) ?? 0)) continue;
        const changes=teams.filter(team=>!notify.paused.includes(team)).map(team=>teamChanges(team,report,state[team],cfg.rulefmt.lost,now));
        const sentToday=teams.some(team=>state[team]?.day===today);
        const messages=changes.map(c=>c.message).filter(Boolean);
        const deliver=!sentToday && messages.length>0;
        try {
          if (deliver) {
            const msg='규칙 파일 점검 · '+messages.join(' / ')+
              ' · Ground Station 규칙 파일 서랍 · 처리한 묶음은 rulefmt-check --close-lost <묶음> --by <역할>';
            const args=[path.join(cfg.paths.system,'inbox','inbox.mjs'),'add','--to',to,'--from','Ground Station','--hold','--ref','system/FORMATS.md','--text',msg];
            if (!/^QUEUED\b/.test(await send(process.execPath,args))) throw Error('인박스 대기 등록 실패');
            mark('발송',null,now,to);
          }
          const next={...state};
          for (const change of changes) {
            const prev=state[change.team],keys=deliver?change.keys:change.retained;
            if (deliver || !prev?.at || JSON.stringify(keys)!==JSON.stringify(prev.keys))
              next[change.team]={...prev,keys,at,...(deliver?{day:today}:{})};
          }
          if (!changes.some(c=>next[c.team]!==state[c.team])) continue;
          if(!await store.commit(next,now)){retry.set(to,now+600000);break;}
          state=next;
          retry.delete(to);
        } catch(e) {
          mark('발송',e,now,to);
          retry.set(to,now+600000);
        }
      }
    } finally {sending=false;}
  };
}
