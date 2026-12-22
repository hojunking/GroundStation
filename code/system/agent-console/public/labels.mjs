export const esc = text => String(text ?? '').replace(/[&<>"']/g, ch =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

export function ko(text) {
  const safe = esc(text);
  return /[가-힣]/.test(safe) ? '<span lang="ko">' + safe + '</span>' : safe;
}

export function ruleError(report) {
  const error=report?.loadError || report?.load?.error;
  return error?'<p class="rule-warn">Load failed · '+ko(error)+'</p>':'';
}

export function compactionLine({compactions=0,autoCompacts=0,idleCompacts=0,manualCompacts=0,unknownCompacts}) {
  const unknown=unknownCompacts ?? compactions-autoCompacts-idleCompacts-manualCompacts;
  return 'Compactions '+compactions.toLocaleString('en-US')+' · auto '+autoCompacts+
    ' · idle '+idleCompacts+' · manual '+manualCompacts+' · unknown '+unknown;
}
export function compactRange(c,format) {
  return format(c.pre)+' → '+(c.post>0?format(c.post):'—');
}

export const CATEGORY_LABEL = Object.freeze({
  '출처': 'Source', '점검': 'Upkeep', '에이전트 체계': 'Agent system', '구성': 'Config', '규칙 파일': 'Rule files',
  '입력 대기': 'Needs input', '토큰': 'Tokens', Context: 'Context', '명부': 'Roster',
  'tmp 정리': 'tmp sweep', '서버': 'Servers', '실험': 'Experiments', '이 PC': 'This PC'
});
export const categoryLabel = c => Object.hasOwn(CATEGORY_LABEL, c) ? CATEGORY_LABEL[c] : c;

export const teamLabel = name => name === '명부 밖' ? 'Outside roster' : name;

const gpuMatches = new Map([
  ['정확', 'Exact'], ['추정', 'Inferred (same server and GPU during the experiment)'],
  ['pid 없음', 'No PID'], ['확인 불가', 'Unknown'], ['연결 없음', 'No match']
]);
export const gpuMatchLabel = value => gpuMatches.get(value) ?? 'Unknown';
