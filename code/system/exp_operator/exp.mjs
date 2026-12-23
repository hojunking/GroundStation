import { appendFileSync, closeSync, existsSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants, uptime } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createConnection, createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const usage = 'node exp.mjs add|after|urgent|pid|finish|cancel|resume <input.json|-> | status [--json|--watch] | reconcile [--dry-run] | watch [--interval 60] [--log FILE]';
const queueHelp = 'README "큐가 띄운다" 참고.';
const [action, argument, ...extra] = process.argv.slice(2);
const states = ['queued', 'running', 'ended', 'done', 'failed', 'cancelled'];
const hostsFile = new URL('./hosts.json', import.meta.url);
const settings = JSON.parse(readFileSync(hostsFile, 'utf8'));
const disabledWarning = '자동 시작 꺼짐' + (settings.notify_role ? ' · 시스템팀(' + settings.notify_role + ')에 알림' : '');
function autoSettings() {
  const { auto_start: enabled = true, settle_minutes: settle = 10, quick_fail_minutes: quickFail = 2 } =
    JSON.parse(readFileSync(hostsFile, 'utf8'));
  if (typeof enabled !== 'boolean' || ![settle, quickFail].every(n => Number.isFinite(n) && n >= 0)) {
    throw Error('Invalid auto-start settings in hosts.json');
  }
  return { enabled, settle, quickFail };
}
const databasePath = resolve(process.env.EXP_OPERATOR_DB || fileURLToPath(new URL('./experiments.sqlite', import.meta.url)));
const iso = ms => new Date(ms).toISOString();
const minute = 60000, pidReuseGraceMinutes = 10, pidProbeMinutes = 5, pidIdleMinutes = 2, gpuIdleFlagMinutes = 60;
const startGraceMinutes = 60, overrunFactor = 2, unfinishedHours = 24, spawnGraceMinutes = 3;
const projectTeams = new Map(Object.entries(settings.project_teams ?? {}));

function canonicalHost(value) {
  const name = String(value).trim().toLowerCase();
  return Object.hasOwn(settings.aliases, name) ? settings.aliases[name] : name;
}

const gpuId = value => String(value).trim().toLowerCase().replace(/^gpu\s*(?=\d+$)/, '');
function deviceKey(host, gpu) {
  return JSON.stringify([canonicalHost(host), gpuId(gpu)]);
}

const patterns = new WeakMap();
function pattern(rule) {
  if (!patterns.has(rule)) patterns.set(rule, new RegExp(rule.cmd));
  return patterns.get(rule);
}

function readExceptions(entries = []) {
  const rules = [], errors = [];
  if (!Array.isArray(entries)) return {rules, errors:['exceptions는 배열이어야 함']};
  const names = values => Array.isArray(values) && values.length && values.every(v => typeof v === 'string' && v.trim());
  for (const [i, row] of entries.entries()) {
    try {
      if (!row || typeof row.name !== 'string' || !row.name.trim()) throw Error('name 확인');
      if (!names(row.hosts)) throw Error('hosts 확인');
      if (row.gpus !== undefined && !names(row.gpus)) throw Error('gpus 확인');
      if (row.user !== undefined && (typeof row.user !== 'string' || !row.user.trim())) throw Error('user 확인');
      if (typeof row.cmd !== 'string' || !row.cmd.trim()) throw Error('cmd 확인');
      if (!Number.isFinite(row.max_stage_minutes) || row.max_stage_minutes <= 0) throw Error('max_stage_minutes 확인');
      const rule = {name:row.name, owner:row.owner, hosts:row.hosts.map(canonicalHost),
        gpus:row.gpus?.map(gpuId), user:row.user, cmd:row.cmd, max_stage_minutes:row.max_stage_minutes};
      const repos = row.coexist_repos;
      if (repos !== undefined) {
        if (!names(repos) || repos.some(v => v !== v.trim() || /[\r\n\u2028\u2029]/.test(v)) ||
            new Set(repos).size !== repos.length) throw Error('coexist_repos 확인');
        rule.coexist_repos = repos;
      }
      pattern(rule);
      rules.push(rule);
    } catch (error) { errors.push('exceptions['+i+'] '+(row?.name ?? '')+' · '+error.message); }
  }
  return {rules, errors};
}
const exceptions = readExceptions(settings.exceptions);

export function exceptionOf(rules, host, gpu, process) {
  const cmd = process?.cmd ?? process?.command;
  if (typeof cmd !== 'string' || !cmd) return;
  return rules.find(rule => rule.hosts.some(h => canonicalHost(h) === canonicalHost(host)) &&
    (!rule.gpus || rule.gpus.some(id => gpuId(id) === gpuId(gpu))) &&
    (rule.user === undefined || rule.user === process.user) && pattern(rule).test(cmd));
}

function readDb(fn) {
  const db = new DatabaseSync(databasePath, { readOnly: true, timeout: 5000 });
  try {
    db.exec('BEGIN');
    return fn(db);
  } finally { db.close(); }
}

function transaction(fn, timeout=5000) {
  const db = new DatabaseSync(databasePath, { timeout });
  try {
    db.exec('CREATE TABLE IF NOT EXISTS experiments (id INTEGER PRIMARY KEY, data TEXT NOT NULL)');
    db.exec('BEGIN IMMEDIATE');
    db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, data TEXT)');
    db.exec(`CREATE TABLE IF NOT EXISTS auto_runners(id INTEGER PRIMARY KEY, owner TEXT NOT NULL, pid INTEGER, port INTEGER,
      started_at TEXT NOT NULL, last_seen_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS auto_holds(repo TEXT PRIMARY KEY, id INTEGER NOT NULL, at TEXT NOT NULL, exit_code INTEGER NOT NULL)`);
    const value = fn(db);
    db.exec('COMMIT');
    return value;
  } finally {
    db.close(); // SQLite rolls back an uncommitted transaction.
  }
}

function lookup(db, id) {
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('id must be a positive integer');
  const row = db.prepare('SELECT data FROM experiments WHERE id = ?').get(id);
  if (!row) throw new Error(`Unknown experiment ${id}`);
  return JSON.parse(row.data);
}

function storeRecord(db, record) {
  db.prepare('UPDATE experiments SET data = ? WHERE id = ?').run(JSON.stringify(record), record.id);
  return record;
}

function requiredText(input, key) {
  const value = input[key];
  if (typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value)) {
    throw new Error(`${key} must be a non-empty line`);
  }
  return value;
}

function expectedMinutes(value) {
  if (!Number.isFinite(value) || value <= 0 || value > 43200) {
    throw new Error('expected_minutes must be a number greater than 0 and at most 43200');
  }
  return value;
}

function devices(input, key) {
  const values = input[key];
  if (!Array.isArray(values) || !values.length ||
      values.some(device => typeof device !== 'string' || !device.trim())) {
    throw new Error(key + ' must contain one or more device identifiers');
  }
  return values;
}

function afterId(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('after must be a positive integer');
  return value;
}

function validateAfter(db, targetId, id) {
  const target = lookup(db, targetId);
  if (['failed', 'cancelled'].includes(target.status)) {
    throw new Error(`after 대상 #${targetId}은 ${target.status}로 끝나 시작할 수 없음 — 다른 대상을 고르거나 after 없이 등록`);
  }
  if (id === undefined) return; // A new record cannot already be an ancestor.
  const seen = new Set([id]);
  let ancestor = target;
  for (;;) {
    if (seen.has(ancestor.id)) throw new Error('after dependency cycle at #' + ancestor.id);
    if (ancestor.after == null) return;
    seen.add(ancestor.id);
    ancestor = lookup(db, ancestor.after);
  }
}

function queueStatuses(db) {
  return new Map(db.prepare("SELECT id, json_extract(data,'$.status') AS status FROM experiments").all()
    .map(row => [row.id, row.status]));
}

export function afterState(record, statusById) {
  if (record.status !== 'queued' || record.after == null) return null;
  switch (statusById.get(record.after)) {
    case 'queued': case 'running': return 'waiting';
    case 'ended': case 'done': return null;
    default: return 'blocked';
  }
}

function urgentReason(value) {
  const reason = typeof value === 'string' ? value.trim() : '';
  if (!reason || /[\r\n\u2028\u2029]/u.test(value) || Array.from(reason).length > 120) {
    throw Error('urgent must be a reason of 1–120 characters on one line (e.g. "priority review")');
  }
  return reason;
}

