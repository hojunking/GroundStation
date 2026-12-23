import {elapsed,fullTime,stampMs} from './format.mjs';
import {ko} from './labels.mjs';
import {esc,dash,empty,etaView,stamp,tag,cellHtml,statusMark,state,badge,pcSuggestions,consoleLayout,teamAttributes,gpuUserContext,gpuUserLabel} from './kit.js';
import {memoryGB,limitTime} from './hierarchy.mjs';
import {hasTarget,observedDevice,queueBefore,elapsedSeconds,staleGpu,deviceExceptions,smallMemory,gpuUsers} from './schedule.mjs';
const number = v => v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null;
export function pcCard(memory){
  const m=memory ?? {}, valid=Number.isFinite;
  const pct=n=>valid(n)?Math.round(n)+'%':null;
  const free=letter=>m.drives?.find(d=>d.root?.toUpperCase().startsWith(letter+':'))?.freeMB;
  const busy=m.busy?.[0];
  const own=m.consoleMemory;
  const when=state.pcMemory?.fetched_at;
  const old=m.detailStatus && m.detailStatus!=='ok' && valid(m.detailAt) && m.detailStatus!=='expired';
  function metric(label,text,key){
    const level=text && key && pcSuggestions.find(r=>r.subject==='pc/'+key)?.level;
    return '<div><dt>'+label+'</dt><dd class="'+(level || '')+'">'+esc(text ?? 'Unknown')+'</dd></div>';
  }
  const items=pcSuggestions.map(r=>'<li title="'+esc(r.evidence)+'">'+badge(r.level[0].toUpperCase()+r.level.slice(1),r.level)+
    ko(r.detail+' · '+r.action)+'</li>').join('');
  return '<article id="this-pc" class="pc-card"><header><b>This PC</b><small title="'+fullTime(stampMs(when))+'">'+(when?stamp(when)+' KST':'Unknown')+
    (old?' · Last observed (detail) '+limitTime(m.detailAt)+' KST':'')+'</small></header><dl>'+
    metric('CPU',pct(m.cpuPct),'cpu')+
    metric('RAM free',valid(m.availMB) && m.totalMB>0?memoryGB(m.availMB)+'/'+memoryGB(m.totalMB)+'GB':null,'memory')+
    metric('Commit',pct(m.commitPct),pcSuggestions.some(r=>r.origin.id==='commit')?'memory':null)+
    ['C','D'].map(k=>metric(k+': free',valid(free(k))?memoryGB(free(k))+'GB':null,'disk/'+k.toLowerCase())).join('')+
    metric('Uptime',valid(m.uptimeSec)?elapsed(m.uptimeSec/60):null,'uptime')+
    metric('Battery',pct(m.batteryPct))+metric('Power',m.onAC==null?null:m.onAC?'AC':'Battery')+
    metric('Busy',busy && valid(m.cpuWindowSec)?busy.name+' · '+Math.round(busy.cpuSec)+' CPU s / '+Math.round(m.cpuWindowSec)+'s':null,'cpu')+
    '</dl>'+(own?'<small title="Private uses the last process sample. Heap is the main thread.">Console :'+esc(own.port)+
      ' · WS '+esc(own.workingSetMB)+' · Private '+esc(own.privateMB ?? '—')+' · Heap used '+esc(own.heapUsedMB)+' MiB</small>':'')+
    '<div class="pc-suggestions"><h3>Suggestions</h3>'+
    (items?'<ul>'+items+'</ul>':empty(memory?'No suggestions':'Unknown'))+'</div></article>';
}
function meter(value, label) {
  const n = number(value);
  return '<div class="meter"'+(/[가-힣]/.test(label)?' lang="ko"':'')+'><span>'+esc(label)+'</span>'+
    (n==null?'—':'<progress aria-label="'+esc(label)+'" max="100" value="'+Math.max(0,Math.min(100,n))+'"></progress><b>'+Math.round(n)+'%</b>')+'</div>';
}
function processRow(host, p, env, exceptions, gpu) {
  const onDevice=v=>host.matches(v.host) && v.pid===p.pid && v.gpus.some(g=>String(g)===String(gpu));
  const exception=exceptions.find(e=>e.pid===p.pid);
  const matches = env.comparison?.matches.filter(m => host.matches(m.host) &&
    String(m.observed || '').split(', ').includes(p.pid)) || [];
  let link = '';
  for (const m of matches) {
    const r = env.records.find(r => r.id === m.id);
    if (r) link += '<button data-experiment="' + esc(r.id) + '">#' + esc(r.id) + ' · ' +
      esc(etaView(r, Date.now()).remaining?.value || 'No ETA') + '</button>';
  }
  const warning = env.comparison?.warnings.find(w => host.matches(w.host) && String(w.pid) === p.pid && w.reason.includes('취소'));
  if (warning) link += statusMark('warn','Cancelled #' + warning.id);
  return '<li><span>PID ' + esc(p.pid) + ' · ' + ko(p.user) + ' · '+ko(p.name)+' · '+esc(elapsed(elapsedSeconds(p.elapsed)/60))+' elapsed · ' + esc(p.memory) + ' MiB</span>' +
    (exception ? '<span lang="ko">'+statusMark('run',exception.name)+'</span>' :
      link || (env.comparison?.residents?.some(onDevice) ? statusMark('idle','Small resident process') :
        env.comparison?.outside.some(onDevice) ? statusMark('warn','Outside queue') : env.comparison ? '' : statusMark('unknown','Queue match unknown'))) + '</li>';
}
export function idleGpuCount(states) {
  return 'Idle GPUs '+(states ? states.filter(v=>v==='free').length+'/'+states.length : '—/—');
}
function idleDuration(seconds,floor) {
  if (!Number.isFinite(seconds) || seconds<0) return 'Not observed';
  return (floor?'≥':'')+elapsed(seconds/60);
}
export function serverSummary(server,states) {
  if (!server?.valid || !states?.length) return 'Unknown';
  const busy=states.filter(s=>s==='busy').length, unknown=states.filter(s=>s==='unknown').length;
  if (busy) return 'GPU '+busy+'/'+states.length+' Busy';
  if (unknown) return 'GPU '+unknown+'/'+states.length+' Unknown';
  const since=Math.max(...server.gpus.map(g=>g.freeSince ?? NaN));
  return 'All idle · '+idleDuration(server.observed-since,server.gpus.some(g=>g.freeFloor));
}
function gpuStatus(server,gpu,usage,waiting,exceptions,claims,overstay) {
  let kind=usage==='busy'?'run':'unknown', label=usage==='busy'?'Busy':'Unknown', pulse=false;
  if (usage==='busy' && exceptions.length && gpu.processes.every(p=>exceptions.some(e=>e.pid===p.pid) ||
      smallMemory(p.memory))) {
    label=[...new Set(exceptions.map(e=>e.name))].join(' · ');
    if (claims.length) {
      kind='warn';
      label+=' · Queued '+[...new Set(claims.map(c=>'#'+c.id))].join(', ')+' Requesting';
      pulse=overstay;
    }
  }
  if (usage==='free') {
    kind=waiting.length?'warn':'ok';
    label='Idle '+idleDuration(server.observed-(gpu.freeSince ?? NaN),gpu.freeFloor);
    if(waiting.length) label+=' · Queued '+waiting.map(r=>'#'+r.id).join(', ');
    pulse=true;
  }
  const title=usage==='free' && gpu.freeFloor?' title="콘솔이 처음 확인한 시각부터 계산"':'';
  return '<span class="gpu-status"'+(/[가-힣]/.test(label)?' lang="ko"':'')+title+'>'+statusMark(kind,label,pulse)+'</span>';
}
function nextOnBusy(host,states,records) {
  const gpus=host.server?.gpus || [];
  const busy=gpus.filter((g,i)=>states?.[i]==='busy');
  if(!busy.length)return '';
  const targets=r=>r.target_gpu.map(id=>observedDevice(gpus,id));
  const next=records.filter(r=>r.status==='queued' && !r.run_missing && r.after_state!=='blocked' &&
    hasTarget(r) && host.matches(r.target_host) && targets(r).some(g=>busy.includes(g)))
    .sort((a,b)=>queueBefore(a,b)?-1:1)[0];
  if(!next)return '';
  const running=records.filter(r=>r.status==='running' && host.matches(r.host));
  const ends=targets(next).map(g=>{
    if(!g || states[gpus.indexOf(g)]==='unknown')return NaN;
    if(!busy.includes(g))return -Infinity;
    const using=running.filter(r=>r.gpu?.some(id=>observedDevice(gpus,id)===g));
    return using.length?Math.max(...using.map(r=>Date.parse(r.eta))):NaN;
  });
  const start=Math.max(...ends), label='Next #'+next.id;
  if(!Number.isFinite(start))return statusMark('warn',label);
  return '<span title="'+fullTime(start)+'">'+statusMark('warn',label+' · Start ~'+limitTime(start))+'</span>';
}

