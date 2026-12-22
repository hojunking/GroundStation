const decimal=new Intl.NumberFormat('en-US',{maximumFractionDigits:2});
export const fullNumber=n=>Number.isFinite(n)?n.toLocaleString('en-US'):'—';
export function compactTokens(n) {
  if(!Number.isFinite(n))return '—';
  return n<1000?String(n):n<1e6?decimal.format(n/1000)+'K':decimal.format(n/1e6)+'M';
}
export const tokenHtml=n=>'<span title="'+fullNumber(n)+'">'+compactTokens(n)+'</span>';
export function elapsed(minutes) {
  if(!Number.isFinite(minutes))return '—';
  const m=Math.max(0,Math.floor(minutes)),h=Math.floor(m/60);
  return h>=24?Math.floor(h/24)+'d '+h%24+'h':h?h+'h '+m%60+'m':m+'m';
}
const KST=9*3600000;
export const kstDay=at=>Math.floor((at+KST)/86400000);
export const stampMs=value=>typeof value==='number'?value*1000:Date.parse(value);
export function limitTime(ms,now=Date.now(),seconds=false) {
  if(!Number.isFinite(ms))return 'Not observed';
  const date=new Date(ms+KST),iso=date.toISOString();
  const weekday=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][date.getUTCDay()];
  return (kstDay(ms)===kstDay(now)?'':weekday+' '+iso.slice(5,10)+' ')+iso.slice(11,seconds?19:16);
}
export const fullTime=ms=>Number.isFinite(ms)?new Date(ms+KST).toISOString().slice(0,19).replace('T',' ')+' KST':'—';
export const timeHtml=(ms,seconds=false,now=Date.now())=>Number.isFinite(ms)?
  '<time title="'+fullTime(ms)+'">'+limitTime(ms,now,seconds)+'</time>':'—';