function prepareAdd(input) {
  const missing = ['target_host', 'target_gpu', 'expected_minutes', 'run'].filter(key => input[key] == null);
  if (missing.length) throw new Error('add 필수 값 누락 · ' + missing.join(', ') + '. ' + queueHelp);
  if (input.request_key !== undefined && (typeof input.request_key !== 'string' ||
      !input.request_key.length || Array.from(input.request_key).length > 200)) {
    throw Error('request_key must be a string of 1–200 characters');
  }
  if (input.cases !== undefined && (typeof input.cases !== 'string' || !input.cases.length ||
      Array.from(input.cases).length > 300 || input.cases.split(/\r\n|[\r\n]/).length > 3)) {
    throw Error('cases must be a string of 1–300 characters in at most 3 lines');
  }
  const run = runSpec(input.run);
  const launch = run.launch.join(' ');
  const conflict = exceptions.rules.find(rule => pattern(rule).test(launch));
  if (conflict) throw new CliError('예외 규칙('+conflict.name+')과 같은 명령은 큐에 올리지 않음', 2);
  run.cwd = resolve(run.cwd ?? '.');
  return {
    project: requiredText(input, 'project'),
    repo: requiredText(input, 'repo'),
    goal: requiredText(input, 'goal'),
    ...(input.cases !== undefined && { cases: input.cases }),
    ...(input.urgent !== undefined && { urgent: urgentReason(input.urgent) }),
    cmd: requiredText(input, 'cmd'),
    expected_minutes: expectedMinutes(input.expected_minutes),
    target_host: requiredText(input, 'target_host'),
    target_gpu: devices(input, 'target_gpu'),
    run,
    ...(input.after !== undefined && { after: afterId(input.after) }),
    ...(input.request_key !== undefined && { request_key:input.request_key }),
    ...(input.retry_of !== undefined && { retry_of: input.retry_of }),
  };
}

function update(db, action, input, at) {
  if (action === 'add') {
    if (input.request_key !== undefined) {
      const previous = db.prepare(`SELECT data FROM experiments
        WHERE json_extract(data,'$.repo')=? AND json_extract(data,'$.request_key')=? LIMIT 1`).get(input.repo,input.request_key);
      if (previous) return { ...JSON.parse(previous.data), duplicate:true };
    }
    const record = { ...input, status: 'queued', created_at: at };
    if (input.after !== undefined) validateAfter(db, input.after);
    if (input.retry_of !== undefined) {
      const parent = db.prepare('SELECT data FROM experiments WHERE id = ?').get(input.retry_of);
      if (!parent) throw new Error('retry_of must refer to an existing experiment');
      const previous = JSON.parse(parent.data);
      if (previous.repo !== record.repo || !states.slice(2).includes(previous.status)) {
        throw new Error('retry_of must refer to a finished experiment in the same repo');
      }
    }
    const { lastInsertRowid } = db.prepare('INSERT INTO experiments(data) VALUES (?)').run('{}');
    record.id = lastInsertRowid;
    return storeRecord(db, record);
  }

  const record = lookup(db, input.id);
  const previousStatus = record.status;
  if (action === 'after' && record.status === 'queued') {
    if (input.after === null) delete record.after;
    else {
      validateAfter(db, afterId(input.after), record.id);
      record.after = input.after;
    }
  } else if (action === 'urgent' && record.status === 'queued') {
    if (input.urgent === null) delete record.urgent;
    else record.urgent = urgentReason(input.urgent);
  } else if (action === 'pid' && record.status === 'running' && record.pid === undefined) {
    if (!Number.isSafeInteger(input.pid) || input.pid < 1) throw new Error('pid must be a positive integer');
    record.pid = input.pid;
  } else if ((action === 'finish' && ['running', 'ended'].includes(record.status)) ||
             (action === 'cancel' && ['queued', 'running'].includes(record.status))) {
    const status = action === 'cancel' ? 'cancelled' : input.status;
    if (action === 'finish' && !['done', 'failed'].includes(status)) {
      throw new Error('finish status must be done or failed');
    }
    const metrics = input.metrics === undefined ? {} : input.metrics;
    if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics) ||
        Object.values(metrics).some(value => !Number.isFinite(value))) {
      throw new Error('metrics must map names to finite numbers');
    }
    Object.assign(record, { status, ended_at: record.ended_at ?? at, result: requiredText(input, 'result'), metrics });
  } else {
    throw new Error(`Cannot apply ${action} to experiment ${record.id} in state ${record.status}`);
  }
  if (previousStatus !== 'ended') record.updated_at = at;
  return storeRecord(db, record);
}

export function queueBefore(a, b) {
  return !!a.urgent !== !!b.urgent ? !!a.urgent : a.id < b.id;
}

// Device priority is local. Only rows at the head of every requested device
// participate in their repository's start order.
function deviceHeads(records) {
  const heads = new Map();
  for (const r of records) for (const key of targetKeys(r)) {
    if (!heads.has(key) || queueBefore(r, heads.get(key))) heads.set(key, r);
  }
  return records.filter(r => targetKeys(r).every(key => heads.get(key) === r));
}

function orderLevel(rows) {
  const pending = new Map(rows.map(row => [row.record.id, row])), ordered = [];
  while (pending.size) {
    const heads = deviceHeads(Array.from(pending.values(), row => row.record));
    const first = heads.reduce((a,b) => a.id < b.id ? a : b);
    ordered.push(pending.get(first.id));
    pending.delete(first.id);
  }
  return ordered;
}

// Schedule running rows first, then eligible queued rows at each dependency level.
function forecastOrder(rows, statuses) {
  const children = new Map(), ready = [], blocked = [];
  for (const row of rows) {
    const {record} = row;
    const state = afterState(record, statuses);
    if (state === 'blocked') blocked.push(row);
    else if (state === 'waiting') {
      if (!children.has(record.after)) children.set(record.after, []);
      children.get(record.after).push(row);
    } else ready.push(row);
  }
  const queued = ready.filter(row => row.record.status !== 'running');
  const ordered = [...ready.filter(row => row.record.status === 'running'), ...orderLevel(queued)];
  // A waiting child of a blocked row uses its parent's stored ETA.
  let parents = [...ordered, ...blocked];
  while (parents.length) {
    const next = parents.flatMap(({record}) => children.get(record.id) ?? []);
    ordered.push(...orderLevel(next));
    parents = next;
  }
  return ordered;
}

function reschedule(db, changed, at, added = false, affected = [changed]) {
  const rows = db.prepare(`
    SELECT data FROM experiments WHERE json_extract(data, '$.status') IN ('running', 'queued')
    ORDER BY CASE json_extract(data, '$.status') WHEN 'running' THEN 0 ELSE 1 END, id
  `).all().map(({data}) => ({data, record: JSON.parse(data)}));
  const save = db.prepare('UPDATE experiments SET data = ? WHERE id = ?');
  const now = Date.parse(at);
  const gpuEnds = new Map(), repoEnds = new Map(), repoStarts = new Map();
  // A queue with no GPU targets keeps the original per-repository update contract.
  const repos = new Set(affected.map(r => r.repo));
  const gpuSchedule = affected.some(r => r.target_host) || rows.some(({record}) => record.target_host);
  let result = changed;
  const statuses = queueStatuses(db);
  const etas = new Map(rows.map(({record}) => [record.id, record.eta]));
  for (const {data, record} of forecastOrder(rows, statuses)) {
    const previousEta = record.eta;
    const running = record.status === 'running';
    const host = running ? record.host : record.target_host;
    const gpus = running ? record.gpu : record.target_gpu;
    const keys = (gpus || []).map(gpu => deviceKey(host, gpu));
    if (running) {
      if (record.expected_minutes != null) {
        record.eta = new Date(Date.parse(record.started_at) + record.expected_minutes * 60000).toISOString();
      }
    } else if (gpuSchedule || repos.has(record.repo)) {
      let start = Math.max(now, repoStarts.get(record.repo) ?? now);
      if (afterState(record, statuses) === 'waiting') {
        const parentEta = Date.parse(etas.get(record.after));
        if (Number.isFinite(parentEta)) start = Math.max(start, parentEta);
      }
      if (keys.length) {
        for (const key of keys) start = Math.max(start, gpuEnds.get(key) ?? now);
      } else {
        start = Math.max(start, repoEnds.get(record.repo) ?? now);
      }
      record.projected_start = new Date(start).toISOString();
      if (record.expected_minutes == null) delete record.eta;
      else record.eta = new Date(start + record.expected_minutes * 60000).toISOString();
    }
    if (!running) repoStarts.set(record.repo, Date.parse(record.projected_start));
    const end = Date.parse(record.eta);
    if (Number.isFinite(end)) {
      etas.set(record.id, record.eta);
      repoEnds.set(record.repo, Math.max(end, repoEnds.get(record.repo) ?? end));
      for (const key of keys) gpuEnds.set(key, Math.max(end, gpuEnds.get(key) ?? end));
    }
    if (added && record.id === changed.id) record.eta_initial = record.eta;
    if (previousEta !== record.eta) record.eta_updated_at = at;
    const next = JSON.stringify(record);
    if (next !== data) save.run(next, record.id);
    if (record.id === changed.id) result = record;
  }
  return result;
}

function targetKeys(record) {
  return (record.target_gpu ?? []).map(gpu => deviceKey(record.target_host, gpu));
}

