import { replyPreview } from './turn-reply.mjs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import {fileURLToPath} from 'node:url';
import {namedFiles,outputLines,outputRuns,outputShots,verifyDefaults,watchTaskBudgets} from './verify-count.mjs';
import { entries, invalid, regular, RecentMap } from './files.mjs';

const uuid = '[a-f\\d]{8}(?:-[a-f\\d]{4}){3}-[a-f\\d]{12}';
const rollout = new RegExp('^rollout-.*-(' + uuid + ')\\.jsonl(\\.zst)?$', 'i');

export function parseIndex(text) {
  const names = new Map();
  for (const line of text.split(/\r?\n/).filter(Boolean)) {
    let row;
    try { row = JSON.parse(line); } catch { invalid('세션 색인 JSONL 확인 필요', line); }
    if (!row.id || typeof row.thread_name !== 'string') invalid('색인 id / thread_name 확인 필요', line);
    names.set(row.id.toLowerCase(), row.thread_name);
  }
  return names;
}

// A resumed thread can have both files. Prefer JSONL regardless of directory order or mtime.
function addRollout(files,dir,entry,archived=false) {
  const match=entry.isFile() && rollout.exec(entry.name);
  if(!match)return;
  const id=match[1].toLowerCase(),compressed=!!match[2];
  if(compressed && files.has(id) && !files.get(id).compressed)return;
  files.set(id,{id,path:join(dir,entry.name),compressed,archived});
}

// Enumerate only date directories. Never open a rollout to identify its thread.
async function activeFiles(root) {
  const results = new Map();
  async function visit(dir, depth) {
    const pattern = depth === 0 ? /^\d{4}$/ : /^\d{2}$/;
    for (const entry of await entries(dir)) {
      if (depth < 3) {
        if (entry.isDirectory() && pattern.test(entry.name)) await visit(join(dir, entry.name), depth + 1);
        continue;
      }
      addRollout(results,dir,entry);
    }
  }
  await visit(root, 0);
  return results;
}

function functionCommand(args) {
  if (typeof args==='string') {
    try {args=JSON.parse(args);} catch {return '';}
  }
  const command=args?.cmd ?? args?.command;
  return Array.isArray(command)?command.join(' '):typeof command==='string'?command:'';
}

function countVerification(state,event,keepTurns) {
  const p=event.payload;
  if (!p) return;
  if (event.type==='event_msg' && p.type==='task_started') {
    state.turns.push({at:event.timestamp,task:null,runs:[],capture:0,failRuns:0,repeat:0});
    if (state.turns.length>keepTurns) state.turns.shift();
    state.counting={firstMessage:true,files:new Map()};
    return;
  }
  const counting=state.counting;
  if (!counting) return;
  const turn=state.turns.at(-1);
  // Queued messages arrive only as a user response_item without a user_message event.
  // Injected <environment_context> items come first and are skipped.
  const userText=event.type==='event_msg' && p.type==='user_message'?(typeof p.message==='string'?p.message:''):
    event.type==='response_item' && p.type==='message' && p.role==='user'?
      (Array.isArray(p.content)?p.content.map(part=>part?.text ?? '').join('\n'):''):null;
  if (userText!==null) {
    if (counting.firstMessage && !userText.trimStart().startsWith('<')) {
      counting.firstMessage=false;
      turn.task=userText.match(/tasks[\\/]+(\d{2,3})-[\w-]+\.md/)?.[1] ?? null;
    }
    return;
  }
  if (event.type==='event_msg') {
    if (p.type==='task_complete' || p.type==='turn_aborted') {
      turn.endedAt=event.timestamp;turn.turnMax=state.maxTests;state.lastFinished=turn;state.counting=null;
    }
  } else if (event.type==='response_item') {
    if (p.type==='custom_tool_call_output' || p.type==='function_call_output') {
      const text=outputLines(p.output);
      for (const {tests,failed} of outputRuns(text)) {
        turn.runs.push(tests);
        state.maxTests=Math.max(state.maxTests,tests);
        if (failed) turn.failRuns++;
      }
      turn.capture+=outputShots(text);
    } else if (p.type==='custom_tool_call' || p.type==='function_call') {
      const input=p.type==='custom_tool_call'?String(p.input ?? ''):functionCommand(p.arguments);
      for (const f of namedFiles(input)) {
        const n=(counting.files.get(f) ?? 0)+1;
        counting.files.set(f,n);if (n===4) turn.repeat++;
      }
    }
  }
}

