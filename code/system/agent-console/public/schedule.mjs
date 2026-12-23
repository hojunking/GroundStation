import {limitTime} from './format.mjs';
// A duration in minutes. Callers choose rounding for elapsed time or ETA.
export function duration(minutes, units=false) {
  if (!Number.isFinite(minutes) || minutes<0) return '—';
  const whole=Math.floor(minutes), days=Math.floor(whole/1440);
  if (units) return (whole>=60 ? Math.floor(whole/60)+'h ' : '')+(whole%60)+'m';
  return (days ? days+'d ' : '')+Math.floor(whole%1440/60)+':'+String(whole%60).padStart(2,'0');
}

export function elapsedSeconds(text) {
  const match=/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text);
  return match ? (+match[1] || 0)*86400+(+match[2] || 0)*3600+(+match[3])*60+(+match[4]) : NaN;
}

export function staleGpu(server,interval,now=Date.now()) {
  return !Number.isFinite(server.observed) || now-server.observed*1000>Math.max(3*interval,20000);
}

// Same thresholds as the experiment queue. Missing measurements cannot prove a GPU is free.
export function deviceExceptions(server,gpu,exceptions=[]) {
  return exceptions.filter(p=>p.host===server.name && p.gpus.includes(String(gpu.index)));
}
const memoryLimit=1024,utilLimit=5;
const metric=value=>typeof value==='number' || typeof value==='string' && value.trim()?Number(value):NaN;
export const smallMemory=value=>metric(value)>=0 && metric(value)<memoryLimit;
export function gpuLoad(utilization,processes) {
  const util=metric(utilization);
  if(util>utilLimit || processes.some(p=>metric(p.memory)>=memoryLimit))return 'busy';
  return util>=0 && processes.every(p=>smallMemory(p.memory))?'free':'unknown';
}
export function gpuState(server, gpu, now=Date.now(), exceptions=[]) {
  const age=now/1000-server?.observed;
  if (!server?.valid || server.online===false || !Number.isFinite(server.observed) || age<0 || age>120 || !gpu || !Array.isArray(gpu.processes)) return 'unknown';
  const load=gpuLoad(gpu.util,gpu.processes);
  return load==='free' && deviceExceptions(server,gpu,exceptions).length?'busy':load;
}

const HOUR = 3600000;
export function timeRange(records, now, hours) {
  const start = now - 6 * HOUR;
  let end = start + (hours || 24) * HOUR;
  if (!hours) for (const r of records) {
    const eta = Date.parse(r.eta);
    if (['running', 'queued'].includes(r.status) && Number.isFinite(eta)) end = Math.max(end, eta + HOUR);
  }
  return { start, end };
}

export function experimentColors(ids) {
  const slots = new Map(), used = new Set();
  for (const id of [...new Set(ids)].sort((a,b) => a-b)) {
    let slot = id % 5;
    while (used.size < 5 && used.has(slot)) slot = (slot+1) % 5;
    slots.set(id, slot);
    used.add(slot);
  }
  return slots;
}

export function isNewExperiment(r, now) {
  const age = now - Date.parse(r.created_at);
  return r.retry_of == null && (r.status === 'queued' || r.status === 'running') &&
    age >= 0 && age <= 24 * 3600000;
}

export function experimentTeam(r, teams) {
  const project = r.project?.toLowerCase(), repoTeam = r.repo?.split('/')[0].toLowerCase();
  const team = teams.find(t => t.name.toLowerCase() === project || t.name.toLowerCase() === repoTeam ||
    (t.abbr && t.abbr === r.repo));
  return team?.abbr || r.project;
}

// Both a GPU and a server can have several experiments from one team.
export function mergeGpuUsers(users,teams) {
  const grouped=new Map();
  for (const user of users) {
    if (user==='outside') continue;
    if (!grouped.has(user.team)) grouped.set(user.team,new Set());
    for (const id of user.ids) grouped.get(user.team).add(id);
  }
  const rows=[];
  for (const {code,abbr=code} of teams) {
    if (!grouped.has(abbr)) continue;
    rows.push({team:abbr,ids:[...grouped.get(abbr)].sort((a,b)=>a-b)});
    grouped.delete(abbr);
  }
  if (users.includes('outside')) rows.push('outside');
  return rows;
}

