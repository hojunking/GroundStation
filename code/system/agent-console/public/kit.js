import {elapsed,compactTokens,fullNumber,timeHtml,fullTime,stampMs} from './format.mjs';
import {esc, ko, categoryLabel} from './labels.mjs';
import { serverSummary } from './server-cards.mjs';
import { finishedExperiments, waitingOnYou, upkeepRequests, olderReply, inputOnly, rosterMarks, longOpen } from './turns.mjs';
import { teamSourceLabels, quotaFileLabel, limitTime, sessionModel, sessionState, sessionCounts, roleHints, indexedTeams, view, value, usable, failing } from './hierarchy.mjs';
import { experimentTeam, runnerReason, latestFinish, idleMinutes, duration, gpuState, staleGpu, fleetRows, scheduleLanes, hasTarget, queueIdleGpus, deviceExceptions, gpuUsers, mergeGpuUsers } from './schedule.mjs';
// A running older server serves the new JS files before its static route table is reloaded.
let expCodec,providerView;
try {expCodec=await import('./exp-parts.mjs');}
catch(error) {if(!(error instanceof TypeError))throw error;}
try {providerView=await import('./provider-usage.mjs');}
catch(error) {if(!(error instanceof TypeError))throw error;}
const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => Array.from(root.querySelectorAll(s));
function setText(el, value, prefix = '') {
  if (el.textContent !== prefix + String(value ?? '')) el.innerHTML = esc(prefix) + ko(value);
}
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} }
};
const stamp=value=>Number.isFinite(stampMs(value))?limitTime(stampMs(value),Date.now(),true):'—';
const age=value=>elapsed((Date.now()-Date.parse(value))/60000);
export const timeCell=(value,seconds=true)=>rich(value,timeHtml(stampMs(value),seconds));
const state = Object.create(null), regions = [], sorts = new Map();
const collator = new Intl.Collator('ko', { numeric: true });
const data = key => value(state[key]);
export function teamName(name) {
  const teams=indexedTeams(data('teams')).filter(t=>t.name===name || t.abbr===name);
  const folders=teams.map(t=>t.name).join(' · ') || name;
  return '<span title="'+esc(folders)+'">'+ko(teams[0]?.abbr || name)+'</span>';
}
const oldLabel = s => 'Last value '+elapsed(Math.max(1,(Date.now()-Date.parse(s.fetched_at))/60000))+' ago';
function oldestLabel(keys) {
  const old=keys.map(k=>state[k]).filter(s=>view(s)==='old');
  return old.length ? oldLabel(old.reduce((a,b)=>a.fetched_at<b.fetched_at?a:b)) : '';
}
const statusLabel = value => consoleLayout?.statusLabels?.[value] ?? (value === 'ended' ? 'Auto stop' : value);
const dash = v => v == null || v === '' ? '—' : v;
const badge = (v, tone = 'neutral') => '<span class="badge ' + esc(tone) + '">' + esc(v) + '</span>';
const rich = (value, html) => ({ value: String(value ?? ''), html });
const statusKind = {busy:'run',running:'run',active:'run',waiting:'warn',check:'warn',failed:'bad',aborted:'bad',offline:'bad',
  done:'ok',online:'ok',READY:'ok',idle:'idle',queued:'idle',cancelled:'idle',DRAFT:'idle'};
function statusMark(kind,label,pulse=false) {
  return '<span class="st st-'+kind+(pulse?' pulse':'')+'"><i aria-hidden="true"></i>'+esc(label)+'</span>';
}
const tag = value => rich(statusLabel(value),statusMark(Object.hasOwn(statusKind,value)?statusKind[value]:'unknown',dash(statusLabel(value))));
const copyId = (id, short = false, label) => !id ? '—' : rich(id, '<button data-copy="' + esc(id) + '" title="' +
  esc(id) + ' 복사">' + esc(label ?? (short ? id.slice(0, 8) : id)) + '</button>');
const empty = (label = 'No records') => '<p class="muted">' + ko(label) + '</p>';
const heading = label => '<h3>' + esc(label) + '</h3>';
const valueOf = cell => cell != null && typeof cell === 'object' ? cell.value : cell;
const cellHtml = (cell, format = esc) => cell != null && typeof cell === 'object' ? cell.html : format(dash(cell));
const kpis = pairs => '<div class="kpis">' + pairs.map(([label, value]) => '<div class="kpi"><div class="label">' +
  esc(label) + '</div><div class="value">' + esc(dash(value)) + '</div></div>').join('') + '</div>';
let cursor = -1, instance = '', serverStarted, comparison, versions;
let paused=false;
let consoleLayout, judgments=[], checkedAt, layoutRevision=0;
export let pcSuggestions=[];
let issueTracking,neonNotify;
const hostAliases = new Map();
const hostLabel = name => hostAliases.get(String(name).toLowerCase()) || name;
function fitCaption(bar) {
  const text=bar.querySelector('.bar-text');
  const style=getComputedStyle(text);
  const width=text.classList.contains('in-bar') || text.classList.contains('flip') ?
    bar.clientWidth : bar.closest('.rail').getBoundingClientRect().right-bar.getBoundingClientRect().right;
  const available=Math.min(parseFloat(style.maxWidth)||Infinity,width-parseFloat(style.marginLeft)-parseFloat(style.marginRight)-1);
  let chosen=false;
  for(const option of text.children){
    option.hidden=chosen;
    if(!chosen){
      chosen=option.getBoundingClientRect().width<=available;
      option.hidden=!chosen;
    }
  }
}
const barSizes=new ResizeObserver(entries=>{
  for(const {target} of entries)if(target.isConnected)fitCaption(target);
});
document.fonts.addEventListener('loadingdone',()=>document.querySelectorAll('.gbar[data-experiment]').forEach(fitCaption));