export function trackingFlags(records, now, statuses = new Map(records.map(r => [r.id, r.status]))) {
  const byId = new Map(records.map(r => [r.id, r]));
  const flags = [];
  for (const r of records) {
    const idleStart = Date.parse(r.gpu_idle_since);
    if (r.status === 'running' && now > idleStart + gpuIdleFlagMinutes * minute) {
      const minutes = Math.floor((now-idleStart)/minute), probe = r.pid_probe;
      const time = probe && new Date(Date.parse(probe.at)+9*3600000).toISOString().slice(11,16);
      const state = {alive:'살아 있음', gone:'없음', error:'실패'}[probe?.result] ?? '안 함';
      const pid = r.pid == null ? 'pid 기록 없음' : 'pid 확인 '+state+(time ? ' ('+time+')' : '');
      const keys = new Set(r.gpu?.map(gpu => deviceKey(r.host, gpu)));
      const waiters = records.filter(w => w.status === 'queued' && w.run && targetKeys(w).some(key => keys.has(key)));
      const waiting = waiters.length ? ' · '+waiters.map(w => '#'+w.id).join(', ')+' 대기' : '';
      flags.push({kind:'gpu_idle', id:r.id, repo:r.repo, team:projectTeams.get(r.project) ?? r.project,
        since:iso(idleStart+gpuIdleFlagMinutes*minute), detail:'GPU가 '+Math.floor(minutes/60)+'시간 '+minutes%60+'분째 빔 · '+pid+waiting});
    }
    let kind, since, detail;
    if (r.status === 'queued') {
      const state = afterState(r, statuses);
      if (state === 'waiting') continue;
      if (state === 'blocked') {
        const target = byId.get(r.after);
        flags.push({kind:'after_blocked', id:r.id, repo:r.repo, team:projectTeams.get(r.project) ?? r.project,
          since:target?.ended_at ?? target?.updated_at ?? r.updated_at ?? r.created_at,
          detail:`앞 실험 #${r.after}이 ${target?.status ?? '없음'}로 끝나 시작하지 않음`});
        continue;
      }
      kind = 'overdue_start';
      since = Date.parse(r.eta_initial ?? r.eta) + startGraceMinutes * minute;
      detail = '등록 때 예상 종료보다 ' + startGraceMinutes + '분 넘게 대기';
    } else if (r.status === 'running' && r.expected_minutes > 0) {
      kind = 'overrun';
      since = Date.parse(r.started_at) + r.expected_minutes * overrunFactor * minute;
      detail = '예상 ' + r.expected_minutes + '분의 ' + overrunFactor + '배를 넘겨 실행 중';
    } else if (r.status === 'ended') {
      kind = 'unfinished';
      since = Date.parse(r.ended_at) + unfinishedHours * 60 * minute;
      detail = '종료 뒤 ' + unfinishedHours + '시간 넘게 성패 미기록';
    }
    if (now > since) flags.push({ kind, id:r.id, repo:r.repo, team:projectTeams.get(r.project) ?? r.project, since:iso(since), detail });
  }
  return flags;
}

function observationStatus(watch, snapshot, now) {
  const observed_at = watch?.last_ok_at ?? null, pass_at = watch?.last_pass_at ?? null;
  const interval_seconds = watch?.interval_seconds ?? null;
  const age = now - Date.parse(observed_at);
  const ok = watch?.monitor_ok === true && age >= 0 && age <= Math.max(120,2*interval_seconds)*1000;
  return {ok, observed_at, pass_at, interval_seconds, error:watch?.error ?? null,
    devices:snapshot && snapshot.at === observed_at ? snapshot.devices : []};
}

function gpuClaims(records, enabled, holds, devices, statuses) {
  const held = new Set(holds.map(row => row.repo));
  const claims = [];
  for (const row of records) {
    const queued = row.status === 'queued';
    if (queued ? !row.run || !enabled || held.has(row.repo) || afterState(row, statuses) : row.status !== 'running') continue;
    const host = canonicalHost(queued ? row.target_host : row.host);
    const seen = new Set();
    for (const target of (queued ? row.target_gpu : row.gpu) ?? []) {
      const key = gpuId(target);
      const known = /^\d+$/.test(key) ? key : devices.find(d => d.host === host && d.uuid && gpuId(d.uuid) === key)?.gpu;
      const gpu = known ?? target;
      if (seen.has(gpu)) continue;
      seen.add(gpu);
      claims.push({host,gpu,resolved:known !== undefined,id:row.id,status:row.status,
        since:queued ? row.created_at : row.started_at,repo:row.repo});
    }
  }
  return claims;
}

function matchingRules(host, gpu, name, minutes) {
  return exceptions.rules.filter(r => r.name === name && r.max_stage_minutes === minutes &&
    r.hosts.includes(host) && (!r.gpus || r.gpus.includes(gpu)));
}

function overstayFlags(records, claims, observation, timeline) {
  const flags = [];
  if (!observation.ok) return flags;
  const byId = new Map(records.map(r => [r.id,r]));
  for (const claim of claims) {
    if (claim.status !== 'queued' || !claim.resolved) continue;
    const device = observation.devices.find(d => d.host === claim.host && d.gpu === claim.gpu);
    if (device?.state !== 'exception') continue;
    const tail = timeline?.[deviceKey(claim.host,claim.gpu)]?.at(-1);
    const matches = matchingRules(claim.host, claim.gpu, device.exception, tail?.stage_minutes);
    const rule = matches[0];
    const observed = Date.parse(device.at);
    if (!rule || tail?.state !== 'exception' || tail.exception !== rule.name || tail.since > observed || tail.to < observed) continue;
    const matched = matches.length === 1 ? rule : matches.find(r => exceptions.rules[tail.rule_index] === r);
    if (matched?.coexist_repos?.includes(claim.repo)) continue;
    const from = Math.max(tail.since,Date.parse(claim.since));
    const threshold = from + rule.max_stage_minutes*minute;
    if (!(observed > threshold)) continue;
    const minutes = Math.floor((observed-from)/minute), {id,repo,host,gpu} = claim;
    const project = byId.get(id).project;
    flags.push({kind:'exception_overstay',id,repo,team:projectTeams.get(project) ?? project,since:iso(threshold),
      name:rule.name,minutes,detail:rule.name+'가 대기 요청 뒤 '+minutes+'분째 GPU 사용',host,gpu});
  }
  return flags;
}

async function showStatus(db, mode) {
  const records = db.prepare('SELECT data FROM experiments ORDER BY id').all().map(row => JSON.parse(row.data));
  const counts = Object.fromEntries(states.map(state => [state, 0]));
  for (const record of records) counts[record.status]++;
  if (mode === '--json') {
    const migrated = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='auto_holds'").get();
    const holds = migrated ? db.prepare('SELECT repo,id,at,exit_code FROM auto_holds ORDER BY repo').all() : [];
    const runners = new Map((migrated ? db.prepare('SELECT * FROM auto_runners').all() : []).map(r => [r.id, r]));
    const watch = watchState(db), enabled = autoSettings().enabled;
    const now = Date.now();
    const observation = observationStatus(watch,metaValue(db,'watch_devices'),now);
    const statuses = new Map(records.map(r => [r.id, r.status]));
    const gpu_claims = gpuClaims(records,enabled,holds,observation.devices,statuses);
    const flags = trackingFlags(records,now,statuses);
    if (exceptions.rules.length) flags.push(...overstayFlags(records,gpu_claims,observation,metaValue(db,'watch_timeline')));
    // Copy the database snapshot before probing sockets, so no read lock spans network I/O.
    await Promise.all(records.map(async record => {
      const state = afterState(record, statuses);
      if (state) {
        record.after_state = state;
        record.after_status = statuses.get(record.after) ?? null;
      }
      if (!record.run) {
        if (record.status === 'queued') record.run_missing = true;
        return;
      }
      const row = runners.get(record.id);
      const live = row && await ownsProcess(row);
      record.runner = live ? { pid: row.pid, started_at: row.started_at, last_seen_at: row.last_seen_at } : null;
      if (record.status === 'queued' && !live) record.runner_missing_since = row?.last_seen_at ?? record.created_at;
    }));
    const auto = { enabled, holds };
    if (!enabled) auto.warning = disabledWarning;
    console.log(JSON.stringify({ schema:1, counts, watch, auto, flags, experiments:records, gpu_claims, observation, exceptions }, null, 2));
    return;
  }
  if (mode === '--watch' && process.stdout.isTTY) console.clear();
  console.log(Object.entries(counts).map(([state, count]) => `${state}=${count}`).join('  '));
  console.table(records.map(record => ({
    ID: record.id, Project: record.project, Status: record.status, Goal: record.goal,
    Host: record.host ?? '', GPU: record.gpu?.join(', ') ?? '', PID: record.pid ?? '',
    Started: record.started_at ?? '', ETA: record.eta ?? '', Ended: record.ended_at ?? '',
    Log: record.log ?? '', Result: record.result ?? '',
    Metrics: Object.entries(record.metrics ?? {}).map(([key, value]) => `${key}=${value}`).join(', '),
  })));
}

function metaValue(db, key) {
  // Schema 1 databases from before watch have no meta table.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").get()) return null;
  const row = db.prepare('SELECT data FROM meta WHERE key=?').get(key);
  return row ? JSON.parse(row.data) : null;
}

const watchState = db => metaValue(db, 'watch');