export function gpuUsers(host,gpu,state,{records,comparison,teams=[]}) {
  if (state!=='busy' || !comparison || !records || !host.server || !gpu) return [];
  const here=(hostName,ids)=>host.matches(hostName) &&
    ids?.some(id=>observedDevice(host.server.gpus,id)===gpu);
  const roster=teams.map(t=>t.code?{name:t.folder ?? t.code,abbr:t.code}:t);
  const users=[];
  for (const match of comparison.matches ?? []) {
    if (!['정확','추정'].includes(match.match) || !here(match.host,match.gpu?.split(/,\s*/))) continue;
    const record=records.find(r=>r.id===match.id && r.status==='running');
    if (record) users.push({team:experimentTeam(record,roster),ids:[record.id]});
  }
  for (const rule of comparison.exceptions ?? []) {
    if (here(rule.host,rule.gpus)) users.push({team:rule.owner,ids:[]});
  }
  if (comparison.outside?.some(p=>here(p.host,p.gpus))) users.push('outside');
  const rows=mergeGpuUsers(users,teams);
  return rows[0]==='outside'?'outside':rows;
}

export function idleMinutes(r, now) {
  if (r.status !== 'running') return null;
  const elapsed = (now-Date.parse(r.gpu_idle_since))/60000;
  return elapsed > 30 ? Math.floor(elapsed) : null;
}

export function idleFields(r) {
  const kst = value => limitTime(Date.parse(value));
  const probe = r.pid_probe, result = {alive:'Alive',gone:'Gone',error:'Failed'}[probe?.result];
  return [['GPU idle since',r.gpu_idle_since ? kst(r.gpu_idle_since) : '—'],
    ['PID check',result ? result+' ('+kst(probe.at)+')' : 'Not run']];
}

export function experimentTip(r, {type, start, end, team, reason, format, now = Date.now()}) {
  const join = parts => parts.filter(Boolean).join(' · ');
  const lines = [join(['#' + r.id, team, r.goal])];
  if (r.cases) {
    const [first, ...rest] = r.cases.split(/\r\n|[\r\n]/);
    lines.push('Cases · ' + first, ...rest);
  }

  const queued = type === 'queued';
  const host = queued ? r.target_host : r.host, gpus = queued ? r.target_gpu : r.gpu;
  const place = host && gpus?.length && (queued ? host : format.host(host)) + ' GPU ' + gpus.join(', ');
  const revision = r.retry_of == null ? null : 'Revision of #' + r.retry_of;
  if (r.urgent) lines.push('Urgent · ' + r.urgent);
  // The status word leads the line, so the queue reason drops its own leading "Queued · ".
  lines.push(join([format.status(r.status), place, reason?.label.replace(/^Queued · /, ''), revision || (isNewExperiment(r, now) && 'New')]));

  const timing = [];
  if (queued && Number.isFinite(start)) timing.push('Expected start ' + format.time(new Date(start).toISOString()));
  if (r.started_at) timing.push('Start ' + format.time(r.started_at));
  if (type === 'ended') {
    if (Number.isFinite(end)) timing.push('End ' + format.time(new Date(end).toISOString()));
  } else if (Number.isFinite(Date.parse(r.eta))) {
    const eta = format.eta(r);
    timing.push('ETA ' + format.time(r.eta), eta.remaining?.value, eta.progress?.value,
      eta.revision?.startsWith('Change from first ETA') && eta.revision);
  }
  if (timing.length) lines.push(join(timing));
  if (r.status === 'running' && r.gpu_idle_since) lines.push(join(idleFields(r).map(([label,value]) => label+' '+value)));
  return lines;
}

