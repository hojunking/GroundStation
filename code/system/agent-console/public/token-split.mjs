import {ko,teamLabel} from './labels.mjs';
const outside='명부 밖';
export const tokenProviders=['Claude','Codex','Gemini'];
const series=(key,index)=>({key,label:key,color:'series-'+index});

export function splitDays(days,{split,order=[]}) {
  const hasTeams=days.some(day=>day.teams!=null);
  const byTeam=split==='team' && hasTeams;
  const named=order.filter(code=>code!==outside);
  const entries=byTeam?named.map(key=>({key,label:key})):tokenProviders.map(series);
  if (byTeam) entries.push({key:outside,label:teamLabel(outside),color:'series-other'});
  const visible=new Set();
  const rows=days.map(day=>{
    const values=byTeam?day.teams:day.providers;
    const segments=[];
    let total=0;
    for (const entry of entries) {
      const value=values?.[entry.key] ?? 0;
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

export function dailyBars(days,options,{esc,format,compactTokens,teamAttributes}) {
  const chart=splitDays(days,options);
  const byTeam=options.split==='team' && chart.hasTeams;
  const peak=Math.max(1,...chart.days.map(day=>day.total));
  function swatch(s,css=''){
    if(s.color)return '<i class="'+s.color.replace('series-','token-group-')+'"'+(css?' style="'+css+'"':'')+'></i>';
    return '<i class="token-team" data-team="'+esc(s.key)+'"'+teamAttributes({abbr:s.key},css)+'></i>';
  }
  const rows=chart.days.map(({date,total,segments},i)=>{
    const shortDate=date.slice(5);
    const description=[shortDate,...segments.map(s=>s.label+' '+format(s.value)),'Total '+format(total)].join(' · ');
    const title=esc([shortDate,...segments.map(s=>(s.key===outside?outside:s.label)+' '+format(s.value)),'합계 '+format(total)].join(' · '));
    const right=byTeam?compactTokens(total):tokenProviders.map(p=>compactTokens(days[i].providers?.[p] ?? 0)).join(' / ');
    const bars=segments.map(s=>swatch(s,'width:'+100*s.value/peak+'%;')).join('');
    return '<li><time>'+esc(shortDate)+'</time><span class="token-track" role="img" title="'+title+'"'+(/[가-힣]/.test(description)?' lang="ko"':'')+' aria-label="'+esc(description)+'">'+
      bars+'</span><b title="'+title+'">'+right+'</b></li>';
  });
  const key=chart.legend.map(s=>'<span title="'+esc(options.folders?.get(s.key)?.join(' · ') || s.label)+'">'+swatch(s)+ko(s.label)+'</span>').join('');
  const note=options.split==='team' && !chart.hasTeams?'<small class="ledger-note">Team totals available after the next count</small>':'';
  return '<ul class="token-bars">'+rows.join('')+'</ul><div class="token-key">'+key+'</div>'+note;
}
