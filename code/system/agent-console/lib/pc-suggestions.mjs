import {open,lstat} from 'node:fs/promises';
import path from 'node:path';
import {regular} from './files.mjs';
import {steady,value} from '../public/freshness.mjs';
import {limitTime,memoryGB,memoryHint} from '../public/hierarchy.mjs';

const ramInfoMB=2048, groupLimit=3;
const cpuWindowSec=300, windowToleranceSec=10, infoCores=1, warnCores=2, hostWarnPct=85;
const restartDays=7, diskWarnMB=10240, diskBadMB=5120, idleHours=24;
const cleanupMinBytes=1, cleanupCacheMs=300000, tailBytes=65536;
const browser=name=>/^(whale|chrome|msedge|firefox)(\.exe)?$/i.test(name);

// Only the producer's last aggregate is relevant. Never open a candidate path.
async function cleanupTotal(file){
  try{
    if(!(await lstat(path.dirname(file))).isDirectory()) return null;
    const {size}=await regular(file);
    const handle=await open(file,'r');
    try{
      const offset=Math.max(0,size-tailBytes),buffer=Buffer.alloc(size-offset);
      const {bytesRead}=await handle.read(buffer,0,buffer.length,offset);
      if(bytesRead!==buffer.length) return null;
      const lines=buffer.toString().split('\n');
      if(offset) lines.shift();
      const {tierABytes:a,tierBBytes:b}=JSON.parse(lines.findLast(line=>line.trim()));
      if([a,b,a+b].every(n=>Number.isSafeInteger(n) && n>=0)) return a+b;
    }finally{await handle.close();}
  }catch{/* The optional aggregate may be missing or incomplete. */}
  return null;
}

export function withCleanup(collect,file,now=Date.now){
  if(!file)return collect;
  let next=-Infinity,total;
  async function load(...args){
    const at=now();
    if(at>=next){
      next=at+cleanupCacheMs;
      total=cleanupTotal(file);
    }
    return {...await collect(...args),cleanupBytes:await total};
  }
  load.close=collect.close;
  return load;
}

export function cpuSample(m){
  const top=m.busy?.[0];
  return Number.isFinite(m.cpuWindowSec) && Math.abs(m.cpuWindowSec-cpuWindowSec)<=windowToleranceSec &&
    top?.name && Number.isFinite(top.cpuSec) && top.cpuSec>=0 ? top : null;
}
const driveLetter=root=>/^([a-z]):[\\/]?$/i.exec(root)?.[1].toLowerCase();
export const driveFree=(m,letter)=>m?.drives?.find(d=>driveLetter(d.root)===letter)?.freeMB;
export function pcCondition(id){
  if(id==='spike')return '새 상세에서 해당 단일 최대 이상치 해제';
  if(id==='cpu')return '정상 CPU 차분과 전체 사용률에서 동시 경고 해제';
  if(/^disk-[a-z]$/.test(id))return id.slice(-1).toUpperCase()+': 여유 '+diskWarnMB/1024+'GB 이상';
}