export function packGpuBars(bars) {
  const ends = [], visible = [], hidden = [];
  const active = bar => bar.running || bar.r.status === 'queued';
  for (const bar of bars.toSorted((a,b) => Number(active(a)) - Number(active(b)) || a.start - b.start || a.r.id - b.r.id)) {
    let track = 0;
    if (active(bar)) {
      track = ends.findIndex(end => end <= bar.start);
      if (track < 0) track = ends.length;
      if (track >= 3) { hidden.push(bar.r); continue; }
      ends[track] = bar.end;
    }
    visible.push({ ...bar, track });
  }
  return { visible, hidden, tracks: Math.max(1, ends.length) };
}
export function fleetRows(aliases, servers) {
  return Object.entries(aliases).map(([key, names]) => {
    const matches = name => [key, ...names].some(s => s.trim().toLowerCase() === String(name).trim().toLowerCase());
    return { key, names, matches, name: names[0], server: servers.find(s => matches(s.name)) };
  });
}

const deviceKey = id => String(id).trim().toLowerCase().replace(/^gpu\s*(?=\d+$)/, '');
export const hasTarget = r => Boolean(r.target_host && r.target_gpu?.length);
export function observedDevice(gpus, id) {
  const key = deviceKey(id);
  return gpus?.find(g => (g.uuid && deviceKey(g.uuid)===key) || deviceKey(g.index)===key);
}

export function queueIdleGpus(records,fleet,servers,now=Date.now(),exceptions=[]) {
  const rows=[];
  for (const r of records) {
    if (r.status!=='queued' || !hasTarget(r)) continue;
    const server=fleet.find(h=>h.matches(r.target_host))?.server ??
      servers.find(s=>s.name?.trim().toLowerCase()===r.target_host.trim().toLowerCase());
    if (!server) continue;
    const devices=r.target_gpu.map(id=>observedDevice(server.gpus,id));
    if (!devices.every(g=>gpuState(server,g,now,exceptions)==='free' && Number.isFinite(g.freeSince) && g.freeSince<=server.observed)) continue;
    rows.push({id:r.id,host:server.name,gpus:devices.map(g=>String(g.index)),
      seconds:server.observed-Math.max(...devices.map(g=>g.freeSince)),floor:devices.some(g=>g.freeFloor===true)});
  }
  return rows;
}

export function queueBefore(a, b) {
  return !!a.urgent !== !!b.urgent ? !!a.urgent : a.id < b.id;
}

export function runnerReason(r) {
  if (r.run_missing===true) return 'Missing run specification · cancel and register again';
  if (r.after_state==='waiting') return 'Waiting for #'+r.after+' to finish';
  if (r.after_state==='blocked') return 'Blocked · #'+r.after+' '+(r.after_status ?? 'Missing');
  return r.run ? (r.runner?'Awaiting auto-start':'No runner') : '—';
}

function endTime(r) {
  const end=Date.parse(r.ended_at);
  return Number.isFinite(end)?end:-Infinity;
}
export const latestFinish=(a,b)=>endTime(b)-endTime(a) || b.id-a.id;

