import {elapsed,fullNumber as format,timeHtml,limitTime,tokenHtml} from './format.mjs';
import {ko,teamLabel,compactRange,compactionLine} from './labels.mjs';
import {view,familyLabel,llmFamily,sessionModel,value} from './hierarchy.mjs';
import {teamAttributes,consoleLayout,systemCode,statusMark,compactTokens,empty,esc,limitLabel,meterMinutes,panel,redraw,rich,state,table,totalDefinition,tokenModeSummary,tokenWeekly} from './kit.js';

// A running server gains the new asset route on its next restart.
let tokenRules,splitModule;
try { tokenRules=await import('./token-rules.mjs'); }
catch (error) { if (!(error instanceof TypeError)) throw error; }
try { splitModule=await import('./token-split.mjs'); }
catch (error) { if (!(error instanceof TypeError)) throw error; }

const {dailyBars,tokenProviders:providers=['Claude','Codex']}=splitModule ?? {};
const teamColumns=['Team',...providers.flatMap(label=>[
  {label,title:totalDefinition},{label:label+' read',title:'Cache read'}
])];
const overheadColumn=()=>({label:'Overhead',title:'Cold wakes + Post-compaction wakes + Tracking steps · counted once per request, tracking first'+(systemCode()?' · All excludes '+systemCode()+' usage and overhead':'')});
const periods={today:'Today',week:'7d',ledger:'All time'};
let period='week';
let split='team';
const moneyCell=n=>rich(n,tokenHtml(n));
function windowBasis(r) {
  if (r.basis==='anchor') return limitTime(r.start)+' KST · not observed';
  if (r.basis==='calendar') return 'calendar week · '+r.provider+' reset Not observed';
  return r.basis==='rolled'?'rolled · estimated':'observed';
}
function compactDescription(c) {
  if (!c)return '—';
  return rich(c.at,timeHtml(c.at,true)+' · '+esc(c.trigger==='manual'?'manual':c.precomputed?'idle':c.trigger==='auto'?'auto':'Unknown')+' · '+compactRange(c,tokenHtml));
}
function weekTables(weeks,now,usage) {
  const names=['Input','Cache write','Cache read','Output','Total'];
  const keys=['input','cache_write','cache_read','output','total'];
  const window=r=>rich(r.start,timeHtml(r.start)+' → '+timeHtml(r.end)+' · '+esc(windowBasis(r)));
  const entries=(weeks?.current || ['Claude','Codex'].map(provider=>({provider,indexing:true})));
  const current=entries.map(r=>[
    r.provider,r.start?window(r):'—',...keys.map((k,i)=>r.indexing?(i?'—':'Indexing…'):r.thisPc?moneyCell(r.thisPc[k]):'—'),limitLabel(r.provider,now,usage)]);
  const history=(weeks?.history || []).map(r=>[r.provider,window(r),...keys.map(k=>moneyCell(r[k]))]);
  return '<h3>This week · limit window</h3>'+
    (entries.some(r=>r.indexing)?'<small>Indexing… (Team usage shows the running total)</small>':'')+
    table('current-weeks',['Provider','Window (KST)',...names,'Limit'],current)+
    '<div class="token-head"><h3>Past weeks</h3><a href="/api/token-weeks.csv" download>CSV</a></div>'+
    table('past-weeks',['Provider','Window (KST)',...names],history,'No previous weeks');
}
function breakdown(v) {
  if(!v)return '—';
  const share=v.overheadBase?' · '+(100*v.management/v.overheadBase).toFixed(1)+'%':'';
  const lines=['Cold wakes '+format(v.coldOnly)+' · '+tokenHtml(v.coldTokens)+' tokens',
    'Post-compaction wakes '+format(v.postOnly)+' · '+tokenHtml(v.postTokens)+' tokens',
    esc(compactionLine(v)),
    'Tracking steps '+format(v.trackingSteps)+' · '+tokenHtml(v.trackingTokens)+' tokens',
    'Overhead tokens '+tokenHtml(v.management)+share];
  return lines.map(s=>'<div>'+s+'</div>').join('');
}
function overhead(pair,name,systemOnly,ready) {
  const values=providers.map(p=>pair?.[p]).filter(Boolean);
  if(!ready)return rich(0,'—');
  if(systemOnly){
    const total=values.reduce((sum,v)=>sum+v.fresh,0);
    return rich(0,'<small title="All system team usage is operational · '+format(total)+' tokens">— (system team)</small>');
  }
  const management=values.reduce((sum,v)=>sum+v.management,0);
  if(!management)return rich(0,values.length?'0':'—');
  const fresh=values.reduce((sum,v)=>sum+v.overheadBase,0);
  const label=compactTokens(management)+(fresh?' · '+(100*management/fresh).toFixed(1)+'%':'');
  return rich(management,'<button type="button" class="overhead-open" title="'+format(management)+'" data-overhead="'+esc(name)+'">'+label+'</button>');
}
function overheadDetail(pair) {
  return providers.map(p=>'<section data-overhead-provider="'+p+'"><h3><span class="kind-mark" data-kind="'+p+
    '" aria-hidden="true"></span> '+p+'</h3>'+breakdown(pair[p])+'</section>').join('');
}
// Allocate the last tenths by largest remainder so a provider's displayed shares add to 100%.
function teamShares(teams,period,totals) {
  const shares=new Map(teams.map(t=>[t.name,{}]));
  for(const provider of providers) {
    const total=totals?.[provider]?.fresh || 0;
    const parts=teams.map(team=>{
      const exact=total?1000*(team.byProvider?.[period]?.[provider]?.fresh || 0)/total:0;
      return {name:team.name,tenths:Math.floor(exact),remainder:exact%1};
    }).sort((a,b)=>b.remainder-a.remainder);
    const extra=total?1000-parts.reduce((sum,t)=>sum+t.tenths,0):0;
    parts.forEach((t,i)=>{shares.get(t.name)[provider]=(t.tenths+Number(i<extra))/10;});
  }
  return shares;
}
function teamCells(pair,shares) {
  return providers.flatMap(p=>{
    const v=pair?.[p];
    if(!v)return ['—','—'];
    const total=moneyCell(v.fresh);
    if(shares)total.html+='<small class="token-share">'+shares[p].toFixed(1)+'%</small>';
    return [total,moneyCell(v.read)];
  });
}
function legacyBars(days) {
  const max=Math.max(1,...days.map(d=>providers.reduce((sum,p)=>sum+(d.providers?.[p] ?? 0),0)));
  return '<ul class="token-bars">'+days.map(d=>{
    const values=providers.map(p=>d.providers?.[p] || 0);
    const label=providers.map((p,i)=>p+' '+format(values[i])).join(' · ');
    return '<li><time>'+esc(d.date.slice(5))+'</time><span class="token-track" title="'+esc(label)+'" aria-label="'+esc(label)+'">'+
      values.map((v,i)=>'<i class="token-group-'+i+'" style="width:'+100*v/max+'%"></i>').join('')+
      '</span><b title="'+esc(label)+'">'+values.map(compactTokens).join(' / ')+'</b></li>';
  }).join('')+'</ul><div class="token-key">'+providers.map((p,i)=>'<span><i class="token-group-'+i+'"></i>'+p+'</span>').join('')+'</div>';
}
function dailyChart(report) {
  const title='<h3>Daily Total · last 7 days</h3>';
  if (!dailyBars) return title+legacyBars(report.days);
  const buttons=['Team','Provider'].map(label=>{
    const key=label.toLowerCase();
    return '<button data-split="'+key+'" aria-pressed="'+(key===split)+'">'+label+'</button>';
  }).join('');
  return '<div class="token-head">'+title+'<div class="ranges">'+buttons+'</div></div>'+
    dailyBars(report.days,{split,order:report.teamOrder,folders:new Map(report.teams.map(t=>[t.name,t.folders]))},{esc,format,compactTokens,teamAttributes});
}
function periodButtons() {
  return '<div class="ranges">'+Object.entries(periods).map(([k,label])=>
    '<button data-period="'+k+'" aria-pressed="'+(k===period)+'">'+label+'</button>').join('')+'</div>';
}
const amount=tokenHtml;

