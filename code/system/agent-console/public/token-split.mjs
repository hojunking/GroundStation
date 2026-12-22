import {ko,teamLabel} from './labels.mjs';
const outside='명부 밖';
export const tokenProviders=['Claude','Codex','Gemini'];
const series=(key,index)=>({key,label:key,color:'series-'+index});

export function splitDays(days,{split,order=[]}) {
  const hasTeams=days.some(day=>day.teams!=null);
  const byTeam=split==='team' && hasTeams;
  const named=order.filter(code=>code!==outside);
  const entries=(byTeam?named.slice(0,4):tokenProviders).map(series);
  if (byTeam) entries.push({key:outside,label:named.length>4?'Other':teamLabel(outside),color:'series-other'});
  const visible=new Set();
  const rows=days.map(day=>{
    const values=byTeam?day.teams:day.providers;
    const segments=[];
    let total=0;
    for (const entry of entries) {
      const value=entry.key===outside
        ? [outside,...named.slice(4)].reduce((sum,key)=>sum+(values?.[key] ?? 0),0)
        : values?.[entry.key] ?? 0;
      if (value>0) {
        segments.push({...entry,value});
        visible.add(entry.key);
        total+=value;
      }
    }
    return {date:day.date,total,segments};
  });
  return {days:rows,legend:entries.filter(entry=>!byTeam || visible.has(entry.key)),hasTeams};
}

export function dailyBars(days,options,{esc,format,compactTokens}) {
  const chart=splitDays(days,options);
  const byTeam=options.split==='team' && chart.hasTeams;
  const peak=Math.max(1,...chart.days.map(day=>day.total));
  const className=color=>color.replace('series-','token-group-');
  const rows=chart.days.map(({date,total,segments},i)=>{
    const shortDate=date.slice(5);
    const description=[shortDate,...segments.map(s=>s.label+' '+format(s.value)),'Total '+format(total)].join(' · ');
    const title=esc([shortDate,...segments.map(s=>(s.key===outside?(s.label==='Other'?'그 밖':outside):s.label)+' '+format(s.value)),'합계 '+format(total)].join(' · '));
    const right=byTeam?compactTokens(total):tokenProviders.map(p=>compactTokens(days[i].providers?.[p] ?? 0)).join(' / ');
    const bars=segments.map(s=>'<i class="'+className(s.color)+'" style="width:'+100*s.value/peak+'%"></i>').join('');
    return '<li><time>'+esc(shortDate)+'</time><span class="token-track" role="img" title="'+title+'"'+(/[가-힣]/.test(description)?' lang="ko"':'')+' aria-label="'+esc(description)+'">'+
      bars+'</span><b title="'+title+'">'+right+'</b></li>';
  });
  const key=chart.legend.map(s=>'<span title="'+esc(options.folders?.get(s.key)?.join(' · ') || s.label)+'"><i class="'+className(s.color)+'"></i>'+ko(s.label)+'</span>').join('');
  const note=options.split==='team' && !chart.hasTeams?'<small class="ledger-note">Team totals available after the next count</small>':'';
  return '<ul class="token-bars">'+rows.join('')+'</ul><div class="token-key">'+key+'</div>'+note;
}