export const autoStarting = r => r.run && r.status==='queued';
export function workPrefix(work){
  const code=consoleLayout?.teams?.find(t=>t.work===work)?.code;
  return code?code+' ':'';
}
let labels=teamSourceLabels();
const emptyTables={
  queued:'No queued experiments · check the team queue',
  running:'No running experiments · check the experiment queue',
  done:'No finished runs · check the watcher and the experiment queue',
  sessions:'No sessions · check the team roster and the Include archived filter',
  get jobs(){return 'No '+workPrefix('ledger')+'jobs · check the run ledger';},
  get orders(){return 'No open '+workPrefix('orders')+'orders · check the order index';},
  get handoffs(){return 'No '+workPrefix('orders')+'status boards · check the team status folder';},
  get reports(){return 'No recent '+workPrefix('orders')+'reports · check the reports folder';},
  'disk-detail':'Disk not observed · check the server monitor'
};
const tokenAmounts=['Input','Cache write','Cache read','Output','Total'];
const numericColumns={
  sessions:['Context %','Context tokens','Total','Subagents (total)'],
  'token-sessions':['Context','Idle for','Today total','Cold wakes 7d'],
  'codex-threads':['Baseline'],
  'current-weeks':[...tokenAmounts,'Limit'],
  'past-weeks':tokenAmounts,
  'ledger-summary':tokenAmounts
};
function table(id, columns, rows, placeholder = emptyTables[id] || 'No records · check the source', format = esc) {
  const numeric=columns.map((c,i)=>id==='token-teams' || id==='ledger-teams'
    ? i>0 : numericColumns[id]?.includes(c.label ?? c));
  const sort = sorts.get(id);
  const sorted = sort ? rows.toSorted((a, b) => sort.sign * collator.compare(
    String(valueOf(a[sort.index]) ?? ''), String(valueOf(b[sort.index]) ?? ''))) : rows;
  if(sort && id==='token-teams')sorted.unshift(...sorted.splice(sorted.indexOf(rows[0]),1));
  return '<div class="scroll"><table data-table="' + esc(id) + '"><thead><tr>' + columns.map((c, i) => {
    const order = sort?.index === i ? (sort.sign === 1 ? 'ascending' : 'descending') : 'none';
    const {label,title}=typeof c==='object'?c:{label:c,title:c==='Total'?totalDefinition:null};
    return '<th scope="col" class="sort' + (numeric[i]?' num':'') + '" tabindex="0" aria-sort="' + esc(order) + '" data-col="' + esc(i) + '"'+(title?' title="'+esc(title)+'"':'')+'>' + esc(label) + '</th>';
  }).join('') + '</tr></thead><tbody>' + sorted.map(r => '<tr data-row>' + r.map((c,i) => (numeric[i]?'<td class="num">':'<td>') + cellHtml(c, format) +
    '</td>').join('') + '</tr>').join('') + '</tbody></table></div>' + (rows.length ? '' : empty(placeholder));
}
function panel(page, title, keys, draw, options = {}) {
  const el = document.createElement('article');
  el.className = 'card';
  const sourceNames = keys.map(k => labels[k]).join(' · ');
  el.innerHTML = '<div class="card-head"><h2>' + esc(title) + '</h2><details class="sources">' +
    '<summary class="sources-summary badge neutral" title="Data sources: ' + esc(sourceNames) +
    ' · open for update times and Refresh">Collecting</summary><div class="sources-list">' +
    keys.map(k => '<div class="source" data-source="' + esc(k) + '">' +
      '<span>' + esc(labels[k]) + '</span><span class="badge neutral age">Pending</span><button data-refresh="' +
      esc(k) + '" aria-label="Refresh ' + esc(labels[k]) + '">Refresh</button></div>').join('') +
    '</div></details>' + (options.search ?
    '<input type="search" class="search" placeholder="Search table" aria-label="Search ' + esc(title) + '">' : '') +
    '</div><div class="issues"></div><div class="content"></div>';
  if (page === 'overview') $('.sources', el).remove();
  $('#p-' + page).append(el);
  const region = { el, page, keys, draw, required: options.required || keys, clock: options.clock, version: null };
  regions.push(region);
  $('.search', el)?.addEventListener('input', () => filterRows(el));
  return region;
}
function filterRows(el) {
  const q = $('.search', el)?.value.trim().toLowerCase();
  if (q === undefined) return;
  const rows=$$('[data-row]',el);
  for (const row of rows) row.hidden = !!q && !row.textContent.toLowerCase().includes(q) &&
    !$$('[data-copy]', row).some(b => b.dataset.copy.includes(q));
  let hint=$('.search-empty',el);
  if (q && rows.length && rows.every(row=>row.hidden)) {
    if (!hint) {hint=document.createElement('p');hint.className='muted search-empty';$('.content',el).append(hint);}
    hint.textContent='No matches · change or clear the search';
  } else hint?.remove();
}
function issue(message, sample, detail='', suffix='') {
  return '<div class="error"><strong>' + esc(message) + (detail?' · '+ko(detail):'') + esc(suffix) + '</strong>' + (sample ? '<pre>' + ko(sample) + '</pre>' : '') + '</div>';
}
function visibleRegion(region) {
  return region.el.closest(region.folded?'dialog[open]':'.page.show, dialog[open]');
}
function redraw(region, force = false) {
  const { el, keys, required, draw } = region;
  if (document.hidden || !visibleRegion(region)) {
    if(force)region.version=null;
    return;
  }
  const version = layoutRevision+'|'+kstDay(Date.now())+'|'+keys.map(k=>{
    const s=state[k], phase=view(s);
    return [s?.rev,phase,phase==='old' && oldLabel(s),failing(s) && s.error?.message,
      failing(s) && s.error?.sample,s?.partial].join('|');
  }).join('/') + (region.clock ? '/' + Math.floor(Date.now() / 1000) : region.page==='tokens' ? '/'+Math.floor(Date.now()/60000) : '');
  if (!force && region.version === version) return;
  region.version = version;
  const warnings = keys.filter(k => region.page !== 'overview' && failing(state[k])).map(k => {
    const s = state[k];
    return issue(labels[k]+' unreadable',s.error.sample,s.error.message,
      s.fetched_at?' · Last success '+stamp(s.fetched_at):'');
  });
  $('.issues', el).innerHTML = warnings.join('');
  const content = $('.content', el);
  const old=oldestLabel(keys);
  const indicator=el.matches('.turns-card,.attention-card,.recommendations-card') ? $('.card-head',el) : content;
  if (old) indicator.dataset.oldValue=old;
  else delete indicator.dataset.oldValue;
  if (required.some(k => data(k) == null)) {
    region.html=null;
    const failed = required.find(k => view(state[k])==='lost');
    content.innerHTML = failed ? empty(labels[failed]+' Unknown · check the latest attempt and source error') : empty('Collecting…');
    return;
  }
  const active = document.activeElement;
  const focusTable = active?.closest('[data-table]')?.dataset.table;
  const focusColumn = active?.dataset.col;
  const focusDetail = active?.closest('summary')?.parentElement.dataset.detail;
  const focusLink = content.contains(active) && active.dataset.link;
  let html;
  try { html = draw(); }
  catch (error) {
    $('.issues', el).innerHTML += issue('Unable to read display data', error.message);
    region.html=null;
    content.replaceChildren();
    return;
  }
  if (!force && region.html === html && content.firstChild) return;
  const scrolls = new Map($$('[data-table]', content).map(t => [t.dataset.table, [t.parentElement.scrollLeft, t.parentElement.scrollTop]]));
  const horizontal=new Map($$('[data-scroll-key]',content).map(e=>[e.dataset.scrollKey,e.scrollLeft]));
  const issueOffset=$('.issue-list',content)?.scrollTop;
  const focusedButton = content.contains(active) && active.closest('button');
  const buttons = focusedButton ? $$('button', content) : [];
  const sameButton = b => b.className === focusedButton.className && Object.keys(focusedButton.dataset).every(k => k === 'tip' || b.dataset[k] === focusedButton.dataset[k]);
  const occurrence = focusedButton ? buttons.filter(sameButton).indexOf(focusedButton) : -1;
  const openDetails=new Set($$('details[open][data-detail]',content).map(d=>d.dataset.detail));
  region.html = html;
  for(const bar of content.querySelectorAll('.gbar[data-experiment]')) barSizes.unobserve(bar);
  content.innerHTML = html;
  for(const bar of content.querySelectorAll('.gbar[data-experiment]')) barSizes.observe(bar);
  for (const d of $$('details[data-detail]',content)) if (openDetails.has(d.dataset.detail)) d.open=true;
  filterRows(el);
  for (const box of $$('[data-scroll-key]',content)) box.scrollLeft=horizontal.get(box.dataset.scrollKey) || 0;
  if (issueOffset) $('.issue-list',content)?.scrollTo(0,issueOffset);
  for (const table of $$('[data-table]', content)) {
    const offset = scrolls.get(table.dataset.table);
    if (offset) table.parentElement.scrollTo(...offset);
  }
  if (focusTable && focusColumn != null && el.contains(active) === false) {
    $$('[data-table]', el).find(t => t.dataset.table === focusTable)?.tHead.rows[0].cells[Number(focusColumn)]?.focus({ preventScroll: true });
  }
  if (focusDetail && !active.isConnected) $$('details', el).find(d => d.dataset.detail === focusDetail)?.firstElementChild.focus({ preventScroll: true });
  if (focusLink && !active.isConnected) $$('[data-link]', el).find(a => a.dataset.link === focusLink)?.focus({ preventScroll: true });
  if (occurrence >= 0 && !active.isConnected) $$('button', content).filter(sameButton)[occurrence]?.focus({preventScroll:true});
}
function jobQueueLink(job) {
  if (!job.queue_id) return '—';
  const label = '#' + job.queue_id;
  return data('exp')?.experiments.some(r => r.id === job.queue_id)
    ? rich(label, '<button data-experiment="' + esc(job.queue_id) + '">' + esc(label) + '</button>') : label;
}
const MINUTE = 60000;
const DAY = 86400000, KST = 9 * 3600000;
const kstDay = (now = Date.now()) => Math.floor((now + KST) / DAY) * DAY - KST;
function etaView(r, now) {
  const end = Date.parse(r.eta), start = Date.parse(r.started_at);
  if (!Number.isFinite(end)) return { time: tag('No ETA') };
  const remaining = end - now, late = remaining < 0;
  const minutes = late ? Math.floor(-remaining / MINUTE) : Math.ceil(remaining / MINUTE);
  const label = late ? 'ETA overdue +' + elapsed(minutes) : duration(minutes) + ' left';
  const progress = end > start ? Math.max(0, Math.min(100, Math.floor(100 * (now - start) / (end - start)))) : null;
  const delta = end - Date.parse(r.eta_initial);
  const minutesChanged = Math.ceil(Math.abs(delta) / MINUTE);
  return {
    time: rich(end,timeHtml(end,false,now)), late,
    remaining: rich(label, late ? badge(label, 'neutral') : esc(label)),
    progress: progress == null ? null : rich(progress + '%', '<span class="eta-progress"><progress aria-label="Time progress" max="100" value="' +
      progress + '"></progress> ' + progress + '%</span>'),
    revision: Number.isFinite(delta) ? (delta ? 'Change from first ETA: ' + (delta > 0 ? '+' : '−') + duration(minutesChanged) : 'Same as first ETA') : null
  };
}
panel('experiments', 'Experiment queue', ['exp'], () => {
  const { missing, experiments, counts, auto, watch, flags = [] } = data('exp');
  const total=data('exp').historyTotal ?? experiments.length;
  const history=total>experiments.length?'<p>Last 14 days · <button type="button" data-exp-history'+
    (historyRequest?.busy?' disabled>Loading…':historyRequest?.failed?'>Retry full history':'>Load full history ('+(total-experiments.length)+' older)')+'</button></p>':'';
  const now = Date.now(), positions = new Map();
  const running = experiments.filter(r => r.status === 'running');
  const groups = [['Queued', ['queued']], ['Running', ['running']], ['Finished', ['ended', 'done', 'failed', 'cancelled']]];
  const pipe = groups.map(([name, states], i) => '<div class="step ' + ['wait', 'doing', 'done'][i] + '"><div>' + esc(name) +
    '</div><div class="id">' + esc(states.reduce((sum, s) => sum + (counts[s] ?? 0), 0)) + '</div></div>').join('');
  const columns = ['ID', 'Project / Repo', 'Goal'];
  const identity = r => [autoStarting(r) ? rich(r.id,esc(r.id)+' '+badge('Auto-start','good')) : r.id, rich(r.project+' / '+r.repo,teamName(r.project)+' / '+ko(r.repo)), r.goal];
  const device = r => r.host && hostLabel(r.host) + ' / ' + r.gpu?.join(', ');
  const queued = experiments.filter(r => r.status === 'queued').sort((a, b) => a.id - b.id);
  const tables = heading('Queued') + table('queued', [...columns, 'Target server / GPU', 'Repo position', 'Runner', 'Expected start (KST)', 'ETA (KST)'], queued.map(r => {
    const position = (positions.get(r.repo) || 0) + 1;
    positions.set(r.repo, position);
    const runner = runnerReason(r);
    return [...identity(r), hasTarget(r) ? r.target_host+' / '+r.target_gpu.join(', ') : '—', position, runner, timeCell(r.projected_start,false), timeCell(r.eta,false)];
  }),undefined,ko) + heading('Running') + table('running', [...columns, 'Host / GPU', 'PID', 'Start (KST)', 'ETA (KST)', 'Time left', 'Progress', 'ETA change'],
    running.map(r => {
      const eta = etaView(r, now);
      return [...identity(r), device(r), r.pid, timeCell(r.started_at), eta.time, eta.remaining, eta.progress, eta.revision];
    }),undefined,ko) + heading('Finished') + history + table('done', [...columns, 'Status', 'Host / GPU', 'PID', 'Start (KST)', 'End (KST)', 'Result', 'Metrics'],
    experiments.filter(r => groups[2][1].includes(r.status)).sort(latestFinish).map(r => [...identity(r), tag(r.status), device(r),
      r.pid, timeCell(r.started_at), timeCell(r.ended_at), r.result, Object.entries(r.metrics || {}).map(([k, v]) => k + ' ' + v).join(' · ')]),undefined,ko);
  const warning = auto?.warning ? '<p role="status" lang="ko">'+statusMark('warn',auto.warning)+'</p>' : '';
  const tracking = flags.length ? heading('Queue tracking') + table('flags',['Experiment','Team','Repo','Reason','Threshold crossed (KST)'],
    flags.map(f=>['#'+f.id,rich(f.team,teamName(f.team)),f.repo,f.detail,timeCell(f.since)]),undefined,ko) : '';
  const earliest=Date.parse(watch?.earliest_observed_at);
  const observation=Number.isFinite(earliest)?'<p class="muted">Earliest observation '+timeHtml(earliest,false,now)+'</p>':'';
  return warning + observation + tracking + (missing ? '<p>' + badge('No DB (0)') + '</p>' : '') +
    kpis([['Total', total], ['Auto-stopped', counts.ended ?? 0], ['Done', counts.done], ['Failed', counts.failed], ['Cancelled', counts.cancelled]]) +
    '<div class="pipe">' + pipe + '</div>' + tables;
}, { search: true, clock: true });
const warningTypes = [{reason:'Outside queue',label:'Outside queue'},
  {reason:'취소 기록 뒤에도 살아 있는 프로세스',label:'Process active after cancellation'}];
export function exceptionCounts(match) {
  if (!match) return '';
  const names=new Set((data('exp')?.exceptions?.rules || []).map(r=>r.name));
  const rows=match.exceptions || [];
  return [...names].map(name=>'<span class="muted">'+ko(name)+' '+rows.filter(r=>r.name===name).length+'</span>').join(' ');
}
panel('experiments', 'Queue vs GPU check', ['exp', 'status'], () => {
  if (!comparison || !usable(state.exp) || !usable(state.status)) return empty('Comparison unknown · check the experiment queue and GPU observations');
  const { warnings, unavailable } = comparison;
  return (unavailable.length ? '<p>' + statusMark('unknown','Observed Unknown') + ' ' + esc(unavailable.map(hostLabel).join(', ')) + '</p>' : '') +
    warningTypes.map(({reason,label}, i) => {
      const rows = i===0 ? comparison.outside.map(p=>({...p,gpu:p.gpus.join(', ')})) : warnings.filter(w => w.reason === reason);
      return heading(label + ' · ' + rows.length) + (i===0 ? exceptionCounts(comparison) : '') + (rows.length ?
        i===0 ? table('warning-0',['Host','GPU','PID','User','Process','Memory'],rows.map(r=>[
          hostLabel(r.host),r.gpu,r.pid,r.user,r.name,r.memory?.map(m=>m==null?'—':m+' MiB').join(', ')
        ]),undefined,ko) : table('warning-' + i, ['Experiment', 'Host', 'GPU', 'PID'], rows.map(r => [r.id, hostLabel(r.host), r.gpu, r.pid]),undefined,ko) : empty('None observed · check GPU processes on Servers'));
    }).join('');
}, { search: true });

