// exp.mjs opens DatabaseSync in read/write mode even for status. Force this
// status-only child to open read-only, including if the file disappears after stat.
import sqlite from 'node:sqlite';
import { syncBuiltinESMExports } from 'node:module';
sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
  constructor(path, options) { super(path, { ...options, readOnly: true }); }
};
syncBuiltinESMExports();