function writeWatch(db, state) {
  db.prepare("INSERT OR REPLACE INTO meta(key,data) VALUES ('watch',?)").run(JSON.stringify(state));
}

// 8080 /api/events sorts its whole events table on each call (no index), so it may take seconds on a busy PC.
const eventsTimeoutMs = 20000;

async function monitor(route, timeoutMs = 6500) {
  const url = new URL(route, process.env.EXP_MONITOR_URL || 'http://127.0.0.1:8080');
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
      url.username || url.password) throw new Error('EXP_MONITOR_URL must be a local HTTP address');
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(url.pathname + ' HTTP ' + response.status);
  const rows = await response.json();
  if (!Array.isArray(rows)) throw new Error('Invalid monitor response for ' + url.pathname);
  return rows;
}

function timestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value * 1000;
  return typeof value === 'string' ? Date.parse(value) : NaN;
}

function elapsedMs(value) {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d{2})$/.exec(value ?? '');
  return match ? (((Number(match[1] || 0) * 24 + Number(match[2] || 0)) * 60 +
    Number(match[3])) * 60 + Number(match[4])) * 1000 : NaN;
}

function measurement(value) {
  return (typeof value === 'number' || (typeof value === 'string' && value.trim())) ? Number(value) : NaN;
}

const coexistFreeFraction = 0.6; // Require 60% free before sharing.
function hasCoexistMemory(gpu) {
  const total = measurement(gpu.mem_total), used = measurement(gpu.mem_used);
  return Number.isFinite(total) && total > 0 && used >= 0 && total - used >= Math.ceil(total * coexistFreeFraction);
}

function observe(servers, now) {
  const devices = new Map();
  for (const server of servers) {
    const at = timestamp(server?.gpu_updated_at);
    if (!server?.name || server.online !== true || server.process_observation?.valid === false ||
        !(at <= now && now - at <= settings.fresh_seconds * 1000) || !Array.isArray(server.gpus)) continue;
    for (const gpu of server.gpus) {
      if (gpu?.index == null || !Array.isArray(gpu.processes)) continue;
      const util = measurement(gpu.util);
      let exception = null, sameRule = true;
      const heavy = [];
      for (const p of gpu.processes) {
        const rule = exceptionOf(exceptions.rules,server.name,gpu.index,p);
        const memory = measurement(p?.used_memory);
        if (rule) exception ??= rule;
        else if (memory >= settings.busy_memory_mib) heavy.push(p);
        if (!rule || rule !== exception || memory < 0) sameRule = false;
      }
      const busy = heavy.length > 0 || (!exception && util > settings.busy_util_pct);
      const unknownMemory = gpu.processes.some(p => !Number.isFinite(measurement(p?.used_memory)));
      if (!busy && (!Number.isFinite(util) || unknownMemory)) continue;
      const key = deviceKey(server.name, gpu.index);
      const sample = { key, host:canonicalHost(server.name), gpu:gpuId(gpu.index), uuid:gpu.uuid ?? null,
        state:busy ? 'busy' : exception ? 'exception' : 'idle', exception:exception?.name ?? null,
        stageMinutes:exception?.max_stage_minutes,
        at, unknownMemory, processStarts: heavy.map(p => at - elapsedMs(p.etime)) };
      if (sample.state === 'exception') {
        if (matchingRules(sample.host, sample.gpu, sample.exception, sample.stageMinutes).length > 1)
          sample.ruleIndex = exceptions.rules.indexOf(exception);
        sample.repos = exception.coexist_repos;
        sample.coexist = !!sample.repos && sameRule && hasCoexistMemory(gpu);
      }
      devices.set(key, sample);
      if (gpu.uuid) devices.set(deviceKey(server.name, gpu.uuid), sample);
    }
  }
  return devices;
}

function exitHistory(events, now) {
  const intervals = new Map();
  for (const event of events) {
    if (event?.type !== 'process_exit_observed') continue;
    const start = timestamp(event.first_observed_at), end = timestamp(event.last_alive_at);
    if (!(start <= end && end <= now) || !Array.isArray(event.gpus)) continue;
    if (!(measurement(event.last_gpu_memory_mib) >= settings.busy_memory_mib ||
        Math.max(end - start, elapsedMs(event.last_observed_elapsed) || 0) >= minute)) continue;
    for (const gpu of event.gpus) {
      const index = String(gpu).split(':')[0];
      if (exceptionOf(exceptions.rules,event.server,index,event)) continue;
      const key = deviceKey(event.server,index);
      if (!intervals.has(key)) intervals.set(key, []);
      intervals.get(key).push([start, end]);
    }
  }
  return intervals;
}

function runningRecords(db) {
  return db.prepare("SELECT data FROM experiments WHERE json_extract(data,'$.status')='running' ORDER BY id")
    .all().map(row => JSON.parse(row.data)).filter(r => r.host && r.gpu?.length);
}

function recordObservations(timeline, devices, running, now, interval) {
  const maxGap = Math.max(3 * interval * 1000, 5 * minute);
  const starts = running.map(r => Date.parse(r.started_at));
  const cutoff = Math.max(now - 7 * 86400000, starts.length ? Math.min(...starts) : -Infinity);
  const keys = new Set(Object.keys(timeline));
  for (const sample of devices.values()) keys.add(sample.key);
  for (const r of running) for (const gpu of r.gpu) {
    const key = deviceKey(r.host, gpu);
    keys.add(devices.get(key)?.key ?? key);
  }
  let earliest = Infinity, gaps = 0;
  for (const key of keys) {
    const spans = timeline[key] ?? [];
    const last = spans.at(-1), sample = devices.get(key);
    const at = sample?.at ?? now;
    const state = sample?.state ?? 'unknown';
    const exception = state === 'exception' ? sample.exception : undefined;
    if (!last || at >= last.to) {
      if (last && (at - last.to > maxGap || state === 'unknown' || last.state === 'unknown')) {
        // Never carry a known state across a missed poll or a long observation gap.
        if (last.state === 'unknown') last.to = at;
        else spans.push({state:'unknown', from:last.to, to:at});
      }
      const tail = spans.at(-1);
      const same = tail?.state === state && tail.exception === exception &&
        (!exception || (tail.stage_minutes === sample.stageMinutes && tail.rule_index === sample.ruleIndex));
      const span = same ? tail : {state, from:at, to:at,
        ...(exception && {exception, since:at, stage_minutes:sample.stageMinutes, rule_index:sample.ruleIndex})};
      if (exception && (sample.repos || span.coexist_repos)) {
        // Keep occupancy continuous even when a start is denied.
        if (same && JSON.stringify(span.coexist_repos) !== JSON.stringify(sample.repos)) span.coexist_blocked_at = span.to;
        span.coexist_repos = sample.repos;
        if (!sample.coexist) span.coexist_blocked_at = at;
      }
      span.to = at;
      if (!same) spans.push(span);
    }
    // A queued claim may predate all currently running experiments.
    const cutoffFor = span => span.state === 'exception' ? now - 7 * 86400000 : cutoff;
    const retained = spans.filter(span => span.to >= cutoffFor(span));
    if (!retained.length) { delete timeline[key]; continue; }
    for (const span of retained) {
      span.from = Math.max(span.from, cutoffFor(span));
      if (span.state === 'unknown') gaps++;
      else earliest = Math.min(earliest, span.from);
    }
    timeline[key] = retained;
  }
  return { earliest_observed_at:Number.isFinite(earliest) ? iso(earliest) : null, unknown_intervals:gaps };
}

// Each heavy process belongs to the most recent running experiment that had
// already started on this device. Utilization alone cannot establish a handover.
function successorOnDevice(r, key, sample, running, devices) {
  if (sample.unknownMemory) return;
  const candidates = running.filter(other => other.gpu.some(gpu =>
    devices.get(deviceKey(other.host, gpu))?.key === key))
    .sort((a,b) => Date.parse(b.started_at) - Date.parse(a.started_at) || a.id - b.id);
  let first;
  for (const began of sample.processStarts) {
    if (!Number.isFinite(began)) return;
    if (began < Date.parse(r.started_at)) continue;
    const owner = candidates.find(other => Date.parse(other.started_at) <= began);
    // Equal start times do not prove the process was handed off by this experiment.
    if (!owner || Date.parse(owner.started_at) <= Date.parse(r.started_at)) return;
    if (!first || Date.parse(owner.started_at) < Date.parse(first.started_at)) first = owner;
  }
  return first;
}

function targetObservations(r, devices, timeline) {
  const targets = [];
  for (const gpu of r.gpu) {
    const sample = devices.get(deviceKey(r.host, gpu));
    if (!sample || sample.at < Date.parse(r.started_at)) return;
    const spans = timeline[sample.key], tail = spans?.at(-1);
    if (!tail || tail.to !== sample.at || tail.state !== sample.state) return;
    targets.push({gpu, sample, spans, tail});
  }
  return targets;
}