function consumeLine(state, line, keepTurns) {
  if (!line.trim()) return;
  let event;
  // Only retain metadata used by the dashboard.
  try { event = JSON.parse(line); } catch { invalid('rollout JSONL 해석 실패', '완결된 이벤트 행의 JSON 형식 오류'); }
  if (!Number.isFinite(Date.parse(event.timestamp))) invalid('rollout 이벤트 시각 확인 필요', 'timestamp 누락 또는 형식 오류');
  state.last = event.timestamp;
  countVerification(state,event,keepTurns);
  if (event.type === 'session_meta') {
    state.source = typeof event.payload?.source==='string' ? event.payload.source : null;
    state.cwd = event.payload?.cwd;
    state.opened = event.payload?.timestamp || event.timestamp;
  }
  if (event.type==='turn_context' && typeof event.payload?.model==='string' && /^[\w.:[\]-]{1,128}$/.test(event.payload.model))
    state.model=event.payload.model;
  if (event.type !== 'event_msg') return;
  if (event.payload?.type === 'token_count' && event.payload.info) {
    const info = event.payload.info, total = info.total_token_usage;
    if ([total?.input_tokens,total?.cached_input_tokens,total?.output_tokens].every(v=>Number.isSafeInteger(v) && v>=0)
        && total.cached_input_tokens<=total.input_tokens) {
      state.totalTokens = total.input_tokens-total.cached_input_tokens+total.output_tokens;
    }
    const tokens = info.last_token_usage?.input_tokens, window = info.model_context_window;
    state.context = { tokens: Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : null,
      window: Number.isSafeInteger(window) && window > 0 ? window : null, at: event.timestamp };
  }
  const type=event.payload?.type;
  if (type==='task_started') {
    state.starts++; state.activity='busy'; state.lastStartedAt=event.timestamp;
    state.trigger=event.payload.turn_attribution?.turn_trigger ?? null;
    if (state.trigger==='composer') state.humanAt=event.timestamp;
  } else if (type==='task_complete') {
    state.completes++; state.activity='idle';
    if (state.trigger==='composer' && typeof event.payload.last_agent_message==='string')
      state.reply={at:event.timestamp,preview:replyPreview(event.payload.last_agent_message)};
    state.trigger=null;
  }
  else if (type==='turn_aborted') {state.activity='aborted'; state.trigger=null;}
  else return;
  state.statusUpdatedAt=event.timestamp;
}

export class RolloutTail {
  constructor(keepTurns=verifyDefaults.keepTurns) {this.keepTurns=keepTurns;}
  async read(path) {
    const info = await regular(path);
    const previous = this.state;
    const reuse = previous && this.path === path && previous.ino === info.ino && previous.offset <= info.size &&
      (previous.offset !== info.size || previous.mtime === info.mtimeMs);
    const state = reuse ? { ...previous } : { starts: 0, completes: 0, last: null, offset: 0, carry: Buffer.alloc(0), turns:[], maxTests:0 };
    if (state.offset < info.size) {
      // Commit counters and the cursor together, even if a later line in the chunk is malformed.
      if (reuse) {
        state.turns=state.turns.slice();
        if (state.counting) {
          const active=state.turns.at(-1);
          state.turns[state.turns.length-1]={...active,runs:active.runs.slice()};
          state.counting={...state.counting,files:new Map(state.counting.files)};
        }
      }
      const file = await open(path, 'r');
      try {
        const stream = file.createReadStream({ start: state.offset, end: info.size - 1, autoClose: false });
        for await (const chunk of stream) {
          const bytes = state.carry.length ? Buffer.concat([state.carry, chunk]) : chunk;
          let start = 0;
          for (let end; (end = bytes.indexOf(10, start)) >= 0; start = end + 1) {
            consumeLine(state, bytes.toString('utf8', start, end),this.keepTurns);
          }
          state.carry = bytes.subarray(start);
          state.offset += chunk.length;
        }
      } finally { await file.close(); }
    }
    Object.assign(state, { ino: info.ino, mtime: info.mtimeMs });
    this.state = state;
    this.path = path;
    const snapshotTurn=({runs,turnMax=state.maxTests,...turn})=>{
      const full=runs.filter(n=>n>=turnMax/2).length;
      return {...turn,full,named:runs.length-full};
    };
    const verify={turns:state.turns.map(snapshotTurn)};
    // A short retention window can evict the last finished turn while its successor is running.
    if (state.lastFinished && !state.turns.some(t=>t.endedAt)) verify.lastFinished=snapshotTurn(state.lastFinished);
    return { verify,activity: state.activity || '모름', statusUpdatedAt:state.statusUpdatedAt, lastStartedAt:state.lastStartedAt, source:state.source,
      ...(state.model && {model:state.model}),
      ...(state.humanAt && {humanAt:state.humanAt}), ...(state.reply && {reply:state.reply}),
      started: state.starts, completed: state.completes, last_event: state.last,
      ...(state.totalTokens != null && { totalTokens:state.totalTokens }), ...(state.context && { context: state.context }), ...(state.opened && { opened: state.opened, cwd: state.cwd }) };
  }
}

