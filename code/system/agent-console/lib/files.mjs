import {cells} from '../public/markdown.mjs';
import {createHash} from 'node:crypto';
import { lstat, open, readdir } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';

export {cells};

export const digest=text=>createHash('sha1').update(text ?? '').digest('hex');

// Eviction is safe only for values that can be rebuilt from their source.
export class RecentMap extends Map {
  constructor(limit){super();this.limit=limit;}
  get(key){
    const value=super.get(key);
    if(super.delete(key))super.set(key,value);
    return value;
  }
  set(key,value){
    super.delete(key);
    super.set(key,value);
    if(this.size>this.limit)this.delete(this.keys().next().value);
    return this;
  }
}

export function invalid(message, source = '') {
  const error = new Error(message);
  error.sample = String(source).trim().split(/\r?\n/).slice(0, 3).map(line => line.slice(0, 180)).join('\n');
  throw error;
}

export function json(text, label) {
  try { return JSON.parse(text); }
  catch { invalid(label + ' JSON 형식 오류', text); }
}

export async function regular(path) {
  const info = await lstat(path);
  if (!info.isFile()) throw new Error(basename(path) + ' 일반 파일이 아닙니다.');
  return info;
}

export async function fileStamp(file) {
  try {
    const {size,mtimeMs}=await regular(file);
    return size+':'+mtimeMs;
  } catch (error) {
    if (error.code==='ENOENT') return '-';
    throw error;
  }
}

export function gated(stamp,load,maxAgeMs=60000) {
  let cached;
  return async (force=false)=>{
    const version=await stamp();
    if (!force && cached?.version===version && Date.now()-cached.at<maxAgeMs) return cached.value;
    cached=undefined;
    const value=await load();
    cached={version,value,at:Date.now()};
    return value;
  };
}

export async function entries(dir) {
  const info = await lstat(dir);
  if (!info.isDirectory()) throw new Error(basename(dir) + ' 일반 디렉터리가 아닙니다.');
  return readdir(dir, { withFileTypes: true });
}

// Order documents need only their headers.
export function fileReader(observe) {
  const cache = new RecentMap(512);
  return async function read(path, parse, limit = Infinity) {
    const info = await regular(path);
    const version = [info.mtimeMs, info.size, info.ino].join('/');
    observe?.(path,version);
    if (cache.get(path)?.version === version) return cache.get(path).pending;
    const pending = (async () => {
      const file = await open(path, 'r');
      try {
        const size = Math.min(limit, info.size);
        const buffer = Buffer.alloc(size);
        let used = 0;
        while (used < size) {
          const { bytesRead } = await file.read(buffer, used, size - used, used);
          if (!bytesRead) break;
          used += bytesRead;
        }
        const text = buffer.toString('utf8', 0, used).replace(/^\uFEFF/, '');
        return parse(text, info.mtime.toISOString());
      } finally { await file.close(); }
    })();
    cache.set(path, { version, pending });
    try { return await pending; }
    catch (error) { cache.delete(path); throw error; }
  };
}

export async function listFolders(paths) {
  const dirs = Array.isArray(paths) ? paths : [paths];
  const folders = [];
  for (const dir of dirs) {
    try { folders.push({dir, files:await entries(dir)}); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (!folders.length) throw Error('설정한 폴더가 모두 없습니다 · '+dirs.join(', '));
  return folders;
}

export async function recentFiles(paths, filter, workspace) {
  const folders = await listFolders(paths);
  const rows = await Promise.all(folders.flatMap(({dir, files}) => files
    .filter(entry => entry.isFile() && filter.test(entry.name))
    .map(async ({name}) => ({
      name, dir:relative(workspace,dir).split(sep).join('/'), modified:(await regular(join(dir,name))).mtime.toISOString()
    }))));
  return rows.sort((a,b) => b.modified.localeCompare(a.modified) || a.name.localeCompare(b.name) || a.dir.localeCompare(b.dir));
}


export function unreadable(error, sample='') {
  return { readError:error.message, sample:String(error.sample || sample).slice(0,350) };
}

export function table(text, columns, parse, optional=[]) {
  const lines=text.split(/\r?\n/);
  const start=lines.findIndex(line=>line.trimStart().startsWith('|') && columns.every(key=>cells(line).includes(key)));
  if (start<0 || !/^\|\s*:?-{3}/.test(lines[start+1]?.trim() || '')) invalid('표 머리글 확인 필요 · '+columns.join(' / '),text);
  const header=cells(lines[start]), indices=[...columns,...optional].map(key=>header.indexOf(key));
  const rows=[];
  for (let i=start+2;i<lines.length;i++) {
    const line=lines[i];
    if (!line.trim() || /^\s*#/.test(line) || /^\|\s*:?-{3}/.test(lines[i+1]?.trim() || '')) break;
    if (!line.includes('|') && !lines[i+1]?.trimStart().startsWith('|')) break;
    try {
      const values=cells(line);
      if (!line.trim().startsWith('|') || !line.trimEnd().endsWith('|') || values.length!==header.length) invalid('표의 열 수 확인 필요',line);
      rows.push(parse(indices.map(i=>values[i])));
    } catch (error) { rows.push(unreadable(error,line)); }
  }
  return rows;
}
export const clean = value => value.replace(/[*\x60]/g, '').trim();
