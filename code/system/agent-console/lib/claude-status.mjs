import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { regular } from './files.mjs';

// Only a successful inventory can establish absence.
export function claudeLive(rows,id) {
  if (!rows || !id) return null;
  const hits=rows.filter(r=>r.id?.toLowerCase().startsWith(id.toLowerCase()));
  if (!hits.length) return rows.some(r=>r.readError) ? null : false;
  return hits.length===1 && !hits[0].statusError && !hits[0].readError ? true : null;
}

export function watchClaudeStatus(dir, list, interval=60000, now=Date.now) {
  let inventory=[], lastDiscovery=-Infinity, lastMissing=-Infinity, discoveryError, collection;
  async function discover() {
    lastDiscovery=now();
    try { inventory=await list(); discoveryError=null; }
    catch (e) { discoveryError=e; }
  }
  async function statuses() {
    let missing=false;
    const rows=await Promise.all(inventory.map(async session=>{
      if (session.readError) return session;
      if (!Number.isSafeInteger(session.pid) || session.pid<=0)
        return {...session,status:'확인 불가',statusError:'pid 확인 필요'};
      const file=path.join(dir,session.pid+'.json');
      try {
        await regular(file);
        const {status,statusUpdatedAt,name,sessionId}=JSON.parse(await readFile(file,'utf8'));
        if (sessionId!==session.id) {missing=true;return null;}
        const at=new Date(statusUpdatedAt ?? NaN);
        return {...session,status:status || '확인 불가',name:name || session.name,
          statusUpdatedAt:Number.isFinite(at.getTime())?at.toISOString():null};
      } catch (e) {
        if (e.code==='ENOENT') {missing=true;return null;}
        return {...session,status:'확인 불가',statusError:'세션 상태 파일 읽지 못함'};
      }
    }));
    return {rows:rows.filter(Boolean),missing};
  }
  async function collect(force) {
    const elapsed=now()-lastDiscovery;
    const period=typeof interval==='function'?interval():interval;
    const due=(period>0 && elapsed>=period) || (force && elapsed>=5000);
    if (due) await discover();
    if (discoveryError && !inventory.length) throw discoveryError;
    let result=await statuses();
    if (period>0 && result.missing && !due && now()-lastMissing>=60000 && elapsed>=5000) {
      lastMissing=now(); await discover(); result=await statuses();
    }
    if (discoveryError) result.rows.push({readError:'Claude 목록 갱신 실패',sample:discoveryError.message});
    return result.rows;
  }
  return (force=false)=>collection ??= collect(force).finally(()=>{collection=null;});
}
