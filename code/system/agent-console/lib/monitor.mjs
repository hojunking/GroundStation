import { readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { invalid, json, unreadable } from './files.mjs';

import { exceptionOf, hostKey } from './experiments.mjs';
import { elapsedSeconds, smallMemory, gpuState } from '../public/schedule.mjs';

function coversGap(server,gpu,gap) {
  if (!Number.isFinite(server.zeroSeconds) || server.zeroSeconds<gap) return false;
  if (!gpu.processes.length) return Number.isFinite(server.emptySeconds) && server.emptySeconds>=gap;
  return gap<=600 && gpu.processes.every(p=>smallMemory(p.memory) && elapsedSeconds(p.elapsed)>=gap);
}

// Require continuous observations on each device. A server-wide zero-utilization timer alone
// does not rule out a process holding a large allocation.
export function trackGpuIdle(file) {
  const history=new Map();
  if (file) {
    try {
      for (const [key,record] of Object.entries(JSON.parse(readFileSync(file,'utf8')))) {
        if (!Number.isFinite(record?.at) || !['free','busy','unknown'].includes(record.state)) continue;
        if (record.state==='free' && (!Number.isFinite(record.since) || record.since>record.at || typeof record.floor!=='boolean')) continue;
        history.set(key,record);
      }
    } catch { /* Missing or damaged history starts a new observation window. */ }
  }
  let dirty=false, lastWrite=-Infinity;
  let rules=[], canonical=hostKey({});
  const devices=new Set([...history.keys()].flatMap(key=>{
    try { const [name,,id]=JSON.parse(key); return [JSON.stringify([name,id])]; }
    catch { return []; }
  }));
  const track=(servers,now=Date.now())=>{
    for (const server of servers) for (const gpu of server.gpus) {
      const key=JSON.stringify([server.name,server.boot,gpu.uuid || gpu.index]);
      const at=server.observed, last=history.get(key);
      if (!Number.isFinite(at) || at>now/1000 || now/1000-at>120 || at<last?.at) continue;
      const device=JSON.stringify([server.name,gpu.uuid || gpu.index]);
      const exempt=rules.length && gpu.processes?.some(p=>exceptionOf(rules,server.name,gpu.index,p,canonical));
      const state=gpuState(server,gpu,now,exempt?[{host:server.name,gpus:[String(gpu.index)]}]:[]);
      const record={at,state};
      if (state==='free') {
        const gap=at-last?.at, recent=gap<=120;
        const continuous=last?.state==='free' && (recent ||
          (server.boot && coversGap(server,gpu,gap)));
        const changedBoot=!last && devices.has(device);
        const proven=changedBoot ? 0 : Math.min(server.zeroSeconds,server.emptySeconds);
        const candidate=Number.isFinite(proven) && proven>0 ? at-proven : at;
        record.since=continuous ? last.since : Math.max(candidate,last?.at ?? -Infinity);
        record.floor=continuous ? last.floor : !recent;
        gpu.freeSince=record.since;
        gpu.freeFloor=record.floor;
      }
      devices.add(device);
      if (!last || last.at!==at || last.state!==state || last.since!==record.since || last.floor!==record.floor) {
        history.set(key,record);
        dirty=true;
      }
    }
    // Let a returning device prove continuity before aging out absent devices.
    for (const [key,record] of history) if (now/1000-record.at>86400) {
      history.delete(key);
      dirty=true;
    }
    if (file && dirty && now-lastWrite>=30000) {
      const tmp=file+'.'+randomUUID()+'.tmp';
      lastWrite=now;
      try {
        writeFileSync(tmp,JSON.stringify(Object.fromEntries(history)),{flag:'wx'});
        renameSync(tmp,file);
        dirty=false;
      } catch {
        try { rmSync(tmp,{force:true}); } catch { /* Keep the in-memory history. */ }
      }
    }
    return servers;
  };
  track.setExceptions=(next,aliases)=>{
    rules=next;
    canonical=hostKey(aliases);
  };
  return track;
}

export async function getJson(base, route, fetcher = fetch) {
  const url = new URL(route, base);
  if (url.hostname !== '127.0.0.1' || url.protocol !== 'http:' || url.username || url.password) throw new Error('로컬 모니터 주소 확인 필요');
  const response = await fetcher(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(6500) });
  const body = await response.text();
  if (!response.ok) invalid(url.pathname + ' · HTTP ' + response.status, body);
  return json(body, url.pathname);
}

export function parseStatus(raw) {
  if (!Array.isArray(raw)) invalid('서버 목록 확인 필요', JSON.stringify(raw));
  return raw.map(s=>{
    try { return parseServer(s); }
    catch (error) {
      return {name:s?.name,online:null,valid:false,gpus:[],disks:[],...unreadable(error)};
    }
  });
}

function parseServer(s) {
  if (typeof s?.name!=='string' || !s.name || typeof s.online !== 'boolean' || !Array.isArray(s.gpus) || !Array.isArray(s.disks)) invalid('서버 상태 형식 확인 필요', s?.name || '서버 이름 없음');
  const valid = s.online && s.process_observation?.valid === true;
  return {
    name: s.name, online: s.online, error: s.error, valid, observed: s.gpu_updated_at,
    disk_at: s.resource_updated_at?.disk, disk_error: s.resource_errors?.disk,
    boot:s.process_observation?.boot_id, zeroSeconds:s.gpu_zero_seconds, emptySeconds:s.gpu_no_process_seconds,
    idle: s.gpu_idle, idle_for: s.gpu_idle_for_seconds,
    gpus: s.gpus.map(g => {
      if (g.index == null || !Array.isArray(g.processes)) invalid('GPU 프로세스 목록 확인 필요', s.name + ' / GPU ' + g.index);
      return { index: String(g.index), name: g.name, uuid: g.uuid, util: g.util, used: g.mem_used, total: g.mem_total, temp: g.temp,
        processes: g.processes.map(p => {
          if (!/^[1-9]\d*$/.test(p.pid)) invalid('GPU PID 확인 필요', s.name + ' / GPU ' + g.index);
          const row = { pid: String(p.pid), name: p.process_name, user: p.user, memory: p.used_memory, elapsed: p.etime };
          // Only server-side reconciliation needs the command. Keep it out of the snapshot JSON.
          return Object.defineProperty(row,'cmd',{value:p.cmd});
        }) };
    }),
    disks: s.disks.map(d => ({ device: d.device, mount: d.mount, used: d.used, size: d.size, percent: d.percent }))
  };
}
