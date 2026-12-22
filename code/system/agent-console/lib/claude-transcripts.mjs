import path from 'node:path';
import {lstat,readdir} from 'node:fs/promises';
import {workspaceReader} from './rulefmt.mjs';

export async function claudeTranscripts(projects,localDrives) {
  const reader=await workspaceReader(projects,undefined,localDrives);
  const rows=[];
  for (const folder of await readdir(projects,{withFileTypes:true})) {
    if (!folder.isDirectory()) continue;
    const dir=await reader.inspect(folder.name);
    if (!dir?.info.isDirectory()) continue;
    for (const file of await readdir(dir.file,{withFileTypes:true})) {
      if (!file.isFile() || !/\.jsonl$/i.test(file.name)) continue;
      const info=await lstat(path.join(dir.file,file.name)).catch(error=>{
        if (error.code!=='ENOENT') throw error;
      });
      if (info?.isFile()) rows.push({id:file.name.slice(0,-6).toLowerCase(),modified:info.mtime.toISOString()});
    }
  }
  return rows;
}