const destinations={running:'experiments',queued:'experiments',today:'experiments',ended:'experiments',gpus:'servers',busy:'sessions',idle:'sessions',dormant:'sessions',sessions:'sessions'};
export {compactTokens};
export const totalDefinition='Total = Input + Cache write + Output';
export function tokenWeekly(now) {
  return providerView?.weeklyViews?.(state,now,consoleLayout?.issues?.quotaHours);
}
export function limitLabel(provider,now,usage) {
  const q=usage?.[provider];
  if(!q || !Number.isFinite(q.percent))return q?.text ?? '—';
  const label=q.text+' observed '+providerView.observationTime(q,now,true);
  return rich(label,'<span title="'+fullTime(q.at)+'">'+esc(label)+'</span>');
}
const sessionSources=['agents','rollouts','teams','transcripts'];
const metricSources={running:['exp'],queued:['exp'],today:['exp'],ended:['exp'],gpus:['status'],busy:sessionSources,idle:sessionSources,dormant:sessionSources,sessions:sessionSources};
function metricLink(metric,label,value,hint='') {
  const keys=metricSources[metric] || [];
  if (keys.some(k=>view(state[k])==='lost')) {value=null;hint='Unknown';}
  else if(keys===sessionSources)hint=[oldestLabel(keys),hint].filter(Boolean).join(' · ');
  else hint=oldestLabel(keys) || hint;
  const idle=metric==='running' && value!=null ? (data('exp')?.experiments ?? []).filter(r=>idleMinutes(r,Date.now())!==null).length : 0;
  const content='<span class="label">' + esc(label) + '</span><strong class="value">' + esc(value ?? (hint==='Unknown'?'Unknown':'—')) +
    '</strong><span class="hint" title="' + esc(hint) + '">' + ko(hint==='Unknown' && value==null?'':hint) + '</span>' + (idle ? statusMark('warn',idle+' GPU idle') : '');
  const title=metric==='sessions'?' title="Registered roles · Unregistered not included'+(hint?' · '+esc(hint):'')+'"':'';
  return '<a class="kpi"'+title+' href="#' + destinations[metric] + '?metric='+metric+'" data-metric="'+metric+'" data-link="' + esc(label) + '">'+content+'</a>';
}
let modePending=false;
const modeReasons={missing:'Initial mode missing',invalid:'Unrecognized initial mode',rules:'TOKENS.md unreadable',
  invalidRecord:'Unrecognized saved mode',
  record:'Mode record unreadable',roster:'Roster incomplete',changed:'Mode or recipients changed',storage:'Storage unavailable',
  disabled:'Read only',locked:'Locked'};
function lockLabel(lock) {
  return 'Locked · '+lock.path+' · '+stamp(lock.createdAt)+' KST';
}
export function tokenModeSummary(now,usage) {
  return '<div class="token-mode"><div>'+splitModeLabel(data('splitMode'))+'</div>'+
    (providerView?.tokenPaceSummary?.(state,now,{esc,statusMark},usage) ?? '')+'</div>';
}
function splitModeLabel(info) {
  const mode=info?.mode ?? 'Unknown';
  const reason=mode==='Unknown'?' · '+(modeReasons[info?.reason] ?? 'Source unavailable'):'';
  return 'Effort mode <strong>'+esc(mode)+'</strong>'+reason;
}
function modeControls() {
  const info=data('splitMode');
  const buttons=(info?.modes ?? []).map(({name:mode,kind})=>{
    const current=mode===info?.mode;
    const mark=kind?'<span class="kind-mark" data-kind="'+esc(kind)+'" aria-hidden="true"></span>':'';
    const meaning=info?.meanings?.[mode];
    return '<button type="button" data-mode="'+esc(mode)+'" aria-pressed="'+current+'"'+
      (meaning?' title="'+esc(meaning)+'"':'')+
      (modePending || !info?.targets || info.blocked?' disabled':'')+'>'+mark+esc(mode)+'</button>';
  }).join('');
  const notes=[];
  if(info?.lock)notes.push(lockLabel(info.lock));
  else if(info?.blocked && info.blocked!==info.reason)notes.push(modeReasons[info.blocked]);
  for(const [key,label] of [['skipped','Skipped'],['failed','Failed'],['pending','Unconfirmed']])
    if(info?.[key]?.length)notes.push(label+' '+info[key].join(', '));
  const label=!info || info.mode==='Unknown'?splitModeLabel(info):'Effort mode';
  return '<div class="mode-controls" role="group" aria-label="Effort mode">'+
    '<span class="mode-label">'+label+'</span><span class="mode-buttons">'+buttons+'</span></div>'+
    (notes.length?'<div class="mode-note" role="status">'+esc(notes.join(' · '))+'</div>':'');
}
async function chooseMode(mode) {
  const info=data('splitMode');
  if(!info?.targets || info.blocked || modePending || info.mode===mode)return;
  if(!confirm('Change split mode from '+info.mode+' to '+mode+'?\n\n'+
    'Inbox notifications only. No sessions will be woken.\n'+info.targets.join('\n')))return;
  modePending=true;
  redraw(statusPanel,true);
  try {
    const res=await fetch('/api/split-mode',{method:'POST',headers:{'X-Console-Token':token,'Content-Type':'application/json'},
      body:JSON.stringify({mode,revision:info.revision})});
    const result=await res.json();
    if(activeSnapshot)await activeSnapshot;
    await snapshot(true);
    const missed=['failed','pending','skipped'].reduce((n,key)=>n+(result[key]?.length ?? 0),0);
    const message=missed?'Effort mode saved · Inbox delivery incomplete ('+missed+')':'Effort mode updated';
    feedback(res.ok?message:result.lock?lockLabel(result.lock):modeReasons[result.error] ?? 'Effort mode update failed');
  } catch {feedback('Check the latest effort mode before retrying');}
  finally {modePending=false;redraw(statusPanel,true);}
}
const ramLink=document.createElement('a');
ramLink.className='badge pc-ram';
ramLink.href='#servers';
function updateRam(){
  const memory=data('pcMemory');
  const gb=n=>(n/1024).toFixed(1);
  const known=Number.isFinite(memory?.availMB) && memory.totalMB>0;
  const commit=Number.isFinite(memory?.commitPct)?' · Commit '+Math.round(memory.commitPct)+'%':'';
  setText(ramLink,known?'PC RAM free '+gb(memory.availMB)+'/'+gb(memory.totalMB)+'G'+commit:'PC RAM —');
  ramLink.title=commit && memory.detailAt?'Commit observed '+fullTime(memory.detailAt):'Servers';
}
const modeHeader=document.createElement('div');
modeHeader.className='mode-header';
let lastModeHtml;
function catchupLines() {
  const rows=data('upkeep')?.items?.find(r=>r.id==='A10')?.catchup ?? [];
  return rows.filter(r=>r.count!==0).map(({team,applied,count,range,items})=>{
    const hint=items?.map(r=>r.id+' '+r.title).join('\n') ?? '시스템 반영선 없음';
    const text=applied?'System '+esc(applied)+' · <strong>Behind '+esc(count)+'</strong> ('+esc(range)+')':'No system baseline';
    return '<div class="team-catchup" title="'+esc(hint)+'"><b>'+esc(team)+'</b> · '+text+'</div>';
  }).join('');
}
const statusPanel=panel('overview', 'Status', ['exp', 'status', ...sessionSources,'tokens','claudeLimits','quota','agyUsage','splitMode','pcMemory','upkeep'], () => {
  updateRam();
  const html=modeControls();
  if(html!==lastModeHtml){
    modeHeader.innerHTML=html;
    lastModeHtml=html;
  }
  const exp = data('exp'), servers = data('status');
  const now = Date.now();
  const fleet=fleetRows(consoleLayout?.aliases || {},servers || []);
  let gpu, gpuHint = 'Observed per GPU';
  if (servers) {
    let busy = 0, total = 0, unknown = 0;
    const exceptionCountsByGpu=new Map();
    for (const s of servers) {
      total += s.gpus.length;
      for (const g of s.gpus) {
        const usage=gpuState(s,g,now,comparison?.exceptions);
        if (usage==='busy') for (const name of new Set(deviceExceptions(s,g,comparison?.exceptions).map(p=>p.name)))
          exceptionCountsByGpu.set(name,(exceptionCountsByGpu.get(name) || 0)+1);
        if (usage==='busy') busy++;
        if (usage==='unknown') unknown++;
      }
    }
    gpu = (unknown && total === unknown ? '—' : busy) + ' / ' + total;
    for (const [name,count] of exceptionCountsByGpu) gpuHint+=' · '+name+' '+count;
    const waiting=queueIdleGpus(exp?.experiments || [],fleet,servers,now,comparison?.exceptions);
    const idle=new Set(waiting.filter(r=>r.seconds>=300).flatMap(r=>r.gpus.map(g=>JSON.stringify([r.host,g]))));
    if (idle.size) gpuHint+=' · Queued on idle GPU '+idle.size;
    if (unknown) gpuHint += ' · Unknown ' + unknown;
  }
  const nodes=sessionModel(state,now).nodes.filter(n=>!n.archived);
  const teams=new Set(indexedTeams(value(state.teams,now)).map(t=>t.name));
  const registered=nodes.filter(n=>teams.has(n.team));
  const counts=sessionCounts(registered);
  const dormant=registered.filter(n=>sessionState(n)==='dormant');
  const unregistered=nodes.filter(n=>n.team==='미등록').length;
  const enabled=name=>!consoleLayout?.tools || consoleLayout.tools.includes(name.toLowerCase());
  const ready=sessionSources.every(k=>(k==='rollouts' && !enabled('codex')) || usable(state[k],now));
  const codes=new Map((data('teams')?.teams || []).map(t=>[t.name,t.abbr]));
  const report=value(state.tokens,now);
  const teamOrder=consoleLayout?.teams?.map(t=>t.code);
  const teamCode=name=>codes.get(name),cardOptions={teamAttributes,folders:code=>[...codes].filter(([,abbr])=>abbr===code).map(([name])=>name).join(' · ') || code,esc,compactTokens,statusMark,href:'#tokens',sessions:report?.sessions,staleHours:consoleLayout?.issues?.quotaHours};
  const cards=providerView && providerView.providers.filter(enabled).map(p=>providerView.providerCard(
    providerView.providerUsage(p,state,now,{teamCode,teamOrder}),now,cardOptions
  )).join('')+(enabled('gemini')?providerView.geminiCard(providerView.geminiQuota(state,now),
    providerView.pcTokens(report,'Gemini',teamCode,teamOrder),now,cardOptions):'')+
    (enabled('claude')?providerView.claudeCheck(value(state.claudeLimits,now)?.every_ms):'')+
    (enabled('codex')?providerView.codexCheck(consoleLayout?.codexCheck):'')+(enabled('gemini')?providerView.geminiCheck():'');
  const experiments='<section class="ops-experiments"><header><h3>Experiments</h3>'+
    metricLink('running','Running',exp?.counts?.running)+metricLink('queued','Queued',exp?.counts?.queued)+'</header>'+
    experimentSummary(exp?.experiments || [],fleet,now)+'</section>';
  const machines='<section><header><h3>GPUs</h3>'+metricLink('gpus','Busy',gpu,gpuHint)+'</header>'+fleetSummary(fleet,now)+'</section>';
  const busy=registered.filter(n=>n.status==='busy');
  const sessions='<section class="ops-sessions"><header><h3>Sessions</h3>'+
    metricLink('busy','Active',ready?counts.active:null,counts.waiting?'Needs input '+counts.waiting:'')+
    metricLink('idle','Idle',ready?counts.idle:null)+
    metricLink('dormant','Dormant',ready?dormant.length:null,['Claude','Codex'].filter(enabled).map(p=>p+' '+dormant.filter(n=>n.kind===p).length).join(' · '))+
    metricLink('sessions','Total',ready?counts.total:null,ready?roleHints(counts):'')+'</header>'+
    (unregistered?'<small class="muted">Unregistered '+unregistered+'</small>':'')+
    (busy.slice(0,4).map(n=>{
      const at=Date.parse(n.lastActivity);
      return '<a class="busy-session" href="#sessions?node='+encodeURIComponent(n.key)+'">'+statusMark('run','Busy')+
        '<b lang="ko">'+esc(n.title || n.name)+'</b><i class="kind-mark" data-kind="'+esc(n.kind)+'" role="img" aria-label="'+esc(n.kind)+
        '"></i>'+timeHtml(at)+'</a>';
    }).join('') || empty(ready?'No busy sessions':'Session activity not observed'))+
    (busy.length>4?'<a href="#sessions?metric=busy">+'+(busy.length-4)+'</a>':'')+catchupLines()+'</section>';
  return (cards?'<div class="llm-row">'+cards+'</div>':'')+'<div class="ops-row">'+experiments+machines+sessions+'</div>';
}, { required: [], clock: true });