function ledgerChart(l) {
  const daily=new Map(l.days.map(d=>[d.date,d]));
  const day=86400000,start=Date.parse(l.first),end=Date.parse(l.today);
  const monthly=l.span>35*7, weekly=!monthly && l.span>35;
  const monthStep=Math.max(1,Math.ceil((new Date(end).getUTCFullYear()*12+new Date(end).getUTCMonth()-
    new Date(start).getUTCFullYear()*12-new Date(start).getUTCMonth()+1)/35));
  const unit=monthly?(monthStep===1?'Monthly':'Every '+monthStep+' months'):weekly?'Weekly':'Daily';
  const bins=[];
  for(let at=start;at<=end;) {
    const d=new Date(at);
    const next=monthly?Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+monthStep,1):
      at+day*(weekly?7-(d.getUTCDay()+6)%7:1);
    const until=Math.min(next-day,end),date=d.toISOString().slice(0,10);
    const b={date,end:new Date(until).toISOString().slice(0,10),...Object.fromEntries(providers.map(p=>[p,0]))};
    for(let t=at;t<=until;t+=day) {
      const sample=daily.get(new Date(t).toISOString().slice(0,10));
      if(sample)for(const p of providers)b[p]+=sample[p] ?? 0;
    }
    bins.push(b);at=next;
  }
  const peak=Math.max(1,...bins.map(b=>providers.reduce((sum,p)=>sum+b[p],0)));
  const unitSize=10**Math.floor(Math.log10(peak));
  const max=[1,2,5,10].find(tick=>tick*unitSize>=peak)*unitSize;
  const scale='<div class="ledger-scale" aria-hidden="true"><span>'+amount(max)+'</span><span>'+amount(Math.round(max/2))+'</span><span>0</span></div>';
  return '<section class="ledger-chart"><div class="token-head"><h3>'+unit+' Total</h3><div class="token-key">'+
    providers.map((p,i)=>'<span><i class="token-group-'+i+'"></i>'+p+'</span>').join('')+'</div></div>'+
    '<div class="ledger-plot">'+scale+'<ul class="ledger-bars">'+bins.map((b,i)=>{
      const label=[b.date+(b.date===b.end?'':' ~ '+b.end),...providers.map(p=>p+' '+format(b[p]))].join(' · ');
      const tick=bins.length<16 || i%Math.ceil(bins.length/12)===0 || i===bins.length-1;
      return '<li aria-label="'+label+'" title="'+label+'"><div class="ledger-stack">'+
        providers.map((p,j)=>'<i class="token-group-'+j+'" style="height:'+100*b[p]/max+'%"></i>').join('')+
        '</div><time>'+(tick?(monthly?b.date.slice(2,7):b.date.slice(5)):'')+'</time></li>';
    }).join('')+'</ul></div></section>';
}

