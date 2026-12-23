import { elapsedSeconds, gpuLoad } from '../public/schedule.mjs';
import { regular, invalid, json } from './files.mjs';

const phases = ['queued', 'running', 'ended', 'done', 'failed', 'cancelled'];
function emptyExperiments() {
  return { missing: true, flags: [], experiments: [], watch: null, counts: Object.fromEntries(phases.map(k => [k, 0])),
    gpu_claims: [], observation: null, exceptions: {rules:[],errors:[]} };
}
export async function readExperiments(node, paths, run) {
  if (!paths.db) return {...emptyExperiments(),configured:false};
  try { await regular(paths.db); }
  catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return emptyExperiments();
  }
  const args = ['--import', new URL('./exp-readonly.mjs', import.meta.url).href, paths.exp, 'status', '--json'];
  const raw = json(await run(node, args, { env: { ...process.env, EXP_OPERATOR_DB: paths.db } }), 'exp status');
  const counts = { ended: 0, ...raw?.counts };
  if (!Array.isArray(raw?.experiments) || phases.some(k => !Number.isInteger(counts[k])) ||
      raw.experiments.some(r => !phases.includes(r?.status))) invalid('exp status 형식 확인 필요', JSON.stringify(raw));
  return { missing: false, flags:raw.flags ?? [], ...(raw.auto && {auto:raw.auto}), counts, experiments: raw.experiments, watch: raw.watch ?? null,
    gpu_claims:raw.gpu_claims ?? [], observation:raw.observation ?? null, exceptions:raw.exceptions ?? {rules:[],errors:[]} };
}

const normalized = value => String(value).trim().toLowerCase();
const gpuId = value => normalized(value).replace(/^gpu\s*(?=\d+$)/,'');
export function exceptionOf(rules,host,gpu,process,canonical=normalized) {
  const cmd=process?.cmd ?? process?.command;
  if (typeof cmd!=='string' || !cmd) return;
  return rules.find(r=>r.hosts.some(h=>canonical(h)===canonical(host)) &&
    (!r.gpus || r.gpus.some(id=>gpuId(id)===gpuId(gpu))) &&
    (r.user===undefined || r.user===process.user) && new RegExp(r.cmd).test(cmd));
}

export function hostKey(aliases) {
  const names=new Map(Object.entries(aliases).flatMap(([key,list])=>[key,...list].map(s=>[normalized(s),key])));
  return name=>names.get(normalized(name)) ?? normalized(name);
}

function hostProcesses(server, host, rules, canonical, exceptions) {
  if (!server.valid) return [];
  const byPid = new Map(), exempt = new Map();
  for (const gpu of server.gpus) {
    for (const p of gpu.processes) {
      const rule=exceptionOf(rules,server.name,gpu.index,p,canonical);
      if (rule) {
        const key=JSON.stringify([rule.name,p.pid]);
        if (!exempt.has(key)) {
          const start=server.observed*1000-elapsedSeconds(p.elapsed)*1000;
          exempt.set(key,{host:server.name,gpus:[],pid:p.pid,name:rule.name,owner:rule.owner,start:Number.isFinite(start)?start:null});
        }
        exempt.get(key).gpus.push(String(gpu.index));
        continue;
      }
      if (!byPid.has(p.pid)) byPid.set(p.pid, { host, pid: p.pid, user:p.user, name:p.name, memory:new Map(), gpus: [], resident: new Set(), devices: new Set(),
        began: server.observed * 1000 - elapsedSeconds(p.elapsed) * 1000 });
      const entry = byPid.get(p.pid);
      entry.gpus.push(gpu.index);
      entry.memory.set(gpu.index,p.memory);
      if(gpuLoad(gpu.util,[p])==='free')entry.resident.add(gpu.index);
      entry.devices.add(gpu.index);
      if (gpu.uuid) entry.devices.add(gpu.uuid);
    }
  }
  exceptions.push(...exempt.values());
  return [...byPid.values()];
}

export function reconcile(records, servers, aliases, now = Date.now(), rules=[]) {
  const canonical = hostKey(aliases);
  const observed = new Map(servers.map(s => [canonical(s.name), s]));
  const exceptions = [];
  const processes = servers.flatMap(s => hostProcesses(s, canonical(s.name),rules,canonical,exceptions));
  const running = records.filter(r => r.status === 'running');
  const cancelled = records.filter(r => r.status === 'cancelled' && r.host && r.pid);
  const matches = [], warnings = [], outside = [], residents = [], claimed = new Set();
  const exact = (r, p) => canonical(r.host) === p.host && String(r.pid) === p.pid;
  for (const r of cancelled) {
    const host = canonical(r.host), server = observed.get(host), ended = Date.parse(r.ended_at);
    if (!server?.valid || !(server.observed * 1000 >= ended)) continue;
    for (const p of processes.filter(p => exact(r, p))) {
      // etime has one-second precision. A newer process can reuse the PID.
      if (p.began > ended + 1000) continue;
      warnings.push({ id: r.id, host, gpu: p.gpus.join(', '), pid: r.pid, reason: '취소 기록 뒤에도 살아 있는 프로세스' });
      claimed.add(p);
    }
  }
  const inferred = new Map();
  for (const p of processes) {
    if (running.some(r => exact(r, p))) { claimed.add(p); continue; }
    if (claimed.has(p)) continue;
    const r = running.filter(r => canonical(r.host)===p.host && Date.parse(r.started_at)<=p.began+2000 &&
      r.gpu?.some(g=>p.devices.has(g) || p.devices.has(String(g).trim().replace(/^GPU\s*(?=\d+$)/i,''))))
      .sort((a,b)=>Date.parse(b.started_at)-Date.parse(a.started_at) || b.id-a.id)[0];
    if (r && p.began<=Math.min(now,observed.get(p.host).observed*1000)) {
      if (!inferred.has(r.id)) inferred.set(r.id, []);
      inferred.get(r.id).push(p.pid);
    } else {
      const server=observed.get(p.host);
      const small=p.gpus.filter(g=>p.resident.has(g));
      if(small.length)residents.push({host:p.host,gpus:small,pid:p.pid});
      const gpus=p.gpus.filter(g=>!p.resident.has(g));
      if(gpus.length && server.idle!==true)outside.push({host:p.host,gpus,pid:p.pid,user:p.user,name:p.name,memory:gpus.map(g=>p.memory.get(g)),
        start:Number.isFinite(p.began)?p.began:null,end:server.observed*1000});
    }
  }
  for (const r of running) {
    const host = canonical(r.host), server = observed.get(host);
    const row = { id: r.id, host, gpu: r.gpu?.join(', '), pid: r.pid };
    const direct = processes.find(p => exact(r, p)), guesses = inferred.get(r.id) || [];
    const observedAt = server?.observed * 1000;
    if (direct || guesses.length) {
      matches.push({ ...row, match: direct ? '정확' : '추정', inferred: guesses,
        observed: [...(direct ? [direct.pid] : []), ...guesses].join(', ') });
    } else if (!r.pid) {
      matches.push({ ...row, match: 'pid 없음' });
    } else if (!server?.valid || !(observedAt >= Date.parse(r.started_at))) {
      matches.push({ ...row, match: '확인 불가' });
    } else {
      matches.push({ ...row, match: '연결 없음' });
    }
  }
  return { matches, warnings, outside, residents, exceptions, unavailable: servers.filter(s => !s.valid).map(s => s.name) };
}

