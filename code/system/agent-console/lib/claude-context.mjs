import { replyOrigins, replyPreview } from './turn-reply.mjs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { RecentMap, regular } from './files.mjs';

const sessionId = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const validCount = n => Number.isSafeInteger(n) && n >= 0;
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;

function assistantUsage(event) {
  if (event?.type !== 'assistant' || event.message?.model==='<synthetic>') return null;
  const message = event.message || {}, usage = message.usage || {};
  const counts = [usage.input_tokens, usage.cache_creation_input_tokens ?? 0, usage.cache_read_input_tokens ?? 0];
  return {
    tokens: counts.every(validCount) ? counts.reduce((a, b) => a + b, 0) : null,
    model: typeof message.model === 'string' && /^[\w.:[\]-]{1,128}$/.test(message.model) ? message.model : null,
    at: timestamp(event.timestamp)
  };
}

// cwd only identifies an encoded folder under the local projects directory.
export async function sessionProject(projects, {cwd,id}) {
  if (!sessionId.test(id) || typeof cwd!=='string' || !path.win32.isAbsolute(cwd)) throw Error('세션 경로 확인 필요');
  const dir=path.join(projects,cwd.replace(/[:\\/]/g,'-'));
  if (!(await lstat(projects)).isDirectory() || !(await lstat(dir)).isDirectory()) throw Error('세션 경로 확인 필요');
  return dir;
}

function collectReply(state, event, at) {
  const content = event?.message?.content;
  if (event?.type === 'user' && !event.isCompactSummary && typeof event.turnOrigin === 'string') {
    if (Array.isArray(content) && content.some(part => part?.type === 'tool_result')) return;
    state.origin = event.turnOrigin;
    if (at && state.origin === 'human') state.humanAt = at;
  } else if (at && event?.type === 'assistant' && event.message?.model !== '<synthetic>' &&
      replyOrigins.has(state.origin) && Array.isArray(content)) {
    const last = content.findLast(part => part?.type === 'text' && typeof part.text === 'string' && part.text.trim());
    if (last) state.reply = {at, preview:replyPreview(last.text)};
  }
}

export function watchClaudeContext(projects) {
  const cache = new RecentMap(128);
  return async session => {
    try {
      const dir=await sessionProject(projects, session), name=path.join(dir,session.id+'.jsonl');
      const info=await regular(name), prev=cache.get(name);
      if (prev && prev.ino===info.ino && prev.size===info.size && prev.mtime===info.mtimeMs) return prev.usage;
      const append=prev && prev.ino===info.ino && info.size>prev.size;
      const state=append && prev.counts ? prev : {offset:0, counts:new Map(), total:0, usage:{}};
      // Scan completed parent records once, retaining only dashboard metadata and the byte boundary.
      const file=await open(name,'r');
      try {
        if (state.offset<info.size) {
          let carry=Buffer.alloc(0);
          for await (const chunk of file.createReadStream({start:state.offset,end:info.size-1,autoClose:false})) {
            const bytes=carry.length ? Buffer.concat([carry,chunk]) : chunk;
            let start=0;
            for (let end; (end=bytes.indexOf(10,start))>=0; start=end+1) {
              state.offset+=end-start+1;
              let event;
              try { event=JSON.parse(bytes.toString('utf8',start,end)); } catch { continue; }
              const at=timestamp(event?.timestamp);
              collectReply(state,event,at);
              if (at) state.usage={...state.usage,lastEvent:at};
              const usage=assistantUsage(event);
              if (!usage || usage.tokens==null) continue;
              const output=event.message.usage.output_tokens ?? 0;
              const count=usage.tokens-(event.message.usage.cache_read_input_tokens ?? 0)+(validCount(output)?output:0);
              const id=event.message.id || event.uuid || state.offset;
              state.total+=count-(state.counts.get(id) ?? 0);
              state.counts.set(id,count);
              state.usage={...usage,lastEvent:state.usage.lastEvent,totalTokens:state.total};
            }
            carry=bytes.subarray(start);
          }
        }
        if (state.humanAt) state.usage.humanAt=state.humanAt;
        if (state.reply) state.usage.reply=state.reply;
        if (append) state.usage={...state.usage,growthAt:info.mtime.toISOString()};
        Object.assign(state,{ino:info.ino,size:info.size,mtime:info.mtimeMs});
        // A later append must replay all IDs if the exact deduplication table was released.
        if(state.counts.size>4096)state.counts=null;
        cache.set(name,state);
        return state.usage;
      } finally { await file.close(); }
    } catch(e) { return e.code==='ENOENT'?{error:'기록 파일 없음',missing:true}:{error:'Context 기록 읽지 못함'}; }
  };
}