// Imported Claude transcripts are identified solely by the first task_started turn.
function watchFirstTurn() {
  const cache = new RecentMap(512);
  return async (path, info) => {
    const last = cache.get(path);
    const same = last && last.ino === info.ino && (last.size < info.size ||
      (last.size === info.size && last.mtime === info.mtimeMs));
    if (same && (last.found || last.size === info.size)) return last.imported;
    let offset = same ? last.offset : 0, found = false, imported = false;
    if (offset < info.size) {
      const file = await open(path, 'r');
      try {
        // Resume at the last complete line if the first turn had not yet been written.
        let carry = Buffer.alloc(0);
        const stream = file.createReadStream({ start:offset, end:info.size-1, autoClose:false });
        scan: for await (const chunk of stream) {
          const bytes = carry.length ? Buffer.concat([carry,chunk]) : chunk;
          let begin=0;
          for (let end; (end=bytes.indexOf(10,begin))>=0; begin=end+1) {
            const line=bytes.subarray(begin,end);
            offset+=end-begin+1;
            if (!line.includes('"task_started"')) continue;
            try {
              const event=JSON.parse(line);
              if (event.type!=='event_msg' || event.payload?.type!=='task_started') continue;
              imported=String(event.payload.turn_id ?? '').startsWith('external-import');
              found=true; break scan;
            } catch { /* The full rollout reader reports malformed events separately. */ }
          }
          carry=bytes.subarray(begin);
        }
        if (!found && carry.includes('"task_started"')) {
          try {
            const event=JSON.parse(carry);
            found=event.type==='event_msg' && event.payload?.type==='task_started';
            imported=found && String(event.payload.turn_id ?? '').startsWith('external-import');
          } catch { /* A partial final line is retried after the file grows. */ }
        }
      } finally { await file.close(); }
    }
    cache.set(path,{ino:info.ino,mtime:info.mtimeMs,size:info.size,offset,found,imported});
    return imported;
  };
}

export function watchThreads(root, archived, now=Date.now, {keepTurns=verifyDefaults.keepTurns,
  tasksDir=fileURLToPath(new URL('../tasks/',import.meta.url))}={}) {
  const readBudgets=watchTaskBudgets(tasksDir);
  const isImport=watchFirstTurn();
  const tails = new Map();
  return async function watch(threads) {
    const files = await activeFiles(root);
    const archive = archived ? await entries(archived).catch(e=>{if(e.code==='ENOENT')return [];throw e;}) : [];
    for (const entry of archive) addRollout(files,archived,entry,true);
    const rows=[], registered=new Map();
    for (const row of threads) {
      let hits=[...files.keys()].filter(id=>id.startsWith(row.id));
      if (hits.length>1) {
        const candidates=[];
        for (const id of hits) {
          const {path,compressed}=files.get(id);
          // Retain unreadable candidates so a read error cannot resolve an ambiguous prefix.
          const imported=!compressed && await regular(path).then(info=>isImport(path,info)).catch(()=>false);
          if (imported) rows.push({id,externalImport:true});
          else candidates.push(id);
        }
        if (!candidates.length) continue;
        hits=candidates;
      }
      if (hits.length===1) registered.set(hits[0],row);
      else rows.push({...row,missing:hits.length===0,error:hits.length?'UUID 접두사가 겹칩니다.':'rollout 파일 없음'});
    }
    const cutoff=now()-86400000, retained=new Set();
    // Iterate serially so initial reads cannot open every large rollout at once.
    for (const file of files.values()) {
      const row=registered.get(file.id);
      if(file.compressed && !row && !file.archived)continue;
      try {
        const info=await regular(file.path);
        if (!row && !file.archived && info.mtimeMs<cutoff) continue;
        if (!file.compressed && await isImport(file.path,info)) {
          // A registered import must also suppress its roster placeholder.
          if (row) rows.push({id:file.id,externalImport:true});
          continue;
        }
        if (file.archived) {
          rows.push({...row,id:file.id,archived:true,activity:'보관됨',error:null});
          continue;
        }
        if (file.compressed) {
          const at=info.mtime.toISOString();
          rows.push({...row,id:file.id,archived:false,live:false,compressed:true,activity:'idle',
            last_event:at,statusUpdatedAt:at,error:null});
          continue;
        }
        if (!tails.has(file.id)) tails.set(file.id,new RolloutTail(keepTurns));
        retained.add(file.id);
        const activity=await tails.get(file.id).read(file.path);
        const live=activity.source==='vscode' && Date.parse(activity.last_event)>=cutoff;
        if (row || live) rows.push({...row,...activity,id:file.id,archived:false,live,error:null});
      } catch (e) {
        if (row || e.code!=='ENOENT') rows.push({...row,id:file.id,archived:false,error:e.message});
      }
    }
    for (const id of tails.keys()) if (!retained.has(id)) tails.delete(id);
    const turns=rows.flatMap(r=>r.verify?r.verify.turns.concat(r.verify.lastFinished ?? []):[]);
    const budgets=await readBudgets(new Set(turns.map(t=>t.task).filter(Boolean)));
    for (const turn of turns) turn.budget=budgets.get(turn.task) ?? null;
    return rows;
  };
}
