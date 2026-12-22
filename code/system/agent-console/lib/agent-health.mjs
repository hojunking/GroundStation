import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { entries, fileReader } from './files.mjs';
import { sessionProject } from './claude-context.mjs';

export function watchSubagents(projects, read=fileReader()) {
  return async sessions => {
    const rows=[], errors=[];
    await Promise.all(sessions.map(async session=>{
      try {
        const root=await sessionProject(projects,session), parent=path.join(root,session.id);
        if (!(await lstat(parent)).isDirectory()) throw Error('세션 폴더 확인 필요');
        const dir=path.join(parent,'subagents');
        for (const entry of await entries(dir)) {
          if (!entry.isFile() || !entry.name.endsWith('.meta.json')) continue;
          try {
            const meta=await read(path.join(dir,entry.name),(text,modified)=>{
              const {agentType,description,model,finished}=JSON.parse(text);
              return {agentType,description,model,finished:typeof finished==='boolean'?finished:null,modified};
            });
            rows.push({...meta,parentId:session.id,parentName:session.name,system:session.system,file:entry.name});
          } catch { errors.push({parentId:session.id,name:entry.name}); }
        }
      } catch(e) { if (e.code!=='ENOENT') errors.push({parentId:session.id,name:session.name}); }
    }));
    return {rows:rows.sort((a,b)=>b.modified.localeCompare(a.modified)||a.file.localeCompare(b.file)),errors};
  };
}