$('.card-head',statusPanel.el).append(ramLink,modeHeader);
statusPanel.el.addEventListener('click',event=>{
  const button=event.target.closest('[data-mode]');
  if(button)return chooseMode(button.dataset.mode);
});

export function gpuUserContext(now=Date.now()) {
  const exp=data('exp');
  // A partial status can be one unrelated host or disk. gpuState checks each device.
  const ready=exp && !exp.missing && !state.exp.partial && ['exp','status'].every(key=>{
    const source=state[key];
    return view(source,now)==='fresh' && source.ok!==false;
  });
  return {records:exp?.experiments,comparison:ready?comparison:null,teams:consoleLayout?.teams ?? []};
}

export function gpuUserLabel(user,dot=false) {
  if (user==='outside') return '<span class="gpu-outside">Outside queue</span>';
  const {team,ids}=user;
  const title=team+(ids.length?' · '+ids.map(id=>'#'+id).join(', '):'');
  const mark=dot?'<i class="team-dot" aria-hidden="true"'+teamAttributes({abbr:team})+'></i>':'';
  return '<span class="gpu-team" title="'+esc(title)+'">'+mark+esc(team)+'</span>';
}

function fleetSummary(fleet,now) {
  const context=gpuUserContext(now);
  return '<div class="fleet-summary">'+fleet.map(h=>{
    const s=h.server,states=s?.gpus.map(g=>gpuState(s,g,now,comparison?.exceptions));
    const label=serverSummary(s,states);
    const users=mergeGpuUsers(s?.gpus.flatMap((g,i)=>gpuUsers(h,g,states[i],context)) ?? [],context.teams);
    const bars=users.filter(u=>u!=='outside').map(u=>'<i'+teamAttributes({abbr:u.team})+'></i>').join('');
    return '<a href="#servers"><i class="gpu-team-bar" aria-hidden="true">'+bars+'</i><div><b>'+ko(h.key)+'</b> '+ko(h.name)+'</div><span>'+
      (states?.length && states.every(v=>v==='free')?statusMark('ok',label,true):esc(label))+
      users.map(u=>' · '+gpuUserLabel(u)).join('')+'</span></a>';
  }).join('')+'</div>';
}
// Next rows sit beside a Start clock, so the span uses units (45m, 1.5h, 27h), not an H:MM look-alike.
function expectedSpan(minutes) {
  if(minutes<60)return Math.max(1,Math.round(minutes))+'m';
  const hours=minutes/60;
  return (hours<10?Math.round(hours*2)/2:Math.round(hours))+'h';
}
function experimentSummary(records,fleet,now) {
  const end=r=>Date.parse(r.eta) || Infinity;
  const rows=records.filter(r=>r.status==='running').sort((a,b)=>end(a)-end(b) || a.id-b.id);
  const running=rows.slice(0,4).map(r=>{
    const eta=etaView(r,now);
    return '<a href="#experiments" data-link="soon-'+esc(r.id)+'" class="overview-row soon"><strong>#'+esc(r.id)+
      '</strong><span lang="ko" title="'+esc(r.goal)+'">'+esc(r.goal)+'</span><span>'+esc(hostLabel(r.host))+' GPU '+esc(r.gpu?.join(', '))+
      '</span><span>'+cellHtml(eta.remaining ?? eta.time)+'</span><span>'+cellHtml(eta.progress)+'</span></a>';
  }).join('') || empty(emptyTables.running);
  const more=rows.length>4?'<a href="#experiments?metric=running">+'+(rows.length-4)+' running</a>':'';
  const queued=records.filter(r=>r.status==='queued');
  if(!queued.length)return running+more;
  const starts=new Map();
  for(const lane of scheduleLanes(records,fleet,{start:now,end:now},now)) {
    for(const r of lane.line) {
      const start=Date.parse(r.projected_start);
      if(r.status==='queued' && Number.isFinite(start))starts.set(r.id,start);
    }
  }
  const startOf=r=>starts.get(r.id) ?? Infinity;
  queued.sort((a,b)=>startOf(a)-startOf(b) || a.id-b.id);
  const next=queued.slice(0,3).map(r=>{
    const start=starts.get(r.id);
    const clock=start===undefined?'TBD':limitTime(start,now);
    const device=hasTarget(r)?hostLabel(r.target_host)+' GPU '+r.target_gpu.join(', '):'—';
    const expected=Number.isFinite(r.expected_minutes)?'≈'+expectedSpan(r.expected_minutes):'—';
    const title=(r.goal ?? '')+(r.after==null?'':' · after #'+r.after)+(r.urgent?' · Urgent: '+r.urgent:'');
    return '<a href="#experiments" data-link="next-'+esc(r.id)+'" class="overview-row next" title="'+esc(title)+'"><span><strong>#'+esc(r.id)+
      '</strong>'+(r.urgent?' <b class="urgent-mark">Urgent</b>':'')+'</span><span lang="ko">'+esc(r.goal)+'</span><span>'+esc(device)+'</span><span>Start '+clock+'</span><span>'+expected+'</span></a>';
  }).join('');
  return running+more+'<small class="next-heading">Next</small>'+next+
    (queued.length>3?'<a href="#experiments?metric=queued">+'+(queued.length-3)+' queued</a>':'');
}
function issueSummary(r,format=String) {
  const prefix=r.count?r.count+' · ':'';
  if (r.category==='입력 대기') return 'Waiting for user input';
  if (r.category==='규칙 파일') return prefix+'Rule file '+format(r.detail.split(' · ')[0]);
  // Preserve the server's threshold-based grouping and show the observed ages.
  if(/^준비 상태로 \d+일 넘음/.test(r.detail)) {
    const days=(r.reasons || [r]).map(c=>Number(c.evidence?.match(/^준비된 지 (\d+)일/)?.[1]));
    if(days.length && days.every(Number.isFinite)) {
      const min=Math.min(...days),max=Math.max(...days);
      return prefix+format('준비된 지 '+min+(max>min?'–'+max:'')+'일 · 보고서 없음');
    }
  }
  return prefix+format(r.detail);
}
function checked(rows) {
  const note='<small class="mute-note">Mute is kept in this browser</small>';
  const failed=Object.entries(state).filter(([key,s])=>failing(s) || view(s)==='lost' || (s.partial && key!=='contexts'));
  if (failed.length) return '<div class="checked incomplete"><b>'+
    (failed.some(([,s])=>view(s)==='lost' || s.partial)?'Unknown':'Unreadable')+'</b> · '+failed.map(([key,s])=>
    esc(labels[key] || key)+' ('+(s.complete_at?'Last success '+timeHtml(stampMs(s.complete_at),true)+' KST':'No successful observation')+')').join(' · ')+note+'</div>';
  if (!checkedAt || Object.values(state).some(s=>view(s)==='first')) return '<small class="checked">Collecting issue sources'+note+'</small>';
  const clear=!rows.length && !issueTracking?.pending.length && !issueTracking?.error &&
    !judgments.some(r=>r.notice && !isMuted(r));
  return '<small class="checked">'+(clear?'All clear · ':'')+'Checked '+timeHtml(stampMs(checkedAt),true)+' KST'+
    (state.contexts?.partial?' · Claude Context partial':'')+note+'</small>';
}
export const systemCode=()=>consoleLayout?.teams?.find(t=>t.kind==='system')?.code;
export const teamStyle=t=>consoleLayout?.teamStyle?.[t.abbr || t.name];
export function teamAttributes(team,css='') {
  const color=teamStyle(team)?.color;
  if (color) css+='--team-color:'+color+';';
  return (color?' data-team-style':'')+(css?' style="'+esc(css)+'"':'');
}
export function roleHeading(n,team) {
  const role=n.role || n.title || n.name;
  const prefix=team.abbr && team.abbr+'-';
  const label=prefix && role.startsWith(prefix) ? role.slice(prefix.length) : role;
  const task=n.roleWord && n.task?'<span class="node-task"> · '+ko(n.task)+'</span>':'';
  return ko(n.roleWord || label)+task;
}
function rowIdentity({team,node},target) {
  const inbox=target.endsWith(' 인박스');
  const name=node?.role || target.replace(/ 인박스$/,'');
  const caption=team?'<span title="'+esc(team.name)+'">'+ko(team.abbr || team.name)+'</span>'+(node?' · '+roleHeading(node,team):''):'Unregistered · '+ko(name);
  return '<span class="row-identity" title="'+esc(name)+'"'+(team?teamAttributes(team):'')+'><span>'+caption+
    '</span>'+(inbox?' · Inbox':'')+'</span>';
}
const fullIssueTime=iso=>fullTime(Date.parse(iso));
function issueTime(iso) {
  const local=fullIssueTime(iso);
  return '<time datetime="'+esc(iso)+'" title="'+local+'">'+limitTime(Date.parse(iso))+'</time>';
}
const issueSpan=ms=>elapsed(ms/60000);
const missingSources=keys=>'Unverified · '+esc(keys.map(k=>labels[k] || k).join(', '));
function issueMeta(row,mode='normal') {
  const item=issueTracking?.active[row.subject];
  if(!item)return '';
  const elapsed=Date.now()-Date.parse(item.openedAt);
  const compact=mode==='compact',full=mode==='full';
  const parts=compact?[issueTime(item.firstSeenAt),issueSpan(elapsed)]:['First seen '+issueTime(item.firstSeenAt),'Open '+issueSpan(elapsed)];
  if(full)parts.splice(1,0,'Opened '+issueTime(item.openedAt));
  if(full && item.reopens)parts.push('Closed and reopened '+item.reopens+'×');
  if(longOpen(elapsed,consoleLayout?.issues?.longOpenDays))parts.push('<b>Long open</b>');
  if(item.missing.length)parts.push('<b>'+(compact?'Unverified':missingSources(item.missing))+'</b>');
  if(!compact)parts.push('Closes when '+ko(item.condition));
  const hint=compact?' title="'+esc('First seen '+fullIssueTime(item.firstSeenAt)+' · Opened '+fullIssueTime(item.openedAt)+
    ' · Closes when '+item.condition)+'"':'';
  return '<span class="issue-meta"'+hint+'>'+parts.join(' · ')+'</span>';
}
function issueHistory() {
  if(!issueTracking)return '';
  const {pending,resolved,error}=issueTracking;
  const warning=error?'<b>'+esc(error)+'</b>':'';
  const held=pending.map(r=>'<div>'+ko(r.target)+' · Open since '+issueTime(r.openedAt)+' · '+missingSources(r.missing)+'</div>').join('');
  const today=kstDay();
  const rows=resolved.filter(r=>kstDay(Date.parse(r.closedAt))===today);
  const closed='<details data-detail="resolved-today"><summary>Resolved today '+rows.length+'</summary>'+
    rows.map(r=>'<div>'+esc(categoryLabel(r.category))+' · '+ko(r.target)+' · Closed '+issueTime(r.closedAt)+
      ' · Open for '+issueSpan(Date.parse(r.closedAt)-Date.parse(r.openedAt))+'</div>').join('')+'</details>';
  return warning || held || closed?'<div class="issue-history">'+warning+held+closed+'</div>':'';
}
function verdictRow(r,identity,overview=false) {
  const reasons=r.reasons || [r];
  const detail=reasons.map(c=>'<li><b>'+(r.count?ko(c.target):esc(categoryLabel(c.category)))+'</b> · '+esc(c.detail)+
    (c.evidence?' · '+esc(c.evidence):'')+(c.action!==r.action?' · '+esc(c.action):'')+'</li>').join('');
  return '<details class="verdict" data-detail="'+esc(r.subject || r.target)+'"><summary class="issue-row" data-category="'+esc(r.category)+'" title="'+esc([r.target,issueSummary(r),r.action].join(' · '))+'">'+
    '<small>'+esc(categoryLabel(r.category))+'</small>'+(identity?rowIdentity(identity,r.target):'<b>'+ko(r.target)+'</b>')+'<span class="issue-line">'+issueSummary(r,ko)+'</span>'+
    '<span class="verdict-action">'+ko(r.action)+'</span>'+issueMeta(r,overview?'compact':'normal')+'</summary><div class="verdict-evidence"><div>Action: <span lang="ko">'+esc(r.action)+'</span></div>'+
    (overview?issueMeta(r,'full'):'')+'<ul lang="ko">'+detail+'</ul>'+
    '<button data-issue-index="'+judgments.indexOf(r)+'">Details</button></div></details>';
}
const issueOrder=(a,b)=>categoryLabel(a.category).localeCompare(categoryLabel(b.category),'en') ||
  (b.compactContext ?? 0)-(a.compactContext ?? 0) || collator.compare(a.target,b.target);
