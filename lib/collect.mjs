import fs from 'node:fs';
import path from 'node:path';


export function queueGuide(text){
  const lines=text.split(/\r?\n/);
  if(!/^# .+/.test(lines[0]) || lines[1] || !/^- 종류: 절차 · 주인: .+ · 고침: .+ · 상한: \d+KB$/.test(lines[2]) ||
     !/^- 읽는 때: .+ · 위 문서: .+/.test(lines[3]) || !/^- \*\*.+\*\*/.test(lines[4]) || lines[5])
    throw Error('큐 문서 머리 세 줄 확인 필요');
  return [lines[0],'',...lines.slice(6).filter(line=>!line.includes('LOCAL.md'))].join('\n').replace(/\n{3,}/g,'\n\n');
}

export function localFile(base,name){
  const parts=name.split('/');
  let file=base;
  for(const part of parts){
    if(!part || part==='.' || part==='..' || /[\\:]/.test(part))throw Error('묶음 경로 확인 필요');
    file=path.join(file,part);
    const stat=fs.lstatSync(file);
    if(stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile()))throw Error(name+' 일반 파일 확인 필요');
  }
  return file;
}

export const manifest=JSON.parse(fs.readFileSync(new URL('../files.json',import.meta.url)));
export const entries=()=>manifest.groups.flatMap(({from,to,module,files,transform})=>
  files.map(name=>({source:from+'/'+name,module,transform,
    target:to+(transform==='dotfile'?'.'+name.replace(/\.txt$/,''):transform==='root'?name.replace(/\.tmpl$/,''):name)})));

// The publisher and the installer tests use the same explicit inventory.
export function collectBundle(workspace,dest){
  const plan=new Map();
  for(const {source,target,transform} of entries()){
    if(plan.has(target) || !target.split('/').every(p=>p && !/^[.]{1,2}$|[\\:]/.test(p)))throw Error('묶음 경로 중복 또는 오류 '+target);
    const bytes=fs.readFileSync(localFile(workspace,source));
    plan.set(target,transform==='queue'?queueGuide(bytes.toString('utf8')):bytes);
  }
  if(fs.existsSync(dest) && (!fs.lstatSync(dest).isDirectory() || fs.readdirSync(dest).length))throw Error('빈 묶음 폴더 필요');
  for(const [target,bytes] of plan){
    const file=path.join(dest,target);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,bytes,{flag:'wx'});
  }
  return plan.size;
}
