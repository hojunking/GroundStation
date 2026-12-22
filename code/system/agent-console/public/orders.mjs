export function orderReports(orders,reports,now=Date.now(),readyDays=3,experiments=[]) {
  const reviews=new Set(),numbers=new Set(),active=new Map();
  for(const run of experiments ?? []) {
    if(!['queued','running'].includes(run.status))continue;
    const number=/^\s*ORDER\s+(\d{3})\b/i.exec(run.goal)?.[1];
    if(!number)continue;
    if(!active.has(number))active.set(number,[]);
    active.get(number).push(run);
  }
  for (const report of reports ?? []) {
    const number=/^(\d{3})-/.exec(report.name)?.[1];
    if(!number || report.readError)continue;
    if(/^\d{3}-literature(?:-|\.)/i.test(report.name))reviews.add(number);
    else numbers.add(number);
  }
  const stuck=[],unclosed=[],inProgress=[];
  for (const order of orders ?? []) {
    if (order.state!=='READY') continue;
    const number=String(order.number).padStart(3,'0'),runs=active.get(number);
    if(runs || (reviews.has(number) && !numbers.has(number)))inProgress.push({order,runs:runs ?? []});
    else if(numbers.has(number))unclosed.push(order);
    else if (now-Date.parse(order.modified)>=readyDays*86400000) stuck.push(order);
  }
  return {stuck,unclosed,inProgress};
}