function neonLine(){
  if(!neonNotify || (!neonNotify.failed && !neonNotify.unknown.length))return '';
  const {lastSentAt,failed,unknown}=neonNotify;
  const time=lastSentAt==null?'—':timeHtml(lastSentAt)+' KST';
  const label='Neon results · Last sent '+time+' · <span class="'+(failed?'severity warn':'')+'">Failed '+failed+'</span>';
  if(!unknown.length)return '<div class="neon-notify">'+label+'</div>';
  const lead=consoleLayout?.systemLead;
  return '<details class="neon-notify" data-detail="neon"><summary>'+label+' · Info '+unknown.length+'</summary>'+
    unknown.map(r=>'<div>'+ko('받는 쪽을 못 찾음 · '+r.ref+' · '+(lead?lead+' ':'')+'전달 '+(r.delivered?'완료':'대기'))+'</div>').join('')+'</details>';
}
const muteKey='gs.muted.issues';
const severity={info:0,warn:1,bad:2};
function readMutes() {
  try {
    const entries=JSON.parse(store.get(muteKey));
    return new Map(entries.filter(([key,m])=>typeof key==='string' &&
      Number.isFinite(Date.parse(m?.openedAt)) && Object.hasOwn(severity,m.level)));
  } catch {return new Map();}
}
let localMutes=readMutes();
function locallyMuted(row) {
  const saved=localMutes.get(row.subject);
  return saved && saved.openedAt===issueTracking?.active[row.subject]?.openedAt &&
    severity[row.level]<=severity[saved.level];
}
const isMuted=row=>row.muted || locallyMuted(row);
function pruneMutes() {
  if(!issueTracking || !localMutes.size)return;
  const size=localMutes.size;
  for(const row of judgments)if(issueTracking.active[row.subject] && !locallyMuted(row))localMutes.delete(row.subject);
  for(const row of issueTracking.resolved)if(!issueTracking.active[row.subject])localMutes.delete(row.subject);
  if(size!==localMutes.size)store.set(muteKey,JSON.stringify([...localMutes]));
}
function muteButton(row,undo=false) {
  return '<button type="button" data-mute-issue="'+esc(row.subject)+'"'+(undo?' data-unmute':'')+'>'+
    (undo?'Unmute':'Mute')+'</button>';
}
function mutedRow(r) {
  if(r.muted)return '<li><b>'+ko(r.target)+'</b> · '+ko(r.detail)+'<br>Muted · '+ko(r.muted.reason)+' · until '+esc(r.muted.until)+' · '+ko(r.muted.by)+issueMeta(r)+'</li>';
  return '<li class="issue-entry"><span class="muted-detail"><b>'+ko(r.target)+'</b> · '+issueSummary(r,ko)+'</span>'+muteButton(r,true)+'</li>';
}
function trackedUpkeep(requests) {
  const rows=judgments.filter(r=>r.notice && !isMuted(r));
  if(!rows.length)return '';
  const groups=[...Map.groupBy(rows,r=>r.notice.role)].sort((a,b)=>b[1].length-a[1].length);
  const counts=Array.from(groups,([role,items])=>esc(role)+' '+items.length).join(' · ');
  const details=Array.from(groups,([role,items])=>items.sort(issueOrder).map(r=>{
    const {firstAt,count,dueAt,estimated}=r.notice;
    const waiting=r.request && requests.some(item=>item.title===role);
    return '<div><b>'+ko(r.target)+'</b> · '+esc(role)+' · First notified '+(estimated?'≈':'')+
      fullTime(firstAt).slice(5,16)+' KST · '+count+'× · Overdue '+issueSpan(Date.now()-dueAt)+
      (waiting?' · <b>→ Waiting on you</b>':'')+'</div>';
  }).join('')).join('');
  return '<div class="issue-history"><details data-detail="tracked-upkeep"><summary>Tracked by agents '+
    rows.length+' · '+counts+'</summary>'+details+'</details></div>';
}
function verdictList() {
  const marks=rosterMarks(data('teams')?.teams);
  const render=r=>'<div class="issue-entry">'+verdictRow(r,marks.issue(r),true)+muteButton(r)+'</div>';
  const levels=['bad','warn'];
  const levelLabel=level=>level==='bad'?'Now':'Soon';
  const active=judgments.filter(row=>!row.request && !row.notice && !isMuted(row));
  const requests=upkeepRequests(judgments,later);
  const visible=active.filter(row=>!inputOnly(row));
  const moved=active.length-visible.length;
  const byLevel=levels.map(level=>visible.filter(r=>r.level===level).sort(issueOrder));
  const counts=byLevel.map((rows,i)=>'<span class="severity '+levels[i]+'">'+esc(levelLabel(levels[i]))+' '+rows.length+'</span>').join(' · ');
  const groups=byLevel.map((rows,i)=>{
    if (!rows.length) return '';
    const level=levels[i], title='<span class="severity '+level+'">'+esc(levelLabel(level))+'</span>';
    return '<section class="verdict-group"><h3>'+title+'</h3>'+rows.map(render).join('')+'</section>';
  }).join('');
  const info=visible.filter(r=>r.level==='info' && !r.advice).sort(issueOrder);
  const infoGroup=info.length?'<details class="verdict-group" data-detail="info"><summary>Info '+info.length+'</summary>'+info.map(render).join('')+'</details>':'';
  const muted=judgments.filter(row=>!row.request && isMuted(row));
  const hidden=muted.length?'<details class="verdict-group" data-detail="muted"><summary>Muted '+muted.length+'</summary><ul>'+
    muted.map(mutedRow).join('')+'</ul></details>':'';
  return '<div class="issue-summary">'+counts+(moved?' · Questions '+moved+' in Waiting on you':'')+
    (requests.length?' · Requests '+requests.length+' in Waiting on you':'')+'</div>'+checked(byLevel.flat())+trackedUpkeep(requests)+neonLine()+
    '<div class="issue-list attention-list">'+groups+'</div>'+issueHistory()+infoGroup+hidden;
}
const seenKey='gs.seen.replies',laterKey='gs.later.upkeep';
function readLater() {
  try {
    const saved=JSON.parse(store.get(laterKey));
    return Object.fromEntries(Object.entries(saved || {}).filter(([,batch])=>typeof batch==='string'));
  } catch {return {};}
}
let later=readLater();
function readSeen() {
  try {
    const saved=JSON.parse(store.get(seenKey));
    return Object.fromEntries(Object.entries(saved || {}).filter(([,at])=>typeof at==='string' && Number.isFinite(Date.parse(at))));
  } catch {return {};}
}
let seen=readSeen(),recsOpen=store.get('gs.recs.open')==='true';
const finishedKey='gs.seen.experiments';
function readFinished(now=Date.now()) {
  let saved;
  try { saved=JSON.parse(store.get(finishedKey)) || {}; } catch { return {}; }
  const valid=Object.entries(saved).filter(([,r])=>r && ['done','ended','failed'].includes(r.status) &&
    Date.parse(r.ended_at)>now-DAY);
  const recent=Object.fromEntries(valid);
  if(valid.length!==Object.keys(saved).length)store.set(finishedKey,JSON.stringify(recent));
  return recent;
}
let seenFinished=readFinished();
function waitingItems(now=Date.now()) {
  if(Object.values(seenFinished).some(r=>Date.parse(r.ended_at)<=now-DAY))seenFinished=readFinished(now);
  return {turns:waitingOnYou(state,judgments,seen,now,later),
    finished:finishedExperiments(data('exp')?.experiments,seenFinished,now)};
}
function finishedDevice(row) {
  const host=row.host || row.target_host, gpu=row.gpu ?? row.target_gpu;
  return [host && hostLabel(host).split(' ')[0],gpu?.length?'GPU '+gpu.join(', '):''].filter(Boolean).join(' ');
}
function finishedRow(row) {
  const {id,status,ended_at}=row;
  const label={done:'Done',ended:'Ended',failed:'Failed'}[status];
  const team=experimentTeam(row,data('teams')?.teams || []) || 'Unknown';
  const caption=[team,finishedDevice(row)].filter(Boolean).join(' · ');
  const preview=[row.goal,row.result].filter(Boolean).join(' · ') || '—';
  return '<div class="turn-row wait-row" data-finished="'+esc(id)+'">'+
    '<span class="severity '+(status==='failed'?'bad':'info')+'">'+label+'</span>'+
    '<span><button data-experiment="'+esc(id)+'">#'+esc(id)+'</button></span>'+
    '<span class="row-identity" title="'+esc(caption)+'"'+teamAttributes({abbr:team})+'><span>'+ko(caption)+'</span></span>'+
    '<span class="muted">'+issueTime(ended_at)+' · '+age(ended_at)+' ago</span>'+
    '<span class="wait-preview" lang="ko" title="'+esc(preview)+'">'+esc(preview)+'</span>'+
    '<span class="wait-actions"><button data-seen-exp="'+esc(id)+'" data-status="'+status+'" data-ended="'+esc(ended_at)+'">Seen</button></span></div>';
}
const checkedClock=()=>checkedAt?timeHtml(Date.parse(checkedAt))+' KST':'—';
const replyTime=item=>'Replied '+limitTime(item.since);
function waitingRow(item,marks,older=false) {
  if(item.kind==='request')return '<div class="turn-row wait-row" data-turn="'+esc(item.key)+'">'+
    '<span class="severity warn">Soon</span><span>Request</span><b>'+esc(item.title)+'</b>'+
    '<span class="wait-actions" lang="ko">'+esc(item.detail)+'</span>'+
    '<span class="wait-actions" lang="ko"><span>'+esc(item.reason)+'</span><span>필요: '+(item.escalated?esc(item.title)+' 창에':'창을 열어')+' 「'+esc(item.instruction)+'」</span></span>'+
    '<span class="wait-actions"><button data-copy="'+esc(item.instruction)+'" data-copy-label="Request">Copy</button>'+
    '<button data-later="'+esc(item.title)+'" data-batch="'+esc(item.batch)+'">Later</button></span></div>';
  const reply=item.kind==='reply';
  const actions=reply?'<button data-seen="'+esc(item.action.seenAt)+'" data-seen-node="'+esc(item.action.node)+'">Seen</button>':'';
  const when=reply?replyTime(item,older)+' · '+age(item.action.seenAt)+' ago':item.detail;
  return '<div class="turn-row wait-row" data-turn="'+esc(item.key)+'">'+
    (older?'<span></span>':'<span class="severity bad">Now</span>')+'<span>'+(reply?'Reply':'Question')+'</span>'+rowIdentity(marks.byKey.get(item.action.node) ?? {},item.title)+
    '<span class="muted" title="'+esc(reply?fullTime(item.since):when)+'">'+esc(when)+'</span><span class="wait-preview" lang="ko" title="'+esc(item.preview || '—')+'">'+esc(item.preview || '—')+'</span>'+
    '<span class="wait-actions">'+actions+'</span></div>';
}
const attention=panel('overview','Issues',Object.keys(labels),verdictList,{required:[],clock:true});
attention.el.classList.add('attention-card');
function redrawMutes() {
  redraw(attention,true);
  redraw(recommendations,true);
  updateHeading();
}
attention.el.addEventListener('click',event=>{
  const button=event.target.closest('[data-mute-issue]');
  if(!button)return;
  const subject=button.dataset.muteIssue;
  const row=judgments.find(r=>r.subject===subject);
  const openedAt=issueTracking?.active[subject]?.openedAt;
  if(!row || row.muted || !openedAt)return;
  if(button.hasAttribute('data-unmute'))localMutes.delete(subject);
  else localMutes.set(subject,{openedAt,level:row.level});
  store.set(muteKey,JSON.stringify([...localMutes]));
  redrawMutes();
});
const turns=panel('overview','Waiting on you',['agents','rollouts','teams','quota','tokens','contexts','index','muted','exp'],()=>{
  const now=Date.now(),{turns:items,finished}=waitingItems(now);
  if (!items.length && !finished.length) return '<p class="muted turn-empty">Nothing waiting · Checked '+checkedClock()+'</p>';
  const marks=rosterMarks(data('teams')?.teams);
  const {current=[],older=[]}=Object.groupBy(items,item=>olderReply(item,now)?'older':'current');
  const replies=current.filter(i=>i.kind==='reply').length;
  const requests=current.filter(i=>i.kind==='request').length;
  const failed=finished.filter(r=>r.status==='failed').length;
  const questions=current.length-requests-replies,urgent=questions+replies+failed;
  const summary=[urgent && '<span class="severity bad">Now '+urgent+'</span> · Question '+questions+' · Reply '+replies,
    requests && 'Request '+requests,failed && 'Failed '+failed,
    finished.length>failed && 'Finished '+(finished.length-failed)].filter(Boolean).join(' · ');
  const visible=finished.length>4?3:finished.length;
  return '<div class="wait-summary">'+summary+
    (replies || older.length || finished.length?'<button data-all-seen>All seen</button>':'')+
    '<small>Checked '+checkedClock()+' · '+(requests?'Later and Seen are':'Seen is')+' kept in this browser</small></div>'+
    '<div class="wait-list">'+current.map(item=>waitingRow(item,marks)).join('')+
    (older.length?'<details data-detail="older-replies"><summary>Older replies ('+older.length+')</summary>'+
      older.map(item=>waitingRow(item,marks,true)).join('')+'</details>':'')+
    finished.slice(0,visible).map(finishedRow).join('')+
    (visible<finished.length?'<details data-detail="older-experiments"><summary>More experiments ('+(finished.length-visible)+')</summary>'+
      finished.slice(visible).map(finishedRow).join('')+'</details>':'')+'</div>';
},{required:[],clock:true});
turns.el.classList.add('turns-card');
turns.el.addEventListener('click',event=>{
  const postpone=event.target.closest('[data-later]');
  if(postpone) {
    later={...readLater(),[postpone.dataset.later]:postpone.dataset.batch};
    store.set(laterKey,JSON.stringify(later));
    redraw(turns,true);
    redraw(attention,true);
    return;
  }
  const button=event.target.closest('button');
  if (!button) {
    event.target.closest('[data-finished]')?.querySelector('[data-experiment]').click();
    return;
  }
  if(!button.matches('[data-seen],[data-seen-exp],[data-all-seen]'))return;
  const all=button.hasAttribute('data-all-seen');
  const experiments=all?$$('[data-seen-exp]',turns.el):button.hasAttribute('data-seen-exp')?[button]:[];
  if(experiments.length) {
    const saved=readFinished();
    for(const {dataset:{seenExp:id,status,ended}} of experiments) {
      if(saved[id]?.status!=='failed')saved[id]={status,ended_at:ended};
    }
    seenFinished=saved;
    store.set(finishedKey,JSON.stringify(saved));
  }
  if(all || button.hasAttribute('data-seen'))markRepliesSeen(all?$$('[data-seen]',turns.el):[button]);
  redraw(turns,true);
  updateHeading();
});
function markRepliesSeen(rows) {
  const saved={...seen,...readSeen()};
  const current=new Set(sessionModel(state).nodes.map(n=>n.key));
  for (const key of Object.keys(saved)) if (!current.has(key)) delete saved[key];
  for (const row of rows) {
    const {seenNode:node,seen:seenAt}=row.dataset;
    if (current.has(node) && !(Date.parse(saved[node])>=Date.parse(seenAt))) saved[node]=seenAt;
  }
  seen=saved;
  store.set(seenKey,JSON.stringify(seen));
}
const recommendations=panel('overview','Recommendations',Object.keys(labels),()=>{
  const advice=judgments.filter(r=>!isMuted(r) && r.level==='info' && r.advice).sort(issueOrder);
  return '<div class="recs-summary"><small class="checked">'+advice.length+(advice.length===1?' item':' items')+
    ' · Checked '+checkedClock()+'</small><button data-toggle-recs aria-expanded="'+recsOpen+'">'+
    (recsOpen?'Hide ▾':'Show ▸')+'</button></div>'+(recsOpen?'<div class="recs-list">'+
    (advice.length?advice.map(r=>verdictRow(r)).join(''):empty('No recommendations'))+'</div>':'');
},{required:[],clock:true});
recommendations.el.classList.add('recommendations-card');
recommendations.el.addEventListener('click',event=>{
  if (!event.target.closest('[data-toggle-recs]')) return;
  recsOpen=!recsOpen;
  store.set('gs.recs.open',String(recsOpen));
  redraw(recommendations,true);
});
window.addEventListener('storage',event=>{
  if(event.key===muteKey || event.key===null) {
    localMutes=readMutes();
    redrawMutes();
  }
  if(event.key===laterKey || event.key===null) {
    later=readLater();
    redraw(turns,true);
    redraw(attention,true);
  }
  if (event.key===seenKey || event.key===finishedKey || event.key===null) {
    if(event.key!==finishedKey)seen=readSeen();
    if(event.key!==seenKey)seenFinished=readFinished();
    redraw(turns,true);
    updateHeading();
  }
  if (event.key==='gs.recs.open' || event.key===null) {
    recsOpen=store.get('gs.recs.open')==='true';
    redraw(recommendations,true);
  }
});
$('#p-overview').prepend(turns.el,attention.el);

