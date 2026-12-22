// Preserve the source order even when live and historical rows are interleaved.
export function splitExp(data) {
  if (!Array.isArray(data?.experiments)) return null;
  const {experiments,...fields}=data;
  const seen=[],live=[],history=[];
  experiments.forEach((row,index)=>{
    if (row.runner && Object.hasOwn(row.runner,'last_seen_at')) {
      const {last_seen_at,...runner}=row.runner;
      seen.push([row.id,last_seen_at]);
      row={...row,runner};
    }
    if (row.status==='running' || row.status==='queued') live.push([index,row]);
    else history.push(row);
  });
  return {head:{fields,seen},live,history};
}

export function joinExp({head:{fields,seen},live,history}) {
  const times=new Map(seen),ids=new Set();
  const experiments=Array(live.length+history.length);
  for (const [index,row] of live) {
    if (!Number.isInteger(index) || index<0 || index>=experiments.length || experiments[index])
      throw Error('Invalid experiment position');
    experiments[index]=row;
  }
  let next=0;
  for (let i=0;i<experiments.length;i++) {
    const row=experiments[i] ?? history[next++];
    if (row.id==null || ids.has(row.id)) throw Error('Invalid experiment id');
    ids.add(row.id);
    experiments[i]=times.has(row.id)
      ? {...row,runner:{...row.runner,last_seen_at:times.get(row.id)}} : row;
    times.delete(row.id);
  }
  if (times.size) throw Error('Unknown runner');
  return {...fields,experiments};
}