function teamCell(name,folders) {
  const label=teamLabel(name);
  return folders?.length ? rich(label,'<span title="'+esc(folders.join(' · '))+'">'+ko(label)+'</span>') : label;
}
function ledgerView(l) {
  const header='<div class="token-head"><h3>All-time usage</h3><a href="/api/token-weeks.csv" download>Weeks CSV</a><a href="/api/token-ledger.csv" download>Ledger CSV</a></div>';
  const scope='<small class="ledger-note">Usage on this PC only</small>';
  if(!l?.first)return header+scope+empty('No ledger records');
  const keys=['input','written','cached','output','fresh'];
  const summary='<p>First day · KST <strong>'+esc(l.first)+'</strong></p>'+
    table('ledger-summary',['Provider','Input','Cache write','Cache read','Output','Total'],providers.map(p=>
      [p,...keys.map(k=>l.byProvider?.[p]?moneyCell(l.byProvider[p][k]):'—')]));
  const teams=l.teams.map(r=>[teamCell(r.name,r.folders),...providers.flatMap(p=>[moneyCell(r[p] ?? 0),r[p+'Cached']==null?'—':moneyCell(r[p+'Cached'])])]);
  return header+summary+'<div class="ledger-meta">'+scope+(l.backfill?'<small>Includes restored records</small>':'')+'</div>'+
    '<h3>Teams · all time</h3>'+table('ledger-teams',teamColumns,teams,undefined,ko)+ledgerChart(l);
}

function sessionModels(sessions,nodes,rollouts) {
  const models=new Map(),imports=new Set();
  for(const r of rollouts ?? []) {
    if(r.externalImport)imports.add(r.id);
    else if(r.id && r.model)models.set(r.id,llmFamily(r.model));
  }
  const candidates=nodes.filter(n=>n.id && ['observed','role'].includes(n.llm?.from));
  const lengths=new Set(candidates.map(n=>n.id.length)),unique=new Map(),families=new Map();
  for(const s of sessions) {
    if(!s.id || s.parent)continue;
    for(const length of lengths) {
      if(length>s.id.length)continue;
      const key=s.provider+'/'+s.id.slice(0,length);
      unique.set(key,unique.has(key)?null:s);
    }
  }
  for(const n of candidates) {
    const s=unique.get(n.kind+'/'+n.id);
    if(s)families.set(s,families.has(s)?null:n.llm.family);
  }
  return s=>{
    if(s.provider==='Claude')return familyLabel(s.model);
    if(s.provider==='Codex' && imports.has(s.id))return null;
    const family=(s.provider==='Gemini'?llmFamily(s.lastModel):models.get(s.id)) || families.get(s);
    return familyLabel(family);
  };
}