function showPage() {
  const pages = $$('section.page');
  const [id,query]=location.hash.slice(1).split('?');
  if (id==='optimize') { location.replace('#optimization'); return; }
  if (id==='structure' || ['orders','handoffs','jobs'].includes(id)) {
    location.replace(id==='structure'?'#agents':'#work');
    return;
  }
  const page=pages.find(p=>p.id==='p-'+id) || pages[0];
  const metric=new URLSearchParams(query).get('metric');
  page.dataset.metric=destinations[metric]===id ? metric : '';
  for (const hidden of pages.filter(p=>p!==page)) {
    for (const detail of $$('details[open]',hidden)) detail.open=false;
  }
  for (const id of ['dbmode','dbpath']) $('#'+id).hidden=page.id!=='p-experiments';
  pages.forEach(p => p.classList.toggle('show', p === page));
  for (const a of $$('#nav a')) {
    const active = a.hash === '#' + (page.dataset.nav || page.id.slice(2)) || (a.hash==='#sessions' && page.classList.contains('detail-page'));
    a.classList.toggle('active', active);
    if (active) { a.setAttribute('aria-current', 'page'); setText($('#ptitle'), page.getAttribute('aria-label')); }
    else a.removeAttribute('aria-current');
  }
  if(checkedAt){
    tick(true);
    if(id==='work')window.dispatchEvent(new CustomEvent('rules-update',{detail:{manual:true}}));
  }
}
let messageTimer;
function feedback(message, prefix = '') {
  setText($('#feedback'), message, prefix);
  clearTimeout(messageTimer);
  messageTimer = setTimeout(() => { $('#feedback').textContent = ''; }, 3200);
}
const token = $('meta[name="console-token"]').content;
document.addEventListener('click', async event => {
  const refresh = event.target.closest('[data-refresh]'), copy = event.target.closest('[data-copy]');
  const th = event.target.closest('th.sort');
  if (refresh) {
    refresh.disabled = true;
    try {
      const key = refresh.dataset.refresh;
      const res = await fetch('/api/refresh' + (key ? '?source=' + encodeURIComponent(key) : ''), {
        method: 'POST', headers: { 'X-Console-Token': token }
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      if (activeSnapshot) await activeSnapshot;
      await snapshot(true);
      feedback('Refreshed');
    } catch (e) { feedback(e.message, 'Refresh failed · '); }
    finally { refresh.disabled = false; }
  } else if (copy) {
    try { await navigator.clipboard.writeText(copy.dataset.copy); feedback((copy.dataset.copyLabel || 'ID')+' copied'); }
    catch { feedback('Clipboard unavailable'); }
  } else if (th) {
    const id = th.closest('[data-table]').dataset.table, index = th.cellIndex, old = sorts.get(id);
    sorts.set(id, { index, sign: old?.index === index ? -old.sign : 1 });
    const region = regions.find(r => r.el.contains(th));
    if (region) redraw(region, true);
    else {
      const t = th.closest('table'), {sign} = sorts.get(id);
      const rows = [...t.tBodies[0].rows].sort((a,b) => sign * collator.compare(a.cells[index].textContent,b.cells[index].textContent));
      t.tBodies[0].append(...rows);
      for (const col of t.tHead.rows[0].cells) col.setAttribute('aria-sort',col === th ? (sign === 1 ? 'ascending' : 'descending') : 'none');
    }
  }
});
document.addEventListener('keydown', e => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('th.sort')) { e.preventDefault(); e.target.click(); }
});
const savedTheme = store.get('kit.theme');
const dark = $('#dark');
dark.checked = savedTheme ? savedTheme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
function setTheme() { document.documentElement.dataset.theme = dark.checked ? 'dark' : 'light'; }
dark.addEventListener('change', () => { setTheme(); store.set('kit.theme', document.documentElement.dataset.theme); });
setTheme();
window.addEventListener('hashchange', showPage);
showPage();

