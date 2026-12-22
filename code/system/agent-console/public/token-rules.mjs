import {elapsed,compactTokens as thousands,fullNumber} from './format.mjs';
import {esc,ko,teamLabel} from './labels.mjs';
import {sessionModel,sessionState,usable,value} from './hierarchy.mjs';
import {weeklyViews,providers} from './provider-usage.mjs';
import {codexThreads,inactiveThread} from './codex-threads.mjs';

export const sessionSources=['agents','rollouts','teams','transcripts'];
const names=[...providers,'Gemini'];
const inline=text=>esc(text).replace(/`([^`]+)`/g,'<code>$1</code>');

function lastTurn(thread,now) {
  if(thread.activity==='busy')return 'Working';
  if(thread.lastTurnAt==null)return '—';
  const minutes=Math.max(0,Math.floor((now-thread.lastTurnAt)/60000));
  return elapsed(minutes)+' ago';
}

function threadTable(threads,threshold,now,{table,rich,statusMark},teams) {
  const rank=t=>t.rotate.dormant?1:t.rotate.due?0:2;
  const sorted=threads.toSorted((a,b)=>rank(a)-rank(b) || (b.baseline??-1)-(a.baseline??-1) || a.name.localeCompare(b.name));
  const titled=(text,title)=>rich(text,'<span title="'+esc(title)+'">'+esc(text)+'</span>');
  const rows=sorted.map(t=>{
    const limit={new:'New',old:'Old',unknown:'Unknown'}[t.config];
    const baseline=t.baseline==null?'—':thousands(t.baseline)+' / '+thousands(threshold);
    const hint=fullNumber(t.baseline)+' / '+fullNumber(threshold);
    const team=teams.find(row=>row.name===t.team || row.abbr===t.team);
    let baselineCell=t.baseline==null?baseline:titled(baseline,hint);
    if(t.rotate.reasons.some(reason=>reason.startsWith('baseline ')))
      baselineCell=rich(t.baseline,'<span title="'+hint+'">'+statusMark('warn',baseline)+'</span>');
    else if(t.baselineHits===1)
      baselineCell=titled(baseline+' · 1/2','압축 뒤 한 번 '+thousands(threshold)+' 이상 · 다음 압축도 넘으면 교체 · '+hint);
    const next=t.rotate.dormant?'Next use: new thread':t.rotate.due?'Rotate between tasks':'Keep';
    return [titled(t.name,t.id.slice(0,8)),titled(teamLabel(t.code || team?.abbr || t.team) || '—',t.folder || team?.name || t.team),lastTurn(t,now),
      baselineCell,titled(limit,t.evidence),
      t.rotate.due?rich(next,statusMark(t.rotate.dormant?'idle':'warn',next)):next];
  });
  return '<h3>Codex threads · rotation (X2 · X3)</h3>'+
    table('codex-threads',['Thread','Team','Last turn','Baseline','Limit','Next'],rows,'No Codex threads in the last 7 days');
}

function ruleCards(rows,state,layout,nodes,threads,now,statusMark,usage=weeklyViews(state,now,layout.issues.quotaHours)) {
  const {codexCare:care,issues,context}=layout,threshold=issues.quotaWarn+'%';
  const expected={
    K1:[layout.cacheTtlMinutes+'분'],K2:[context.compactTokens/10000+'만',context.idleCompactTokens/10000+'만'],
    K3:[threshold],X2:[care.rotateBaseline/1000+'k'],X3:[care.idleHours+'시간'],X4:[threshold],A1:[threshold,issues.quotaHours+'시간']
  };
  function weekly(name,withThreshold=false) {
    const {percent,stale,text:label}=usage[name];
    if(!Number.isFinite(percent))return (withThreshold?'':name+' ')+label;
    const text=name+' '+label+(!stale && withThreshold?' / '+threshold:'');
    return !stale && percent>=issues.quotaWarn?statusMark('warn',text):esc(text);
  }
  const active=threads.filter(t=>!inactiveThread(t.activity,t.lastTurnAt,now,care.idleHours));
  const due=active.filter(t=>t.rotate.due).length, dueText='Due '+due+' of '+active.length;
  const dormant=nodes.filter(n=>n.kind==='Claude' && n.id && !n.observation && !n.archived && sessionState(n)==='dormant');
  const observations={
    B1:esc(value(state.splitMode,now)?.mode ?? 'Unknown'),
    K1:sessionSources.every(key=>usable(state[key],now))?'Dormant Claude '+dormant.length:'Not observed',
    K3:weekly('Claude',true),X2:due?statusMark('warn',dueText):dueText,X3:'Next use '+threads.filter(t=>t.rotate.dormant).length,
    X4:weekly('Codex',true),A1:names.map(name=>weekly(name)).join(' · ')
  };
  function item({id,rule,criterion,basis}) {
    const missing=(expected[id] || []).filter(fragment=>!criterion.includes(fragment));
    return '<li data-rule="'+esc(id)+'" title="'+esc(basis)+'"><span class="token-rule-id">'+esc(id)+'</span> '+
      '<span lang="ko">'+inline(rule)+'</span><div>Criterion <span lang="ko">'+inline(criterion)+'</span></div>'+
      (missing.length?'<div>'+statusMark('warn','Console uses '+missing.join(' · '))+'</div>':'')+
      (observations[id]?'<div>Now '+observations[id]+'</div>':'')+'</li>';
  }
  const card=(name,items,attribute)=>'<section'+attribute+'><h4>'+name+'</h4><ul>'+items.map(item).join('')+'</ul></section>';
  const shown=rows.map(r=>r.id).filter(id=>observations[id] && (!['K3','X4'].includes(id) || !rows.some(r=>r.id==='A1')));
  const summary=shown.length?'Now '+shown.map(id=>observations[id]).join(' · '):'Rules';
  return '<h3>Rules · TOKENS.md §2</h3><details class="token-now" data-detail="token-rules"><summary>'+summary+'</summary><div class="token-rules">'+
    names.filter(p=>!layout.tools || layout.tools.includes(p.toLowerCase())).map(p=>card(p,rows.filter(r=>r.provider===p),' data-rules="'+p+'"')).join('')+
    card('All providers',rows.filter(r=>!names.includes(r.provider)),' class="all-rules"')+'</div></details>';
}

export function tokenRulesView(state,layout,now,helpers) {
  const nodes=helpers.nodes ?? sessionModel(state,now).nodes;
  const show=!layout.tools || layout.tools.includes('codex');
  const threads=show?codexThreads(state,layout.codexCare,now,nodes):[];
  const rules=state.tokenRules?.ok && value(state.tokenRules,now);
  const cards=rules?.rows?ruleCards(rules.rows,state,layout,nodes,threads,now,helpers.statusMark,helpers.usage):
    '<p class="muted">Cannot read TOKENS.md §2</p>';
  return show?cards+threadTable(threads,layout.codexCare.rotateBaseline,now,helpers,value(state.teams,now)?.teams || []):cards;
}