export function installTokenPanel({showDetail}={}) {
  const pairs=new Map();
  const region=panel('tokens','Token usage',['tokens','quota','claudeLimits','splitMode','tokenRules','agyUsage','codexProcesses',...(tokenRules?.sessionSources ?? ['teams'])],()=>{
    pairs.clear();
    const now=Date.now(),m=value(state.tokens,now),usage=tokenWeekly(now);
    const {nodes}=sessionModel(state,now);
    const rules=tokenModeSummary(now,usage)+
      (tokenRules && consoleLayout?.codexCare?tokenRules.tokenRulesView(state,consoleLayout,now,{rich,table,statusMark,usage,nodes}):'');
    const stale=m?.stale;
    const notice=stale?'<p class="ledger-note">Counted at '+timeHtml(+new Date(stale.asOf))+' KST ('+
      '<span data-meter-as-of="'+esc(stale.asOf)+'">'+meterMinutes(stale.asOf)+'</span>) · '+
      (stale.reason==='rebuild'?'Recomputing (started '+timeHtml(+new Date(stale.since))+')':'First count after restart')+'</p>':'';
    const head='<div class="token-head team-head"><h3>Team usage</h3>'+periodButtons()+'</div>';
    if(!m || m.loading) {
      const message=view(state.tokens)==='lost'?'Token meter unknown · check the source':
        view(state.teams)==='lost'?'Team usage unknown · check the team roster':'Counting';
      return rules+weekTables(m?.weeks,now,usage)+head+empty(message);
    }
    function teamView() {
      if(period==='ledger')return ledgerView(m.ledger);
      const total=m.byProvider?.[period];
      const teams=[...m.teams].sort((a,b)=>b[period].fresh-a[period].fresh);
      const shares=teamShares(teams,period,total);
      function teamRow(name,pair,share,folders,systemOnly) {
        pairs.set(name,pair);
        return [teamCell(name,folders),...teamCells(pair,share),overhead(pair,name,systemOnly,m.overheadReady)];
      }
      const rows=[teamRow('All',total),...teams.map(t=>teamRow(t.name,t.byProvider?.[period],shares.get(t.name),t.folders,t.systemOnly))];
      return table('token-teams',[...teamColumns,overheadColumn()],rows,undefined,ko);
    }
    const model=sessionModels(m.sessions,nodes,value(state.rollouts,now));
    const sessions=m.sessions.map(s=>[teamCell(s.code ?? s.team,[s.team]),s.role,s.name+(s.parent?' review':'')+' · '+s.provider+' '+(model(s) || '—'),s.context==null?'Not observed':moneyCell(s.context),
      s.at==null?'Not observed':elapsed((now-s.at)/60000),moneyCell(s.today),format(s.wakes),compactDescription(s.lastCompact)]);
    return rules+notice+weekTables(m.weeks,now,usage)+(m.pending && !stale?empty('Counting additional records'):'')+
      '<div class="token-grid'+(period==='ledger'?' with-ledger':'')+'"><section>'+head+teamView()+'</section><section>'+dailyChart(m)+
      '</section></div><h3>Session usage</h3>'+table('token-sessions',['Team','Role','Session','Context','Idle for','Today total','Cold wakes 7d','Last compaction'],sessions,'No requests in the last 7 days',ko);
  },{required:[],clock:true});
  region.el.classList.add('token-panel');
  region.el.addEventListener('click',e=>{
    const opener=e.target.closest('[data-overhead]');
    if(opener) {
      const name=opener.dataset.overhead,pair=pairs.get(name);
      if(pair)showDetail?.('Overhead · '+teamLabel(name)+' · '+periods[period],overheadDetail(pair));
      return;
    }
    const btn=e.target.closest('[data-period],[data-split]');if(!btn)return;
    const key=btn.dataset.period?'period':'split';
    const top=()=>region.el.querySelector('.team-head').getBoundingClientRect().top;
    const before=key==='period'?top():null;
    if (key==='period') period=btn.dataset.period;
    else split=btn.dataset.split;
    redraw(region,true);
    region.el.querySelector('[data-'+key+'="'+btn.dataset[key]+'"]')?.focus({preventScroll:true});
    if(before!=null)window.scrollBy({top:top()-before,behavior:'instant'});
  });
}
