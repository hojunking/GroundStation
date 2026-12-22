import {readFileSync} from 'node:fs';

export function validLocalDrives(drives) {
  return drives===undefined || Array.isArray(drives) &&
    drives.every(d=>typeof d==='string' && /^[a-z]$/i.test(d));
}

// Standalone tools have no validated console configuration. Fail closed as a unit.
export function readLocalDrives(file=new URL('../config.json',import.meta.url)) {
  try {
    const {localDrives}=JSON.parse(readFileSync(file,'utf8'));
    if (validLocalDrives(localDrives)) return localDrives ?? [];
  } catch { /* Missing or unreadable configuration. */ }
  return [];
}

export function nonLocal(value,drives) {
  if (/^[\\/]{2}/.test(value)) return true;
  const drive=/^([a-z]):/i.exec(value)?.[1].toUpperCase();
  if (!drive || drive==='C') return false;
  return !validLocalDrives(drives) || !drives?.some(d=>d.toUpperCase()===drive);
}
