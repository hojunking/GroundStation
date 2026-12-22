import {elapsed as minutesText,fullNumber,tokenHtml,timeHtml,stampMs,fullTime} from './format.mjs';
import {ruleError,ko, categoryLabel, gpuMatchLabel} from './labels.mjs';
import { orderReports } from './orders.mjs';
import { feedback, $, $$, esc, setText, state, data, dash, badge, rich, tag, statusMark, copyId, empty, heading, roleHeading, teamAttributes, teamStyle, workPrefix,
  cellHtml, metricLink, regions, consoleLayout, comparison, hostLabel, autoStarting, table, panel, redraw, jobQueueLink,
  DAY, KST, kstDay, etaView, warningTypes, showPage, stamp, age, timeCell, teamName,
  totalDefinition, statusLabel, judgments, wakeCost, exceptionCounts, ruleDetails } from './kit.js';
import { view, usable, graphFromSources, limitTime, sessionModel, sessionState, sessionCounts, roleBucket, roleHints, indexedTeams, activityDisplay, familyLabel, contextLevel } from './hierarchy.mjs';
import { runnerReason, latestFinish, idleFields, idleMinutes, duration, gpuState, fleetRows, timeRange, scheduleLanes, packGpuBars, experimentColors, isNewExperiment, experimentTeam, experimentTip, hasTarget, queueReason, queueIdleGpus } from './schedule.mjs';
import { installOptimize } from './optimize.mjs';
import { installTokenPanel } from './token-panel.mjs';
import { idleGpuCount, serverCard, pcCard } from './server-cards.mjs';

const teamFolder=folder=>consoleLayout?.teams?.find(t=>t.folder===folder);
const systemTeam=code=>consoleLayout?.teams?.find(t=>t.kind==='system' && t.code===code);
const list = key => data(key) || [];
const listExperiments = () => data('exp')?.experiments || [];
const fleet = () => fleetRows(consoleLayout?.aliases || {}, list('status'));
const contextConfig = () => consoleLayout?.context ?? {};
let selectedNode;
const graph = (allRosterRoles=false) => allRosterRoles ? sessionModel(state,undefined,consoleLayout?.teams).nodes.filter(n=>n.team!=='미등록') : graphFromSources(state,consoleLayout);
const num=n=>fullNumber(Number(n));
const tokenCell=n=>n==null?null:rich(n,tokenHtml(n));
let showArchived=false;
panel('experiments', 'Today by GPU · KST', ['exp', 'status', 'teams'], () => chart(true), { required:['exp'], clock:true });
const saved = regions.filter(r => r.page !== 'overview');
const regionTitle = r => $('h2', r.el).textContent;
for (const r of saved) { r.folded = true; r.el.remove(); }

const drawer = document.createElement('dialog');
drawer.className = 'drawer';
drawer.setAttribute('aria-labelledby','drawer-title');
drawer.innerHTML = '<header><h2 id="drawer-title"></h2><button type="button" data-close>Close ×</button></header><div class="drawer-body show"></div>';
document.body.append(drawer);
const inside = $('.drawer-body',drawer);
let ruleDrawer;
function showDetail(title, content, wide=false) {
  ruleDrawer=null;
  drawer.classList.toggle('wide',wide);
  const heading=$('#drawer-title');
  if(title.startsWith('Rule files · ')){
    heading.innerHTML='Rule files · '+teamName(title.slice('Rule files · '.length));
  }else setText(heading,title);
  inside.replaceChildren();
  if (!drawer.open) drawer.showModal();
  if (typeof content === 'string') inside.innerHTML = content;
  else { inside.append(content.el); redraw(content, true); }
}
drawer.addEventListener('close', () => { if (!drawer.open) {inside.replaceChildren(); drawer.classList.remove('wide');} });
drawer.addEventListener('click', e => { if (e.target === drawer || e.target.closest('[data-close]')) drawer.close(); });

function fieldList(pairs) {
  return '<dl class="fields">' + pairs.map(([label,value]) => '<dt>' + ko(label) + '</dt><dd>' + cellHtml(value, ko) + '</dd>').join('') + '</dl>';
}
function section(page, title, keys, draw, className, clock = false) {
  const region = panel(page,title,keys,draw,{required:[],clock});
  region.el.classList.add('summary-card',className);
  redraw(region,true);
  return region;
}
function foldButtons(page, titles) {
  const bar = document.createElement('div');
  bar.className = 'fold-tools';
  bar.innerHTML = titles.map(title => '<button data-fold="' + esc(title) + '">' + esc(title) + ' <span>↗</span></button>').join('');
  $('#p-'+page).append(bar);
}

const observationText = n => n.kind==='Gemini' ? 'Not observed · user-launched window' : n.observation;
function displayContext(n) {
  const c=contextLevel(n.context,contextConfig(),n.kind,consoleLayout?.codexCare?.compactLimit);
  return c.tokens==null ? c : {...c,label:c.tone==='full'?'Auto-compaction threshold exceeded':'Available'};
}
function contextPercent(c) {
  return (c.estimated?'≈':'')+num(+c.percent.toFixed(1))+'%';
}
function contextTitle(c) {
  return (c.estimated?'Estimated · ':'')+'Of auto-compaction threshold · '+num(c.tokens)+' / '+num(c.limit)+
    (c.window?' · '+num(+c.windowPercent.toFixed(1))+'% of '+num(c.window)+' window':'');
}
const contextValue=c=>'<span title="'+esc(contextTitle(c))+'">'+contextPercent(c)+'</span>';
function contextHtml(n) {
  const c = displayContext(n);
  if (c.tokens == null) return '<small class="context-note">' + ko(c.label) + '</small>';
  if (c.percent == null) return '<small class="context-scale '+c.tone+'">' + tokenHtml(c.tokens) + ' tokens · '+esc(c.label)+'</small>';
  return '<div class="context-scale ' + c.tone + '"><span>' + contextValue(c) + ' · ' + esc(c.label) +
    '</span><progress aria-label="Context usage" max="100" value="' + Math.min(100,c.percent) + '"></progress></div>';
}
function childrenSummary(n) {
  const rows=n.children || [], active=rows.filter(s=>s.finished===false).length;
  if (n.advisor) {
    const today=rows.filter(s=>kstDay(Date.parse(s.modified))===kstDay()).length;
    return 'Today '+today+' · Active '+active;
  }
  return 'Subagents '+rows.length+' (active '+active+')';
}
function marker(n) {
  const {kind,label,pulse}=activityDisplay(n.status,n);
  return '<small class="node-state'+(n.limitStop?' limit-stop':n.limitFollowup?' limit-followup':'')+'"'+(roleBucket(n)==='unobserved'?' title="'+esc(observationText(n))+'"':'')+'>'+statusMark(kind,label,pulse)+'</small>';
}
function kindMark(kind,hiddenLabel=false,title=kind) {
  if (!['Claude','Codex','Gemini'].includes(kind)) return '';
  return '<span class="kind-mark" data-kind="'+kind+'" role="img" aria-label="'+kind+'" title="'+esc(title)+'">'+
    (hiddenLabel?'<span class="visually-hidden">'+kind+'</span>':'')+'</span>';
}
function modelTitle(llm) {
  if(!llm)return 'Model not observed';
  if(llm.from==='role')return 'From role name · model not observed';
  if(llm.from==='kind')return 'Usual model for this kind · not observed';
  return 'Observed model '+llm.raw+(llm.family==='other'?' · not in the family list':'');
}
function nodeShell(n,team,body,after='',compact=false,mark='') {
  const role=n.role || n.title || n.name;
  const heading='<strong'+(compact?' data-field="Role"':'')+' title="'+esc(role)+'">'+mark+roleHeading(n,team)+'</strong>';
  const inactive=n.rosterStatus==='상주 없음' || ['상주 없음','확인 불가'].includes(n.status);
  const problem=judgments.find(i=>!i.muted && i.key===n.key && i.level!=='info');
  const classes=['role-node',n.status==='dormant'?'dormant':inactive?'inactive':'',n.layer==='side'?'side-role':'',selectedNode===n.key?'highlighted':'',problem?.level].filter(Boolean).join(' ');
  return '<div class="'+classes+'" data-node="'+esc(n.key)+'" data-parent="'+esc(n.parent)+'"><button class="node-main" data-open-node="'+esc(n.key)+'" title="'+esc(roleBucket(n)==='unobserved'?observationText(n):n.stateHint || role)+'">'+heading+body+'</button>'+after+'</div>';
}
function inboxFor(n) {
  return n.kind==='Claude' && n.rosterStatus==='진행 중' && list('inbox').find(r=>n.id?.startsWith(r.id));
}
export function roleCardKey(node,report) {
  if (!report?.load?.ready) return null;
  const file=report.load.roles?.find(r=>r.team===node.team && r.role===node.role)?.cardFile;
  return file ? report.list?.find(row=>row.file===file)?.key ?? null : null;
}
function graphNode(n,team,drawerTeam,report) {
  const inbox=inboxFor(n);
  const band=team.frame==='band', minimal=band || n.layer==='side';
  const extra=inbox?.unread ? ['Inbox pending '+inbox.unread] : [];
  if (n.llm && (n.roleType==='researcher' || (!minimal && !team.hide.includes('model')))) extra.push(n.llm);
  if (!minimal) {
    if (!team.hide.includes('full IDs') && n.id) extra.push(n.id);
    if (!team.hide.includes('flow') && n.flow) extra.push(n.flow);
  }
  const children=!minimal && n.children?.length ? '<button class="child-chip" data-children="'+esc(n.key)+'">'+esc(childrenSummary(n))+'</button>':'';
  const c=n.observation?{}:displayContext(n);
  const compactMeter=c.percent!=null?'<progress class="'+c.tone+'" title="'+esc(contextPercent(c)+' · '+contextTitle(c))+'" aria-label="Context '+contextPercent(c)+' · '+esc(c.label)+'" max="100" value="'+Math.min(100,c.percent)+'"></progress>':'';
  const activity=n.lastActivity?'<small>Last activity <span data-age="'+esc(n.lastActivity)+'">'+esc(age(n.lastActivity))+'</span> ago</small>':'';
  const metrics=n.observation?'<small>'+ko(observationText(n))+'</small>':minimal?compactMeter:contextHtml(n)+activity+
    (n.totalTokens!=null?'<small title="'+totalDefinition+'">Total '+tokenHtml(n.totalTokens)+'</small>':'')+
    (n.jobs?.some(j=>j.rc==='running')?'<small>Codex runs '+n.jobs.filter(j=>j.rc==='running').length+'</small>':'');
  const key=roleCardKey(n,report);
  const card=key && report.list.find(row=>row.key===key);
  const after=card?'<div><button type="button" class="card-link" data-work-rule="'+esc(drawerTeam)+'" data-rule-key="'+
    esc(key)+'" title="'+esc(card.file)+'">Card</button>'+children+'</div>':children;
  const extras=extra.map(v=>v===n.llm?'<small title="'+esc(modelTitle(v))+'">'+esc(v.family)+'</small>':'<small>'+ko(v)+'</small>').join('');
  return nodeShell(n,team,marker(n)+metrics+extras,after,false,kindMark(n.kind));
}
function attentionKeys(rows) {
  const keys=new Set(rows.map(n=>n.key));
  return new Set(judgments.filter(i=>!i.muted && i.level!=='info' && keys.has(i.key)).map(i=>i.key));
}
function roleLevels(rows,team,render=graphNode) {
  const levels=Map.groupBy(rows,n=>n.depth);
  return [...levels.keys()].sort((a,b)=>a-b).map(depth=>{
    const row=levels.get(depth).sort((a,b)=>Number(a.layer==='side')-Number(b.layer==='side'));
    return '<div class="node-level" data-depth="'+esc(depth)+'">'+row.map(n=>render(n,team)).join('')+'</div>';
  }).join('');
}
function teamTitle(team,short=false) {
  const abbr=team.abbr || team.name;
  const style=teamStyle(team);
  const dot=style?.color?'<span class="team-dot" aria-hidden="true"></span>':'';
  return '<span class="team-title" title="'+esc(team.name)+'">'+dot+'<b>'+ko(abbr)+'</b>'+
    (style?.subtitle?' <small class="team-subtitle">'+ko(style.subtitle)+'</small>':'')+'</span>';
}
function byAbbreviation(teams) {
  return Map.groupBy(teams,t=>t.abbr || t.name);
}
function teamRules(team,rows) {
  const bands=(data('teams')?.teams || []).filter(t=>t.frame==='band' && t.abbr===team);
  const system=systemTeam(team);
  const names=system?[system.folder,'agent-console']:bands.length?bands.map(t=>t.name):[team];
  return rows.filter(row=>names.includes(row.team) && row.team!=='other');
}
const ruleKinds = {'팀 규칙':'Team rules','역할 카드':'Role cards','task 목록':'Task lists','절차':'Procedures','명부':'Roster',
  '시스템 정본':'System references','상태판':'Status boards','결정 기록':'Decision log'};