// A multi-GPU request has one start, even when its limiting predecessor is on another lane.
export function queueReason(record, records, fleet = [], holds = []) {
  if (record.after_state==='waiting' || record.after_state==='blocked') {
    const short=(record.after_state==='waiting'?'Waiting for #':'Blocked by #')+record.after;
    return {short,label:'Queued · '+runnerReason(record)};
  }
  const keys = (host, gpus) => {
    const canonical = fleet.find(h => h.matches(host))?.key ?? host?.trim().toLowerCase();
    return (gpus ?? []).map(gpu => JSON.stringify([canonical, deviceKey(gpu)]));
  };
  const devices = keys(record.target_host,record.target_gpu);
  const queued = records.filter(r => r.status === 'queued' && !r.after_state &&
    !(r.run && r.repo !== record.repo && holds.some(h => h.repo === r.repo)));
  const heads = new Map();
  for (const r of queued) for (const key of keys(r.target_host,r.target_gpu)) {
    if (!heads.has(key) || queueBefore(r,heads.get(key))) heads.set(key,r);
  }
  const candidate = r => keys(r.target_host,r.target_gpu).every(key => heads.get(key)?.id === r.id);
  const fifo = candidate(record) && queued.filter(r => r.repo === record.repo && r.id < record.id && candidate(r))
    .sort((a,b) => b.id-a.id)[0];
  let latestEnd = -Infinity;
  const blockers = [];
  for (const r of [...queued,...records.filter(r => r.status === 'running')]) {
    const waiting = r.status === 'queued';
    if (waiting && !queueBefore(r,record)) continue;
    if (!keys(waiting ? r.target_host : r.host, waiting ? r.target_gpu : r.gpu).some(key => devices.includes(key))) continue;
    const eta = Date.parse(r.eta);
    const end = Number.isFinite(eta) ? eta : -Infinity;
    if (end < latestEnd) continue;
    if (end > latestEnd) blockers.length = 0;
    latestEnd = end;
    blockers.push('#'+r.id);
  }
  if (fifo && (!blockers.length || Date.parse(fifo.projected_start) > latestEnd)) {
    const short='After #'+fifo.id+' starts';
    return {short,label:'Queued · same repo · '+short};
  }
  if (blockers.length) {
    const short='After '+blockers.join(', ');
    return {short,label:'Queued · '+short};
  }
  return {short:'Queued',label:'Queued · No preceding experiments'};
}

export function scheduleLanes(records, fleet, range, now, outside=[], exceptions=[]) {
  const lanes = [];
  const hosts = [...fleet];
  for (const r of records.filter(r=>r.status==='queued' && hasTarget(r))) {
    if (!hosts.some(h=>h.matches(r.target_host))) hosts.push(...fleetRows({[r.target_host]:[]},[]));
  }
  for (const host of hosts) {
    const observedProcesses=outside.concat(exceptions.filter(p=>host.matches(p.host))
      .map(p=>({...p,end:host.server?.observed*1000,exception:p.name})));
    const laneFor = (gpu,observed=false) => ({gpu,observed,bars:[],line:[]});
    const devices = new Map((host.server?.gpus || []).map(g => [g.index, laneFor(g.index,true)]));
    for (const r of records) {
      const queued = r.status === 'queued', running = r.status === 'running';
      if (!host.matches(queued ? r.target_host : r.host)) continue;
      const start = Date.parse(queued ? r.projected_start : r.started_at), eta = Date.parse(r.eta);
      const end = running ? Math.max(now, Number.isFinite(eta) ? eta : now) : queued ? eta : Date.parse(r.ended_at);
      const visible = Number.isFinite(start) && Number.isFinite(end) && end >= range.start && start <= range.end;
      if (!visible && !running && !queued) continue;
      const ids = (queued ? r.target_gpu : r.gpu) || [];
      const indices = new Set(ids.map(id=>observedDevice(host.server?.gpus,id)?.index ?? deviceKey(id)));
      for (const gpu of indices) {
        if (!devices.has(gpu)) devices.set(gpu, laneFor(gpu));
        const lane = devices.get(gpu);
        if (running || queued) lane.line.push(r);
        if (visible) lane.bars.push({ r, start, end, eta, running });
      }
    }
    if (!devices.size) devices.set('—', laneFor('—'));
    for (const lane of [...devices.values()].sort((a,b) => String(a.gpu).localeCompare(String(b.gpu), 'en', {numeric:true}))) {
      lane.line.sort((a,b)=>Number(a.status==='queued')-Number(b.status==='queued') || a.id-b.id);
      const observed=observedProcesses.filter(p=>host.matches(p.host) && p.gpus.some(g=>String(g)===String(lane.gpu)) &&
        Number.isFinite(p.end) && p.end>=range.start && (p.start ?? p.end)<=range.end);
      lanes.push({ ...lane, host, outside:observed });
    }
  }
  return lanes;
}