export function meterTime(at) {return limitTime(+new Date(at));}
export const meterMinutes=asOf=>elapsed((Date.now()-asOf)/60000)+' ago';
function wakeCost(provider,id,format=compactTokens) {
  const meter=data('tokens');
  if(meter?.stale)return 'Counted at '+meterTime(meter.stale.asOf)+' KST';
  if(!meter || meter.loading)return view(state.tokens)==='lost'?'Token meter unknown':'Counting';
  const matches=meter.sessions.filter(s=>!s.parent && s.provider===provider && id && s.id.startsWith(id));
  const session=matches.length===1?matches[0]:null;
  let at=session?.at, context=session?.context;
  if(at==null || context==null) {
    const observed=sessionModel(state).nodes.find(n=>n.id===id && n.kind===provider)?.context;
    at=Date.parse(observed?.at);context=observed?.tokens;
    if(!Number.isFinite(at) || context==null)return 'Last request context not observed';
  }
  const left=(meter.ttl??60)-(Date.now()-at)/60000;
  if(left>=0)return 'Cache warm · ≈'+Math.ceil(left)+'m left';
  const estimate='Wake now ≈ '+format(context)+' tokens';
  if(context<(consoleLayout?.context?.idleCompactTokens ?? 200000) || !meter.week?.compactWakes)return estimate;
  const average=meter.week.compactWakeWrites/meter.week.compactWakes;
  return estimate+' · With idle compaction ≈ '+format(average);
}
function updateSourceSummary(region) {
  const {el,keys}=region;
  const summary = $('.sources-summary', el);
  if (!summary) return;
  if(region.labels!==labels){
    region.labels=labels;
    for(const key of keys){
      const source=$('.source[data-source="'+key+'"]',el);
      if(!source)continue;
      setText($('span',source),labels[key]);
      $('button',source).setAttribute('aria-label','Refresh '+labels[key]);
    }
    summary.title='Data sources: '+keys.map(k=>labels[k]).join(' · ')+' · open for update times and Refresh';
  }
  if(keys.includes('quota')){
    const name=quotaFileLabel(state).replace(/^Limit file/,state.quota?.data?.source==='app-server'?'Codex check':'Limit file');
    setText($('.source[data-source="quota"] span',el),name);
    summary.title='Data sources: '+keys.map(k=>k==='quota'?name:labels[k]).join(' · ')+' · open for update times and Refresh';
  }
  const phases = Map.groupBy(keys, key => view(state[key]));
  const lost = phases.get('lost'), old = phases.get('old');
  let tone = 'badge neutral', label = 'Collecting';
  if (lost || old) {
    const affected = lost || old, key = affected[0];
    tone = lost ? 'badge bad' : 'badge warn';
    label = lost ? 'Unknown · ' + labels[key] : 'Stale · ' + labels[key] + ' ' + oldLabel(state[key]);
    if (affected.length > 1) label += ' +' + (affected.length - 1);
  } else if (keys.length && !phases.has('first') && keys.every(key => state[key]?.fetched_at)) {
    const oldest = keys.reduce((a, b) => Date.parse(state[a].fetched_at) <= Date.parse(state[b].fetched_at) ? a : b);
    tone = 'muted';
    label = 'Updated ' + age(state[oldest].fetched_at) + ' ago';
  }
  const classes = 'sources-summary ' + tone;
  if (summary.className !== classes) summary.className = classes;
  setText(summary, label);
}
function tick(manual=false) {
  if (document.hidden || (paused && !manual)) return;
  if(Date.now()>nextWaitingExpiry)updateHeading();
  if($('#p-optimization.show') && state.optimizationLog?.data?.deferred)loadExtra('optimizationLog',manual);
  if($('#p-experiments.show') && historyOpen && state.exp?.data?.historyTotal && !state.exp.detailsReady)loadExtra('exp',manual);
  const basis=$('#p-tokens.show [data-meter-as-of]');
  if(basis)setText(basis,meterMinutes(Number(basis.dataset.meterAsOf)));
  for(const el of $$('dialog[open] [data-wake-id]')){
    setText(el,wakeCost(el.dataset.provider,el.dataset.wakeId));
    el.title=wakeCost(el.dataset.provider,el.dataset.wakeId,fullNumber);
  }
  for (const region of regions) {
    if(!visibleRegion(region))continue;
    const { el } = region;
    redraw(region);
    updateSourceSummary(region);
    for (const source of $$('.source', el)) {
      const s = state[source.dataset.source], b = $('.age', source);
      const phase=view(s);
      let label='Collecting';
      if (phase==='fresh') label=stamp(s.fetched_at)+' · '+age(s.fetched_at)+' ago';
      if (phase==='old') label=oldLabel(s)+(failing(s)?' · Unreadable · Next attempt '+stamp(s.next_at):'');
      if (phase==='lost') label='Unknown · '+(s.fetched_at?'Last success '+stamp(s.fetched_at):'No successful observation');
      setText(b, label);
      if (s?.attempted_at) b.title = '최근 시도 ' + fullTime(Date.parse(s.attempted_at))+' · Last success '+fullTime(Date.parse(s.fetched_at));
    }
  }
  if(checkedAt) $('.boot')?.remove();
  const stale=[];
  for (const [key,s] of Object.entries(state)) {
    const phase=view(s);
    if (labels[key] && (phase==='old' || phase==='lost')) stale.push(labels[key]+' '+(phase==='old'?oldLabel(s):'Unknown'));
  }
  const staleHosts=data('status')?.filter(v=>v.online && staleGpu(v,state.status.interval)) ?? [];
  if (staleHosts.length) stale.push('GPU Stale · '+staleHosts.map(v=>hostLabel(v.name)).join(', '));
  setText($('#freshness'),stale.join(' / '));
  for (const el of $$('.page.show [data-age], dialog[open] [data-age]')) setText(el, age(el.dataset.age));
}
let activeSnapshot,hiddenRetry=false;
let expBase,ruleRequest,historyRequest,logRequest,historyOpen=false;
function loadExtra(key,retry=false){
  const history=key==='exp',prior=history?historyRequest:logRequest;
  const generation=instance,rev=state[key].rev;
  if(prior?.generation===generation && prior.rev===rev && !(retry && prior.failed))return;
  const request={generation,rev,busy:true};
  if(history)historyRequest=request;else logRequest=request;
  const current=()=>instance===generation && state[key]?.rev===rev && request===(history?historyRequest:logRequest);
  const invalidate=()=>{for(const region of regions)if(region.keys.includes(key))region.version=null;};
  invalidate();
  const query=new URLSearchParams({instance:generation,rev});
  fetch((history?'/api/exp/history?':'/api/optimization/log?')+query,{headers:{'X-Console-Token':token}})
    .then(res=>{if(!res.ok)throw Error('Detail unavailable');return res.json();})
    .then(detail=>{
      if(!current())return;
      if(detail.instance!==generation || detail.rev!==rev)throw Error('Detail changed');
      const entry=state[key];
      entry.data=history?{...entry.data,experiments:detail.experiments}:detail.log;
      entry.detailsReady=true;
    }).catch(()=>{
      if(!current())return;
      request.failed=true;
      if(!history)state[key].data={deferred:true,unavailable:true};
    }).finally(()=>{
      request.busy=false;
      if(current()){invalidate();tick();}
    });
}
document.addEventListener('click',event=>{
  if(!event.target.closest('[data-exp-history]'))return;
  historyOpen=true;loadExtra('exp',true);tick();
});
export async function ruleDetails(retry=false) {
  const entry=state.rules;
  if (!data('rules')) return;
  if (!expCodec || entry.detailsReady) return entry.data;
  const generation=instance,rev=entry.rev;
  if (retry && ruleRequest?.failed) ruleRequest=null;
  if (!ruleRequest) {
    const request=ruleRequest={};
    request.promise=(async()=>{
      const q=new URLSearchParams({instance:generation,rev});
      const res=await fetch('/api/rules/detail?'+q,{headers:{'X-Console-Token':token}});
      if (!res.ok) throw Error('HTTP '+res.status);
      const detail=await res.json();
      if (request!==ruleRequest || instance!==generation || state.rules?.rev!==rev) return;
      if (detail.instance!==generation || detail.rev!==rev) throw Error('Rules changed');
      const report={...state.rules.data,list:detail.list ?? state.rules.data.list ?? []};
      for (const [index,load] of detail.rowLoads ?? []) report.list[index]={...report.list[index],load};
      for (const key of ['load','lost']) if (key in detail) report[key]=detail[key];
      state.rules.data=report;
      state.rules.detailsReady=true;
      return report;
    })().catch(()=>{request.failed=true;});
  }
  return ruleRequest.promise;
}