const isRule=row=>Object.hasOwn(ruleKinds,row.kind);
function ruleCounts(rows) {
  const n=rows.filter(isRule).length;
  return 'Rule files '+n+' · Other '+(rows.length-n);
}
function rulesButton(team) {
  const rows=data('rules')?.list;
  if ((!rows && data('rules')?.listCount==null) || team==='other') return '';
  return '<button type="button" class="rules-link" data-rules="'+esc(team)+'">'+(rows?ruleCounts(teamRules(team,rows)):'Rule files')+'</button>';
}
const ruleKind = kind => Object.hasOwn(ruleKinds,kind) ? ruleKinds[kind] : 'Unknown kind';
function openRules(team,initialKey) {
  if (!data('rules')) return;
  showDetail('Rule files · '+team,empty('Loading…'),true);
  ruleDrawer={team,key:initialKey};
  syncRules(true);
}

async function syncRules(retry=false) {
  const selected=drawer.open && ruleDrawer;
  const teamView=()=>$('#p-agents.show') && agentRoute().view==='team';
  if (!selected && !teamView() && !$('#p-work.show')) return;
  const before=state.rules?.data;
  const report=await ruleDetails(retry);
  if (before!==state.rules?.data && teamView()) redraw(graphRegion,true);
  if (before!==state.rules?.data && $('#p-work.show')) redraw(workRegion,true);
  if (!selected || !drawer.open || selected!==ruleDrawer) return;
  if (!report || report!==data('rules')) {
    if (before===state.rules?.data) inside.replaceChildren('Rule map unavailable');
    return;
  }
  if (selected.report!==report) renderRules(selected.team,selected.key,report);
}
window.addEventListener('rules-update',e=>syncRules(e.detail.manual));