export function serverCard(host, env, states) {
  const s=host.server, online=!s || s.readError?'Unknown':s.online?'online':'offline';
  const idle=serverSummary(s,states), waiting=env.waiting.filter(r=>host.matches(r.host));
  const ageText = s?.observed ? 'Observed '+stamp(s.observed)+' KST' : 'Not observed';
  const lists=[],context=gpuUserContext();
  const gpus = (s?.gpus || []).map((g,i) => {
    const used = number(g.used), total = number(g.total);
    const processes=s.valid && Array.isArray(g.processes) ? g.processes : null;
    const exceptions=deviceExceptions(s,g,env.comparison?.exceptions);
    const claims=env.claims.filter(c=>c.status==='queued' && host.matches(c.host) && (c.resolved===false || c.gpu===String(g.index)));
    const overstay=env.flags.some(f=>f.kind==='exception_overstay' && host.matches(f.host) && f.gpu===String(g.index) &&
      claims.some(c=>c.id===f.id) && exceptions.some(e=>e.name===f.name));
    const title = g.name?.replace(/^NVIDIA (GeForce )?/, '') || 'Unknown device';
    lists.push((s.gpus.length>1?'<b>GPU '+esc(g.index)+'</b>':'')+'<ul class="process-list">'+
      (processes===null ? '<li class="muted">Processes unknown</li>' :
        processes.length===0 ? '<li class="muted process-empty">No GPU process'+(number(g.util)!=null && +g.util>=0 && +g.util<=5?'':' · check util')+'</li>' :
        processes.map(p=>processRow(host,p,env,exceptions,g.index)).join(''))+'</ul>');
    const users=[].concat(gpuUsers(host,g,states[i],context));
    const teams=users.filter(u=>u!=='outside');
    const attrs=teams.length===1?teamAttributes({abbr:teams[0].team}):'';
    return '<div class="gpu-reading"'+attrs+' data-gpu-state="'+states[i]+'"><div class="device"><strong title="'+esc(g.name)+'">GPU '+esc(g.index)+' · '+ko(title)+'</strong>'+
      gpuStatus(s,g,states[i],waiting.filter(r=>r.gpus.includes(String(g.index))),exceptions,claims,overstay)+
      users.map(u=>gpuUserLabel(u,true)).join(' ')+'<small>'+esc(dash(g.temp))+' °C</small></div>'+
      meter(g.util,'Util')+meter(used!=null && total?used/total*100:null,'Memory '+dash(used)+' / '+dash(total)+' MiB')+'</div>';
  }).join('');
  const fullest = s?.disks?.toSorted((a,b) => parseFloat(b.percent) - parseFloat(a.percent))[0];
  const resource = !s?.disk_error && fullest ? meter(parseFloat(fullest.percent),'Disk '+fullest.mount) : empty('Disk unknown · check disk readings on the server monitor');
  return '<article class="machine" data-host="'+esc(host.key)+'"><header><div><b>'+esc(host.key)+'</b> '+ko(host.name)+'</div>'+
    cellHtml(tag(online))+'<span class="machine-meta" title="'+fullTime(stampMs(s?.observed))+'">'+esc(idle)+' · '+esc(ageText)+(s?.online && staleGpu(s,state.status.interval)?' · Stale':'')+'</span>'+
    '<span class="gpu-count">'+idleGpuCount(states)+'</span>'+nextOnBusy(host,states,env.records)+'</header>'+
    '<div class="machine-left"><div class="machine-gpus">'+(gpus || empty('No GPU data'))+'</div><div class="resources '+(!s?.disk_error && parseFloat(fullest?.percent)>=(consoleLayout?.issues?.diskWarnPct ?? 90)?'high':'')+'">'+
    resource+(fullest && !s.disk_error?'<button data-disks="'+esc(host.key)+'">Disks '+s.disks.length+'</button>':'')+'</div></div>'+
    '<div class="machine-process"><h3>Processes</h3>'+lists.join('')+'</div></article>';
}