export function pcSuggestions(state,cfg,now){
  const rows=[];
  function suggest(subject,level,target,detail,action,id,evidence){
    rows.push({subject:'pc/'+subject,level,target,detail,action,evidence,origin:{kind:'pcMemory',id}});
  }
  const m=value(state.pcMemory,now);
  if(m){
    const {memorySevereMB,memoryMinutes,memoryStallMinutes,memoryStallCount,memoryLowMB,
      memoryCommitWarnPct,memoryCommitBadPct,memorySpikeMB}=cfg.issues;
    const {stalls={count:0},groups=[],commitPct,largest,detailAt,availMB}=m;
    const delayed=stalls.count>=memoryStallCount && Number.isFinite(stalls.freeMinMB) && stalls.freeMinMB<memoryLowMB;
    const commit=Number.isFinite(commitPct) && commitPct>=memoryCommitWarnPct;
    const urgent=commit && commitPct>=memoryCommitBadPct;
    const observed=Number.isFinite(detailAt)?limitTime(detailAt,now)+' KST':null;
    if(m.severe || delayed || commit || (Number.isFinite(availMB) && availMB<ramInfoMB)){
      const level=m.severe || urgent?'bad':delayed || commit?'warn':'info';
      const target=m.severe?'PC 메모리 매우 부족':urgent?'PC 메모리 커밋 한도 임박':
        delayed?'PC 메모리 부족과 반복 지연':commit?'PC 메모리 커밋 사용량 높음':'PC 메모리 여유 적음';
      const reasons=['남은 '+memoryGB(availMB)+'GB / '+memoryGB(m.totalMB)+'GB'];
      if(m.severe) reasons.push(memoryMinutes+'분 넘게 '+memoryGB(memorySevereMB)+'GB 아래');
      else if(delayed) reasons.push('멈춤 구간 최저 '+stalls.freeMinMB+'MB');
      if(Number.isFinite(commitPct)) reasons.push('Commit '+commitPct.toFixed(1)+'%'+(observed?' · '+observed:''));
      const top=groups.slice(0,groupLimit);
      if(level==='info') {
        if(top.length) reasons.push('Private 합 '+top.map(g=>g.name+' '+g.count+'개 '+memoryGB(g.privateMB ?? g.mb)+'GB').join(' · '));
      }else reasons.push(memoryHint({stalls,groups},memoryStallMinutes,groupLimit));
      const evidence=observed?(groups.length?observed+' · Private 합':observed):m.groupsAt==null?undefined:
        'tasklist '+limitTime(m.groupsAt,now)+' KST · working set 합';
      const tabs=top.filter(g=>browser(g.name)).map(g=>g.name).join('·');
      suggest('memory',level,target,reasons.join(' · '),'작업 저장 후 '+(tabs?tabs+' 탭 정리, ':'')+'안 쓰는 창 닫기',
        commit?'commit':undefined,evidence);
    }
    if(largest?.privateMB>memorySpikeMB){
      const size=memoryGB(largest.privateMB)+'GB';
      suggest('memory-spike/'+largest.name.toLowerCase(),'warn','단일 프로세스 메모리 사용량 높음',
        largest.name+' · Private '+size,'작업 저장 후 '+(browser(largest.name)?'탭 정리 또는 다시 시작':'껐다 켜기')+
        ' (회수 예상 최대 약 '+size+')','spike',observed);
    }
    const top=cpuSample(m);
    if(top && top.cpuSec>=infoCores*m.cpuWindowSec && m.detailStatus==='ok'){
      const warn=top.cpuSec>=warnCores*m.cpuWindowSec && Number.isFinite(m.cpuPct) && m.cpuPct>=hostWarnPct;
      suggest('cpu',warn?'warn':'info','CPU 사용량 높음',top.name+' '+Math.round(top.cpuSec)+' CPU초/'+Math.round(m.cpuWindowSec)+'초'+
        (Number.isFinite(m.cpuPct)?' · 전체 CPU '+Math.round(m.cpuPct)+'%':''),'불필요한 작업 확인','cpu',observed);
    }
    for(const {root,freeMB} of m.drives ?? []){
      const letter=driveLetter(root);
      if(letter && Number.isFinite(freeMB) && freeMB<diskWarnMB)
        suggest('disk/'+letter,freeMB<diskBadMB?'bad':'warn','저장 공간 부족',letter.toUpperCase()+': 여유 '+memoryGB(freeMB)+'GB',
          '저장 공간 사용 내역 확인','disk-'+letter);
    }
    if(m.uptimeSec>=restartDays*86400)
      suggest('uptime','info','장기 가동','가동 '+Math.floor(m.uptimeSec/86400)+'일','작업 저장 후 여유 있을 때 PC 다시 시작');
    if(m.cleanupBytes>=cleanupMinBytes)
      suggest('cleanup','info','사용자가 볼 것','사용자가 볼 것 · 정리 후보 '+(m.cleanupBytes<1024**2?m.cleanupBytes+'바이트':Math.round(m.cleanupBytes/1024**2)+'MB'),'정리 대상 검토');
  }
  if(steady(state.agents,now) && state.agents.ok && Array.isArray(state.agents.data)){
    const idle=new Set(state.agents.data.filter(a=>a.status==='idle' && !a.readError && !a.statusError &&
      Number.isSafeInteger(a.pid) && a.pid>0 && now-Date.parse(a.statusUpdatedAt)>=idleHours*3600000).map(a=>a.pid));
    if(idle.size) suggest('claude','info','Claude 창',idleHours+'시간 이상 쉰 창 '+idle.size+'개','계속 쓸 창 확인');
  }
  const rank={bad:0,warn:1,info:2};
  return rows.sort((a,b)=>rank[a.level]-rank[b.level]);
}