function snapshot(manual=false) {
  if (activeSnapshot) return activeSnapshot;
  activeSnapshot = (async () => {
    const have=versions ? '&have='+encodeURIComponent([versions.layout,versions.judgments,versions.issueTracking,versions.match].join('.')) : '';
    let url=instance && cursor>=0 ? '/api/snapshot?since=' + cursor + '&instance=' + encodeURIComponent(instance) + have : '/api/snapshot';
    const hidden=!manual && document.hidden;
    if(hidden)url+=(url.includes('?')?'&':'?')+'hidden=1';
    const res=await fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const next = await res.json();
    hiddenRetry=hidden && next.rechecking;
    if (paused && !manual) return;
    if (instance && instance !== next.instance) {
      if (serverStarted!==next.serverStarted) { location.reload(); return; }
      for (const key of Object.keys(state)) delete state[key];
      hostAliases.clear();
      expBase=ruleRequest=historyRequest=logRequest=null;
      historyOpen=false;
      previousSignals=null;
      comparison=null;
      layoutRevision++;
    }
    serverStarted=next.serverStarted;
    instance = next.instance;
    const entries=Object.entries(next.sources);
    if (entries.some(([key,entry])=>entry.same && state[key]?.rev!==entry.rev)) {
      cursor=-1;
      return;
    }
    const {exp,rules}=next.sources;
    if (exp && !exp.same) {
      if (exp.parts) {
        if (!expBase || cursor<0 || !expCodec) { cursor=-1; return; }
        const merged={...expBase,...exp.parts};
        try { exp.data=expCodec.joinExp(merged); }
        catch { cursor=-1; return; }
        delete exp.parts;
        expBase=merged;
      } else expBase=expCodec?.splitExp(exp.data);
    }
    for(const key of ['exp','optimizationLog']){
      const entry=next.sources[key];
      if(entry && !entry.same && entry.rev===state[key]?.rev && state[key].detailsReady){
        entry.data=state[key].data;
        entry.detailsReady=true;
      }
    }
    const rulesChanged=rules && rules.rev!==state.rules?.rev;
    if (rulesChanged) ruleRequest=null;
    else if (rules && !rules.same && state.rules?.detailsReady) {
      rules.data=state.rules.data;
      rules.detailsReady=true;
    }
    cursor = next.cursor;
    for (const [key,entry] of entries) state[key]=entry.same ? {...state[key],...entry} : entry;
    if (next.versions?.match!==versions?.match) {
      for (const region of regions) if (region.keys.includes('exp') && region.keys.includes('status')) region.version=null;
    }
    versions=next.versions;
    if (next.layout && JSON.stringify(next.layout)!==JSON.stringify(consoleLayout)) {
      consoleLayout=next.layout;
      labels=teamSourceLabels(consoleLayout.teams);
      layoutRevision++;
    }
    let issuesChanged='issueTracking' in next;
    if(issuesChanged)issueTracking=next.issueTracking;
    // A still-running older server can send the retired role-table warning with its snapshot.
    if (next.judgments) {
      if(next.pcSuggestions && JSON.stringify(next.pcSuggestions)!==JSON.stringify(pcSuggestions)){
        pcSuggestions=next.pcSuggestions;
        for(const region of regions) if(region.el.matches('.fleet-card')) region.version=null;
      }
      const updated=next.judgments.filter(r=>!(failing(state.roles) && r.scope==='출처' && r.target.endsWith(' 역할 표')));
      issuesChanged ||= JSON.stringify(updated)!==JSON.stringify(judgments);
      judgments=updated;
      if(JSON.stringify(neonNotify)!==JSON.stringify(next.neonNotify))attention.version=null;
      neonNotify=next.neonNotify;
    }
    if(issuesChanged){
      for (const region of regions) if (region.el.matches('.attention-card,.turns-card,.graph-card,.structure-card')) region.version=null;
      pruneMutes();
    }
    checkedAt=next.checkedAt;
    const items=waitingItems();
    if(!hiddenRetry)observeSignals(items);
    updateHeading(items);
    setText($('#config-status'),next.configError || ((next.restartRequired || !next.versions)?'Config changed · restart needed':''),
      next.configError?'Config unreadable · ':'');
    setText($('#rechecking'),next.rechecking?'Rechecking':'');
    if ('match' in next) comparison=next.match && {...next.match,outside:next.match.outside || []};
    if (next.aliases) {
      hostAliases.clear();
      for (const [key, names] of Object.entries(next.aliases)) {
        const label = [key, names[0]].filter(Boolean).join(' ');
        for (const name of [key, ...names]) hostAliases.set(name.toLowerCase(), label);
      }
    }
    setText($('#dbmode'), next.test ? 'Test DB' : next.db ? 'Live queue' : 'Not configured');
    $('#dbmode').hidden = !$('#p-experiments.show');
    setText($('#dbpath'), next.db ?? '');
    tick(manual);
    if (rulesChanged || manual || (rules && rules.ok && !ruleRequest))
      window.dispatchEvent(new CustomEvent('rules-update',{detail:{manual}}));
    $('#alert').hidden = true;
  })().finally(() => { activeSnapshot = null; });
  return activeSnapshot;
}
const notifyToggle=$('#notify');
const canNotify=()=>typeof Notification!=='undefined' && Notification.permission==='granted';
notifyToggle.checked=store.get('groundstation.notify')==='true' && canNotify();
let previousSignals=null, hiddenFinished=new Set();
let notifyChange=0;
notifyToggle.addEventListener('change',async()=>{
  const change=++notifyChange;
  if (notifyToggle.checked && !canNotify()) {
    try { if(typeof Notification!=='undefined') await Notification.requestPermission(); } catch { /* Permission unavailable. */ }
    if(change!==notifyChange)return;
    if(!canNotify()) { notifyToggle.checked=false; feedback('Browser blocked notifications'); }
  }
  store.set('groundstation.notify',String(notifyToggle.checked));
  if(notifyToggle.checked) showNotification('notify-check','Notifications are on');
  if(document.hidden) schedulePoll();
});
function notify(key,body) {
  if (!notifyToggle.checked || !canNotify() || (!document.hidden && document.hasFocus())) return;
  showNotification(key,body);
}
function showNotification(key,body) {
  try {
    const message=new Notification('Ground Station',{tag:key,body});
    message.onclick=()=>{window.focus();location.hash='overview';message.close();};
  } catch { feedback('Browser blocked notifications'); }
}
const lastReplySignal=new Map();
function observeSignals({turns,finished}) {
  const bad=judgments.filter(r=>!isMuted(r) && r.level==='bad' && !inputOnly(r));
  const experiments=data('exp')?.experiments;
  if(previousSignals) {
    for(const item of turns) {
      if(item.kind==='request' || previousSignals.turns.has(item.key)) continue;
      if(item.kind==='reply' && lastReplySignal.get(item.action.node)>=item.since) continue;
      notify(item.key,item.title+' · '+(item.kind==='reply'?replyTime(item)+' · '+(item.preview || '—'):item.detail));
    }
    for(const row of bad) if(!previousSignals.bad.has(row.subject)) notify('bad/'+row.subject,row.target+' · '+row.detail);
    if(previousSignals.experiments) for(const row of experiments || []) {
      const prior=previousSignals.experiments.get(row.id);
      if(prior===row.status)continue;
      if(row.status==='failed') notify('exp/'+row.id,'Experiment #'+row.id+' failed · '+row.goal);
      else if(!['ended','done','failed'].includes(prior) && finished.includes(row))
        notify('exp/'+row.id,['Experiment #'+row.id+' finished',finishedDevice(row),row.goal].filter(Boolean).join(' · '));
      if(document.hidden && ['done','ended','failed'].includes(row.status)) hiddenFinished.add(row.id);
    }
  }
  for (const item of turns) if (item.kind==='reply') lastReplySignal.set(item.action.node,item.since);
  previousSignals={turns:new Set(turns.map(t=>t.key)),bad:new Set(bad.map(r=>r.subject)),
    experiments:experiments ? new Map(experiments.map(r=>[r.id,r.status])) : previousSignals?.experiments};
}
function clearFinished() {
  if(!document.hidden && document.hasFocus()) {hiddenFinished.clear();updateHeading();}
}
window.addEventListener('focus',clearFinished);
let nextWaitingExpiry=Infinity;
function updateHeading({turns,finished}=waitingItems(),now=Date.now()) {
  const replies=turns.filter(i=>i.kind==='reply' && !olderReply(i,now));
  const failures=finished.filter(r=>r.status==='failed');
  nextWaitingExpiry=Math.min(...replies.map(i=>i.since+DAY),...failures.map(r=>Date.parse(r.ended_at)+DAY));
  const urgent=judgments.filter(r=>!isMuted(r) && r.level==='bad').length+replies.length+failures.length;
  const badge=$('#urgent-count');
  badge.hidden=!urgent;
  if (urgent) setText(badge,urgent);
  document.title=(urgent?'('+urgent+') ':'')+'Ground Station'+(hiddenFinished.size?' · Done '+hiddenFinished.size:'')+(paused?' · Paused':'');
  const label=$('#paused-at');
  label.hidden=!paused;
  if(paused) setText(label,'Paused · '+(checkedAt?stamp(checkedAt):'—')+' KST');
}
let pollTimer;
$('#pause').addEventListener('click',()=>{
  paused=!paused;
  document.documentElement.toggleAttribute('data-paused',paused);
  $('#pause').setAttribute('aria-pressed',String(paused));
  setText($('#pause'),paused?'Resume updates':'Pause updates');
  updateHeading();
  if(paused) clearTimeout(pollTimer);
  else poll();
});
async function poll() {
  clearTimeout(pollTimer);
  if (paused || (document.hidden && !notifyToggle.checked)) return;
  const started=performance.now();
  try { await snapshot(); }
  catch (e) { setText($('#alert'), e.message, 'Console connection failed · '); $('#alert').hidden = false; }
  schedulePoll(performance.now()-started);
}
function schedulePoll(elapsed=0) {
  clearTimeout(pollTimer);
  if(!paused && (!document.hidden || notifyToggle.checked)) pollTimer=setTimeout(poll,document.hidden?(hiddenRetry?1000:Math.max(0,Math.ceil(20000-elapsed))):2000);
}
document.addEventListener('visibilitychange',()=>{
  clearFinished();
  if(document.hidden) schedulePoll();
  else {
    tick();
    if(activeSnapshot)activeSnapshot.catch(()=>{}).then(()=>{if(!document.hidden)poll();});
    else poll();
  }
});
setInterval(tick, 1000);
poll();

export { feedback, $, $$, esc, setText, labels, state, data, dash, badge, rich, tag, statusMark, copyId, empty, heading,
  cellHtml, metricLink, regions, consoleLayout, comparison, hostLabel, table, panel, redraw, jobQueueLink,
  DAY, KST, kstDay, etaView, warningTypes, showPage, stamp, age,
  statusLabel, judgments, wakeCost };