function renderRules(team,initialKey,report) {
  const rows=teamRules(team,report.list), common=report.list.filter(row=>row.team==='common' && isRule(row));
  const warning=ruleError(report),unavailable=warning?'Failed':'Pending';
  const ready=report.load?.ready===true && !warning;
  const readsTitle='지난 '+(report.usageDays ?? 14)+'일 · 검사자('+ (report.usageInspectors ?? []).join('·')+') 뺌 · Claude request·Codex 호출 단위';
  const keyAttr=row=>' data-rule-key="'+esc(row.key)+'"';
  const link=row=>'<button type="button"'+keyAttr(row)+' title="'+esc(row.file)+'">'+ko(row.file.split('/').at(-1))+'</button>';
  function evidence(row) {
    const why={bundle:'시작 묶음',read:'읽기',cwd:'자동 이름 사용 기록',code:'코드 고정 경로',pointer:'규칙 참조'};
    return row.use?.why?.map(k=>why[k]+(k==='pointer' && row.use.from?' ← '+row.use.from:'')).join(' · ') || '';
  }
  function rowHtml(row) {
    const dir=systemTeam(team)?.folder ?? team;
    const name=row.file.startsWith(dir+'/')?row.file.slice(dir.length+1):row.file;
    const age=Date.now()-Date.parse(row.mtime), f=ready?row.load:null;
    const marker=f?.top?(f.over?' ▲':' ◆'):'';
    const use=row.use,tiers={loaded:'Loaded',pointed:'Referenced',code:'Code',auto:'Automatic name'};
    const pending=!ready || use?.pending;
    const usage=use?[tiers[use.tier] || (pending?'':'Unused'),pending?unavailable:'<span title="'+esc(readsTitle)+'">Reads '+num(use.reads14)+'</span>',
      pending?'':use.readsCodex14==null?'Codex not observed':'Codex '+num(use.readsCodex14),
      row.moved && use.deleteReason?ko(use.deleteReason):'',
      use.closed?'Closed':'',row.sizeLabel?'<span class="rule-warn">'+ko(row.sizeLabel)+'</span>':'',
      row.kind==='종류 모름' && use.tier==='pointed' && row.kib>45?'<span class="rule-warn" title="Read 한 번에 다 못 읽음">Over 45 KiB</span>':''
    ].filter(Boolean).join(' · '):pending?unavailable:'';
    const price=f?'<span title="'+(f.target==null?'목표 미정':'목표 '+f.target.toFixed(1)+' KiB')+'">W '+
      num(Math.round(f.w))+(f.wRead?' (reads '+num(Math.round(f.wRead))+')':'')+' · Cost '+tokenHtml(f.cost)+marker+'</span>':'';
    return '<button type="button" class="rule-row"'+keyAttr(row)+' title="'+esc([row.file,evidence(row) || use?.from].filter(Boolean).join(' · '))+'"><span>'+ko(name)+
      (row.stub || row.moved?' → '+ko(row.stub || row.moved):'')+'</span><span class="rule-size">'+row.kib.toFixed(1)+'K'+
      (age>=0 && age<DAY?' <span title="24시간 안에 고침">●</span>':'')+(row.checks.length?' ⚠'+row.checks.length:'')+
      '</span><small>'+[usage,price].filter(Boolean).join(' · ')+'</small></button>';
  }
  const ordinary=rows.filter(row=>(!ready || !row.use?.candidate) && !row.use?.headless);
  function group(kind) {
    const members=ordinary.filter(row=>row.kind===kind);
    if (kind==='팀 규칙') members.sort((a,b)=>a.file.split('/').length-b.file.split('/').length || a.file.localeCompare(b.file));
    return members.length?'<section><h3>'+ruleKind(kind)+' <small>'+members.length+'</small></h3>'+members.map(rowHtml).join('')+'</section>':'';
  }
  const history=ordinary.filter(row=>['상태판','결정 기록'].includes(row.kind)).length;
  const groups=['팀 규칙','역할 카드','task 목록','절차','명부','시스템 정본'].map(group).join('');
  const extra=(label,list)=>'<details><summary>'+label+' '+list.length+'</summary>'+list.map(rowHtml).join('')+'</details>';
  const lost=teamRules(team,Object.entries(report.lost ?? {}).map(([team,data])=>({team,...data})));
  if (systemTeam(team) && report.lost?.common) lost.push(report.lost.common);
  const lines=lost.flatMap(g=>g.lines), lostCount=lost.reduce((n,g)=>n+g.count,0);
  const sets=lost.flatMap(g=>g.sets ?? []).sort((a,b)=>(b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
  const kindLabel=l=>({'near-diff':'Missing detail',rewritten:'Rewritten',gone:'Missing'})[l.kind];
  const dayLabel=iso=>iso?new Date(Date.parse(iso)+9*3600000).toISOString().slice(0,10):'—';
  const localTime=iso=>iso?limitTime(Date.parse(iso)):'—';
  const versionTime=localTime;
  const setName=s=>s.source==='console'?'Previous console version · '+(indexedTeams(data('teams')).find(t=>t.name===s.team)?.abbr || s.team)+' · '+versionTime(s.createdAt):(s.id ?? s.dir).split('/').at(-1);
  function lostSet(s) {
    const c=s.counts,details=c['near-diff'] ?? 0,label=(c.rewritten+c.gone+details)?
      'Rewritten '+c.rewritten+' · Missing '+c.gone+' · Missing detail '+details:'All retained';
    const consoleSet=s.source==='console',id=s.id ?? s.dir;
    const last=consoleSet?(s.lastChange ?? s.files.map(f=>f.toAt).sort().at(-1)):null;
    const title=consoleSet?'Previous console version · Files '+s.files.length+' · Changed '+localTime(s.createdAt)+'–'+localTime(last):
      setName(s)+' · '+dayLabel(s.createdAt);
    const versions=consoleSet?s.files.map(f=>'<p'+(f.coveredBy?' class="muted"':'')+'>'+ko(f.file)+'<br><small>'+
      ko(versionTime(f.fromAt)+' → '+versionTime(f.toAt)+(f.to?'':' (deleted)')+(f.coveredBy?' · Manual set '+f.coveredBy:''))+'</small></p>').join(''):'';
    return '<details class="rule-subgroup"><summary title="'+esc(id)+'">'+ko(title+' · '+label)+'</summary>'+versions+
      lines.flatMap((l,i)=>l.set===id?['<button type="button" class="rule-row lost-row" data-lost="'+i+'">'+
        ko((consoleSet?l.file:l.file.slice(id.length+1))+':'+l.line+' · '+kindLabel(l)+' '+l.score.toFixed(2))+'</button>']:[]).join('')+'</details>';
  }
  const closed=sets.filter(s=>s.closed);
  const lostGroup='<details><summary>Missing lines '+lostCount+'</summary>'+sets.filter(s=>!s.closed).map(lostSet).join('')+
    (closed.length?'<details class="rule-subgroup"><summary class="muted">Closed sets '+closed.length+'</summary>'+
      closed.map(s=>'<p class="muted" title="'+esc(s.closed.by+' · '+dayLabel(s.closed.at))+'">'+ko(setName(s))+'</p>').join('')+'</details>':'<p class="muted">Closed sets 0</p>')+'</details>';
  const candidates=ready?rows.filter(r=>r.use?.candidate && !r.use.headless):[];
  const folderGroups=Map.groupBy(candidates,r=>r.file.includes('/')?r.file.slice(0,r.file.lastIndexOf('/')):'.');
  const archive='<details><summary>Archive candidates '+(ready?candidates.length:unavailable)+'</summary>'+
    [...folderGroups].map(([folder,files])=>'<details class="rule-subgroup"><summary>'+ko(folder)+' · '+files.length+' · '+
      files.reduce((n,r)=>n+r.kib,0).toFixed(1)+' KiB</summary>'+files.map(r=>'<div>'+link(r)+' <small>'+
      (r.kind==='종류 모름'?'Artifact':'Rule')+' · '+r.kib.toFixed(1)+' KiB · '+dayLabel(r.mtime)+'</small></div>').join('')+'</details>').join('')+'</details>';
  const roles=teamRules(team,report.load?.roles ?? []).filter(r=>r.open);
  const roleTable='<section><h3>Startup bundles by role</h3><table class="rule-roles"><thead><tr><th>Role</th><th>Bundle KiB</th><th>W</th></tr></thead><tbody>'+
    roles.map(r=>'<tr><td>'+ko(r.role)+' <small>'+esc(r.provider)+'</small></td><td>'+r.bundleKiB.toFixed(1)+
      (r.bundleKiB>report.bundleKiB?' <span class="rule-warn">Over limit</span>':r.bundleKiB>=report.bundleKiB*report.warnRatio?' <span class="rule-warn">Warning</span>':'')+
      '</td><td>'+(!ready || r.perDay==null?unavailable:r.perDay.toFixed(1))+'</td></tr>').join('')+'</tbody></table></section>';
  showDetail('Rule files · '+team,warning+'<nav class="rules-common" aria-label="Common rules"><strong>'+ruleCounts(rows)+'</strong>'+
    (common.length?'<strong>Common</strong>'+common.map(link).join(' · '):'')+
    '</nav>'+(report.configError?'<p class="rule-warn">'+ko(report.configError)+'</p>':'')+'<div class="rules-panes"><nav class="rules-list" aria-label="Team rule files">'+groups+roleTable+
    extra('Other files',rows.filter(r=>!isRule(r)))+
    '<details><summary>History '+history+'</summary>'+group('상태판')+group('결정 기록')+'</details>'+
    extra('References without headers',rows.filter(r=>r.use?.headless))+archive+lostGroup+'</nav>'+
    '<section class="rule-reader" aria-live="polite">Select a file on the left</section></div>',true);
  ruleDrawer={team,key:initialKey,report};
  async function select(row) {
    ruleDrawer.key=row.key;
    const target=row.stub?report.list.find(f=>f.file===row.file.replace(/[^/]+$/,row.stub)):row;
    for (const button of $$('[data-rule-key],[data-lost]',inside)) button.setAttribute('aria-pressed',String(button.dataset.ruleKey===row.key));
    const reader=$('.rule-reader',inside), page=document.createElement('div');
    reader.replaceChildren(page); reader.scrollTop=0;
    if (!target) {page.textContent='File not listed';return;}
    page.textContent='Loading…';
    try {
      const [response,{renderMarkdown}]=await Promise.all([fetch('/api/rules/file?key='+encodeURIComponent(target.key)),import('./markdown.mjs')]);
      const doc=await response.json();
      if (!response.ok) throw Error(doc.error || 'Unable to read file');
      const notes=report.findings.filter(f=>f.file===doc.file).map(f=>'<p class="rule-check" lang="ko">⚠ '+esc(f.check)+' · '+
        esc([f.detail,f.note].filter(Boolean).join(' · '))+'</p>').join('');
      page.innerHTML='<header><h3>'+ko(doc.file)+'</h3><small>'+esc(ruleKind(doc.kind))+' · '+doc.kib.toFixed(1)+' KiB · '+
        timeHtml(stampMs(doc.mtime),true)+'</small>'+notes+(doc.truncated?'<p>Showing first 256 KiB (total '+doc.kib.toFixed(1)+' KiB)</p>':'')+
        '</header><article class="rule-markdown" lang="ko">'+renderMarkdown(doc.text)+'</article>';
    } catch(e) {setText(page,e.message);}
  }
  function selectLost(l) {
    const closest=l.closest,target=report.list.find(r=>r.file===closest?.file);
    for (const b of $$('[data-rule-key],[data-lost]',inside)) b.setAttribute('aria-pressed',String(lines[b.dataset.lost]===l));
    $('.rule-reader',inside).innerHTML='<h3>'+ko(l.file+':'+l.line)+'</h3><p>'+kindLabel(l)+' · '+l.score.toFixed(2)+'</p>'+
      '<blockquote lang="ko">'+esc(l.text)+'</blockquote><h3>Closest match</h3>'+
      (closest?'<p>'+ko(closest.file+':'+closest.line)+'</p><blockquote lang="ko">'+esc(closest.text)+'</blockquote>':'No matching line')+
      (l.missing?'<dl>'+Object.entries({numbers:'Numbers',paths:'Paths',decisions:'Decision IDs',negations:'Negations'}).map(([k,label])=>
        '<dt>'+label+'</dt><dd>'+ko(l.missing[k].join(' · ') || '—')+'</dd>').join('')+'</dl>':'')+
      (target?'<button type="button"'+keyAttr(target)+'>Open file</button>':'');
  }
  $('.rule-reader',inside).onclick=$('.rules-common',inside).onclick=$('.rules-list',inside).onclick=e=>{
    const lost=e.target.closest('[data-lost]');
    if (lost) return selectLost(lines[Number(lost.dataset.lost)]);
    const button=e.target.closest('[data-rule-key]');
    if (button) select(report.list.find(row=>row.key===button.dataset.ruleKey));
  };
  const first=initialKey!=null?report.list.find(row=>row.key===initialKey):rows.find(row=>row.kind==='팀 규칙' && row.file===team+'/AGENTS.md') ?? rows.find(row=>row.kind==='팀 규칙');
  if (first) select(first);
  else if (initialKey!=null) $('.rule-reader',inside).textContent='File not listed';
}
function agentRoute() {
  const params=new URLSearchParams(location.hash.split('?')[1]);
  const team=params.get('team');
  return {team,view:team?(params.get('view')==='detail'?'detail':'team'):'compact'};
}
const agentHref=(team,detail=false)=>'#agents?team='+encodeURIComponent(team)+(detail?'&view=detail':'');
function agentGroups() {
  const teams=indexedTeams(data('teams'));
  return [...byAbbreviation(teams.toSorted((a,b)=>Number(b.frame==='band')-Number(a.frame==='band')))]
    .map(([abbr,owners])=>({name:owners.length>1 || owners[0].frame==='band'?abbr:owners[0].name,owners}));
}
function ruleParents(files) {
  const candidates=new Map(), index=new Map(files.map(f=>[f.file.toLowerCase(),f]));
  for (const row of files) {
    const parents=new Set();
    // Resolve against the full inventory on the server, not just the files visible here.
    for(const file of row.upperFiles ?? []) {
      const parent=file && index.get(file.toLowerCase());
      if(parent && parent!==row)parents.add(parent);
    }
    candidates.set(row,parents);
  }
  function reaches(from,target,seen=new Set()) {
    if (from===target) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return [...candidates.get(from)].some(next=>reaches(next,target,seen));
  }
  return row=>[...candidates.get(row)].filter(p=>!reaches(p,row)).map(p=>p.key).join(' ');
}

function ruleMap(team,t,report) {
  if (!report?.list || !report.load?.roles) return empty('Rule map unavailable');
  const roles=teamRules(team,report.load.roles).filter(r=>r.open || r.standby);
  const readers=new Map();
  function add(file,role,mode) {
    if (!readers.has(file)) readers.set(file,[]);
    readers.get(file).push({role,mode});
  }
  for (const role of roles) {
    for (const file of role.auto ?? []) add(file,role,'Automatic');
    for (const file of role.instructed ?? []) add(file,role,'Instructed');
  }
  for (const row of teamRules(team,report.list)) if (row.kind==='task 목록' && !readers.has(row.file)) {
    const owner=roles.find(r=>r.role===row.owner);
    if (owner) add(row.file,owner,'Maintainer');
  }
  const files=report.list.filter(row=>readers.has(row.file) && row.key && /\.md$/i.test(row.file));
  if (!files.length) return empty('Rule map unavailable');
  const parents=ruleParents(files);
  const levels=['Common','Team rules','Role cards &amp; tasks','Status boards'];
  const tier=row=>row.team==='common' || row.kind==='시스템 정본'?0:row.kind==='팀 규칙'?1:row.kind==='상태판'?3:2;
  function button(row) {
    const entries=readers.get(row.file), parts=row.file.split('/'), name=parts.pop();
    const standby=entries.every(e=>e.role.standby), owner=entries[0].mode==='Maintainer';
    const modes=[...new Set(entries.map(e=>e.mode==='Automatic'?'auto':'instructed'))];
    const logos=[...Map.groupBy(entries,e=>e.role.provider)].map(([kind,group])=>kindMark(kind,false,
      kind+' · '+group.map(e=>e.role.role+' ('+e.mode+(e.role.standby?', Standby':'')+')').join(', '))).join('');
    return '<button type="button" class="map-file'+(standby?' standby':'')+'" data-work-rule="'+esc(team)+
      '" data-rule-key="'+esc(row.key)+'" data-parents="'+esc(parents(row))+'" data-modes="'+modes.join(' ')+
      '" title="'+esc(row.file)+'"><span><b>'+ko(name)+'</b><small>'+ko(parts.join('/') || '/')+
      '</small></span><span class="map-marks">'+logos+'</span>'+(standby?'<small>Standby</small>':'')+
      (owner?'<small>Maintainer</small>':'')+'</button>';
  }
  return '<section class="rule-map"'+teamAttributes(t)+'><header><h3>Rule map</h3>'+
    '<span class="map-key" title="Gemini automatic files are estimated from configuration">Automatic</span>'+
    '<span class="map-key dashed">Instructed</span></header><svg aria-hidden="true"></svg>'+
    levels.map((label,i)=>'<div class="map-tier"><strong>'+label+'</strong><div>'+
      (files.filter(row=>tier(row)===i).map(button).join('') || '<small>None</small>')+'</div></div>').join('')+'</section>';
}

function graphHtml() {
  const {team,view}=agentRoute(),group=agentGroups().find(g=>g.name===team);
  if (view!=='team' || !group) return '';
  const t=group.owners[0],band=t.frame==='band';
  const rows=graph().filter(n=>group.owners.some(owner=>owner.name===n.team));
  const rules=state.rules?.ok && data('rules');
  const report=rules?.load?.ready && {load:rules.load,list:teamRules(team,rules.list ?? [])};
  const levels=roleLevels(rows,t,node=>graphNode(node,group.owners.find(owner=>owner.name===node.team),team,report));
  return '<div class="'+(band?'team-bands':'team-cards')+'"><section class="'+(band?'team-band':'graph-group')+'" data-team="'+esc(team)+'" data-kind="'+esc(t.kind)+'"'+teamAttributes(t)+'><h3>'+teamTitle(t)+rulesButton(team)+'</h3>'+
    '<div class="tree"><svg class="edges" aria-hidden="true"></svg>'+(levels || empty('No roles to display'))+'</div></section></div>'+ruleMap(team,t,rules);
}
const graphKeys=['inbox','teams','agents','transcripts','contexts','subagents','jobs','rollouts','tokens','quota','claudeLimits'];
function structureStatus(n,field=false) {
  const {kind,label,pulse}=activityDisplay(n.status,n);
  return '<span class="structure-status"'+(field?' data-field="Status"':'')+' data-state="'+esc(n.limitStop || n.limitFollowup ? 'limit' : n.status)+'">'+statusMark(kind,label,pulse)+'</span>';
}
function compactNode(n,team) {
  const waiting=n.status==='waiting' && n.llm;
  const model=n.llm && !waiting?'<span class="node-model" data-field="Model" title="'+esc(modelTitle(n.llm))+'">'+esc(n.llm.family)+'</span>':'';
  const hint=waiting?' title="'+esc(n.llm.family+' · '+modelTitle(n.llm))+'"':'';
  return nodeShell(n,team,'<span class="structure-node-meta"'+hint+'>'+
    structureStatus(n,true)+model+'<span data-field="Kind" class="structure-kind">'+(kindMark(n.kind,true) || ko(n.kind))+'</span></span>','',true);
}
function detailNode(n,team) {
  const inbox=inboxFor(n), context=displayContext(n);
  const absent=n.status==='상주 없음' || (n.rosterStatus==='상주 없음' && !n.id);
  const missing=n.observation || (absent ? 'No session' : null);
  const subagents=data('subagents'), ledger=data('jobs');
  const partial=subagents?.errors?.some(e=>e.parentId===n.id) || n.children?.some(c=>c.finished==null);
  const children=!missing && subagents && n.children && !partial ? n.children.filter(c=>c.finished===false).length : null;
  const matched=n.kind==='Codex' && n.id ? ledger?.filter(j=>!j.readError && j.session_id?.startsWith(n.id)) : null;
  const tracked=n.jobs ?? (matched?.length ? matched : null);
  const runs=!missing && ledger && tracked ? tracked.filter(j=>j.rc==='running').length : null;
  const percent=context.percent!=null ? contextPercent(context) : null;
  function field(name,value,reason,html) {
    const attrs=value==null?' class="field-value unavailable" title="'+esc(missing || reason)+'"':' class="field-value"';
    return '<span class="structure-field" data-field="'+esc(name)+'"><span class="field-name">'+esc(name)+'</span><span'+attrs+'>'+
      (value==null?'—':html ?? esc(value))+'</span></span>';
  }
  const cells=[
    field('Status',n.status,'상태 Not observed',structureStatus(n)),
    field('Model',n.llm?.family ?? '—',null,'<span class="'+(n.llm?'':'unavailable')+'" title="'+esc(modelTitle(n.llm))+'">'+
      kindMark(n.kind)+esc(n.llm?.family ?? '—')+'</span>'),
    field('Context %',percent,context.tokens==null?context.label:'Context size Not observed',percent && contextValue(context)),
    field('Last activity',Number.isFinite(Date.parse(n.lastActivity)) ? stamp(n.lastActivity) : null,'최근 활동 시각 Not observed',timeHtml(Date.parse(n.lastActivity),true)),
    field('Total',n.totalTokens==null?null:tokenHtml(n.totalTokens),'Total Not observed', '<span title="'+totalDefinition+'">'+tokenHtml(n.totalTokens)+'</span>'),
    field('Subagents (active)',children,partial?'Subagents 진행 상태 일부 Not observed':
      n.children?'Subagents Not observed':'해당 없음(Subagents Observed 대상 아님)'),
    field('Codex runs',runs,n.kind==='Claude' && !n.jobs?'해당 없음(Claude 역할)':ledger?'연결된 Codex 실행 기록 없음':'Codex 실행 장부 Not observed'),
    field('Inbox pending',inbox?.unread,n.kind!=='Claude'?'해당 없음(Claude 수신 역할 전용)':data('inbox')?'인박스 수신 역할 기록 없음':'인박스 Not observed')
  ].join('');
  return nodeShell(n,team,'<span class="structure-fields">'+cells+'</span>'+
    (n.observation ? '<small class="structure-observation">'+ko(observationText(n))+'</small>' : ''));
}

// Adjacent narrow teams share a row. Wider levels take a whole row; depth sets its share of the height.
function compactRows(sections) {
  const rows=[];
  for (const section of sections) {
    const last=rows.at(-1);
    if (last?.length===1 && last[0].peers+section.peers<=9) last.push(section);
    else rows.push([section]);
  }
  return rows.map(group=>'<div class="structure-row" style="--levels:'+Math.max(...group.map(s=>s.levels))+'">'+
    group.map(s=>s.html).join('')+'</div>').join('');
}
function roleCounts(rows,keys=attentionKeys(rows)) {
  return {...sessionCounts(rows),attention:keys.size};
}
function roleSummary(counts,withIssues=true) {
  const {active,waiting,idle,dormant,total,attention}=counts;
  return 'Active '+active+(waiting?' (Needs input '+waiting+')':'')+' · Idle '+idle+' · Dormant '+dormant+
    ' · '+roleHints(counts)+' · Total '+total+(withIssues?' · Issues '+attention:'');
}
function structureHtml() {
  const {team,view:mode}=agentRoute(), groups=agentGroups(),registry=data('teams');
  $('#p-agents').dataset.view=mode;
  if (team && state.teams?.ok && !groups.some(g=>g.name===team)) {
    feedback('Team '+team+' not found');location.replace('#agents');return '';
  }
  if (!groups.length) return empty(view(state.teams)==='lost'?'Team roster unknown · check system/ROSTER.md':usable(state.teams)?'No teams in the index':'Collecting team roster');
  const members=Map.groupBy(graph(true),n=>n.team);
  const totals=roleCounts([]);
  const nav=team?'<nav class="agent-crumb" aria-label="Breadcrumb"><a href="#agents">Agents</a> › '+
    (mode==='detail'?'<a href="'+esc(agentHref(team))+'">'+teamName(team)+'</a> › Detailed structure':teamName(team))+'</nav>'+
    '<nav class="team-strip" aria-label="Choose team">'+groups.map(g=>{
      const rows=g.owners.flatMap(o=>members.get(o.name) || []);
      const keys=attentionKeys(rows),counts=roleCounts(rows,keys),single=counts.attention===1;
      const issue=single?judgments.find(i=>!i.muted && i.level!=='info' && keys.has(i.key)):null;
      const link='<a href="'+esc(agentHref(g.name,mode==='detail'))+'"'+(g.name===team?' aria-current="page"':'')+'>'+
        teamName(g.name)+' · '+roleSummary(counts,!single)+'</a>';
      return single?'<span class="team-issue">'+link+' · <button data-issue-index="'+judgments.indexOf(issue)+'">Issues 1</button></span>':link;
    }).join('')+'</nav>':'';
  if (mode==='team') return nav;
  const sections=groups.filter(g=>!team || g.name===team).map(({name,owners})=>{
    const t=owners[0];
    const rows=owners.flatMap(owner=>members.get(owner.name) || []);
    const counts=roleCounts(rows);
    for (const field of Object.keys(totals)) totals[field]+=counts[field];
    const visible=rows;
    const error=registry.errors?.find(e=>owners.some(owner=>e.target?.split(/[\\/]/).includes(owner.name)));
    const blank=error ? 'Team roster unreadable · '+error.target : 'No registered roles';
    const depths=Map.groupBy(visible,n=>n.depth);
    const peers=Math.max(1,...[...depths.values()].map(level=>level.length));
    const html='<section class="structure-team"'+teamAttributes(t,'--peers:'+Math.max(2,peers)+';')+' data-team="'+esc(name)+'" data-kind="'+esc(teamFolder(t.name)?.kind ?? t.kind)+'"><header><h3>'+(mode==='compact'?'<a href="'+esc(agentHref(name))+'">'+teamTitle(t)+'</a>':teamTitle(t))+
      '</h3><small>'+roleSummary(counts)+'</small></header>'+
      '<div class="structure-scroll" data-scroll-key="'+esc(name)+'"><div class="tree"><svg class="edges" aria-hidden="true"></svg>'+
      (roleLevels(visible,t,mode==='detail'?detailNode:compactNode) || empty(blank))+'</div></div></section>';
    return {html,peers,levels:Math.max(1,depths.size)};
  });
  return nav+'<p class="structure-total">Teams '+sections.length+' · '+roleSummary(totals)+
    '</p><div class="structure-teams">'+(mode==='compact'?compactRows(sections):sections.map(s=>s.html).join(''))+'</div>';
}

const structureRegion=section('agents','Structure',graphKeys,structureHtml,'structure-card',true);
const graphRegion=section('agents','Roles and sessions',[...graphKeys,'rules'],graphHtml,'graph-card',true);
const detailLink=document.createElement('a');
detailLink.className='structure-link';detailLink.textContent='Detailed structure →';
$('.card-head',graphRegion.el).append(detailLink);
function syncAgentView() {
  if (!$('#p-agents.show')) return;
  detailLink.href=agentHref(agentRoute().team,true);
  redraw(structureRegion,true);redraw(graphRegion,true);
  syncRules(true);
}
window.addEventListener('hashchange',syncAgentView);

function drawRuleEdges(map) {
  if (!map.clientWidth) return;
  const box=map.getBoundingClientRect(),svg=$('svg',map),paths=[];
  const files=new Map($$('.map-file',map).map(el=>[el.dataset.ruleKey,el]));
  let fallback=$('header h3',map);
  for (const tier of $$('.map-tier',map)) {
    for (const el of $$('.map-file',tier)) {
      const b=el.getBoundingClientRect(),modes=el.dataset.modes.split(' ');
      const parents=el.dataset.parents?el.dataset.parents.split(' ').map(k=>files.get(k)):[fallback];
      for (const parent of parents) {
        const a=parent.getBoundingClientRect();
        for (const mode of modes) {
          const offset=modes.length===1?0:mode==='auto'?-2:2;
          const x=a.left+a.width/2-box.left+offset,y=a.bottom-box.top;
          const xx=b.left+b.width/2-box.left+offset,yy=b.top-box.top;
          // Only adjacent rows can share a horizontal channel above the child.
          const route=yy-y>=12 && yy-y<=48?' V'+((y+yy)/2+offset):
            ' V'+(y+8+offset)+' H'+(7+offset)+' V'+(yy-8+offset);
          paths.push('<path class="'+mode+'" data-from="'+esc(parent.dataset.ruleKey || 'level')+
            '" data-to="'+esc(el.dataset.ruleKey)+'" d="M'+x+' '+y+route+' H'+xx+' V'+yy+'"/>');
        }
      }
    }
    fallback=$('strong',tier);
  }
  const markup=paths.join('');
  if (svg.innerHTML!==markup) svg.innerHTML=markup;
}
function drawEdges() {
  for (const map of $$('.rule-map',graphRegion.el)) drawRuleEdges(map);
  for (const tree of $$('.tree',graphRegion.el)) drawTreeEdges(tree);
}

function drawTreeEdges(tree) {
  if (!tree.clientWidth) return;
  const svg = $('.edges',tree), box=tree.getBoundingClientRect();
  const nodes = new Map($$('[data-node]',tree).map(el=>[el.dataset.node,el]));
  const paths=[], detail=tree.closest('#p-agents[data-view=detail]');
  for (const el of nodes.values()) {
    const parent=nodes.get(el.dataset.parent);
    if (!parent) continue;
    const a=parent.getBoundingClientRect(), b=el.getBoundingClientRect();
    if(tree.closest('.team-band') && b.left>=a.right) {
      const x=a.right-box.left,xx=b.left-box.left,y=a.top+a.height/2-box.top,yy=b.top+b.height/2-box.top;
      const d='M'+x+' '+y+' H'+((x+xx)/2)+' V'+yy+' H'+xx;
      paths.push('<path data-child="'+esc(el.dataset.node)+'" d="'+d+'"/>');
      continue;
    }
    const x=a.left+a.width/2-box.left, y=a.bottom-box.top, xx=b.left+b.width/2-box.left, yy=b.top-box.top;
    if (detail && (a.bottom<parent.parentElement.getBoundingClientRect().bottom-1 || b.top>el.parentElement.getBoundingClientRect().top+1)) {
      // Wrapped rows leave a gap beside the cards. Route the line around intervening rows.
      paths.push('<path data-child="'+esc(el.dataset.node)+'" d="M'+x+' '+y+' v5 H6 V'+(yy-5)+' H'+xx+' V'+yy+'"/>');
      continue;
    }
    const d=el.closest('.node-level')===parent.closest('.node-level') && b.left>=a.right?'M'+(a.right-box.left)+' '+(a.top+a.height/2-box.top)+' L'+(b.left-box.left)+' '+(b.top+b.height/2-box.top):
      'M'+x+' '+y+' V'+((y+yy)/2)+' H'+xx+' V'+yy;
    paths.push('<path data-child="'+esc(el.dataset.node)+'" d="'+d+'"/>');
  }
  const markup=paths.join('');
  if (svg.innerHTML!==markup) svg.innerHTML=markup;
}

function drawStructureEdges() {
  for (const tree of $$('.structure-team .tree',structureRegion.el)) drawTreeEdges(tree);
}
let edgeFrame=0;
function scheduleStructureEdges() {
  if (!edgeFrame) edgeFrame=requestAnimationFrame(()=>{edgeFrame=0;drawStructureEdges();});
}
new ResizeObserver(scheduleStructureEdges).observe(structureRegion.el);
new MutationObserver(ms=>{if(ms.some(m=>!m.target.closest('svg'))) scheduleStructureEdges();})
  .observe($('.content',structureRegion.el),{childList:true,subtree:true});
document.fonts.ready.then(scheduleStructureEdges);
new ResizeObserver(drawEdges).observe(graphRegion.el);
new MutationObserver(ms=>{ if(ms.some(m=>!m.target.closest('svg'))) requestAnimationFrame(drawEdges); })
  .observe($('.content',graphRegion.el),{childList:true,subtree:true});
document.fonts.ready.then(drawEdges);
function statusBoard(n) {
  if (!teamFolder(n.team)?.work) return '';
  const boards=teamBoards(n.team);
  const file=boards.find(f=>[n.role,n.roleName,n.name].some(name=>name && f.name===name+'.md'));
  return heading('Status board')+(file?boardLink(file,n.team)+' · '+timeHtml(stampMs(file.modified),true):empty('No linked status board · check Team work'));
}
function runningWork(team,jobs){
  if(!team?.work)return '';
  const orders=team.work==='orders';
  const names=[team.code,team.folder].map(s=>s.toLowerCase());
  const queueIds=new Set(jobs.map(j=>j.queue_id).filter(Boolean));
  const runs=listExperiments().filter(r=>r.status==='running' &&
    (orders?names.includes(String(r.team || r.project).toLowerCase()):queueIds.has(r.id)));
  const active=jobs.filter(j=>j.rc==='running');
  let html=heading('Running work');
  if(orders)html+='<p>'+esc(team.code)+' team queue · Order index '+esc(team.orderIndex)+' <button data-copy-label="Path" data-copy="'+esc(team.orderIndex)+'">Copy</button></p>';
  if(view(state.exp)==='lost' || (!orders && view(state.jobs)==='lost'))
    html+=empty(orders?'Runs unknown · check the '+team.code+' experiment queue':'Run links unknown · check the experiment queue and '+team.code+' ledger');
  else if(!runs.length && !active.length)
    html+=empty(orders?'No running '+team.code+' experiments':'No linked runs · check queue IDs in the experiment queue and '+team.code+' ledger');
  return html+runs.map(r=>'<button data-experiment="'+esc(r.id)+'">#'+esc(r.id)+' '+ko(r.goal)+'</button>').join(' ')+
    active.map(j=>'<p>'+ko(j.name)+' · '+esc(j.start)+'</p>').join('');
}
function nodeDetail(key, problem, childrenOnly=false) {
  const n=sessionModel(state,undefined,consoleLayout?.teams).nodes.find(n=>n.key===key);
  if (!n) return;
  selectedNode=key;
  for (const el of $$('[data-node]')) el.classList.toggle('highlighted',el.dataset.node===key);
  const title=n.roleAbbr ? n.role : n.name;
  const model=n.context?.model || n.model || n.llm?.raw || n.llm?.family;
  if(n.observation) {
    const sessions=n.id && data('tokens')?.sessions?.filter(s=>s.provider===n.kind && s.id.startsWith(n.id));
    const id=sessions?.length===1?sessions[0].id:n.id;
    showDetail(title,fieldList([['Role',n.role],['Team',rich(n.team,teamName(n.team))],['Parent',n.parentRole],['Kind',n.kind],
      ['Model',model],['UUID',copyId(id)],...(roleBucket(n)==='unobserved'
        ? [['Current status',rich(activityDisplay(n.status,n).label,marker(n))]]
        : [['Roster status',statusLabel(n.rosterStatus)],['Observed',observationText(n)]])])+statusBoard(n));
    return;
  }
  const children=()=>table('children',['Parent session','Kind / model','Description','Status','Modified (KST)'],(n.children||[]).map(s=>[
    s.parentName,[s.agentType,s.model].filter(Boolean).join(' / '),s.description,s.finished===true?'Done':s.finished===false?'Active':'Unknown',timeCell(s.modified)]),'No subagent runs · check the parent session ledger',ko);
  if (childrenOnly) {
    showDetail(title+' · '+(n.advisor?'Advisor runs':'Subagents'),children());
    return;
  }
  const c=displayContext(n);
  const context=c.tokens == null ? c.label : rich(c.tokens,tokenHtml(c.tokens)+' tokens · '+contextValue(c)+' of auto-compaction · '+esc(c.label));
  const indexed=n.id && list('index').filter(t=>t.id.startsWith(n.id));
  const id=indexed?.length===1 ? indexed[0].id : n.id;
  const src=state[n.kind==='Codex'?'rollouts':'agents'];
  const team=teamFolder(n.team);
  const jobs=team?.work==='ledger'?list('jobs').filter(j=>!j.readError && (j.by===n.name || (id && j.session_id?.startsWith(id)))):[];
  let html=fieldList([['Current status',rich(statusLabel(n.status),marker(n))],['Last observed KST',timeCell(src?.fetched_at)],
    ['Context',context],['Wake cost',rich('', '<span title="'+esc(wakeCost(n.kind,id,fullNumber))+'" data-provider="'+esc(n.kind)+'" data-wake-id="'+esc(id)+'">'+esc(wakeCost(n.kind,id))+'</span>')],['Total',n.totalTokens==null?'Not observed':rich(n.totalTokens,'<span title="'+totalDefinition+'">'+tokenHtml(n.totalTokens)+'</span>')]]);
  html+=runningWork(team,jobs);
  if (problem) html+=heading('Issue evidence')+fieldList([['Description',problem.detail],['Recommended action',problem.action]]);
  html+=heading('Current work');
  if (n.task || n.flow) html+=fieldList([['Assignment',n.task || n.flow]]);
  if (team?.work==='orders') {
    const ranges=list('orderRanges').filter(r=>r.role===n.role),lead=n.roleType==='lead';
    if(lead || ranges.length){
      const orders=list('orders').filter(o=>lead || ranges.some(r=>+o.number>=r.first && +o.number<=r.last));
      html+=heading('Open orders')+(view(state.orders)==='lost'?empty('Orders unknown · check the '+team.code+' order index'):orderRows(orders));
    }
  }
  html+=statusBoard(n);
  if (team?.work==='ledger') html+=heading(team.code+' run ledger · Latest 5')+
    table('node-jobs',['Job','Queue ID','Start','Result'],jobs.slice(0,5).map(j=>[j.name,jobQueueLink(j),Number.isFinite(Date.parse(j.start))?timeCell(j.start):j.start,j.rc]),'No linked records · check the team run ledger',ko);
  else if (!n.task && !n.flow && team?.work!=='orders') html+=empty('No assigned work · check the team roster');
  if (n.children) html+=heading('Subagents')+children();
  const turns=n.kind==='Codex' && n.verify?.turns;
  if (turns?.length) {
    const count=(n,max)=>max!=null && n>max?rich(n,statusMark('warn',n+' over limit')):n;
    html+=heading('Recent turn verification')+table('verify-turns',['Start (KST)','Task','Full tests','Named (files run over 3 times)','Screenshots','Runs with failures','Budget'],
      turns.slice(-(consoleLayout?.verifyShowTurns ?? 5)).reverse().map(t=>{
        const b=t.budget;
        return [timeCell(t.at),t.task,count(t.full,b?.full),t.named+' ('+t.repeat+')',count(t.capture,b && b.photos+b.retakes),
          t.failRuns,b?b.full+' · '+b.photos+'+'+b.retakes:'—'];
      }),undefined,ko);
  }
  html+='<details class="identity"><summary>Identity and roster</summary>'+fieldList([
    ['UUID',copyId(id)],['Directory',n.cwd],['Roster role',n.role],['Team / role',rich(n.team,teamName(n.team)+' / '+ko(n.role))],
    ['Kind',n.kind],['Roster status',statusLabel(n.originalStatus || n.rosterStatus)],['Parent',n.parentRole],['Workstream',n.flow],
    ['Model',model],['Last activity (KST)',timeCell(n.lastActivity)],['Usage observed (KST)',timeCell(n.context?.at)],
    ...(n.kind==='Codex'?[['Index name',indexed?.[0]?.name],['Status source','Codex rollouts do not record Needs input events.']]:[])
  ])+'</details>';
  showDetail(title,html);
}
function orderRows(rows) {
  return rows.map(o=>o.readError?empty((o.file || 'Order row')+' unreadable'):'<div class="order-row"><b>'+esc(o.number)+'</b><span title="'+esc(o.title)+'">'+ko(o.title)+'</span>'+cellHtml(tag(o.state))+'</div>').join('') || empty('No open orders · check Team work');
}

const details=[['sessions','Sessions'],['tokens','Tokens'],['work','Team work'],['optimization','Optimization']];
for (const [id] of details) {
  const nav=document.createElement('nav');
  nav.className='detail-tabs';
  nav.setAttribute('aria-label','Details');
  nav.innerHTML=details.map(([key,title])=>'<a href="#'+key+'" '+(key===id?'aria-current="page"':'')+'>'+title+'</a>').join('');
  $('#p-'+id).append(nav);
}
installTokenPanel({showDetail});
installOptimize();
const sessionsPanel=panel('sessions','Sessions',[...graphKeys,'index'],()=>{
  const {nodes}=sessionModel(state,undefined,consoleLayout?.teams);
  if(nodes.some(n=>n.archived)) {
    if(!archiveFilter.isConnected) $('.card-head',sessionsPanel.el).append(archiveFilter);
  } else {
    archiveFilter.remove();
    $('input',archiveFilter).checked=showArchived=false;
  }
  const rows=nodes.filter(n=>!n.archived || showArchived);
  const teams=new Map(indexedTeams(data('teams')).map(t=>[t.name,t.abbr || t.name]));
  const metric=n=>teams.has(n.team)?({active:'busy',idle:'idle',dormant:'dormant'}[roleBucket(n)] ?? ''):'';
  const busyEmpty=!rows.some(n=>metric(n)==='busy') && usable(state.agents) && usable(state.rollouts) ? '<p class="selection-empty">No active sessions · check all session states below</p>' : '';
  return busyEmpty+table('sessions',['Status','Session','Team','Kind','Context %','Context tokens','Total','Subagents (total)','Last activity (KST)'],rows.map(n=>{
    const role=n.title?.trim(),name=n.name?.trim();
    const session=role && name && role.toLowerCase()!==name.toLowerCase()?role+' · '+name:role || name || '—';
    const family=['observed','role'].includes(n.llm?.from) && n.llm.family!=='other' && familyLabel(n.llm.family);
    const kind=family?n.kind+' '+family:n.kind;
    const c=n.observation?{}:displayContext(n);
    const unobserved=roleBucket(n)==='unobserved';
    const hint=unobserved?observationText(n):n.stateHint;
    return [rich(unobserved?activityDisplay(n.status,n).label:statusLabel(n.status),'<span data-role-metric="'+metric(n)+'" data-session-state="'+sessionState(n)+'"'+(hint?' title="'+esc(hint)+'"':'')+'>'+marker(n)+(n.observation && !unobserved?' · '+ko(observationText(n)):'')+'</span>'),rich(session,'<button data-open-node="'+esc(n.key)+'">'+ko(session)+'</button>'),
      n.team==='미등록'?'Unregistered':rich(teams.get(n.team) || n.team,teamName(n.team)),
      family?rich(kind,'<span title="'+esc(modelTitle(n.llm))+'">'+esc(kind)+'</span>'):kind,c.percent==null?null:rich(c.percent,contextValue(c)),tokenCell(c.tokens),tokenCell(n.totalTokens),n.children?.length,timeCell(n.lastActivity)];
  }),undefined,ko);
},{required:[],search:true,clock:true});
const archiveFilter=document.createElement('label');
archiveFilter.innerHTML='<input type="checkbox"> Include archived';
archiveFilter.addEventListener('change',()=>{
  showArchived=$('input',archiveFilter).checked; redraw(sessionsPanel,true);
});
function boardLink(file,team) {
  const rule=data('rules')?.list?.find(r=>r.file===file.dir.replaceAll('\\','/')+'/'+file.name);
  return rule?'<button type="button" data-work-rule="'+esc(team)+'" data-rule-key="'+esc(rule.key)+'">'+ko(file.name)+'</button>':ko(file.name);
}
function teamBoards(team) {
  return list('handoffs').filter(f=>f.dir?.split(/[\\/]/,1)[0]===team);
}
function teamWork() {
  const now=Date.now(),{reports:limit=5,staleDays=3}=consoleLayout?.work ?? {};
  const reports=list('reports'),orders=list('orders');
  const {stuck,unclosed,inProgress}=orderReports(orders,state.reports?.ok===false?[]:reports,now,consoleLayout?.issues?.readyDays,data('exp')?.experiments);
  const cards=(data('teams')?.teams || []).map(t=>{
    const {work,orderIndex:index}=teamFolder(t.name) ?? {};
    const hasOrders=work==='orders',ledger=work==='ledger';
    const dates=ledger?[data('lead')?.modified,...list('jobs').flatMap(j=>[j.start,j.end])]:[];
    const boards=teamBoards(t.name);
    const files=hasOrders?[...boards,...reports,...orders]:boards;
    if (!ledger && !files.length && !dates.some(Boolean)) return '';
    const title='<h3>'+teamTitle(t,true)+'</h3>', attrs=teamAttributes(t);
    const summaryTitle=attrs?title:'<strong>'+teamName(t.name)+'</strong> · ';
    const section=(label,rows,none)=>'<section><h4>'+label+'</h4>'+(rows.length?'<ul>'+rows.map(r=>'<li>'+r+'</li>').join('')+'</ul>':none)+'</section>';
    const statusBoards=section('Status board',boards.map(f=>{
      const days=Math.max(0,(now-Date.parse(f.modified))/DAY);
      const age=minutesText(days*1440)+' ago';
      return boardLink(f,t.name)+' · '+timeHtml(stampMs(f.modified),true)+' KST · '+age+(days>staleDays?' <span class="severity warn">Stale</span>':'');
    }),'No status boards');
    const modified=ledger && data('lead')?.modified;
    const updated=ledger?'<p>Status board updated '+(modified?timeHtml(stampMs(modified),true)+' KST':state.lead?.ok===false?'Unreadable':'Not observed')+'</p>':'';
    const jobTime=d=>Date.parse(/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d)?$/.test(d)?d.replace(' ','T')+'+09:00':d);
    const recent=ledger?section('Latest jobs',list('jobs').filter(j=>!j.readError && Number.isFinite(jobTime(j.start))).slice(0,3).map(j=>
      ko(j.name)+' · '+timeHtml(jobTime(j.start),true)+' KST · '+cellHtml(jobQueueLink(j))+' · rc '+esc(j.rc===''?'—':j.rc ?? '—')),
      state.jobs?.ok===false?'Jobs unreadable':'No recent jobs'):'';
    if (consoleLayout?.pausedTeams?.includes(t.name)) {
      const latest=[...dates,...files.map(f=>f.modified)].filter(Boolean).map(jobTime).filter(Number.isFinite);
      return '<section class="work-team"'+attrs+'>'+summaryTitle+'Idle · last record '+(latest.length?timeHtml(Math.max(...latest),true)+' KST':'—')+updated+recent+(boards.length?statusBoards:'')+'</section>';
    }
    if (!hasOrders) return '<section class="work-team"'+attrs+'>'+summaryTitle+(ledger?ko(data('lead')?.summary?.join(' · '))+updated+recent:'')+statusBoards+'</section>';
    return '<article class="work-team"'+attrs+'>'+title+statusBoards+section('Latest report',reports.slice(0,limit).map(f=>ko(f.name)+' · '+ko(f.dir.split('/').slice(-2).join('/'))+' · '+timeHtml(stampMs(f.modified),true)+' KST'),'No recent reports')+
    section('Stalled orders',stuck.map(o=>esc(o.number)+' · '+ko(o.title)+' · '+Math.floor((now-Date.parse(o.modified))/DAY)+'d'),'No stalled orders')+
    (inProgress.length?section('In progress',inProgress.map(({order,runs})=>esc(order.number)+' · '+ko(order.title)+' · '+
      (runs.length?runs.map(r=>'#'+esc(r.id)+' '+esc(r.status)).join(' · '):'Literature review'))):'')+
    '<p>Unreconciled orders '+unclosed.length+' (READY with reports) · Full index: '+esc(index)+' <button data-copy-label="Path" data-copy="'+esc(index)+'">Copy</button></p></article>';
  });
  return cards.join('') || empty('No team work to display');
}
const workRegion=section('work','Team work',['teams','rules','orders','lead','jobs','reports','handoffs','exp'],teamWork,'work-card',true);

let rangeHours=0;
function finishedToday(r,now) {
  const end=Date.parse(r.ended_at);
  return end>=kstDay(now) && end<=now;
}
const notStarted = r => r.status==='cancelled' && !r.started_at;
const etaTime=(iso,now)=>iso?limitTime(Date.parse(iso),now):'—';
function experimentInfo(r, showMatch = false) {
  const match = comparison?.matches.find(m=>m.id===r.id);
  const jobs=list('jobs').filter(j=>j.queue_id===r.id).map(j=>j.name).join(' · ');
  const parent=r.after_status ?? listExperiments().find(p=>p.id===r.after)?.status ?? 'Missing';
  return [['Experiment', '#'+r.id+' · '+statusLabel(r.status)],...(r.run ? [['Start mode','Auto']] : []),
    ...(r.status==='queued' ? [['Runner',runnerReason(r)]] : []),
    ...(r.after!=null ? [['After','#'+r.after+' ('+parent+')']] : []),
    ['Project / Repo',rich(r.project,teamName(r.project)+' / '+ko(r.repo))],['Goal',r.goal],
    ['Cases',r.cases],...(r.urgent ? [['Urgent',rich(r.urgent,'<span lang="ko">'+esc(r.urgent)+'</span>')]] : []),['Revision of',r.retry_of==null?null:'#'+r.retry_of],
    ...(hasTarget(r) ? [['Requested target',r.target_host+' / GPU '+r.target_gpu.join(', ')]] : []),
    ...(jobs || teamFolder(r.project)?.work==='ledger' ? [[workPrefix('ledger')+'Codex jobs',jobs]] : []),
    ['Host / GPU / PID',[hostLabel(r.host),r.gpu?.join(', '),r.pid].map(dash).join(' / ')],
    ...(r.status==='running' ? idleFields(r) : []),
    ...(showMatch && r.status==='running' ? [['GPU match', gpuMatchLabel(match?.match)],['Observed PID',match?.observed],['ETA status',etaView(r,Date.now()).remaining?.value]] : []),
    ['Expected duration',r.expected_minutes == null ? null : duration(Math.ceil(r.expected_minutes))],['Expected start (KST)',timeCell(r.projected_start,false)],['Start (KST)',timeCell(r.started_at)],
    ['ETA (KST)',timeCell(r.eta,false)],['First ETA (KST)',timeCell(r.eta_initial,false)],['ETA change',etaView(r,Date.now()).revision],
    ...(r.started_at ? [['Progress',etaView(r,Date.now()).progress?.value]] : []),
    ...(r.started_at || r.ended_at ? [['End (KST)',timeCell(r.ended_at)]] : []),
    ...(r.end_basis ? [['End evidence',r.end_basis],['End detected (KST)',timeCell(r.end_evidence?.detected_at)]] : []),
    ...(r.exit_code!=null ? [['Runner exit code',r.exit_code]] : []),['Result',r.result],
    ['Metrics',Object.entries(r.metrics || {}).map(([k,v])=>k+' '+v).join(' · ')]];
}
function chart(today = false) {
  if (view(state.exp)==='lost') return empty('Experiment queue unknown · check the queue source and last success');
  const records=data('exp')?.experiments || [], now=Date.now();
  const range=today ? {start:kstDay(now),end:kstDay(now)+DAY} : timeRange(records,now,rangeHours);
  const span=range.end-range.start;
  const pct=t=>Math.max(0,Math.min(100,100*(t-range.start)/span));
  const ticks=[], gridLines=[], hour=3600000;
  const step=span<=12*hour ? 2*hour : span<=25*hour ? 3*hour : span<=3*DAY ? 12*hour : Math.ceil(span/(8*DAY))*DAY;
  for(let t=Math.ceil((range.start+KST)/step)*step-KST;t<range.end;t+=step){
    if (pct(t)<2 || pct(t)>97) continue;
    gridLines.push('<i class="grid-line" style="left:'+pct(t)+'%"></i>');
    ticks.push('<span style="left:'+pct(t)+'%">'+timeHtml(t,false,now)+'</span>');
  }
  const outside=data('status') && data('exp') ? comparison?.outside : [];
  const lanes = scheduleLanes(records,fleet(),range,now,outside,data('status') && data('exp') ? comparison?.exceptions : []);
  const packedLanes=lanes.map(lane=>({...lane,...packGpuBars(lane.bars)}));
  const queues=Map.groupBy(records.filter(r=>r.status==='queued' && !hasTarget(r)).sort((a,b)=>a.id-b.id),r=>r.repo);
  const projected=[...queues].map(([repo,rows])=>{
    const untimed=[], visible=[];
    for(const r of rows) {
      const start=Date.parse(r.projected_start), end=Date.parse(r.eta);
      if (!Number.isFinite(start) || !Number.isFinite(end)) untimed.push(r);
      else if (end>=range.start && start<=range.end) visible.push({r,start,end});
    }
    return {repo,rows,visible,untimed};
  });
  const drawn=new Map();
  for (const {visible} of [...packedLanes,...projected]) {
    for (const {r} of visible) drawn.set(r.id,r);
  }
  const colors=experimentColors(drawn.keys());
  const colorStyle=id=>'--ink:var(--exp-'+colors.get(id)+');--pale:var(--exp-pale-'+colors.get(id)+')';
  function rail(label, content, tracks = 1) {
    return '<div class="gantt-row"><div class="gantt-host">'+label+'</div><div class="rail" style="height:'+
      Math.max(32, tracks*21+6)+'px;--track-height:'+Math.max(32,tracks*21+6)+'px">'+gridLines.join('')+content+'<i class="now-line" style="left:'+pct(now)+'%"></i></div></div>';
  }
  function bar(r, start, end, track, type, laneHasQueue=false) {
    const left=pct(start), right=pct(end), eta=Date.parse(r.eta), top=track*21+7;
    const cutAt=type==='late' ? eta : now;
    const cut=right>left ? Math.max(0,Math.min(100,100*(pct(cutAt)-left)/(right-left))) : 100;
    const reason=type==='queued' && (hasTarget(r) || r.after_state) ? queueReason(r,records,fleet(),data('exp')?.auto?.holds) : null;
    const info=experimentTip(r,{type,start,end,now,team:experimentTeam(r,data('teams')?.teams || []),reason,
      format:{status:statusLabel,host:hostLabel,time:iso=>fullTime(Date.parse(iso)),eta:record=>etaView(record,now)}}).join('\n');
    const detail=type==='queued' ? [reason?.label,limitTime(start,now)+'–'+limitTime(end,now)].filter(Boolean).join(' · ') : type==='ended' ? statusLabel(r.status) :
      (Number.isFinite(eta) ? 'ETA '+limitTime(eta,now)+' · '+etaView(r,now).remaining.value : 'No ETA');
    const auto=autoStarting(r) ? ' · Auto-start' : '';
    const urgent=type==='queued' && r.urgent;
    const idle=idleMinutes(r,now);
    const label='#'+r.id+' '+(idle!==null ? 'GPU idle '+minutesText(idle) : (urgent?'Urgent · ':'')+detail+auto);
    const style=colorStyle(r.id)+';top:calc((100% - var(--track-height)) / 2 + '+top+'px);left:'+left+'%;width:'+(right-left)+'%;--cut:'+cut+'%';
    const initial=Date.parse(r.eta_initial);
    const mark=type!=='ended' && Number.isFinite(eta) && initial!==eta && initial>=range.start && initial<=range.end;
    const inside=type==='queued' || type==='ended' || laneHasQueue;
    const id='#'+esc(r.id);
    const marked=id+(urgent?' <b class="urgent-mark">Urgent</b>':'');
    const full=urgent?marked+' · '+esc(detail+auto):esc(label);
    const short=reason?.short || (type==='late'?etaView(r,now).remaining.value:statusLabel(r.status));
    const caption=[...new Set([full,marked+' '+esc(short),marked,id])].map(t=>'<span hidden>'+t+'</span>').join('');
    const description=info+'\n'+label;
    return '<button data-experiment="'+esc(r.id)+'" data-state="'+esc(r.status)+'" data-today="'+finishedToday(r,now)+'" class="gbar '+type+(r.status==='failed'?' failed':'')+(idle!==null?' idle':'')+(isNewExperiment(r,now)?' new':'')+'"'+(/[가-힣]/.test(description)?' lang="ko"':'')+' data-tip="'+esc(description)+'" aria-label="'+esc(description)+
      '" style="'+style+'"><span class="bar-text '+(inside?'in-bar':right>80?'flip':'')+'">'+caption+'</span></button>'+
      (mark ? '<i class="initial-mark" style="top:calc((100% - var(--track-height)) / 2 + '+(top-2)+'px);left:'+pct(initial)+'%" title="처음 ETA '+esc(etaTime(r.eta_initial))+'"></i>' : '');
  }
  const gpuRows=packedLanes.map(lane=>{
    const {visible,hidden,tracks}=lane;
    const queueTracks=lane.bars.length?tracks:0;
    const laneHasQueue=lane.line.some(r=>r.status==='queued');
    const bars=visible.map(b=>bar(b.r,b.start,b.end,b.track,b.running ? (b.eta<now ? 'late' : 'running') : b.r.status==='queued'?'queued':'ended',laneHasQueue)).join('');
    const unregistered=lane.outside.map((p,i)=>{
      const start=p.start ?? p.end;
      const elapsed=p.start==null?'Start unknown':minutesText((p.end-start)/60000)+' elapsed';
      const caption=(p.exception || 'Outside queue')+' · PID '+p.pid;
      const label=caption+' · '+elapsed;
      return '<span tabindex="0" class="gbar outside'+(p.exception?' exception':'')+'"'+(/[가-힣]/.test(p.exception)?' lang="ko"':'')+' aria-label="'+esc(label)+'" data-tip="'+esc(label)+'" style="left:'+pct(start)+
        '%;width:'+(pct(p.end)-pct(start))+'%;top:calc((100% - var(--track-height)) / 2 + '+((queueTracks+i)*21+7)+'px)">'+
        (p.exception?'<span class="bar-text">'+esc(caption)+'</span>':'')+'</span>';
    }).join('');
    const more=hidden.length ? '<button class="more-runs" data-more="'+hidden.map(r=>r.id).join(',')+
      '" aria-label="Show overlapping runs: '+hidden.length+'">+'+hidden.length+'</button>' : '';
    return rail('<b>'+esc(lane.host.key)+' '+ko(lane.host.name)+'</b><small>GPU '+esc(lane.gpu)+
      (view(state.status)==='lost'?' · GPU Observed Unknown':!lane.observed && lane.bars.length?' · Queue record':'')+'</small>',bars+unregistered+more,Math.max(1,queueTracks+lane.outside.length));
  }).join('');
  const queueRows=projected.map(({repo,rows,visible,untimed})=>{
    const bars=visible.map(({r,start,end})=>bar(r,start,end,0,'queued'));
    const unknown=untimed.length ? '<button class="queue-unknown" data-more="'+untimed.map(r=>r.id).join(',')+'">No ETA '+untimed.length+'</button>' : '';
    return rail('<b title="'+esc(repo)+'">'+ko(repo)+'</b><small>'+rows.length+'</small>',bars.join('')+unknown);
  }).join('');
  const legend=[...colors.keys()].map(id=>{
    const goal=drawn.get(id).goal ?? '';
    const firstLine=Array.from(goal.split(/[\r\n]/,1)[0].trim());
    const short=firstLine.slice(0,32).join('')+(firstLine.length>32?'…':'');
    return '<span style="'+colorStyle(id)+'" title="'+esc(goal)+'">#'+esc(id)+' <span lang="ko">'+esc(short)+'</span></span>';
  }).join('');
  return '<div class="chart-tools"><span>'+timeHtml(stampMs(new Date(range.start).toISOString()),true)+' – '+timeHtml(stampMs(new Date(range.end).toISOString()),true)+' KST</span>'+
    (today ? '' : '<div class="ranges">'+[[0,'Auto'],[12,'12h'],[24,'24h'],[72,'3d'],[168,'7d']].map(([h,label])=>
      '<button data-range="'+h+'" aria-pressed="'+(h===rangeHours)+'">'+label+'</button>').join('')+'</div>')+'</div>'+
    '<div class="gantt"><div class="gantt-axis"><b>Server / Device</b><div>'+ticks.join('')+'</div></div>'+gpuRows+
    '<h3 class="queue-heading">Projected queue</h3>'+(queueRows || empty(data('exp') ? 'No queued experiments without a target · see GPU rows for assigned runs' : 'Collecting'))+'</div>'+
    '<div class="legend"><span>Elapsed</span><span>Scheduled</span><span>Overdue</span><span>Finished</span><span>First ETA</span><span>Now</span><span>Projected queue</span><span>Outside queue</span><span>New (24h)</span></div>'+
    (legend ? '<div class="exp-legend" aria-label="Color by experiment">'+legend+'</div>' : '');
}
section('experiments','Experiment summary',['exp'],()=>{
  if (view(state.exp)==='lost') return empty('Experiment status unknown · check the queue source and last success');
  const exp=data('exp'), records=exp?.experiments || [], now=Date.now();
  const today=records.filter(r=>finishedToday(r,now)), cancelled=today.filter(notStarted).length;
  const pass=Date.parse(exp?.watch?.last_pass_at);
  const lastCheck=exp?.configured===false ? 'Not configured' : Number.isFinite(pass) ? minutesText((now-pass)/60000)+' ago' : 'No checks recorded';
  return '<div class="kpis">'+metricLink('running','Running',exp?.counts.running)+metricLink('queued','Queued',exp?.counts.queued)+
    metricLink('today','Finished today',exp && today.length,cancelled ? 'Cancelled before start '+cancelled : '')+'</div>'+
    '<div class="queue-watch">Queue watcher · '+lastCheck+(exp?.watch?.monitor_ok===false?' · Monitor unreadable':'')+
    ' <a href="#experiments?metric=ended" data-metric="ended">Auto-stopped '+esc(exp ? exp.counts.ended ?? 0 : '—')+'</a></div>'+
    (exp?.missing ? badge('No DB (0)') : '');
},'metric-card',true);
section('experiments','Queue and observed GPUs',['status','exp'],()=>{
  const matched=data('status') && data('exp') && comparison;
  const counts=warningTypes.map(({reason,label},i)=>{
    const count=matched && (i===0?matched.outside.length:matched.warnings.filter(w=>w.reason===reason).length);
    const kind=!count?'neutral':i===0?'warn':'';
    return '<span>'+esc(label)+' <b class="'+kind+'">'+(count??'Unknown')+'</b></span>';
  }).join('');
  return '<button class="warning-strip" data-fold="Queue vs GPU check">'+counts+exceptionCounts(matched)+'</button>';
},'match-strip');
const topStrip=$('.dashboard aside');
const alignAxis=()=>document.documentElement.style.setProperty('--strip-height',
  (getComputedStyle(topStrip).position==='sticky'?topStrip.getBoundingClientRect().height:0)+'px');
alignAxis();
new ResizeObserver(alignAxis).observe(topStrip);
const schedule=section('experiments','GPU timeline',['exp','status','teams'],chart,'chart-card',true);
foldButtons('experiments',['Experiment queue','Queue vs GPU check','Today by GPU · KST']);
$('#p-experiments .fold-tools').append($('#p-experiments > .muted'));

section('servers','GPU servers',['status','exp','pcMemory'],()=>{
  const exp=data('exp');
  const env={records:exp?.experiments || [],claims:exp?.gpu_claims || [],flags:exp?.flags || [],comparison:exp && data('status') && comparison};
  const links=[['privateMonitor','Private monitor'],['publicMonitor','Public monitor']].filter(([k])=>consoleLayout?.[k]).map(([k,title])=>
    '<a href="'+esc(consoleLayout?.[k])+'/" target="_blank" rel="noreferrer">'+title+' ↗</a>');
  const now=Date.now();
  const machines=fleet();
  env.waiting=queueIdleGpus(env.records,machines,list('status'),now,env.comparison?.exceptions);
  const hosts=machines.map(host=>{
    const s=host.server;
    const states=s?.valid || s?.gpus?.length ? s.gpus.map(g=>gpuState(s,g,now,env.comparison?.exceptions)) : null;
    return {host,states};
  });
  const usage=hosts.flatMap(h=>h.states || []);
  const hint=usage.includes('busy')?'':'<p class="selection-empty">'+(usage.length && usage.every(v=>v==='free') ?
    'No busy GPUs · check device utilization below' : 'No GPUs observed busy · check the latest device readings')+'</p>';
  return '<div class="fleet-toolbar"><strong class="gpu-count">'+idleGpuCount(hosts.some(h=>h.states) ? usage : null)+'</strong>'+
    (links.length?'<nav class="monitor-links" aria-label="Monitors">'+links.join('')+'</nav>':'')+'</div>'+hint+'<div class="fleet">'+pcCard(data('pcMemory'))+hosts.map(h=>serverCard(h.host,env,h.states)).join('')+'</div>';
},'fleet-card',true);

const tip=document.createElement('div');
tip.id='bar-tip';
tip.hidden=true;
tip.setAttribute('role','tooltip');
document.body.append(tip);
function previewBar(event) {
  const bar=event.target.closest?.('.gbar');
  if (!bar || drawer.open) { tip.hidden=true; return; }
  const text=bar.dataset.tip;
  if (tip.textContent!==text) tip.innerHTML=text.split('\n').map(line=>line.split(' · ').map(ko).join(' · ')).join('\n');
  tip.hidden=false;
  bar.setAttribute('aria-describedby',tip.id);
  const rect=bar.getBoundingClientRect();
  const x=event.clientX || rect.left, y=event.clientY || rect.bottom;
  tip.style.left=Math.max(4,Math.min(x+12,innerWidth-tip.offsetWidth-6))+'px';
  tip.style.top=Math.max(4,Math.min(y+12,innerHeight-tip.offsetHeight-6))+'px';
}
document.addEventListener('pointerover',previewBar);
document.addEventListener('focusin',previewBar);
document.addEventListener('pointerout',e=>{if (!e.relatedTarget) tip.hidden=true;});
window.addEventListener('hashchange',()=>{tip.hidden=true;});
document.addEventListener('keydown',e=>{if (e.key==='Escape') tip.hidden=true;});
document.addEventListener('click',e=>{
  const button=e.target.closest('button');
  const node=e.target.closest('[data-node]');
  if (!button && !node) return;
  const d=button?.dataset || {};
  if (d.workRule) {
    openRules(d.workRule,d.ruleKey);
  } else if (d.rules) openRules(d.rules);
  else if (d.fold) {
    const r=saved.find(r=>regionTitle(r)===d.fold);
    if (r) showDetail(d.fold,r);
  } else if (d.issueIndex!==undefined) {
    const problem=judgments[Number(d.issueIndex)];
    if (!problem) return;
    if (problem.count) showDetail(problem.target,fieldList(problem.reasons.map(r=>
      [r.target,[r.detail,r.evidence].filter(Boolean).join(' · ')])));
    else if (problem.key && sessionModel(state,undefined,consoleLayout?.teams).nodes.some(n=>!n.archived && n.key===problem.key)) nodeDetail(problem.key,problem);
    else showDetail(problem.target,fieldList([['Scope',rich(problem.scope,esc(categoryLabel(problem.scope)))],['Description',problem.detail],['Recommended action',problem.action],['Evidence',problem.evidence || problem.detail]]));
  }
  else if (d.children) nodeDetail(d.children,null,true);
  else if (d.openNode || node) nodeDetail(d.openNode || node.dataset.node);
  else if (d.experiment) {
    tip.hidden=true;
    const r=data('exp')?.experiments.find(r=>String(r.id)===d.experiment);
    if (r) showDetail('#'+r.id+' '+r.goal,fieldList(experimentInfo(r,true)));
  } else if (d.more) {
    const ids = new Set(d.more.split(','));
    const rows = data('exp')?.experiments.filter(r=>ids.has(String(r.id))) || [];
    showDetail(button.getAttribute('aria-label') || button.textContent, table('more-experiments',['Experiment','Repo','Goal','ETA KST'],
      rows.map(r=>[rich(r.id,'<button data-experiment="'+esc(r.id)+'">#'+esc(r.id)+'</button>'),r.repo,r.goal,timeCell(r.eta,false)]),undefined,ko));
  } else if (d.range!==undefined) {
    rangeHours=Number(d.range);
    redraw(schedule,true);
    $('[data-range="'+rangeHours+'"]',schedule.el)?.focus({preventScroll:true});
  } else if (d.disks) {
    const h=fleet().find(h=>h.key===d.disks);
    if (h) showDetail(h.key+' '+h.name+' · Disk',table('disk-detail',['Device','Mount','Used','Total','Util'],
      (h.server?.disks || []).map(v=>[v.device,v.mount,v.used,v.size,v.percent]),undefined,ko));
  }
});
const experimentMetrics={running:'Running experiments',queued:'Queued experiments',today:'Finished today',ended:'Auto-stopped'};
const selectedRuns=panel('experiments','Selected experiment',['exp'],()=>{
  const metric=$('#p-experiments').dataset.metric, now=Date.now();
  const rows=listExperiments().filter(r=>metric==='today'?finishedToday(r,now):r.status===metric);
  const finished=metric==='today' || metric==='ended';
  if(finished) rows.sort(latestFinish);
  const device=(host,gpus)=>[hostLabel(host),gpus?.join(', ')].filter(Boolean).join(' / ');
  return table('selected-runs',['Experiment','Goal','Status','Host / GPU',finished?'End (KST)':'ETA KST'],rows.map(r=>[
    rich(r.id,'<button data-experiment="'+esc(r.id)+'">#'+esc(r.id)+'</button>'),r.goal,autoStarting(r)?rich(r.status,cellHtml(tag(r.status))+' '+badge('Auto-start','good')):tag(r.status),
    r.host ? device(r.host,r.gpu) : r.status==='queued' ? device(r.target_host,r.target_gpu) : 'Not started',finished ? timeCell(r.ended_at) : timeCell(r.eta,false)
  ]),'No matching runs · check the full experiment queue',ko);
},{clock:true});
selectedRuns.folded=true;
selectedRuns.el.remove();
function openMetric() {
  if (drawer.open) drawer.close();
  const page=$('.page.show'), metric=page.dataset.metric;
  const node=new URLSearchParams(location.hash.split('?')[1]).get('node');
  if (page.id==='p-sessions' && node) { nodeDetail(node); return; }
  if (!metric) return;
  if (page.id==='p-experiments' && Object.hasOwn(experimentMetrics,metric)) {
    showDetail(experimentMetrics[metric],selectedRuns);
    return;
  }
  const field=$('.search',page);
  if (field?.value) { field.value='';field.dispatchEvent(new Event('input')); }
  const selector=page.id==='p-sessions' ? (metric==='sessions'?'[data-table=sessions] thead':'[data-role-metric="'+metric+'"]') :
    '[data-gpu-state="busy"]';
  const first=$(selector,page);
  first?.scrollIntoView({block:'nearest'});
}
window.addEventListener('hashchange',openMetric);
document.addEventListener('click',e=>{
  const link=e.target.closest('a[data-metric]');
  if (link && link.hash===location.hash) openMetric();
});
document.body.classList.add('dashboard');
showPage();
syncAgentView();
openMetric();
