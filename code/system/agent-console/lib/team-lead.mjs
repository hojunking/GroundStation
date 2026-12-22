import { clean, invalid, table, unreadable } from './files.mjs';

export function parseLead(text, modified,code) {
  const following = text.replace(/\r/g, '').split(/^## (?:(?:지금|현재) 상태[^\n]*|지금[ \t]*)\n/m)[1];
  if (following == null) invalid(code+' lead 상태 요약을 찾을 수 없습니다.', text.split('\n')[0]);
  const section = following.split(/^## /m)[0];
  const lines = section.split('\n');
  let summary = lines.filter(line => /^- /.test(line)).map(line => clean(line.slice(2)));
  if (!summary.length) summary=lines.map(clean).filter(Boolean).slice(0,3);
  if (!summary.length) invalid('상태 요약 항목이 없습니다.', '## 상태');
  return { summary, modified };
}

export function parseJobs(text) {
  const [head, ...lines] = text.split(/\r?\n/);
  const cols = head.split('\t');
  const keys = ['start', 'end', 'name', 'by', 'mode', 'rc', 'tokens'];
  if (keys.some(key => !cols.includes(key))) invalid('jobs.tsv 머리글 확인 필요', head);
  const requiredWidth = 1 + Math.max(...keys.map(key => cols.indexOf(key)));
  const queueColumn = cols.indexOf('queue_id');
  const rows = lines.filter(Boolean).map(line => {
    const values = line.split('\t');
    if (values.length < requiredWidth) return unreadable(Error('jobs.tsv 열 수 확인 필요'),values.slice(0,8).join('\t'));
    const job = Object.fromEntries(keys.map(key => [key, values[cols.indexOf(key)]]));
    const sessionId=values[cols.indexOf('session_id')];
    if (/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(sessionId)) job.session_id=sessionId.toLowerCase();
    const id = values[queueColumn];
    job.queue_id = /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)) ? Number(id) : null;
    return job;
  }).sort((a, b) => (b.start || '').localeCompare(a.start || ''));
  return rows;
}