function idleWindow(r, devices, timeline, targets = targetObservations(r, devices, timeline)) {
  if (!targets?.length || targets.some(t => !['idle','exception'].includes(t.tail.state))) return null;
  const idleSince = Math.max(Date.parse(r.started_at), ...targets.map(({spans}) => {
    const last = spans.findLastIndex(s => s.state !== 'idle' && s.state !== 'exception');
    return spans[last+1].from;
  }));
  const idleUntil = Math.min(...targets.map(t => t.tail.to));
  return idleUntil >= idleSince ? {idleSince, idleUntil} : null;
}

function inferEnd(r, devices, events, timeline, running, now, pidProbe) {
  const start = Date.parse(r.started_at), pidExit = pidProbe?.result === 'gone';
  if (!(now >= start && (now > Date.parse(r.eta) || pidExit))) return;
  const targets = targetObservations(r, devices, timeline);
  if (!targets) return;
  const window = idleWindow(r, devices, timeline, targets);
  const idle = !!window, {idleSince, idleUntil} = window ?? {};
  if (idle) {
    if (!pidExit && (hasPid(r) || idleUntil - idleSince < settings.idle_minutes * minute)) return;
  } else {
    if (now <= Date.parse(r.eta)) return;
    for (const t of targets) {
      if (t.sample.state !== 'busy') return;
      t.next = successorOnDevice(r, t.sample.key, t.sample, running, devices);
      if (!t.next) return;
    }
  }

  let lastBusy = start, source = null;
  let exceptionSince = Infinity;
  const gaps = [], successors = new Set();
  function busyAt(at, origin) {
    if (at >= start && (at > lastBusy || at === lastBusy && (!source || origin === 'event'))) {
      lastBusy = at;
      source = origin;
    }
  }
  for (const {gpu, sample, spans, next} of targets) {
    const limit = idle ? idleSince : Date.parse(next.started_at);
    if (next) successors.add(next.id);
    for (const [from, to] of events.get(sample.key) ?? []) {
      if (idle ? to <= limit : from < limit) busyAt(Math.min(to, limit), 'event');
    }
    function gap(from, to) {
      from = Math.max(start, from);
      if (from < to) gaps.push({gpu, from:iso(from), to:iso(to)});
    }
    gap(start, spans[0].from);
    for (const span of spans) {
      if (idle && span.state === 'exception' && span.to >= idleSince && span.from <= idleUntil)
        exceptionSince = Math.min(exceptionSince,Math.max(span.from,idleSince));
      if (span.state === 'unknown') gap(span.from, span.to);
      if (span.state === 'busy' && (idle ? span.from <= limit : span.from < limit)) {
        busyAt(Math.min(span.to, limit), 'watch');
      }
    }
  }
  const endedAt = pidExit && r.pid_alive_at ? Math.max(lastBusy, Date.parse(r.pid_alive_at)) : lastBusy;
  return { id:r.id, ended_at:iso(endedAt), end_basis:pidExit ? 'pid-exit' : idle ? (source || Number.isFinite(exceptionSince) ? 'gpu-idle' : 'gpu-idle-from-start') : 'taken-over',
    end_evidence:{...(pidExit && {pid_probe:pidProbe, pid_alive_at:r.pid_alive_at ?? null}), idle_since:idle ? iso(idleSince) : null, idle_until:idle ? iso(idleUntil) : null,
      exception_since:Number.isFinite(exceptionSince) ? iso(exceptionSince) : null,
      last_busy_source:source, unobserved:gaps, taken_over_by:[...successors], eta:r.eta, detected_at:iso(now)} };
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

class CliError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

function logWatch(path, entry) {
  const line = JSON.stringify(entry);
  if (!path) { console.error(line); return; }
  mkdirSync(dirname(path), { recursive: true });
  const size = statSync(path, { throwIfNoEntry: false })?.size || 0;
  if (size && size + Buffer.byteLength(line) + 1 > 1024 * 1024) renameSync(path, path + '.1');
  appendFileSync(path, line + '\n');
}

// Probe outside the transaction. If the reservation changes afterwards, defer one pass.
async function probeRunningOwners() {
  const rows = readDb(db => {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='auto_runners' AND type='table'").get()) return [];
    return db.prepare(`SELECT e.id, r.owner, r.pid, r.port FROM experiments e
      LEFT JOIN auto_runners r ON e.id=r.id WHERE json_extract(e.data,'$.status')='running'
      AND (json_extract(e.data,'$.run.mode')='foreground' OR json_extract(e.data,'$.spawn_pending')=1)`).all();
  });
  return new Map(await Promise.all(rows.map(async row => [row.id, { ...row, live: await ownsProcess(row) }])));
}

function hasPid(r) {
  return Number.isSafeInteger(r.pid) && r.pid > 0;
}

function waitingDevices(db) {
  const rows = db.prepare("SELECT data FROM experiments WHERE json_extract(data,'$.status')='queued' AND json_extract(data,'$.run') IS NOT NULL").all();
  const keys = new Set();
  if (!rows.length) return keys;
  const statuses = queueStatuses(db);
  const held = new Set(db.prepare('SELECT repo FROM auto_holds').all().map(row => row.repo));
  for (const {data} of rows) {
    const waiter = JSON.parse(data);
    if (held.has(waiter.repo) || afterState(waiter, statuses)) continue;
    for (const key of targetKeys(waiter)) keys.add(key);
  }
  return keys;
}

function needsPidProbe(r, window, now, waiting) {
  if (!window || r.spawn_pending || !hasPid(r)) return false;
  const elapsed = r.pid_probe ? now - Date.parse(r.pid_probe.at) : Infinity;
  const waiter = r.gpu.some(gpu => waiting.has(deviceKey(r.host, gpu)));
  const idle = window.idleUntil - window.idleSince;
  // A lost foreground runner retains its previous fallback schedule.
  if (r.run?.mode === 'foreground' && !waiter) return idle >= settings.idle_minutes * minute && elapsed > 10 * minute;
  // An unknown sample restarts the idle window, not the retry clock.
  if (r.run?.mode !== 'foreground' && r.pid_probe?.result === 'error') return elapsed >= pidIdleMinutes * minute;
  return (waiter || idle >= pidIdleMinutes * minute) && elapsed >= pidProbeMinutes * minute;
}

async function probePid(r, now) {
  const result = {at:iso(now)}, host = canonicalHost(r.host);
  try {
    const prefix = process.env.EXP_PID_PROBE === undefined ? ['ssh','-T','-o','BatchMode=yes','-o','ConnectTimeout=12'] :
      JSON.parse(process.env.EXP_PID_PROBE);
    if (!Array.isArray(prefix) || !prefix.length || !prefix.every(v => typeof v === 'string') ||
        !prefix[0] || !/^[a-z0-9][a-z0-9.-]*$/i.test(host)) throw Error('Invalid PID probe arguments');
    return await new Promise(resolve => {
      execFile(prefix[0], [...prefix.slice(1),host,'ps','-o','etimes=','-p',String(r.pid)],
        {timeout:20000, windowsHide:true, shell:false, maxBuffer:65536}, (error, stdout, stderr) => {
          const value = stdout.trim();
          if (error?.code === 1 && !error.killed && !value) return resolve({...result,result:'gone'});
          if (!error && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) {
            const reused = Number(value)*1000 < now-Date.parse(r.started_at)-pidReuseGraceMinutes*minute;
            return resolve({...result,result:reused ? 'gone' : 'alive', ...(reused && {detail:'pid 재사용'})});
          }
          const reason = error?.killed ? 'timeout 20s' : error ? 'exit '+error.code : 'Invalid ps output';
          resolve({...result,result:'error',detail:[reason,stderr.trim()].filter(Boolean).join(' · ').slice(0,160)});
        });
    });
  } catch (e) { return {...result,result:'error',detail:e.message.slice(0,160)}; }
}

async function reconcilePass({ dry, watcher, interval, log }) {
  const [status, events] = await Promise.allSettled([monitor('/api/status'), monitor('/api/events?limit=200', eventsTimeoutMs)]);
  const error = status.status === 'rejected' ? status.reason.message : null;
  const eventsError = events.status === 'rejected' ? events.reason.message.slice(0,160) : null;
  const now = Date.now(), at = iso(now);
  const devices = observe(status.value ?? [], now), history = exitHistory(events.value ?? [], now);
  const canEnd = !error && !eventsError;
  const {pending, waiting} = !dry && canEnd ? readDb(db => {
    const running = runningRecords(db), timeline = metaValue(db,'watch_timeline') ?? {};
    recordObservations(timeline, devices, running, now, interval ?? watchState(db)?.interval_seconds ?? 60);
    const waiting = running.some(hasPid) ? waitingDevices(db) : new Set();
    return {waiting, pending:running.filter(r => needsPidProbe(r, idleWindow(r,devices,timeline), now, waiting))};
  }) : {pending:[]};
  const probes = canEnd ? await probeRunningOwners() : new Map();
  const targets = pending.filter(r => r.run?.mode !== 'foreground' || probes.get(r.id)?.live === false);
  const pidResults = new Map(await Promise.all(targets.map(async r => [r.id, {before:r, probe:await probePid(r,now)}])));
  // Read owners and history in the same SQLite snapshot that commits the pass.
  const {closed, count} = (dry ? readDb : transaction)(db => {
    const saved = watchState(db);
    if (watcher && (saved?.pid !== process.pid || saved.started_at !== watcher.started_at)) {
      throw new CliError('Another watcher owns this database', 5);
    }
    const running = runningRecords(db), timeline = metaValue(db, 'watch_timeline') ?? {};
    const summary = recordObservations(timeline, devices, running, now, interval ?? saved?.interval_seconds ?? 60);
    const candidates = running.map(r => {
      const window = idleWindow(r,devices,timeline);
      const since = window ? iso(window.idleSince) : undefined;
      const result = pidResults.get(r.id);
      const fresh = result && needsPidProbe(r,window,now,waiting) && result.before.pid === r.pid &&
        result.before.started_at === r.started_at && result.before.pid_probe?.at === r.pid_probe?.at;
      if (!dry && r.gpu_idle_since !== since) {
        if (since) r.gpu_idle_since = since;
        else delete r.gpu_idle_since;
        storeRecord(db,r);
      }
      if (!canEnd) return;
      if (r.run?.mode === 'foreground' || r.spawn_pending === true) {
        const probe = probes.get(r.id);
        if (!probe || probe.live) return;
        const lease = db.prepare('SELECT owner,pid,port FROM auto_runners WHERE id=?').get(r.id);
        if (['owner','pid','port'].some(key => probe[key] !== (lease?.[key] ?? null))) return;
        if (r.spawn_pending === true) {
          if (now - Date.parse(r.started_at) >= spawnGraceMinutes * minute &&
              r.gpu.every(gpu => devices.get(deviceKey(r.host,gpu))?.state === 'idle')) {
            return { id:r.id, status:'failed', ended_at:at, exit_code:6, end_basis:'runner-lost',
              result:'실행기가 시작 기록 뒤 자식을 띄우기 전에 멈춤' };
          }
          return;
        }
      }
      if (fresh) {
        // Older records kept the last successful check only in pid_probe.
        if (r.pid_probe?.result === 'alive') r.pid_alive_at ??= r.pid_probe.at;
        r.pid_probe = result.probe;
        if (r.pid_probe.result === 'alive') r.pid_alive_at = r.pid_probe.at;
        storeRecord(db,r);
      }
      return inferEnd(r, devices, history, timeline, running, now, fresh ? result.probe : undefined);
    }).filter(Boolean);
    if (dry) return {closed:candidates, count:running.length};
    db.prepare("INSERT OR REPLACE INTO meta(key,data) VALUES ('watch_timeline',?)").run(JSON.stringify(timeline));
    const closed = [];
    for (const end of candidates) {
      const record = lookup(db, end.id);
      Object.assign(record, { status:'ended', updated_at:at }, end);
      delete record.spawn_pending;
      storeRecord(db, record);
      closed.push(record);
    }
    if (closed.length) reschedule(db, closed[0], at, false, closed);
    if (watcher) {
      Object.assign(watcher, summary, { last_pass_at:at, last_ok_at:error ? watcher.last_ok_at : at,
        monitor_ok:!error, error, events_error:eventsError, events_ok_at:eventsError ? watcher.events_ok_at : at, closed:closed.length });
      writeWatch(db, watcher);
      if (!error) {
        const rows = Array.from(new Set(devices.values()), s => ({
          host:s.host, gpu:s.gpu, uuid:s.uuid, state:s.state, exception:s.exception, at:iso(s.at)
        }));
        db.prepare("INSERT OR REPLACE INTO meta(key,data) VALUES ('watch_devices',?)").run(JSON.stringify({at,devices:rows}));
      }
    }
    return {closed, count:running.length};
  });
  if (watcher) logWatch(log, { ...watcher, ids:closed.map(r => r.id) });
  else {
    if (error) throw new Error('Monitor unavailable (' + count + ' running): ' + error);
    if (eventsError) console.error(JSON.stringify({events_error:eventsError}));
    for (const record of closed) console.log(JSON.stringify(record));
  }
}

function seconds(value, defaultValue) {
  if (value === undefined) return defaultValue;
  if (!Number.isFinite(value) || value < 0 || value * 1000 > 2147483647) throw new Error('Invalid interval in seconds');
  return Math.max(10, value);
}

// The runner proves its random reservation over a loopback socket. A reused PID cannot answer the probe.
let runnerLog;
async function ownsProcess(row) {
  if(!row.pid || !row.port || !alive(row.pid))return false;
  return new Promise(resolve=>{
    const socket=createConnection({host:'127.0.0.1',port:row.port});
    let reply='';
    function done(ok){socket.destroy();resolve(ok);}
    socket.setTimeout(1000,()=>done(false));
    socket.on('error',()=>done(false));
    socket.on('data',chunk=>{reply+=chunk.toString('ascii');if(reply.length>36)done(false);});
    socket.on('end',()=>done(reply===row.owner));
    socket.on('close',()=>resolve(false));
  });
}

async function ensureRunners() {
  if (!autoSettings().enabled) return;
  const jobs = readDb(db => db.prepare(`
    SELECT e.id,r.owner,r.pid,r.port,r.started_at
    FROM experiments e LEFT JOIN auto_runners r ON r.id=e.id
    WHERE json_extract(e.data,'$.status')='queued' AND json_type(e.data,'$.run')='object'
    ORDER BY e.id`).all());

  await Promise.all(jobs.map(async row => {
    if (row.owner && !row.pid && Date.now() - Date.parse(row.started_at) < 30000) return;
    if (await ownsProcess(row)) return;
    const owner = randomUUID();
    const reserved = transaction(db => {
      const current = db.prepare('SELECT owner,pid,last_seen_at FROM auto_runners WHERE id=?').get(row.id);
      const record = lookup(db, row.id);
      if ((current?.owner ?? null) !== row.owner || (current?.pid ?? null) !== row.pid ||
          record.status !== 'queued' || !autoSettings().enabled) return false;
      // A spawn attempt is not a heartbeat. Preserve the absence interval until the child identifies itself.
      db.prepare(`INSERT OR REPLACE INTO auto_runners(id,owner,pid,port,started_at,last_seen_at)
        VALUES(?,?,NULL,NULL,?,?)`).run(row.id, owner, iso(Date.now()), current?.last_seen_at ?? record.created_at);
      return true;
    });
    if (!reserved) return;
    const args = [fileURLToPath(import.meta.url), '_runner', String(row.id), owner];
    const child = spawn(process.execPath, args, {
      detached: true, windowsHide: true, stdio: 'ignore', env: { ...process.env, EXP_OPERATOR_DB: databasePath }
    });
    child.on('error', error => console.error('Runner ' + row.id + ': ' + error.message));
    child.unref();
  }));
}

function runLog(id) {
  const dir = join(dirname(databasePath), 'runs'), file = join(dir, id + '.log');
  mkdirSync(dir, { recursive: true });
  let fd;
  try {
    fd = openSync(file, 'r+');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    fd = openSync(file, 'wx+');
  }
  const limit = 10 * 1024 * 1024;
  let offset = fstatSync(fd).size;
  return {
    write(bytes) {
      if (bytes.length > limit) bytes = bytes.subarray(bytes.length - limit);
      if (offset + bytes.length > limit) {
        ftruncateSync(fd, 0);
        offset = 0;
      }
      let written = 0;
      while (written < bytes.length) {
        const n = writeSync(fd, bytes, written, bytes.length - written, offset);
        written += n;
        offset += n;
      }
    },
    close() { closeSync(fd); }
  };
}

async function autoRunner(id,owner) {
  const source = new URL(import.meta.url), initial = statSync(source);
  const codeChanged = () => {
    const current = statSync(source,{throwIfNoEntry:false});
    return !current || current.mtimeMs !== initial.mtimeMs || current.size !== initial.size;
  };
  const endpoint=createServer(socket=>{socket.on('error',()=>{});socket.end(owner);});
  endpoint.listen(0,'127.0.0.1');await once(endpoint,'listening');
  let timer;
  try {
    const record=transaction(db=>{
      const r=lookup(db,id);
      if(r.status!=='queued' || !r.run)return;
      const at = iso(Date.now());
      const changed = db.prepare('UPDATE auto_runners SET pid=?,port=?,started_at=?,last_seen_at=? WHERE id=? AND owner=?')
        .run(process.pid, endpoint.address().port, at, at, id, owner);
      if(changed.changes)return r;
    });
    if(!record)return;
    runnerLog=runLog(id);
    timer=setInterval(()=>{
      try {transaction(db=>db.prepare('UPDATE auto_runners SET last_seen_at=? WHERE id=? AND owner=?').run(iso(Date.now()),id,owner),0);}
      catch(e){report({id,error:e.message});}
    },30000).unref();
    report({id,runner:'waiting'});
    return await launch({...record.run,id},owner,codeChanged);
  } catch(e) {
    report({id,error:e.message});return 1;
  } finally {
    clearInterval(timer);
    endpoint.close();
    transaction(db=>{
      if (lookup(db,id).status==='queued') {
        db.prepare("UPDATE auto_runners SET owner='',pid=NULL,port=NULL,last_seen_at=? WHERE id=? AND owner=?").run(iso(Date.now()),id,owner);
      } else db.prepare('DELETE FROM auto_runners WHERE id=? AND owner=?').run(id,owner);
    });
    runnerLog?.close();
  }
}

async function watch(args) {
  let interval = 60, log;
  for (let i = 0; i < args.length; i += 2) {
    const value = args[i + 1];
    if (!value || value.startsWith('--')) throw new Error(usage);
    if (args[i] === '--interval') interval = seconds(Number(value), 60);
    else if (args[i] === '--log') log = value;
    else throw new Error(usage);
  }
  const watcher = transaction(db => {
    const previous = watchState(db), now = Date.now();
    const lease = Math.max(3 * minute, 3 * (previous?.interval_seconds ?? 60) * 1000);
    if (previous && Date.parse(previous.started_at)>=now-(uptime()+2)*1000 && previous.pid !== process.pid && now - Date.parse(previous.last_pass_at) < lease && alive(previous.pid)) {
      throw new CliError('A watcher is already running (pid ' + previous.pid + ')', 5);
    }
    const state = { pid: process.pid, interval_seconds:interval, started_at: iso(now), last_pass_at: iso(now),
      events_ok_at: previous?.events_ok_at ?? null, last_ok_at: previous?.last_ok_at ?? null, monitor_ok: null, error: null, closed: 0 };
    writeWatch(db, state);
    return state;
  });
  for (;;) {
    await reconcilePass({ watcher, log, interval });
    try {await ensureRunners();} catch(e){logWatch(log,{at:iso(Date.now()),auto_error:e.message});}
    await delay(interval * 1000);
  }
}

export function queuePosition(db, id) {
  const record = lookup(db, id);
  if (record.status !== 'queued') return { record };
  if (!record.target_host || !record.target_gpu?.length) throw new Error('Runner needs target_host and target_gpu');
  const keys = targetKeys(record);
  const rows = db.prepare("SELECT data FROM experiments WHERE id != ? AND json_extract(data,'$.status') IN ('running','queued') ORDER BY id").all(id);
  const ahead = [], overlapping = [], eligible = [record];
  const statuses = queueStatuses(db);
  const state = afterState(record, statuses);
  const holds = new Set(db.prepare('SELECT repo FROM auto_holds').all().map(r => r.repo));
  for (const { data } of rows) {
    const other = JSON.parse(data), queued = other.status === 'queued';
    if (afterState(other, statuses)) continue;
    const host = queued ? other.target_host : other.host;
    const gpus = queued ? other.target_gpu : other.gpu;
    const shared = gpus?.some(gpu => keys.includes(deviceKey(host, gpu)));
    if (queued && other.run && other.repo !== record.repo && holds.has(other.repo)) continue;
    if (shared) overlapping.push(other);
    if (queued) {
      eligible.push(other);
      if (shared && queueBefore(other, record)) ahead.push(other.id);
    }
  }
  if (!ahead.length) {
    for (const head of deviceHeads(eligible)) {
      if (head.repo === record.repo && head.id < id) ahead.push(head.id);
    }
  }
  return { record, keys, ahead, overlapping, ...(state && {after:{id:record.after, state}}) };
}

function report(entry) {
  if(runnerLog)runnerLog.write(Buffer.from('exp: '+JSON.stringify(entry)+'\n'));
  else console.error(JSON.stringify(entry));
}

// Include busy or unavailable samples the watcher saw between two runner polls.
function lastInterruption(db, keys, repo) {
  const timeline = metaValue(db, 'watch_timeline');
  return Math.max(...keys.map(key => {
    const spans = timeline?.[key] ?? [];
    for (let i = spans.length - 1; i >= 0; i--) {
      const span = spans[i];
      if (span.state === 'idle') continue;
      if (span.state !== 'exception' || !span.coexist_repos?.includes(repo)) return span.to;
      if (span.coexist_blocked_at != null) return span.coexist_blocked_at;
    }
    return -Infinity;
  }));
}

// A running experiment keeps the original idle-only gate, including watcher samples.
function coexistRepo(position) {
  return position.overlapping.some(r => r.status === 'running') ? undefined : position.record.repo;
}

function startable(sample, repo) {
  return sample?.state === 'idle' || (sample?.coexist && sample.repos.includes(repo));
}

export function idleEvidence(previous, samples, interruption) {
  const times = samples.map(s => s.at), keys = samples.map(s => s.key);
  const from = Math.max(...times), to = Math.min(...times);
  if (interruption >= to) return null;
  const exception = samples.some(s => s.state === 'exception');
  const current = {from, first:to, to, keys, times, latest:times, exception, previous:null};
  if (!previous || interruption >= previous.first || keys.length !== previous.keys.length ||
      samples.some((s,i) => s.key !== previous.keys[i] || s.at < previous.latest[i] ||
        s.at - previous.times[i] > settings.fresh_seconds * 1000)) return current;
  if (times.some((at,i) => at === previous.times[i])) {
    // A partial refresh is not a second observation of every device.
    return {...previous, latest:times, exception:previous.exception || exception, coexist:previous.coexist || exception};
  }
  return {...current, from:previous.from, first:previous.first, previous:previous.to, coexist:previous.exception || exception};
}

export function autoGate(db, position, owner, evidence, now, options, interruption) {
  const { record, ahead, overlapping } = position;
  const lease = db.prepare('SELECT owner FROM auto_runners WHERE id=?').get(record.id);
  if (lease?.owner !== owner) throw new CliError('Runner reservation changed', 3);
  if (position.after || !options.enabled || ahead.length || db.prepare('SELECT 1 FROM auto_holds WHERE repo=?').get(record.repo)) return false;
  if (evidence?.previous == null || now - evidence.to > settings.fresh_seconds * 1000) return false;

  if ((interruption ?? lastInterruption(db, evidence.keys, coexistRepo(position))) >= (evidence.first ?? evidence.from)) return false;
  for (const r of overlapping) {
    if (r.status !== 'running') continue;
    if (evidence.coexist || hasPid(r)) return false;
    if (r.run?.mode === 'foreground') {
      const runner = db.prepare('SELECT pid FROM auto_runners WHERE id=?').get(r.id);
      if (runner?.pid && alive(runner.pid)) return false;
    }
    if (Date.parse(r.eta) > now && evidence.to - Math.max(evidence.from, Date.parse(r.started_at)) < options.settle * minute) return false;
  }
  return true;
}

async function waitForTurn(input, owner, codeChanged) {
  const { id } = input;
  const started = Date.now();
  const outcome = (code, reason) => ({ code, data: { id, reason, waited_seconds: Math.floor((Date.now() - started) / 1000) } });
  const initial = readDb(db => queuePosition(db, id));
  if (initial.record.status !== 'queued') return outcome(3, initial.record.status);
  let evidence = null, lastReport = started;
  for (;;) {
    if (codeChanged()) return {code:0, data:{id,runner:'code-changed'}};
    let gpuState, samples;
    try {
      const snapshot = await monitor('/api/status');
      const devices = observe(snapshot, Date.now());
      samples = initial.keys.map(key => devices.get(key));
      gpuState = samples.every(s => startable(s, initial.record.repo)) ? 'free' : samples.find(s => s && s.state !== 'idle')?.state ?? 'unknown';
    } catch {
      gpuState = 'unavailable';
    }
    const now = Date.now();
    const { record, ahead, after, allowed } = readDb(db => {
      const position = queuePosition(db, id);
      if (position.record.status === 'queued') {
        const repo = coexistRepo(position);
        const eligible = gpuState === 'free' && !position.ahead.length && !position.after &&
          (repo !== undefined || samples.every(s => s.state === 'idle'));
        const interruption = eligible && lastInterruption(db, samples.map(s => s.key), repo);
        evidence = eligible ? idleEvidence(evidence, samples, interruption) : null;
        position.allowed = autoGate(db, position, owner, evidence, now, autoSettings(), interruption);
      }
      return position;
    });
    if (record.status !== 'queued') return outcome(3, record.status);
    if (allowed) return { ...outcome(0, 'gpu-free'), evidence };
    if (now - lastReport >= 5 * minute) {
      report({ id, ahead, after, gpu: gpuState });
      lastReport = now;
    }
    await delay(30_000);
  }
}

function blocksQueuedDependents(db, record) {
  return record.status === 'failed' && db.prepare(`SELECT 1 FROM experiments
    WHERE json_extract(data,'$.status')='queued' AND json_extract(data,'$.after')=? LIMIT 1`).get(record.id);
}

function runUpdate(id, change, failure, timeout) {
  return transaction(db => {
    const record = lookup(db, id);
    const at = new Date().toISOString();
    if (failure && record.status !== 'cancelled' && Date.parse(at) - Date.parse(record.started_at) <= failure.minutes * minute) {
      db.prepare('INSERT OR IGNORE INTO auto_holds(repo,id,at,exit_code) VALUES(?,?,?,?)')
        .run(record.repo, id, at, failure.code);
    }
    if (!['running', 'ended'].includes(record.status)) return { skipped: record.status };
    const previousStatus = record.status;
    if (!change(record, at, db)) return {};
    if (previousStatus !== 'ended') record.updated_at = at;
    storeRecord(db, record);
    if (previousStatus !== 'ended' || blocksQueuedDependents(db, record)) reschedule(db, record, at);
    return { status: record.status };
  },timeout);
}

function runSpec(input) {
  if(!input || typeof input!=='object' || Array.isArray(input))throw Error('run must be an object');
  const {launch:argv,mode,cwd}=input;
  if (!Array.isArray(argv) || !argv.length || !argv[0] || argv.some(s => typeof s !== 'string' || s.includes('\0'))) {
    throw new Error('launch must be a non-empty argv array');
  }
  if (!['detach', 'foreground'].includes(mode)) throw new Error('mode must be detach or foreground');
  if (cwd !== undefined) requiredText(input, 'cwd');
  requiredText(input, 'log');
  return {mode,launch:argv,...(cwd!==undefined && {cwd}),log:input.log};
}

// Keep the owner's socket responsive while the watcher probes a pending launch.
async function markSpawned(id, at) {
  const deadline=performance.now()+30000;
  let remaining=30000, backoff=100;
  for (;;) {
    try {
      transaction(db=>db.prepare(`UPDATE experiments SET data=json_set(json_remove(data,'$.spawn_pending'),'$.spawned_at',?)
        WHERE id=? AND json_extract(data,'$.spawn_pending')=1`).run(at,id),0);
      return true;
    } catch(error) {
      const wait=Math.min(backoff,remaining,deadline-performance.now());
      if(wait<=0) {
        report({id,error:'spawned_at 기록 재시도 종료',detail:error.message});
        return false;
      }
      await delay(wait);
      remaining-=wait;
      backoff=Math.min(backoff*2,1000);
    }
  }
}

async function launch(input, owner, codeChanged) {
  const { id } = input, { launch: argv, mode, cwd } = runSpec(input);
  let quickFail;
  for (;;) {
    const ready = await waitForTurn(input, owner, codeChanged);
    report(ready.data);
    if (ready.code || ready.data.runner === 'code-changed') return ready.code;
    const started = transaction(db => {
      const position = queuePosition(db, id), { record } = position;
      if (record.status !== 'queued') throw new CliError('Experiment is ' + record.status, 3);
      const options = autoSettings();
      const now = Date.now();
      if (codeChanged()) return false;
      if (!autoGate(db, position, owner, ready.evidence, now, options)) return false;
      quickFail = options.quickFail;
      const at = iso(now);
      Object.assign(record, { status: 'running', started_at: at, updated_at: at, host: record.target_host,
        gpu: record.target_gpu, log: input.log, launch_mode: mode, spawn_pending:true });
      delete record.projected_start;
      storeRecord(db, record);
      reschedule(db, record, at);
      return true;
    });
    if (started) break;
  }
  report({ id, status: 'running', launch_mode: mode });

  let code, failure, spawnedAt, marked=false, payloadPid, pidDeferred=false;
  function captureLine(line) {
    if (payloadPid) return;
    const value = /^EXP_PID=([1-9]\d*)\r?$/.exec(line);
    if (!value || !Number.isSafeInteger(Number(value[1]))) return;
    payloadPid=Number(value[1]);
    try {
      runUpdate(id,r=>{
        if(r.pid!=null)return false;
        r.pid=payloadPid;
        return true;
      },null,0);
    } catch(error) {
      pidDeferred=true;
      report({id,error:'PID 기록을 종료 시 다시 시도',detail:error.message});
    }
  }

  let child;
  try {
    child = spawn(argv[0], argv.slice(1), { cwd, shell: false, windowsHide: true, stdio: ['ignore','pipe','pipe'] });
  } catch (e) { failure = e.message; }
  if (child) {
    child.on('error', e => { failure = e.message; });
    child.stderr.on('data', chunk => runnerLog.write(chunk));
    const closed = new Promise(resolve => child.once('close', (status, signal) => resolve(status ?? (128 + (constants.signals[signal] ?? 0)))));
    spawnedAt=child.pid ? iso(Date.now()) : null;
    const marking=spawnedAt && markSpawned(id,spawnedAt);
    // Forward the original bytes, including partial lines. Only buffer a possible short PID marker.
    let line = '';
    for await (const chunk of child.stdout) {
      runnerLog.write(chunk);
      if (payloadPid) continue;
      const pieces = chunk.toString('latin1').split('\n');
      for (let i = 0; i < pieces.length; i++) {
        if (line !== null) line = line.length + pieces[i].length <= 48 ? line + pieces[i] : null;
        if (i < pieces.length - 1) {
          if (line !== null) captureLine(line);
          line = '';
        }
      }
    }
    if (line) captureLine(line);
    code = await closed;
    marked=await marking;
  }
  const detached=!failure && mode==='detach' && code===0;
  if (detached && marked && !pidDeferred) return 0;
  const exitCode = failure ? 6 : code;
  const finish=(record, at) => {
    delete record.spawn_pending;
    if(spawnedAt) record.spawned_at ??= spawnedAt;
    if(pidDeferred) record.pid ??= payloadPid;
    if(detached) return true;
    if (failure || mode === 'detach') {
      Object.assign(record, { status: 'failed', ended_at: at, result: failure || '띄우기 실패 (exit ' + code + ')', metrics: {} });
    } else {
      Object.assign(record, { status: 'ended', ended_at: at, end_basis: 'launcher-exit', exit_code: code });
      // Preserve the watcher's observation if it closed this experiment first.
      record.end_evidence ??= { idle_since: null, history_from: null, detected_at: at };
    }
    if (exitCode !== 0) record.exit_code = exitCode;
    return true;
  };
  let result;
  for (;;) {
    try {
      result=runUpdate(id,finish,exitCode!==0 ? {code:exitCode,minutes:quickFail} : null,0);
      break;
    } catch(error) {
      // Keep the lease until a competing SQLite writer releases the exit record.
      if(![5,6].includes(error.errcode & 255)) throw error;
      await delay(250);
    }
  }
  if (detached) return 0;
  report({ id, ...result, ...(failure ? { error: failure } : { exit_code: code }) });
  return failure || mode === 'detach' ? 6 : code;
}

async function main() {
  if (!action || action === '--help') { console.log(usage); return; }
  if (['wait', 'start', 'run'].includes(action)) {
    throw new CliError(`${action} 명령은 닫혔다. add에 run을 넣어 등록하면 큐가 띄운다. ${queueHelp}`, 2);
  }
  if (action === 'eta') throw new Error('eta is computed by the queue; send expected_minutes with add');
  if(action==='_runner'){
    if(!/^[1-9]\d*$/.test(argument) || extra.length!==1 || !/^[a-f0-9-]{36}$/.test(extra[0]))throw Error(usage);
    process.exitCode=(await autoRunner(Number(argument),extra[0]))??0;return;
  }
  if (action === 'watch') return watch(process.argv.slice(3));
  if (action === 'reconcile') {
    if (extra.length || (argument && argument !== '--dry-run')) throw new Error(usage);
    if (!argument && !existsSync(databasePath)) transaction(() => {});
    return reconcilePass({ dry: argument === '--dry-run' });
  }
  if (extra.length) throw new Error(usage);
  if (action === 'status') {
    if (![undefined, '--json', '--watch'].includes(argument)) throw new Error(usage);
    if (!existsSync(databasePath)) transaction(() => {});
    const display = () => readDb(db => showStatus(db, argument));
    await display();
    if (argument === '--watch') setInterval(display, 3000);
    return;
  }
  if (!['add', 'after', 'urgent', 'pid', 'finish', 'cancel', 'resume'].includes(action) || !argument) throw new Error(usage);
  const input = JSON.parse(readFileSync(argument === '-' ? 0 : argument, 'utf8').replace(/^\uFEFF/, ''));
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Input must be a JSON object');
  if(action==='resume') {
    const repo=requiredText(input,'repo');
    const removed=transaction(db=>db.prepare('DELETE FROM auto_holds WHERE repo=?').run(repo).changes);
    console.log(JSON.stringify({repo,resumed:!!removed}));
  } else {
    const fields = action === 'add' ? prepareAdd(input) : input;
    const warnDisabled = action === 'add' && !autoSettings().enabled;
    const record = transaction(db => {
      const at = new Date().toISOString();
      const record = update(db, action, fields, at);
      if (record.duplicate || (action === 'finish' && record.end_basis && !blocksQueuedDependents(db, record))) return record;
      return reschedule(db, record, at, action === 'add');
    });
    if (warnDisabled) record.warning = disabledWarning;
    console.log(JSON.stringify(record));
  }
}

// Early Node 24 releases lack import.meta.main and run this file as a CLI.
if (import.meta.main !== false) {
  try { await main(); }
  catch (error) {
    console.error(error.message);
    process.exitCode = error instanceof CliError ? error.code : 1;
  }
}
